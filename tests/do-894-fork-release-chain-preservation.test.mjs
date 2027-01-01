import { strict as assert } from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// DO-894 (TO): independent acceptance guard for the fork release chain that
// the GO-side guard (tests/fork-selfhost-sync-preservation.test.mjs) does not
// pin. A future upstream sync that "takes theirs" on
// .github/workflows/docker-publish-self-hosted.yml would silently delete the
// fork's single-deployable-tag rule (v<upstream-version>-fix.<N>), the
// tag-shape gate, or the latest=false flavor — and no pre-existing test would
// fail. These assertions lock that surface, plus the docs/audits inventory
// and the AGENTS.md fork section the card lists as must-keep assets.
//
// Dependency-free by design: reads files, matches literal strings, runs with
// plain `node --test` on a fresh checkout.

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const readText = (rel) => readFileSync(resolve(root, rel), 'utf8');

const WORKFLOW = '.github/workflows/docker-publish-self-hosted.yml';

test('workflow keeps the fork v*-fix.* tag trigger and the tag-shape gate', () => {
  const wf = readText(WORKFLOW);
  assert.ok(
    wf.includes("      - 'v*-fix.*'"),
    'on.push.tags must keep the v*-fix.* fork release trigger',
  );
  assert.ok(
    wf.includes('- name: Require the fork release tag to be v<version>-fix.<N>'),
    'the tag-shape guard step must exist',
  );
  assert.ok(
    wf.includes('"v${VERSION}-fix."[0-9]*)'),
    'the guard must only accept v<package.json version>-fix.<N>',
  );
});

test('fork publishes exactly one deployable tag shape and never latest', () => {
  const wf = readText(WORKFLOW);
  assert.ok(
    wf.includes('flavor: latest=false'),
    'metadata-action must not auto-append latest',
  );
  assert.ok(
    wf.includes(
      "type=raw,value=${{ github.ref_name }},enable=${{ github.repository != 'koala73/worldmonitor' && github.ref_type == 'tag' && startsWith(github.ref_name, 'v') && contains(github.ref_name, '-fix.') }}",
    ),
    'the fork deployable tag must come from a v*-fix.* tag ref, gated to non-upstream',
  );
  // Every `latest` raw tag line must be gated to the upstream repository, so a
  // fork build can never move `latest`.
  const latestLines = wf.split('\n').filter((l) => l.includes('type=raw,value=latest'));
  assert.ok(latestLines.length > 0, 'expected at least one latest rule for upstream');
  for (const line of latestLines) {
    assert.ok(
      line.includes("github.repository == 'koala73/worldmonitor'"),
      `latest tag rule must be upstream-only: ${line.trim()}`,
    );
  }
});

test('build matrix covers exactly the five self-hosted images', () => {
  const wf = readText(WORKFLOW);
  const images = [...wf.matchAll(/^\s+- image: (worldmonitor-\S+)$/gm)].map((m) => m[1]);
  assert.deepEqual(
    [...images].sort(),
    [
      'worldmonitor-ais-relay',
      'worldmonitor-digest-notifications',
      'worldmonitor-redis-rest',
      'worldmonitor-seeders',
      'worldmonitor-selfhosted',
    ],
    'the self-hosted publish matrix must stay at the documented five images',
  );
});

test('docs/audits inventory survives the sync (12 markdown + 1 json)', () => {
  const expected = [
    'crawlable-live-tools-strategy-2026-07-24.md',
    'do-679-branch-strategy-test-report.md',
    'eu-public-safety-coverage-audit.md',
    'eu-public-safety-pilot-and-rollout.md',
    'orbital-live-check-2026-11-14.json',
    'premium-datasets-local-recreation.md',
    'security-7902-coverage.md',
    'self-host-alert-digest-design.md',
    'self-host-convergence-design.md',
    'self-host-feature-gap-verification.md',
    'self-host-feature-gap.md',
    'self-host-local-account-design.md',
    'state-machines.md',
  ];
  for (const f of expected) {
    assert.ok(existsSync(resolve(root, 'docs/audits', f)), `docs/audits/${f} must exist`);
  }
});

test('AGENTS.md keeps the fork branch-model section', () => {
  const agents = readText('AGENTS.md');
  assert.ok(
    agents.includes('Fork branch model (dolfly/worldmonitor)'),
    'AGENTS.md must keep the fork branch-model note',
  );
  assert.ok(
    agents.includes('v<upstream-version>-fix.<N>'),
    'AGENTS.md must keep the single deployable tag shape',
  );
});
