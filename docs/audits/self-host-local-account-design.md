# 自建本地账号层设计（DO-685 · R10）

> 实现范围：`src-tauri/sidecar/local-api-server.mjs`（注册/登录/会话/账号存储）、
> `src/services/local-account.ts`（前端账号服务）、`src/services/panel-gating.ts`、
> `src/services/gates/export-resolver.ts`（+ reader）、`src/App.ts`（启动接线）。
> 上游依据：`docs/audits/self-host-feature-gap.md` §4.2（R10）与 dolfly「R10 要做」决策。

## 1. 目标

Docker 自建（`LOCAL_API_MODE=docker`）没有 Clerk（登录/账号）也没有 Convex（权益），
界面里所有账号/权益面都失效。本卡给自建补一个**最小内建账号层**：

1. 注册/登录/会话，会话本地签发（`WM_SESSION_SECRET`）。
2. 本地 plan（`free`/`pro`/`pro_business`/`enterprise`）作为权益源，
   驱动 tab 上限、数据导出、premium 面板解锁。
3. 云端（hosted）与桌面（desktop）行为完全不变。

## 2. 是否引入本地 IdP —— 结论：不引入，内建最小实现

R10 边界里明确把「是否引入本地 IdP」留给 GO 评估。结论是**本期不引入**
（Ory Kratos / Authelia / Keycloak 等），理由：

- **部署不在本期范围**：外部 IdP 需要新增服务、反代/SSO 配置、会话网关改造，
  而「仅 GO；不部署」是硬边界，引入 IdP 会把本卡拖成跨 KO 的部署大改。
- **场景是内网单租户**：CT131 是单操作员内网部署，需求是「能登录 + 能按 plan 解锁」，
  不是多租户/SSO/MFA/RBAC。内建（scrypt + HMAC 会话 + Redis 账号表）已覆盖。
- **复用既有基建**：`WM_SESSION_SECRET` 已在签发匿名 `wms_` 会话，Redis 已在做
  限流；扩展它们是最短路径，不引入新依赖、不引入新进程。
- **可替换性预留**：账号/会话抽象足够薄，若未来要 SSO/多租户，可在不推翻前端
  门控的前提下把「内建认证」换成 Keycloak 等，本卡在 §7 记录了那条迁移缝。

## 3. 会话设计（`WM_SESSION_SECRET` 签发）

匿名会话 `wms_`（现有）与账号会话 `wma_`（新增）**并行、互不干扰**：

| | 匿名 `wms_` | 账号 `wma_` |
| --- | --- | --- |
| 前缀 | `wms_` | `wma_` |
| payload | `{ iat, exp, n }` | `{ iat, exp, n, sub, email, plan }` |
| 签发/校验 | `api/_session.js`（Web Crypto，Edge） | sidecar（`node:crypto` HMAC） |
| 用途 | 免费/匿名 RPC 凭证 | 前端权益门控（不含 API 鉴权面） |
| Cookie | `wm-session` | `wm-account`（HttpOnly, SameSite=Lax） |

- 二者都用 `WM_SESSION_SECRET` 做 HMAC-SHA256，签名校验均为常数时间比较 +
  规范 base64url 复编码（防尾比特翻转），任一失败即 fail-closed。
- `wma_` 只驱动**前端门控**（面板/tab/导出），**不**作为 API 凭证：`api/_api-key.js`
  只读 `wm-session`，不读 `wm-account`，因此账号会话不会被误当成免费匿名凭证。
- Cookie 不进云：`proxyToCloud` 只转发白名单里的 `wm-session`/`__Host-*` 三个
  cookie，`wm-account` 在 relay 与云 fallback 两条路上都被丢弃（§6 安全）。

## 4. 账号与 plan 存储（Redis）

账号存操作员自己的 Redis（复用限流用的 `UPSTASH_REDIS_REST_*`），key 为
`selfhost-account:email:<sha256(email)>`，value：

```json
{ "id": "<16B hex>", "email": "<normalized>", "passwordHash": "<salt>$<scrypt>", "plan": "free", "createdAt": 0 }
```

- **口令**：`scryptSync(password, Buffer.from(salt,'hex'), 64)`，每账号随机 16B salt，
  `salt`/`hash` 均 hex，比较用 `timingSafeEqual`。任何畸形行都 fail-closed。
- **email 归一**：trim + lowercase + 长度 ≤ 254 + 基本 `@` 形状校验；key 用归一后的
  email 的 SHA-256，所以大小写不同的同一邮箱只注册一次。
- **plan 来源**（单一事实源优先级）：
  1. 操作员覆盖 `SELFHOST_LOCAL_PLANS=email=plan,...`（会话签发/`me` 时求值）；
  2. 账号行存储的 `plan`（注册时取 `SELFHOST_DEFAULT_PLAN`，默认 `free`）。

## 5. API 面（sidecar 内建，docker-only）

| 方法/路径 | 作用 | 返回 |
| --- | --- | --- |
| `POST /api/selfhost-account/register` | 注册 + 直接签会话 | 200 `{enabled,account}` + `wm-account`；409 `account_exists` |
| `POST /api/selfhost-account/login` | 校验口令 + 签会话 | 200 `{enabled,account}` + cookie；401 `invalid_credentials` |
| `POST /api/selfhost-account/logout` | 清会话 | 200 + `Max-Age=0` cookie |
| `GET /api/selfhost-account/me` | 报当前账号/plan | 200 `{enabled:true, account:{email,plan} \| null}` |

- 全部只存在于 sidecar 的 `local-api-server.mjs` 内（与 `/api/selfhost-key` 同位置），
  **不进 `api/` 目录**，因此不会部署到 hosted Vercel，云端行为不变。
- 非 docker 模式（desktop sidecar）返回 404。
- `POST` 每客户端限流（60s 窗口 10 次，复用 `clientWithinLimit`）；body ≤ 4KB；
  口令 8–128 字符；仅 `application/json`。

## 6. 前端接线

新增 `src/services/local-account.ts`（仿 `self-host-key.ts`）：

- 启动读 `GET /api/selfhost-account/me`（`startLocalAccountService()`，App boot 触发，
  不 await）；读结果不改不发送请求，失败/404/异常都静默。
- `getLocalAccountPlanFamily()`：`free`/无账号 → `null`；否则 `pro`/`pro_business`/`enterprise`。
- `isLocalAccountUnlocked()`：plan family 非 null。

门控接线（与 desktop-key plan family 完全同义）：

- `panel-gating.ts` `readPremiumAccessGrant()` 新增 `local_account` arm
  （`isLocalAccountUnlocked()` → premium 面板解锁）。
- `gates/export.ts` reader 把 `getLocalAccountPlanFamily()` 写入
  `ExportGateInputs.selfHostAccountPlanFamily`。
- `export-resolver.ts` 的 `resolveExportLock` / `resolveAvailableExportFormats` /
  `resolveTabCap` 各增一条 `selfHostAccountPlanFamily` 分支，行为与
  `selfHostKeyPlanFamily` 完全一致。

## 7. 行为矩阵

| 本地账号状态 | hasPremiumAccess | tab 上限 | 导出 | 40-panel 上限 |
| --- | --- | --- | --- | --- |
| 未登录 / free | false | 3（`self_host_key` 引导） | 锁 | 40 |
| pro | true（`local_account`） | 10 | 锁（`self_host_upgrade`） | 解除 |
| pro_business | true | 25 | 放行 CSV/JSON/PDF | 解除 |
| enterprise | true | 无上限 | 放行 | 解除 |
| `SELFHOST_UNLOCK_ALL=1`（并存） | true | 无上限 | 放行 | 解除 |
| hosted / desktop | 不变 | 不变 | 不变 | 不变 |

> 说明：`unlock_all` 是操作员整站放行，`local_account` 是单账号 plan 解锁，二者在
> `readPremiumAccessGrant` 里是独立 arm，telemetry 可区分；同时开启时操作员开关优先上报。

## 8. 边界与风险

- **premium 面板的「数据面」不在本卡**：本地 pro 账号解锁的是前端门控（CTA/锁定态），
  premium 面板的**数据**仍走 desktop-key relay（云计费）或 R11 的本地数据集重造。
  这是与 `SELFHOST_UNLOCK_ALL` 相同的语义边界，避免把「面板解锁」误当成「数据免费」。
- **free 账号的锁定文案**：签名外、无 desktop key 的自建仍复用 `self_host_key`
  引导（引导录入 desktop key）；本地账号升 plan 走 `SELFHOST_LOCAL_PLANS`（操作员），
  无自助 checkout。多账号自助升级 UI 属后续项，不在本卡。
- **`SELFHOST_LOCAL_PLANS` 是启动时读 env 的字符串映射**：改 env 后 `up -d` 生效；
  无 UI、无热更。这是单租户场景下最轻的操作员升 plan 通道。
- **口令存储自担责任**：账号在操作员自己的 Redis；无找回/重置流程（单租户可重建）。
  若引入多租户，须补重置/锁定/审计，并评估 §2 的外部 IdP 迁移缝。
- **AGPL §13**：本卡只加自建能力，不改变对外提供访问时的源码义务（项目既有口径）。

## 9. 测试

- sidecar 纯函数与端到端（假 Redis REST）：`src-tauri/sidecar/local-account.test.mjs`
  （已纳入 `test:sidecar:desktop`）。
- 前端服务：`tests/local-account.test.mts`。
- 门控回归：`tests/export-gate.test.mts`、`tests/tab-cap.test.mts` 增补
  `selfHostAccountPlanFamily` 分支；既有 `panel-gating`/`self-host-key` 用例不变。
