# 自建模式收敛设计（DO-680 · R1–R4）

> 实现范围：`src/services/self-host-key.ts`、`src/services/panel-gating.ts`、
> `src/services/gates/export-resolver.ts`（+ reader）、`src/services/widget-store.ts`、
> `src-tauri/sidecar/local-api-server.mjs`。
> 上游依据：`docs/audits/self-host-feature-gap.md` §3（两处门控 bug）与 §4.2（R1–R4）。

## 1. 目标

自建（`LOCAL_API_MODE=docker`，fork 以 `VITE_SITE_ORIGIN=""` 构建）下：

1. 死 CTA 收敛：Sign In / Upgrade 不再指向走不通的 Clerk / checkout 面。
2. 修 tab 上限与导出门控对自建 desktop-key 的识别，按 plan 解锁。
3. 提供 `SELFHOST_UNLOCK_ALL` 操作员开关，一次放行全部本地能力，API-only 面仍关闭。

## 2. 统一谓词 `isSelfHosted()`

**语义**：本 build 是否为自建 fork 镜像。

**判定**：`resolveSiteOrigin(import.meta.env.VITE_SITE_ORIGIN).mode === 'relative'`，
即 `VITE_SITE_ORIGIN=""`（root-relative entry links）。fork CI（
`.github/workflows/docker-publish-self-hosted.yml`）构建 app 镜像时固定传空串；
上游 production/dev 构建不设该值（production mode），桌面运行时显式排除。

选 build 标记而非 hostname 探测的原因：hostname 会误伤 `localhost` 开发与
Enterprise 自定义域；build 标记在 fork 镜像里是确定性的、且已由
`src/config/site-origin.ts` 定义清楚。纯函数 `isSelfHostedBuild(siteOrigin)`
暴露给单测。

## 3. desktop-key plan family 链路

原链路只传 `verdict`（active/invalid/…），前端无从区分 Pro 与 Pro Business，
导致 R3「按 plan 解锁」无法实现。补齐：

```
cloud /api/desktop-key/status → { verdict: 'active', planFamily }
sidecar parseDesktopKeyVerdict → 校验并缓存 planFamily（pro | pro_business | api | enterprise）
/api/selfhost-key GET/POST → { ..., planFamily, unlockAll }
前端 self-host-key parseVerdict → SelfHostKeyVerdict.planFamily
getSelfHostKeyPlanFamily() → 仅当 key unlocked 且 family ∈ {pro, pro_business, enterprise}
```

`api` 永不进入解锁：服务器在附加 family 前就把 api-kind key 判为
`not_desktop_key`，前端再兜底排除一次（fail closed）。

## 4. `SELFHOST_UNLOCK_ALL` 开关

- **形式**：运行时环境变量，compose `worldmonitor` 服务 `environment` 传入，
  `.env` 设 `SELFHOST_UNLOCK_ALL=1`。随 `/api/selfhost-key` 每次应答下发
  （sidecar 逐请求读 `process.env`，`up -d` 后下次加载即生效），不烘焙进镜像。
- **放行**（本地能力）：`hasPremiumAccess()`、40-panel 免费上限（`isProUser()`）、
  dashboard tab 上限、数据导出（CSV/JSON/PDF）。
- **不放行**：`/api/v2/`、MCP、OAuth（desktop-key relay 路径集不变，operator key
  面不变）；也不把任何请求转发到云。
- **语义区分**：unlockAll 是「操作员对整站放行」，不动 `isSelfHostKeyUnlocked()`
  （那仍是「本浏览器录入的 desktop key」）。二者在 `readPremiumAccessGrant`
  里是独立 arm（`self_host_key` / `self_host_unlock_all`），telemetry 可区分。

## 5. 门控 reason 模型

新增两个 gate reason（`PanelGateReason` 与 `ExportGateLockReason` 同值）：

| reason | 触发 | CTA | 动作 |
| --- | --- | --- | --- |
| `self_host_key` | 自建、无 key、签名外 | 「Open Settings」（引导录入 desktop key） | 打开 Settings → API keys |
| `self_host_upgrade` | 自建、key 是 Pro 但能力需 Pro Business | 「Upgrade to Pro Business」 | 打开 worldmonitor.app 定价页（外部） |

`resolveTabCap` / `resolveExportLock` / `resolveAvailableExportFormats` 的自建分支
直接读 `selfHostKeyPlanFamily` / `selfHostUnlockAll`，**不**经过 catalog 激活
fail-open（plan family 是云的直接结论，无需 `/api/product-catalog` 探测佐证）。

## 6. 行为矩阵

| 状态 | hasPremiumAccess | tab 上限 | 导出 | 40-panel 上限 |
| --- | --- | --- | --- | --- |
| 自建无 key | false（SELF_HOST_KEY 引导） | 3（self_host_key） | 锁（self_host_key） | 40 |
| Pro key | true | 10 | 锁（self_host_upgrade） | 解除 |
| Pro Business key | true | 25 | 放行 CSV/JSON/PDF | 解除 |
| Enterprise key | true | 无上限 | 放行 CSV/JSON/PDF | 解除 |
| `SELFHOST_UNLOCK_ALL=1` | true | 无上限 | 放行 CSV/JSON/PDF | 解除 |
| hosted（worldmonitor.app） | 不变 | 不变 | 不变 | 不变 |

## 7. 边界与风险

- **Pro key 的「导出锁」文案**：自建 desktop key 无法在云侧原地升级（升级在
  worldmonitor.app 完成），因此 `self_host_upgrade` 一律外链到公开定价页，用户
  升级后重新录入 key 即可。
- **VITE_SITE_ORIGIN 依赖**：谓词只对 fork 自建镜像为真；用上游 koala73 自建镜像
  （production origin）部署时谓词为假。本项目部署口径固定走 fork 镜像，不受影响。
- **unlockAll 与 relay 并存**：二者可同时开；relay 仍供录入个人 key 的浏览器走云
  计费，unlockAll 则让无 key 浏览器直接用本地能力。
- **次生硬编码 CTA 面（未纳入本期）**：`ResilienceWidget.renderLocked`、
  `ProPreviewSection`、`ChatAnalystPanel` 等组件有各自的字面量
  「Sign in / Upgrade to Pro」锁定文案与动作，不走 `resolveGateAction`。它们属于
  widget/营销面而非共享门控面，本期以共享门控（`Panel.showGatedCta`、导出、tab、
  widget builder）为界；后续可把 `selfHostGateCopy` 提升为公共 CTA 后逐一收敛。
