# TO 独立验证报告：自建缺失功能清单 + 补齐 Roadmap（DO-678）

> 验证对象：PR #9 `docs/audits/self-host-feature-gap.md`（分支 `do-678-selfhost-feature-gap-audit`）。
> 验证人：TO（测试验证环节）。验证方式：代码级复核 + 线上实测（CT131 `192.168.144.131:43000`）+ 官方定价页逐项对照。
> 结论：**不通过（轻微差距）** — 清单漏判 Orbital Watch（验收标准明确要求「覆盖 pricing 页全部功能点」），退回 rd_dev 补齐后可合并。

## 1. 验证方法与取证

| 方法 | 取证 |
| --- | --- |
| 官方基准 | 实抓 `https://www.worldmonitor.app/pricing.md`（200，260 行，含 6 个 plan 的机器可读 JSON），逐项与清单比对 |
| 代码级复核 | 在 fork main（`7f3da8a`）上逐条核对清单引用的代码位置与根因 |
| 线上实测 | CT131 自建实例 `http://192.168.144.131:43000`：`GET /api/product-catalog` → 200，tiers 含 Pro Business（`planKey: pro_business_monthly`），响应头 `x-product-catalog-source: fallback`；`GET /api/sidecar-health` → 200 |
| 文档质量 | 复跑 `npx markdownlint-cli2 docs/audits/self-host-feature-gap.md` → 0 issue（与 GO 自述一致） |

## 2. 核实通过的要点（代码级证据）

| 清单主张 | 复核结果 | 证据 |
| --- | --- | --- |
| 登录失效：build 期无 Clerk key，运行时补不了 | 属实 | `src/services/clerk.ts:362` 打印 `[clerk] VITE_CLERK_PUBLISHABLE_KEY not set, auth disabled`；`Dockerfile` 无该构建参数；`.dockerignore` 排除 `.env*` |
| 权益无来源：无 `VITE_CONVEX_URL` 即跳过 | 属实 | `src/services/entitlements.ts:198` |
| `/api/local-*` 403 | 属实 | `docker/nginx.conf` `location ^~ /api/local- { return 403; }` |
| **Bug 1：tab 上限不认自建 desktop-key** | 属实（代码 + 线上行为链完整） | `src/services/gates/export.ts:62` `desktopKeyPresent: getSecretState('WORLDMONITOR_API_KEY').present`；`resolveTabCap`（export-resolver.ts:222）判定链不查 `isSelfHostKeyUnlocked()`；线上 catalog 含 pro_business → `gateActive=true` → 匿名 `signedIn=false` 命中 `FREE_TAB_CAP=3` 且升级 CTA 死链 |
| **Bug 2：导出门控不认自建 desktop-key** | 属实（同链条） | `resolveExportLock`（export-resolver.ts:114）同样只认 `WORLDMONITOR_API_KEY`；`gateActive=true` 时匿名锁定 |
| 对照组：playback / widget-builder 门控已正确解锁 | 属实 | `panel-gating.ts:88` `hasPremiumAccess` 含 `isSelfHostKeyUnlocked()` 分支；`playback-resolver.ts` / `widget-builder-resolver.ts` 均委托 `hasPremiumAccess` |
| tab 配额 3/10/25 | 属实 | `convex/config/productCatalog.ts`：FREE=3、PRO=10、PRO_BUSINESS=25（另有 API_BUSINESS=100、ENTERPRISE=-1） |
| premium 路径 ~70 条 / relay = 全集 − API-only | 属实 | `src/shared/premium-paths.ts` 恰 70 条 `/api/`；`shared/selfhost-relay-paths.js` 注释与 parity 测试锁该关系 |
| R5/R8 引用基建存在 | 属实 | `scripts/seed-digest-notifications.mjs`、`Dockerfile.digest-notifications`、`api/mcp/quota.ts` 均在仓 |
| Roadmap 结构（代码层 + 部署层 + 优先级 + 复杂度 + 前置依赖） | 达标 | R1–R10 逐项齐；结论先行、推荐策略明确 |

## 3. 差距（对照验收标准）

### G1（一般，阻断验收标准 1）：Orbital Watch 漏判

官方定价页 6 个 plan（Free/Pro/Pro Business/API Starter/API Business/Enterprise）的 features 均列 **Orbital Watch**（Free：浏览器本地查卫星过顶与 watched-site 影像；Pro 起：imaging-window 告警 + MCP 取数）。仓内对应代码路径明确：`/api/orbital/v1/get-point-passes`、`/api/orbital/v1/get-country-imagery-evidence` 同时在 `src/shared/premium-paths.ts`（44–45 行）与 `shared/selfhost-relay-paths.js`（28–29 行）——完全可判定却未出现在清单任何一行。dolfly 在 DO-677 明确「清单要全面」，此项必须补判。

### G2（建议）：Enterprise 分项一笔带过

A4 行未列名定价页明示的 Enterprise 能力：Android TV app、SIEM/data connectors、bulk export、team workspaces、audit trail。同类合并判定可接受，但应列名（可同标 ⚠️/n/a，一句根因）。

### G3（建议）：P12 根因描述与代码不符

清单称「仅 `get-country-intel-brief` 会话路由有 50/天/IP 上限」。实际（`server/_shared/direct-llm-quota.ts`）：

- 50/天是 `DIRECT_LLM_UNVERIFIED_DAILY_QUOTA_LIMIT`（未验证付费态兜底），覆盖 **7 条** LLM 路由（5 条 gateway-metered + `chat-analyst`/`widget-agent` 两条 self-metered），非「仅」一条；
- 计数键 `llm:direct-usage:<userId>:<date>`，按 **userId** 而非 IP；
- 该配额由 hosted gateway/edge 执行，docker sidecar（`local-api-server.mjs`）不执行此配额。

不影响 P12 的 ⚠️ 判定与 R7 设计，仅根因列需修正。

## 4. 验收标准逐项结论

| 验收标准 | 结论 |
| --- | --- |
| 清单覆盖 pricing 页全部功能点，逐项判定，结论可判定 | **不达标** — G1（Orbital Watch 漏判）；G2 列名后可视为达标 |
| Roadmap 每项含代码层面 + 实现/部署层面动作、优先级、复杂度、前置依赖 | 达标 |
| 结论先行，给出推荐策略 | 达标 |

## 5. 处置

退回 `rd_dev`：补 G1（Orbital Watch 判定行）+ G2（Enterprise 列名）+ G3（P12 根因修正），约 10 行文档改动；改后无需再审，可直接按仓库惯例合并 PR #9（merge commit、不 squash），并触发构建。
