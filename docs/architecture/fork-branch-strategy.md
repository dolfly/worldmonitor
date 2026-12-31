# Fork branch strategy — main tracks upstream, dev carries fork changes

**Last verified**: 2026-12-31 (DO-855). Branch model, CI triggers, and the image tag scheme below are the fork's (dolfly/worldmonitor) own convention; upstream koala73/worldmonitor keeps its own `main`-only model.

This document records the branch synchronization strategy the fork adopted because its `main` had diverged from upstream: upstream advanced while the fork kept merging its own self-host changes into `main`. One branch cannot both mirror upstream and carry fork-only work, so the two concerns are split.

## Branch model

| Branch | Role | Content |
| --- | --- | --- |
| `main` | Upstream mirror | Tracks `koala73/worldmonitor` `main` exactly. No fork-only commits. |
| `dev` | Fork build branch | Upstream `main` + all fork-only changes (self-host origin wiring, fork CI, audits). Fork image releases are cut from here. |
| feature branches | Per-change work | Branch off `dev`; PRs target `dev`. |

Rules:

- Fork-only changes (self-host config, fork CI, fork audits) land on `dev`, never `main`.
- Changes that upstream would accept are proposed upstream first; until merged, they may be carried on `dev`.
- `main` is synced by force-pushing the upstream `main` tip; it is never committed to directly.

## Why not a single branch

The fork publishes its own self-hosted Docker images (`ghcr.io/dolfly/worldmonitor-selfhosted`, `-ais-relay`, `-redis-rest`, `-seeders`) with fork-specific build arguments (empty `VITE_SITE_ORIGIN`) and fork-specific docs. Those must be rebuilt from a branch whose tree matches what a fresh fork clone checks out. Upstream `main`, meanwhile, must stay byte-for-byte identical to `koala73/main` so the fork can pull upstream changes with a plain fetch-and-reset and compute a clean merge-base for every fork release.

## CI triggers

- `docker-publish-self-hosted.yml` builds the fork's four self-hosted images from `dev` (push, schedule, dispatch) and publishes `sha-<commit>` on every build as a per-commit marker. The only deployable tag is `v<upstream-version>-fix.<N>`, cut by pushing a `v*-fix.*` tag (N increments per fork release).
- `docker-publish.yml` (the frontend-only `ghcr.io/<owner>/worldmonitor` image pointed at the hosted API) is upstream's deliverable; the fork stops building it. Its `docker` job is gated to `github.repository == 'koala73/worldmonitor'`.

## Image tag scheme (fork)

The fork has exactly one deployable tag form, `v<upstream package.json version>-fix.<N>` (N increments per fork release, first release `v2.11.11-fix.1`). A fork release is cut by tagging the `dev` commit and pushing the tag:

```bash
git tag v2.11.11-fix.1
git push origin v2.11.11-fix.1
```

The `v*-fix.*` tag push triggers `docker-publish-self-hosted.yml`, which validates the tag against `package.json` and publishes the images under the tag's own name. `sha-<commit>` is also published on every build as a per-commit marker (build evidence), never as a deployable tag. `latest`, `dev`, and the old `v<version>-<short-sha>` alias are no longer deployable tags.

The fork's `docker-compose.yml` keeps the upstream image namespace (`ghcr.io/koala73/*`) and the `WM_IMAGE_TAG:-main` default so the repo stays a faithful upstream mirror for self-hosters. Fork deployments override the image namespace to `ghcr.io/dolfly/*` and pin `WM_IMAGE_TAG` to the `-fix.<N>` tag (the CT131 deployment does this in the private `dolfly/netconfig` repo).

## Version identification (three elements)

A fork deployment version is fully identified by three elements, never by the `v` segment alone (the `v` segment is upstream's `package.json` version, not an upstream release baseline):

1. **Image tag** — `v<upstream-version>-fix.<N>`.
2. **Fork merge commit** — the `dev` commit (or PR merge commit on `dev`) the image was built from.
3. **Upstream baseline commit** — `git merge-base koala73/main dolfly/dev` (the upstream `main` commit `dev` was based on).

Example: `v2.11.11-fix.1` = fork `dev` at the tagged commit = upstream `main@<merge-base>` + fork changes — not upstream `2.11.11` release.

## Migration record (DO-679)

Initial split of the fork's single `main` into `main` (mirror) + `dev` (fork):

| Fact | Value |
| --- | --- |
| Old fork `main` (pre-split) | `4ca03772704f13652dd9af03722bfd01cab95982` |
| Backup branch (rollback point) | `backup/fork-main-4ca0377-pre-dev` |
| Upstream `main` synced to | `2e3758b0cd1381a1fcc1bd2767681354c2b02d0c` |
| Pre-split merge-base | `1833f3de2eb50b59edfdcd44bafab7eb53c89e04` |
| `dev` created | upstream `main` + merge of the fork's `main` changes (one conflict: `scripts/build-crawlable-corpus.mjs` script-tag block) |

### Rollback

To undo the split and restore the pre-DO-679 state:

```bash
git fetch origin
git push --force origin backup/fork-main-4ca0377-pre-dev:main
# then re-point any deployment WM_IMAGE_TAG at the images built from 4ca03772
```

The old `main` commit and its backup branch are preserved so a rollback is a single force-push, not a re-derivation.

## Sync procedure (recurring)

```bash
git remote add upstream https://github.com/koala73/worldmonitor.git   # once
git fetch upstream main
git push --force-with-lease origin upstream/main:refs/heads/main      # main mirrors upstream
# merge upstream main into dev to carry fork changes forward:
git checkout dev
git merge --no-ff upstream/main
# resolve conflicts, run the test suite, push dev
```

Only `main` is ever force-pushed, and only to the upstream tip.
