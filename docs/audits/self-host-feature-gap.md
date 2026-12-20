# 自建部署（docker 模式）缺失功能清单 + 补齐 Roadmap

> 范围：`LOCAL_API_MODE=docker`（stock 自建镜像，无 Clerk / Convex 后端）下的界面功能。
> 本文是**调研 + 规划**产物，不含实现代码；实现按 Roadmap 确认后另拆子卡（DO-677 → DO-678 第一阶段）。

## 0. 结论先行（TL;DR）

1. **三类失效主因已定位**：自建镜像缺 Clerk（登录/账号）、缺 Convex（权益/配额）、缺 hosted 数据/计费流水线（付费能力），叠加两处**门控逻辑未识别自建 desktop-key 路径的 bug**（面板 tab 上限、数据导出）。
2. **推荐策略 = A（隐藏/禁用）+ B（本地实现）为主，C（云打通/desktop-key relay）保留为个人 Pro 订阅的通道**。不建议重造 Clerk/Convex。
   - **P0**：隐藏/重指向所有走不通的 CTA（Sign In / Upgrade / checkout）；修复 tab 上限与导出门控对自建 desktop-key 的识别；为私有内网部署提供**本地「全开」操作员解锁**（单配置项，无需逐人 desktop key）。
   - **P1**：本地数据导出、本地告警规则 + AI 摘要（复用既有 seed-digest 基建）、可配置 tab 上限。
   - **P2**：本地账号层（可选）、full parity 的本地权益模拟。
3. **对 dolfly 当前 CT131 内网单租户场景**：最短路径是 P0 的「本地全开 + 隐藏死 CTA + 修 tab 上限」，即可把界面中所有失效/误导入口收敛掉；desktop-key relay 继续供有订阅的用户使用，不影响。

---

## 1. 判定口径与方法

- **自建口径**：`LOCAL_API_MODE=docker`，镜像由 fork CI 以空 `VITE_SITE_ORIGIN` 构建（`Dockerfile` 无 `VITE_CLERK_PUBLISHABLE_KEY` 构建参数，`.dockerignore` 排除 `.env*`）。匿名 `wms_` 会话由 `WM_SESSION_SECRET` 签发。
- **定价页基准**：官方机器可读定价页 `https://www.worldmonitor.app/pricing.md`（本文核对时已抓取）↔ 仓内 `docs/pricing.mdx` ↔ `convex/config/productCatalog.ts`（单一事实源，drift-guard 测试锁三者一致）。
- **判定记号**：✅ 可用 / ⚠️ 部分可用（受限或 CTA 误导）/ ❌ 缺失或不可用。
- **根因归属**：`代码`（前端/网关门控逻辑）vs `实现/部署`（构建参数、配置、hosted 依赖）。

关键代码位置（用于复核）：

| 对象 | 位置 |
| --- | --- |
| premium 路径全集 | `src/shared/premium-paths.ts`（~70 条 RPC） |
| 自建 relay 镜像 | `shared/selfhost-relay-paths.js`（= premium 全集 − API-only 集） |
| API-only 集 | `server/_shared/api-only-paths.ts` |
| 权益前端 | `src/services/entitlements.ts`（Convex 订阅，无 `VITE_CONVEX_URL` 即跳过） |
| 权益目录 | `convex/config/productCatalog.ts`（FREE/PRO/PRO_BUSINESS/API_*/ENTERPRISE） |
| 门控主入口 | `src/services/panel-gating.ts`（`hasPremiumAccess` / `PanelGateReason`） |
| tab 上限 / 导出门控 | `src/services/gates/export-resolver.ts`（`FREE_TAB_CAP=3`、`resolveTabCap`、`resolveExportGate`） |
| 回放门控 | `src/services/gates/playback-resolver.ts` |
| widget 门控 | `src/services/gates/widget-builder-resolver.ts` |
| 自建 desktop-key 解锁 | `src/services/self-host-key.ts`（`isSelfHostKeyUnlocked`）、`src/services/widget-store.ts`（`isProUser`） |
| 网关鉴权 | `server/gateway.ts`（`dockerSelfHostSessionAuthorized`、`isCallerPremium`）、`server/_shared/premium-check.ts` |
| 构建/部署 | `Dockerfile`、`docker-compose.yml`、`SELF_HOSTING.md`、`docs/self-hosting.mdx` |

---

## 2. A. 缺失功能清单

### 2.1 跨切面（登录 / 账号 / 权益 / 计费）——所有付费面失效的根

| # | 表面 | 现状行为 | 根因 | 归属层 |
| --- | --- | --- | --- | --- |
| X1 | 登录 / Sign In | 点击「Sign In to Unlock」→ 弹出认证弹窗 → 空白/无反应，控制台 `[clerk] VITE_CLERK_PUBLISHABLE_KEY not set, auth disabled` | 镜像 build 期不带 Clerk key，运行时 `.env` 补不了；`Dockerfile` 无该构建参数 | 实现/部署（构建参数） |
| X2 | 账号 / 权益（entitlement） | 无账号态，`getEntitlementState()` 恒 null；`maxDashboards`/`exportFormats`/`mcpAccess` 等权益字段无来源 | 权益走 Convex 订阅（`entitlements.ts`），docker 模式无 `VITE_CONVEX_URL`/Convex 部署 | 实现/部署（云依赖） |
| X3 | 计费 / checkout / 升级 | 「Upgrade to Pro」CTA 走 `/pro` 升级流程 → 无 Clerk 会话 → 无路可走 | 依赖 Clerk 会话 + Dodo checkout + Convex webhook | 实现/部署（云依赖） |
| X4 | 原生管理路由 `/api/local-*` | 403 | 网关在 docker 模式显式拒绝（operator 改 compose 配置） | 代码（既定约束） |

### 2.2 Free 层（自建基线）

| # | 定价页功能 | 现状 | 根因 | 归属层 |
| --- | --- | --- | --- | --- |
| F1 | 全部地图图层（除 Resilience） | ✅ | 无 key 即可；需 seeders 供数 | — |
| F2 | curated feeds / 新闻流 | ✅ | seeders 供数 | — |
| F3 | country briefs / hotspots / instability / chokepoints / cables / cascade | ✅ | 免费 RPC，匿名会话可达 | — |
| F4 | breaking alert 流水线（feed 本身） | ✅ feed 可见；⚠️ 告警「送达」不可用 | 送达需账号告警规则（Convex），见 X2/A1 | 代码+云依赖 |
| F5 | watchlists | ✅（device-local） | 行情/Telegram watchlist 存 `localStorage` | — |
| F6 | 3 个 dashboard tab | ⚠️ 上限确实施加（`FREE_TAB_CAP=3`），但「升级解锁」CTA 死链 | tab 上限门控只认 `WORLDMONITOR_API_KEY`/权益快照，不认自建 desktop-key（见 B-1 bug） | 代码 |
| F7 | Free MCP：OAuth 5 缓存调用/天 | ❌ OAuth 为 hosted-only | 自建 MCP 改用操作员 key（`WORLDMONITOR_VALID_KEYS`），无 per-user 免费配额 | 云依赖 |
| F8 | 「自建免费，用自己的 AI key」 | ✅ | 本仓即该能力；LLM 走 `OPENROUTER_API_KEY`/`LLM_API_URL` | — |

### 2.3 Pro 层

> 「✅（relay）」= 用户录入自己 desktop key 后经 relay 转发到云可用；无 key 时该面板显示死链 CTA。

| # | 定价页功能 | 现状 | 根因 | 归属层 |
| --- | --- | --- | --- | --- |
| P1 | WM Analyst chat（`/api/chat-analyst`） | ✅（relay） / 无 key ❌ | premium 路径，relay 集内 | 代码+云 |
| P2 | Scenario Engine（`run-scenario` 等） | ✅（relay） | 同上 | 代码+云 |
| P3 | Route Explorer（`get-route-explorer-lane` 等） | ✅（relay） | 同上 | 代码+云 |
| P4 | cost-shock / supply-chain 压力测试 | ✅（relay） | 同上 | 代码+云 |
| P5 | intel memory（历史搜索/时间线/相似事件） | ✅（relay） | relay 转发读云 Convex 历史 | 代码+云 |
| P6 | Pro Intelligence Suite（physical metals / minerals / defense industrial base / demographics / food stocks / resilience indicators / commodity vulnerability / 五因子 scorecard） | ✅（relay） | 各数据集在 premium 路径集内 | 代码+云 |
| P7 | 个人 AI digest（daily/twice-daily/weekly，多渠道） | ❌ | 依赖账号告警规则 + Convex 配额 + 送达渠道；`seed-digest-notifications.mjs` 不在 compose 栈内 | 代码+云依赖 |
| P8 | 自定义 widget builder | ✅（relay） / 无 key ❌ | `widget-builder` 门控走 `hasPremiumAccess`（含自建 key） | 代码 |
| P9 | Resilience 图层 | ✅（relay） | `get-resilience-*` 在 relay 集内 | 代码+云 |
| P10 | uncapped panels / sources / followed countries | ⚠️ premium 面板经 relay 解锁；但 followed countries 仍 ❌ | followed countries 存账号（`followed-countries.ts`/Convex）；面板解锁靠 `isProUser` | 代码+云 |
| P11 | 10 个自定义 dashboard | ❌ 仍被卡在 3 | tab 上限门控不认自建 desktop-key（B-1 bug） | 代码 |
| P12 | 500 dashboard-AI 请求/天 | ⚠️ 无 Convex 配额口径；AI 花费由 operator 的 LLM key 承担 | docker 无权益 → 无 `dashboardAiCallsPerDay`；hosted 侧 `DIRECT_LLM_UNVERIFIED_DAILY_QUOTA_LIMIT=50/天` 按 userId 计数、覆盖 7 条 LLM 路由（`classify-event`/`deduct-situation`/`get-country-intel-brief`/`analyze-stock`/`summarize-article` + `chat-analyst`/`widget-agent`），但该配额由 hosted 网关 `server/gateway.ts` 执行、docker sidecar 不执行 | 云依赖 |
| P13 | MCP 50 次/天（OAuth） | ❌ | OAuth hosted-only；自建 MCP = 操作员 key，无 per-user 配额 | 云依赖 |
| P14 | 2 个 desktop key | ✅（key 签发在 worldmonitor.app；自建仅录入校验 + relay） | `self-host-key.ts` | 云+代码 |
| P15 | alert rules engine | ❌ | 告警规则/送达账号化（Convex） | 代码+云 |

### 2.4 Pro Business 层

| # | 定价页功能 | 现状 | 根因 | 归属层 |
| --- | --- | --- | --- | --- |
| B-1 | 数据导出 CSV/JSON/PDF | ❌ 即使录入 Pro Business 的 desktop key 也导不了 | 导出门控只认 `WORLDMONITOR_API_KEY`（desktop 运行时 key），不认自建 desktop-key relay；docker 下 `signedIn=false` → `anonymous` 锁定（bug，见 §3） | 代码 |
| B-2 | 25 个自定义 dashboard | ❌ 同 P11，卡在 3 | 同 B-1 的 tab 上限 bug | 代码 |
| B-3 | Travel Risk Assessment drafts（面板 + MCP） | ❌ | `travelRiskAssessment` 权益 + MCP 工具账号化，docker 无权益源 | 代码+云 |
| B-4 | 2,500 dashboard-AI / 天 | ⚠️ 无配额口径 | 同 P12 | 云依赖 |
| B-5 | 250 MCP 次/天 | ❌ | 同 P13 | 云依赖 |
| B-6 | priority support | n/a（hosted 客服，非面板功能） | — | — |
| B-7 | 3 个 desktop key | ✅ | 同 P14 | 云+代码 |

### 2.5 API Starter / API Business / Enterprise（程序化面，简表）

| # | 功能 | 现状 | 根因 | 归属层 |
| --- | --- | --- | --- | --- |
| A1 | REST API + SDKs | ⚠️ 自建以自己的 `WORLDMONITOR_VALID_KEYS` 提供 API 面，但无 per-plan 配额（60/300 rpm、1000/10000 pday） | 配额来自 Convex 权益；docker 仅静态 key allowlist | 云依赖 |
| A2 | event webhooks / scheduled alerts | ❌ | Convex 订阅/送达 | 云依赖 |
| A3 | shared team dashboards | ❌ | Convex 团队模型 | 云依赖 |
| A4 | team workspaces（Enterprise） | ❌ | Convex 团队/账号模型，docker 无 | 云依赖 |
| A5 | bulk export / custom webhook & feed limits | ⚠️ bulk export 同 B-1 导出门控；webhook/feed 限额同 A1 无 per-plan 口径 | 权益/配额账号化 | 代码+云 |
| A6 | SSO / SAML / SCIM / MFA / RBAC / SLA / SIEM & data connectors | ❌ | Enterprise 合同能力，hosted-only，非开源面 | 云依赖 |
| A7 | white-label / 品牌 | ⚠️ 开源面可 fork 自改，但商标/品牌受 Trademark Policy 约束 | AGPL 源码 + 商标政策 | 代码 |
| A8 | on-premise / air-gapped / Android TV app | ⚠️ on-prem/air-gapped 本质即自建（本仓）；Android TV app 为独立 hosted 产物 | 部署形态 vs hosted 产物 | 实现/部署 |

### 2.6 Orbital Watch（跨 tier 特性，6 个 plan 均列出）

| # | 定价页功能 | 现状 | 根因 | 归属层 |
| --- | --- | --- | --- | --- |
| O1 | Free：浏览器本地卫星过顶查询 + 最新影像/日期（查询点不上传云端） | ✅ | 客户端本地计算，无 key/relay | — |
| O2 | Pro / Pro Business：过顶/影像告警 + MCP 卫星过顶/站点影像 | ✅（relay）/ 无 key ❌ | `/api/orbital/v1/get-point-passes`、`get-country-imagery-evidence` 在 `premium-paths.ts:44-45` 与 relay 集 28-29 | 代码+云 |
| O3 | API Starter / Business / Enterprise：REST 过顶/影像 | ⚠️ 走操作员 key（`WORLDMONITOR_VALID_KEYS`），无 per-plan 配额 | 同 A1 | 云依赖 |

---

## 3. 两处关键 bug（门控未识别自建 desktop-key）

复现路径：自建部署 → 用户录入有效 Pro/Pro Business desktop key → `hasPremiumAccess()` 返回 `self_host_key`（premium 面板解锁）→ 但以下两处仍按「匿名访客」处理：

1. **面板 tab 上限（`resolveTabCap`）**：判定链只看 `desktopKeyPresent`（=`WORLDMONITOR_API_KEY`，desktop 运行时才有的 secret）、`authPending`、`signedIn`、权益快照——**不读 `isSelfHostKeyUnlocked()`**。docker 下 `desktopKeyPresent=false`、`signedIn=false` → 命中 `FREE_TAB_CAP=3` 且 `anonymous` 死链 CTA。即付费订阅者仍被卡在 3 个 tab。
2. **数据导出门控（`resolveExportLock`）**：同链条，`desktopKeyPresent` 只指 `WORLDMONITOR_API_KEY`；自建 desktop-key relay 不被视为解锁 → `dataExport` 永不满足 → Pro Business 订阅者无法导出 CSV/JSON/PDF。

> 对照：`playback`（回放）与 `widget-builder` 两个门控走的是 `hasPremiumAccess()`（含 `isSelfHostKeyUnlocked()`），所以这两类在自建下能随 desktop-key 正确解锁——只有 `export/tab-cap` 这对「读 `WORLDMONITOR_API_KEY`」的门控漏了自建路径。

---

## 4. B. 补齐 Roadmap

三种策略定义：

- **H（隐藏/禁用）**：在 docker 模式把走不通的表面隐藏或替换成可用引导，避免「死 CTA」。
- **L（本地实现）**：用本仓既有 Redis/localStorage/seed 基建在本地落地等价能力，不依赖 Clerk/Convex。
- **C（云打通）**：保留/扩展 desktop-key relay 或个人订阅通道，能力由云侧兑现。

优先级：P0 = 今天界面就误导/阻断（必做）；P1 = 补齐有明显价值的缺口；P2 = full parity / 长期项。

### 4.1 推荐路线（结论）

```
P0:  [H] 死 CTA 收敛  ─┬─ [L] 操作员本地全开（内网单租户）  ── [代码] 修 tab 上限门控
                       └─ [C] desktop-key relay 继续服务有订阅的用户（保留）
P1:  [L] 本地数据导出 · [L] 本地告警规则+AI digest · [L] 可配置 tab 上限
P2:  [L] 本地账号层（可选） · full-parity 权益模拟（可选）
```

### 4.2 逐项 Roadmap

| 项 | 对应缺口 | 策略 | 代码层面 | 实现/部署层面 | 优先级 | 复杂度 | 前置依赖 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| R1 | X1/X3 死 CTA（Sign In / Upgrade） | H | 前端无「自建」统一谓词，需新增 `isSelfHosted()`（复用 `self-host-key` 的 404 探测或 `VITE_SITE_ORIGIN` 构建标记）驱动：隐藏 Sign In 入口、「Sign In to Unlock」改引导「在 Settings 录入 desktop key」、Upgrade CTA 改为自建说明页/隐藏 | 无需；构建标记 `VITE_SITE_ORIGIN=""` 已由 fork CI 固定 | P0 | 中 | 无（代码自治） |
| R2 | F6/P11/B-2 tab 上限 | 代码修复 | `resolveTabCap` 增补「`isSelfHostKeyUnlocked()` → 按该 key 的 plan 解上限」分支（或引入 operator 全开位）；同步 `export-resolver` 输入加自建 key 信号 | 无需 | P0 | 低 | R1（谓词） |
| R3 | B-1 数据导出 | 代码修复 | `resolveExportLock` 增补自建 desktop-key 分支：relay 校验通过且为 Pro Business → `dataExport` 放行；Pro（非 Business）仍锁 | 无需 | P0 | 低 | R1 |
| R4 | 内网单租户「本地全开」 | L | 新增运行时/构建开关（如 `SELFHOST_UNLOCK_ALL`），使 `hasPremiumAccess()`/tab 上限/导出在 docker 下直接放行全部本地能力（不含 `/api/v2/`、MCP、OAuth 的 API-only 面） | 在 `docker-compose.yml`/`.env` 增加该开关；文档说明 LLM 花费由 operator 承担、AGPL §13 义务 | P0 | 低 | 无 |
| R5 | P7/P15 告警规则 + AI digest | L | 复用 `scripts/seed-digest-notifications.mjs` + `Dockerfile.digest-notifications`；把告警规则/送达从 Convex 迁到 Redis + 本地 webhook/邮件（`alert-capabilities` 阶梯本地化） | compose 增 `digest-notifications` 服务（可选 profile）；`SEED_INTERVAL_SECONDS` 调度 | P1 | 高 | R1 |
| R6 | F4/P10 followed countries / beats | L | 把 followed-countries/beats 从账号切到 device-local（`localStorage`）或 operator 级 Redis 配置 | 无需 | P1 | 中 | R1 |
| R7 | P12 dashboard-AI 配额 | L（或跳过） | 本地增加 per-IP / per-key 的 LLM 用量上限（复用 `rate-limit.ts` docker 分支），替代 Convex 权益配额 | 配置化上限 | P1 | 中 | R1 |
| R8 | P13/B-5 MCP 配额 | L | 自建 MCP 已用操作员 key；如需 per-key 配额，在 `api/mcp/quota.ts` 增 operator-key 计量 | 配置化上限 | P2 | 中 | 无 |
| R9 | A1 API 配额 | L | 网关 docker 分支为 `WORLDMONITOR_VALID_KEYS` 提供可配置 rpm/day 限额（现无 per-plan 口径） | 配置化限额 | P2 | 中 | 无 |
| R10 | A2/A3 团队/账号 | L（重）或 C | 完整本地账号层（注册/登录/权益）为独立大项；短期不建议 | 若做，需自研或引入本地 IdP | P2 | 很高 | 需 dolfly 拍板 |
| R11 | P6 Pro Intelligence 套件无 key 时的本地等价 | C（保留 relay） | 保持现状；无订阅用户不可得（这是 hosted 变现面，不本地重造） | 无需 | — | — | — |

### 4.3 优先级与建议落地顺序

1. **P0 一批（一次 PR 可收敛大半）**：R1（死 CTA 隐藏/重指向）+ R2（修 tab 上限）+ R3（修导出）+ R4（本地全开开关）。四者同源（都缺「自建模式」统一谓词 + 门控路径补全），建议一个子卡完成，交付后界面不再有误导入口，CT131 内网即可「全开 + 干净」。
2. **P1**：R6（followed countries 本地化）→ R5（本地告警/digest）→ R7（AI 配额）。
3. **P2**：R8/R9（配额）→ R10（本地账号，需 dolfly 决策后再拆）。

---

## 5. 剩余风险 / 未决项

- **R4 与 AGPL §13**：自建「全开」仅影响本地能力，不改变对外提供访问时的源码义务（项目口径已明确）。
- **desktop-key relay 的云依赖**：P1/P6 等 Pro 面板在无订阅 key 时不可用，属 hosted 变现边界；是否要在自建本地「重造」这些 premium 数据集（需付费上游 key + 本地计算）需 dolfly 就 R11 拍板——本文默认**不本地重造**。
- **本地账号层（R10）**是唯一需要「是否要做」决策的项，其余均可在 fork 内推进。
