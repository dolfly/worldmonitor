# DO-679 测试报告：fork 分支同步策略（main 跟踪上游 + dev 自有建设）

**结论：通过。** 验收标准四条全部满足（其中「fork main 与上游一致」为对齐时刻满足、当前存在 1 个上游新提交的跟踪滞后，已在文中说明残留原因）。测试侧独立验证脚本随本报告一同入仓（`tests/do-679-branch-strategy-verification.test.mjs`，本地 8/8 通过）。

- 验证人：TO（独立复核，未参与开发）
- 验证时间：2026-12-20 UTC
- 验证对象：PR #11（`do-679-branch-strategy` → `dev`），fork 仓库 dolfly/worldmonitor
- 验证环境：workdir 独立 checkout，同时配 `origin`（dolfly/worldmonitor）与 `upstream`（koala73/worldmonitor）双远程，`git fetch --all --prune` 后实测

## 验收标准逐条核对

| # | 验收标准 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | fork `main` 与上游 `koala73/main` 一致（或说明残留差异原因） | **通过（有说明）** | `origin/main` = `2e3758b0c`，为 `upstream/main` 的祖先（`merge-base --is-ancestor` = YES）。对齐时刻一致；当前上游领先 1 个提交（`fdd57161a`，2026-12-20T16:12:52Z，同步后数小时内上游新合入）。跟踪策略下该滞后属正常窗口，策略文档已给出例行同步流程。 |
| 2 | `dev` 分支存在，含 fork 全部自有改动，与上游 main 有清晰 merge-base | **通过** | `origin/dev` = `68100b6bf`；`merge-base(dev, upstream/main)` = `merge-base(dev, origin/main)` = `2e3758b0c`；原 main `4ca03772`（备份分支 `backup/fork-main-4ca0377-pre-dev`）整体是 dev 的祖先；`git log --right-only --cherry-pick --no-merges origin/dev...backup/...` 为空（无遗漏补丁）。 |
| 3 | CI 从 `dev` 出镜像；tag 口径沿用 `v<版本>-<短sha>` | **通过** | `docker-publish-self-hosted.yml`：`push.branches=[dev]`，concurrency 组、FORK_TAG/latest 标签规则均切到 `refs/heads/dev`；`FORK_TAG=v${VERSION}-${SHORT_SHA}`（VERSION 取自上游 package.json，当前 2.11.11）；`docker-publish.yml`（frontend-only 镜像）job 增加 `github.repository == 'koala73/worldmonitor'` 门控，fork 停发；全仓 grep 确认仅这两个 workflow 推送 ghcr 镜像。 |
| 4 | 口径文档已更新；部署版本三要素口径不受影响或已同步调整 | **通过** | 新增 `docs/architecture/fork-branch-strategy.md`（分支模型、CI 触发、tag 口径、三要素、迁移记录含 SHA、回滚步骤、例行同步流程）；`AGENTS.md`、`SELF_HOSTING.md` 头部口径均已改为「main 跟踪上游 + dev 自有建设/fix 发布」。三要素（镜像 tag / fork merge commit / 上游基线 commit）口径保留并写入文档。 |

## 测试设计（交叉验证视角）

刻意不复用开发自述，独立取证：

1. **git 取证（不采信交付说明）**：双远程 fetch 后重新计算全部 SHA、merge-base、祖先关系、cherry-pick 补丁等价；原 main 27 个 fork 提交（PR #1/#3–#10）逐一在 dev 历史中确认。
2. **合并冲突抽查**：dev 顶点合并提交 `68100b6bf`（parents = `2e3758b0c` + `4ca037727`）的唯一冲突文件 `scripts/build-crawlable-corpus.mjs`，确认解决结果同时保留 fork 的 `FIRST_TOUCH_SCRIPT_TAG` 与上游重构的 `umamiTag` 变量——语义合并正确。
3. **触发链仿真**：核对 `push.paths` 含 workflow 文件本身 → PR #11 合入 dev 必然触发出镜像构建（合并即有产物）；静态核对 tag 规则只在 fork + dev 上生效。
4. **单测独立复跑**：`node --test tests/docker-publish-self-hosted-workflow.test.mjs tests/docker-publish-on-release-workflow.test.mjs tests/docker-selfhost-site-origin-wiring.test.mjs` → **13/13 通过**；`node --experimental-strip-types --test tests/ci-workflow-coverage.test.mts` → **136/136 通过**（需先 `npm install`，仓内 package.json 与 package-lock 存在上游遗留漂移，`npm ci` 不可用，与本次改动无关）。
5. **PR 状态**：PR #11 `mergeable=MERGEABLE`、`mergeStateStatus=CLEAN`，全部 checks pass（其余 skipping）。
6. **测试侧新增验证脚本**：`tests/do-679-branch-strategy-verification.test.mjs`（本 PR 带入），覆盖上述不变量（workflow 触发/门控/tag 公式、文档口径、git 状态三类共 8 条），本地 **8/8 通过**；git 状态类在无 upstream 远程的环境（如 CI）自动跳过，静态类全环境可跑。

## 发现的问题

- **阻断**：无。
- **一般**：无。
- **建议**（不影响通过，后续可顺手修）：
  1. `docker-publish-self-hosted.yml` 第 25 行注释引用 `docs/architecture/branch-strategy.md`，实际文件名为 `fork-branch-strategy.md`（注释内链接，非功能问题）。
  2. 同文件失败上报 issue 正文仍硬编码 `ghcr.io/koala73/*` 镜像名（沿自上游），fork 场景下文案应为 `ghcr.io/dolfly/*`。
  3. Multica 项目上下文中的旧口径「fork main 跟随上游」需在项目设置里同步更新（开发已在交付说明中声明无项目设置权限，非代码问题）。

## 回归风险

- **低**。运行时代码零改动（仅 CI workflow + 文档 + 测试）；应用单测 136/136 全绿。
- main 被 force-push 重写：回滚点 `backup/fork-main-4ca0377-pre-dev` 已推远程且内容为原 main，回滚为单次 force-push（文档已记录）。
- CT131 部署 pin 的 `WM_IMAGE_TAG` 指向旧镜像 tag，镜像仍在 ghcr，不受分支重写影响；下一次部署沿用 `v<版本>-<短sha>` 口径从 dev 构建取镜像即可。
