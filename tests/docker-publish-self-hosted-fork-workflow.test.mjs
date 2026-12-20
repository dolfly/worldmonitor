import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { load as loadYaml } from 'js-yaml';

// docker-publish-self-hosted-fork.yml is dolfly/worldmonitor's own publisher:
// the same four images upstream's docker-publish-self-hosted.yml builds, but
// tagged into ghcr.io/dolfly/* on a v* tag push (or a manual dispatch) instead
// of upstream's release / push-to-main / cron cadence into ghcr.io/koala73/*.
// The fork cannot push to koala73 with its own GITHUB_TOKEN, so these guards
// pin the split: no cron (forks must not republish on a schedule), no main
// tracking, no koala73 namespace.

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const readText = (path) => readFileSync(resolve(root, path), 'utf8');
const loadWorkflow = (name) => loadYaml(readText(`.github/workflows/${name}`));

const fork = loadWorkflow('docker-publish-self-hosted-fork.yml');
const compose = loadYaml(readText('docker-compose.yml'));
const triggers = fork.on ?? fork[true];

test('publishes only on a version tag push or a manual dispatch', () => {
  assert.deepEqual(triggers.push?.tags, ['v*'], 'a v* tag push must trigger the build');
  assert.equal(triggers.push?.branches, undefined, 'no push-to-main rebuild');
  assert.equal(triggers.release, undefined, 'a fork must not republish on the upstream release event');
  assert.equal(triggers.schedule, undefined, 'no cron: a fork must not republish on a schedule');
  assert.ok(triggers.workflow_dispatch !== undefined, 'a manual dispatch is the repair / build-check path');
});

test('tags version tags into ghcr.io/dolfly/*, never a drifting main', () => {
  const job = fork.jobs.docker;
  const meta = job.steps.find((s) => String(s.uses ?? '').startsWith('docker/metadata-action'));
  assert.ok(meta, 'metadata-action step not found');
  assert.equal(meta.with.images, 'ghcr.io/dolfly/${{ matrix.image }}', 'the fork must publish into its own namespace');
  assert.equal(meta.with.flavor, 'latest=false', 'latest must be decided by the explicit rule alone');

  const rules = String(meta.with.tags).split('\n').map((line) => line.trim()).filter(Boolean);
  assert.ok(rules.some((line) => line.startsWith('type=semver,pattern={{version}}')), 'the exact version tag (v2.11.11 -> 2.11.11)');
  assert.ok(rules.some((line) => line.startsWith('type=semver,pattern={{major}}.{{minor}}')), 'the major.minor tag');
  assert.equal(rules.some((line) => line.includes('value=main')), false, 'no main tag may drift behind unpinned code');

  const latest = rules.find((line) => line.includes('value=latest'));
  assert.ok(latest, 'a latest entry must exist');
  assert.match(latest, /startsWith\(github\.ref, 'refs\/tags\/v'\)/, 'latest only follows a v* tag');
  assert.match(latest, /!contains\(github\.ref, '-'\)/, 'a prerelease tag must not move latest');

  const sha = rules.find((line) => line.startsWith('type=sha'));
  assert.ok(sha, 'a branch dispatch needs a non-drifting one-off tag');
  assert.match(sha, /!startsWith\(github\.ref, 'refs\/tags\/'\)/, 'the sha tag is only for non-tag dispatches');
});

test('the build matrix covers every compose service the fork publishes', () => {
  const legs = fork.jobs.docker.strategy.matrix.include;

  const expected = Object.entries(compose.services)
    .filter(([, def]) => def.build)
    .map(([, def]) => /^ghcr\.io\/(?:koala73|dolfly)\/([\w-]+):/.exec(def.image)?.[1])
    .filter(Boolean)
    .sort();

  assert.deepEqual(
    legs.map((leg) => leg.image).sort(),
    expected,
    'every buildable compose service must have a matrix leg',
  );

  const selfhosted = legs.find((leg) => leg.image === 'worldmonitor-selfhosted');
  assert.ok(selfhosted, 'the app image must be in the matrix');
  assert.equal(selfhosted.smoke, true, 'only the app image is smoke-tested');
  assert.equal(selfhosted.dockerfile, 'Dockerfile');
  assert.equal(selfhosted.context, '.');

  for (const leg of legs.filter((l) => l.image !== 'worldmonitor-selfhosted')) {
    assert.notEqual(leg.smoke, true, `${leg.image}: the relay, REST proxy and seeders gate on the build itself`);
    assert.ok(leg.dockerfile, `${leg.image}: a dockerfile must be named`);
    assert.ok(leg.context, `${leg.image}: a build context must be named`);
  }
});

test('keeps the app image gate and the multi-arch push, and can write packages', () => {
  const job = fork.jobs.docker;
  assert.equal(job.permissions?.packages, 'write', 'the job must be able to push to GHCR');
  assert.equal(job.permissions?.contents, 'read');
  assert.equal(job.strategy['fail-fast'], false, 'one broken image must not stop the others');
  assert.equal(typeof job['timeout-minutes'], 'number', 'a QEMU hang must not hold the slot');
  assert.equal(fork.concurrency['cancel-in-progress'], false, 'cancelling risks a half-pushed multi-platform image');
  assert.match(String(fork.concurrency.group), /github\.ref/, 'each ref publishes independently');

  const smoke = job.steps.find((s) => s.name?.startsWith('Smoke the app image'));
  assert.ok(smoke, 'the app image must be run before it is pushed');
  assert.equal(smoke.if, 'matrix.smoke');
  const smokeBuild = job.steps.find((s) => s.name?.startsWith('Build the amd64 image'));
  assert.ok(job.steps.indexOf(smokeBuild) < job.steps.indexOf(smoke));
  assert.ok(job.steps.indexOf(smoke) < job.steps.findIndex((s) => s.with?.push === true), 'smoke must precede the push');

  const push = job.steps.find((s) => s.with?.push === true);
  assert.equal(push.with.tags, '${{ steps.meta.outputs.tags }}', 'the push must consume the gated tags');
  assert.equal(push.with.platforms, 'linux/amd64,linux/arm64', 'the push must stay multi-arch');
});
