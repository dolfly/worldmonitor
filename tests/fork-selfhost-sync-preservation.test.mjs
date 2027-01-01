import { strict as assert } from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// DO-894 (GO): full upstream sync of `dev` onto koala73/main must not let the
// merge take upstream's copy of the fork's self-host surface. The fork-wins
// rule covers the release chain (image tags), nginx/compose self-host blocks,
// and the self-host-only files. These assertions pin the parts of that surface
// a later sync would otherwise silently revert — the docker-publish workflow
// tag rules, the nginx `/pro` unmount, the compose self-host sections, and the
// fork-only files that upstream does not carry at all.

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const readText = (rel) => readFileSync(resolve(root, rel), 'utf8');

// Files upstream does not carry: a sync that "takes theirs" would delete them.
const FORK_ONLY_FILES = [
  '.github/workflows/docker-publish-self-hosted.yml',
  'Dockerfile.digest-notifications-local',
  'config/alerts.example.json',
  'docs/architecture/fork-branch-strategy.md',
  'docker/nginx.conf.template',
];

test('fork-only files survive the upstream sync', () => {
  for (const rel of FORK_ONLY_FILES) {
    assert.ok(existsSync(resolve(root, rel)), `${rel} must still exist after sync`);
  }
  // The audits directory is fork documentation; DO-894 records 13 files (12 .md + 1 .json).
  const audits = resolve(root, 'docs/audits');
  assert.ok(existsSync(audits), 'docs/audits must still exist');
  for (const f of ['self-host-feature-gap.md', 'self-host-alert-digest-design.md', 'self-host-local-account-design.md']) {
    assert.ok(existsSync(resolve(audits, f)), `docs/audits/${f} must still exist`);
  }
});

test('nginx keeps the self-host /pro unmount (DO-677)', () => {
  const nginx = readText('docker/nginx.conf');
  assert.match(nginx, /location \^\~ \/pro \{/, 'nginx.conf must keep the /pro block');
  assert.match(nginx, /return 404;/, 'the /pro block must still 404');
  assert.match(nginx, /absolute_redirect off;/, 'nginx must keep relative redirects');
});

test('docker-compose keeps the self-host sections', () => {
  const compose = readText('docker-compose.yml');
  assert.match(compose, /VITE_SITE_ORIGIN:/, 'compose must keep the site-origin arg');
  assert.match(compose, /SELFHOST_UNLOCK_ALL:/, 'compose must keep SELFHOST_UNLOCK_ALL');
  assert.match(compose, /SELFHOST_LLM_DAILY_QUOTA:/, 'compose must keep SELFHOST_LLM_DAILY_QUOTA');
  assert.match(compose, /WORLDMONITOR_KEY_QUOTAS:/, 'compose must keep WORLDMONITOR_KEY_QUOTAS');
  assert.match(compose, /digest-notifications:/, 'compose must keep the digest-notifications service');
  assert.match(compose, /Dockerfile\.digest-notifications-local/, 'digest service must still point at the fork Dockerfile');
});

test('Dockerfile keeps the self-host origin ARG', () => {
  const dockerfile = readText('Dockerfile');
  assert.match(dockerfile, /ARG VITE_SITE_ORIGIN=/, 'Dockerfile must keep ARG VITE_SITE_ORIGIN');
});

