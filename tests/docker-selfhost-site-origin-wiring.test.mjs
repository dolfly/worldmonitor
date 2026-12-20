import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { load as loadYaml } from 'js-yaml';

// DO-654 (TO): the fork's self-hosted image gets root-relative entry links
// through a THREE-FILE chain, and each link of it is a different file that a
// later change can rename independently:
//
//   .github/workflows/docker-publish-self-hosted.yml
//     emits build-args=VITE_SITE_ORIGIN= (fork + app image only)
//   -> Dockerfile declares ARG VITE_SITE_ORIGIN before `vite build`
//      (an ARG is exposed to RUN's environment)
//   -> vite.config.ts reads process.env.VITE_SITE_ORIGIN and passes it to
//      resolveSiteOrigin ("" => relative entry links)
//
// tests/docker-publish-self-hosted-workflow.test.mjs pins the workflow side
// and tests/site-origin.test.mts pins the three-state mechanism; neither
// fails if one side of a file boundary is renamed. These tests pin the
// boundaries themselves.

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const readText = (path) => readFileSync(resolve(root, path), 'utf8');

const workflow = loadYaml(readText('.github/workflows/docker-publish-self-hosted.yml'));
const dockerfile = readText('Dockerfile');
const viteConfig = readText('vite.config.ts');

// The name the workflow injects; the two other files must use the same name.
const argNameFromWorkflow = () => {
  const step = workflow.jobs.docker.steps.find((s) => s.id === 'site-origin');
  assert.ok(step, 'workflow must have a step with id site-origin');
  const match = String(step.run).match(/build-args=([A-Z0-9_]+)=/);
  assert.ok(match, 'the site-origin step must emit build-args=<NAME>= (empty value)');
  return match[1];
};

test('the build-arg emitted by the fork workflow is declared as an ARG in the Dockerfile', () => {
  const name = argNameFromWorkflow();
  const argLine = dockerfile.split('\n').findIndex((line) => line.startsWith(`ARG ${name}=`));
  assert.notEqual(argLine, -1, `Dockerfile must declare ARG ${name} with a default`);
  const viteBuildLine = dockerfile.split('\n').findIndex((line) => line.startsWith('RUN') && line.includes('vite build'));
  assert.notEqual(viteBuildLine, -1, 'Dockerfile must run vite build');
  assert.ok(
    argLine < viteBuildLine,
    `ARG ${name} must be declared before the vite build RUN so the build sees it in its environment`
  );
});

test('the build-arg is declared before the crawlable corpus build too', () => {
  const name = argNameFromWorkflow();
  const argLine = dockerfile.split('\n').findIndex((line) => line.startsWith(`ARG ${name}=`));
  const corpusBuildLine = dockerfile.split('\n').findIndex((line) => line.startsWith('RUN') && line.includes('build:crawlable-corpus'));
  assert.notEqual(argLine, -1, `Dockerfile must declare ARG ${name}`);
  assert.notEqual(corpusBuildLine, -1, 'Dockerfile must run build:crawlable-corpus');
  assert.ok(
    argLine < corpusBuildLine,
    `ARG ${name} must be declared before build:crawlable-corpus so the corpus resolves the same origin`
  );
});

test('the build-arg emitted by the fork workflow is the env var vite.config.ts resolves', () => {
  const name = argNameFromWorkflow();
  assert.ok(
    viteConfig.includes(`process.env.${name}`),
    `vite.config.ts must read process.env.${name} for the build arg to take effect`
  );
});

test('the empty value is what makes the override root-relative (empty string, not a placeholder)', () => {
  const name = argNameFromWorkflow();
  assert.equal(name, 'VITE_SITE_ORIGIN', 'guards the expected contract name');
  const step = workflow.jobs.docker.steps.find((s) => s.id === 'site-origin');
  // `build-args=VITE_SITE_ORIGIN=` with nothing between the `=` and the closing
  // quote: docker passes an explicit empty string, overriding the Dockerfile's
  // production default. A value here would silently become a custom absolute
  // origin instead.
  const emitted = String(step.run).match(/build-args=VITE_SITE_ORIGIN=([^']*)'/);
  assert.ok(emitted, 'the emitted build-arg must be single-quoted in the echo');
  assert.equal(emitted[1], '', 'the VITE_SITE_ORIGIN build-arg value must be empty');
});
