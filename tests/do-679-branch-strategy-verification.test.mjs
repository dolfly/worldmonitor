// TO independent verification for DO-679 (fork branch strategy:
// main tracks upstream koala73/worldmonitor, dev carries fork changes).
//
// Two layers:
//   1. Static invariants that must hold in any checkout (workflow triggers,
//      fork tag rules, docs). These run everywhere, including CI.
//   2. Git-state facts of the dolfly/worldmonitor fork (main aligned with
//      upstream, dev merge-base, backup branch, fork commits carried). These
//      need an `upstream` remote and the fork's branches; they self-skip on a
//      plain clone (e.g. CI) where that state is not the thing under test.
//
// Run locally:
//   git remote add upstream https://github.com/koala73/worldmonitor.git
//   git fetch --all --prune
//   node --test tests/do-679-branch-strategy-verification.test.mjs

import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load as loadYaml } from 'js-yaml';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workflowsDir = resolve(repoRoot, '.github/workflows');

const git = (args) =>
  execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const gitOk = (args) => {
  try {
    git(args);
    return true;
  } catch {
    return false;
  }
};

const remotes = git(['remote', '-v']);
const hasUpstream = /^upstream\thttps:\/\/github\.com\/koala73\/worldmonitor(\.git)? /m.test(remotes);
const hasForkBranches =
  gitOk(['rev-parse', '--verify', 'origin/main']) &&
  gitOk(['rev-parse', '--verify', 'origin/dev']) &&
  gitOk(['rev-parse', '--verify', 'backup/fork-main-4ca0377-pre-dev']);
const gitStateAvailable = hasUpstream && hasForkBranches;

// ---------------------------------------------------------------------------
// Static invariants
// ---------------------------------------------------------------------------

const selfHosted = loadYaml(readFileSync(resolve(workflowsDir, 'docker-publish-self-hosted.yml'), 'utf8'));
const frontend = loadYaml(readFileSync(resolve(workflowsDir, 'docker-publish.yml'), 'utf8'));

test('self-hosted workflow publishes from dev, never from main', () => {
  const triggers = selfHosted.on ?? selfHosted[true];
  assert.deepEqual(triggers.push.branches, ['dev'], 'push trigger must list dev only');
  assert.deepEqual(triggers.push.tags, ['v*-fix.*'], 'push trigger must list the v*-fix.* release tag only');
  assert.ok(triggers.push.paths.includes('.github/workflows/docker-publish-self-hosted.yml'),
    'workflow must rebuild itself when the workflow file changes (merge-to-dev produces artifacts)');
  const concurrency = selfHosted.concurrency.group;
  assert.match(concurrency, /refs\/heads\/dev/, 'concurrency group must follow dev');

  const tagsBlock = selfHosted.jobs.docker.steps
    .find((s) => String(s.uses ?? '').startsWith('docker/metadata-action')).with.tags;
  assert.match(tagsBlock, /type=raw,value=\$\{\{ github\.ref_name \}\},enable=\$\{\{ github\.repository != 'koala73\/worldmonitor' && github\.ref_type == 'tag' && startsWith\(github\.ref_name, 'v'\) && contains\(github\.ref_name, '-fix\.'\) \}\}/,
    'fork deployable tag v<version>-fix.<N> only on fork tag refs');
  assert.doesNotMatch(tagsBlock, /value=dev/, 'no dev floating tag anymore');
  assert.doesNotMatch(tagsBlock, /env\.FORK_TAG/, 'no v<version>-<short-sha> tag anymore');
  assert.doesNotMatch(tagsBlock, /refs\/heads\/main/, 'no tag rule may key on main anymore');
});

test('fork release tag guard accepts only v<upstream package.json version>-fix.<N>', () => {
  const step = selfHosted.jobs.docker.steps.find((s) => s.name === 'Require the fork release tag to be v<version>-fix.<N>');
  assert.ok(step, 'fork release tag guard missing');
  assert.match(step.run, /grep -m1 '"version"' package\.json/, 'version must come from upstream package.json');
  assert.match(step.run, /case "\$TAG" in/, 'the guard must case-match the tag ref');
  assert.match(step.run, /"v\$\{VERSION\}-fix\."\[0-9\]\*\)/, 'the guard must accept v<version>-fix.<N>');
  assert.match(step.run, /exit 1/, 'the guard must reject any other tag ref');
});

test('frontend-only image build is disabled on the fork', () => {
  const guard = frontend.jobs.docker.if;
  assert.match(guard, /github\.repository == 'koala73\/worldmonitor'$/,
    'docker-publish.yml must be gated so only upstream builds the frontend-only image');
});

test('branch-strategy doc records the model, three-element version and rollback', () => {
  const doc = resolve(repoRoot, 'docs/architecture/fork-branch-strategy.md');
  assert.ok(existsSync(doc), 'docs/architecture/fork-branch-strategy.md missing');
  const text = readFileSync(doc, 'utf8');
  for (const needle of [
    'main tracks upstream',
    'Image tag',
    'Fork merge commit',
    'Upstream baseline commit',
    'backup/fork-main-4ca0377-pre-dev',
    '4ca03772704f13652dd9af03722bfd01cab95982',
    'Sync procedure',
  ]) {
    assert.ok(text.includes(needle), `doc must mention: ${needle}`);
  }
});

test('AGENTS.md and SELF_HOSTING.md state the new branch caliber', () => {
  for (const file of ['AGENTS.md', 'SELF_HOSTING.md']) {
    const text = readFileSync(resolve(repoRoot, file), 'utf8');
    assert.match(text, /(main.{0,40}(mirrors|tracks) upstream|tracks upstream.{0,80}main)/is, `${file} must state main tracks upstream`);
    assert.match(text, /dev/, `${file} must state dev carries fork changes`);
    assert.match(text, /fork-branch-strategy\.md/, `${file} must point at the strategy doc`);
  }
});

// ---------------------------------------------------------------------------
// Git-state facts (skip without upstream remote + fork branches)
// ---------------------------------------------------------------------------

const gitTest = (name, fn) => test(name, { skip: !gitStateAvailable && 'needs upstream remote and fork branches (origin/main, origin/dev, backup/fork-main-4ca0377-pre-dev)' }, fn);

gitTest('fork main is aligned with upstream main (ancestor-or-equal, residual reported)', () => {
  const main = git(['rev-parse', 'origin/main']);
  const upstream = git(['rev-parse', 'upstream/main']);
  if (main === upstream) return;
  assert.ok(
    gitOk(['merge-base', '--is-ancestor', main, 'upstream/main']),
    `origin/main ${main} is neither equal to nor an ancestor of upstream/main ${upstream} — fork main has stray commits`,
  );
  const behind = Number(git(['rev-list', '--count', 'origin/main..upstream/main']));
  assert.ok(behind <= 50, `fork main is ${behind} commits behind upstream — re-run the documented sync procedure`);
  console.log(`    note: fork main is ${behind} commit(s) behind upstream main (tracking lag, resync per docs/architecture/fork-branch-strategy.md)`);
});

gitTest('dev is based on the upstream mirror with a clean merge-base', () => {
  const main = git(['rev-parse', 'origin/main']);
  assert.equal(git(['merge-base', 'origin/dev', 'origin/main']), main,
    'merge-base(dev, main) must be the main tip — dev = main + fork changes');
  assert.equal(git(['merge-base', 'origin/dev', 'upstream/main']), main,
    'merge-base(dev, upstream/main) must be the main tip');
});

gitTest('pre-split main is preserved and fully carried by dev', () => {
  const backup = 'backup/fork-main-4ca0377-pre-dev';
  assert.equal(git(['rev-parse', backup]), '4ca03772704f13652dd9af03722bfd01cab95982',
    'rollback point must stay at the documented pre-split main');
  assert.ok(gitOk(['merge-base', '--is-ancestor', backup, 'origin/dev']),
    'every pre-split fork commit must be reachable from dev');
  const missing = git(['log', '--right-only', '--cherry-pick', '--no-merges', '--oneline', `origin/dev...${backup}`]);
  assert.equal(missing, '', `fork patches missing from dev:\n${missing}`);
});
