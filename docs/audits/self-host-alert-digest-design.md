# 自建告警规则 + AI digest 设计（DO-682 · R5）

> 范围：`LOCAL_API_MODE=docker` 自建部署下的告警规则 + AI digest 本地化。
> 对应 `docs/audits/self-host-feature-gap.md` §4.2 R5（缺口 P7/P15）。
> 本文是设计说明，随实现一同提交；实现见本 PR。

## 1. 目标与结论

hosted 侧的个人 digest/告警依赖 Clerk 账号 + Convex 权益 + Convex 送达渠道，自建部署（无 Clerk/Convex）下完全不可用（audit §2.2 P7、§2.3 P15）。R5 的目标是把这条链路在自建落地：

- **可配置告警规则**：operator 用一份 JSON 规则文件声明「什么 sensitivity / 什么 schedule / 送到哪」，无需账号。
- **本地送达**：webhook（SSRF 防护 + HMAC 签名）+ 邮件（Resend，operator 自有 key）。
- **AI digest**：从本地 Redis 故事累积器取数、按 sensitivity/新鲜度过滤排序，再用 operator 的 LLM key 生成摘要（花费归 operator）。

**结论**：不重造 Convex。复用既有 `seed-digest-notifications` 的故事累积器 + 送达/LLM helper，新增一个**独立、自包含的本地服务** `scripts/seed-alert-digest-local.mjs`，通过 compose 的可选 `digest` profile 运行。

## 2. 为什么不改 hosted cron，而是新增本地服务

hosted 的 `scripts/seed-digest-notifications.mjs`（3544 行）深度耦合 Convex：`/relay/digest-rules`、`/relay/channels`、`/relay/user-preferences`、`/relay/followed-countries|beats`、`/relay/brief-only-users`、权益判定、送达回执等 8+ 处。把「本地模式」硬塞进同一文件会让两条路径互相纠缠，回归风险高，且 hosted 的多用户 fan-out / brief 杂志 URL / 冷却 / 去重 / l10n 对单租户自建场景没有价值。

自建 operator 要的是一个**单租户、按 schedule 出 digest、推到 webhook/邮件**的简单服务。因此新增一个专用脚本，**复用**以下既有无副作用模块（这就是 audit 说的「复用 seed-digest 基建」）：

| 复用模块 | 用途 |
| --- | --- |
| `scripts/_upstash-rest.mjs` | Redis REST 命令执行 |
| `scripts/_digest-markdown.mjs` | 标题转义 / 各渠道链接格式 |
| `scripts/lib/digest-accumulator-cache.mjs` | `BASE_STORY_TRACK_FIELDS`、`parseZRangeWithScores` |
| `scripts/lib/llm-chain.cjs` | `callLLM`（Ollama → OpenRouter 链，operator key） |
| `scripts/lib/notification-webhook-ssrf.cjs` / `-signing.cjs` | webhook SSRF 防护 + HMAC 签名 |
| `scripts/lib/resend-send.cjs` / `resend-from.cjs` | 邮件发送 + from 规范化 |

故事数据源完全一致：读 `digest:accumulator:v1:<variant>:<lang>` ZSET + `story:track:v1:<hash>` hash，由 app 的 news ingest（`server/worldmonitor/news/v1/list-feed-digest.ts`）在自建下照常写入，本地服务只读不写累积器。

## 3. 规则模型

本地规则是 hosted digest 规则字段（`variant`/`lang`/`digestMode`/`digestHour`/`digestTimezone`/`sensitivity`/`channels`/`aiDigestEnabled`）的自包含版本——`channels` 直接内嵌 webhook URL / 邮箱，替代 hosted 经 Convex `/relay/channels` 解析的通道凭证：

```json
{
  "rules": [
    {
      "id": "ops-daily",
      "name": "Ops daily brief",
      "variant": "full",
      "lang": "en",
      "digestMode": "daily",
      "digestHour": 8,
      "digestTimezone": "Asia/Shanghai",
      "sensitivity": "high",
      "aiDigestEnabled": true,
      "countries": [],
      "beats": [],
      "channels": [
        { "type": "webhook", "url": "https://hooks.example.com/wm", "signingSecret": "..." },
        { "type": "email", "to": "ops@example.com" }
      ]
    }
  ]
}
```

- `variant` ∈ `full|tech|finance|happy|commodity|energy`（默认 `full`）。
- `sensitivity` ∈ `all|high|critical`（默认 `high`），`digestMode` ∈ `daily|twice_daily|weekly`（默认 `daily`）。
- `channels` 仅 `webhook|email` 两种本地可交付类型；hosted 的 telegram/slack/discord/teams/notion/web_push 因依赖云 relay 在本地**拒绝加载**（而非静默丢弃）。
- 解析是**全有或全无**：任一条规则非法则整份配置拒绝，避免「加载一半规则、静默少送」的部分故障（对齐 hosted cron 的 exit-1 契约）。

### 能力阶梯本地化

自建 operator 即付费档：`resolveLocalAlertCapabilities()` 放行全部 sensitivity / digest mode / AI digest，唯一收敛是「本地可交付渠道 = webhook + email」。`maxCountries=50`，无国家 scope 强制（`requireCountryScope=false`），与 audit §2 的 paid 口径一致。

## 4. 调度与送达

- **调度**：`isLocalDigestDue()` 镜像 hosted 的 `isDue()`（按时区 `digestTimezone` + `digestHour` + 各 mode 的最小间隔），但 last-sent 键按规则 id 记（`digest:last-sent:v1:local:<id>:<variant>`），无多用户槽位。服务以 `SEED_INTERVAL_SECONDS`（默认 1800s）循环，`DIGEST_RUN_ONCE=1` 单次退出。
- **webhook**：`POST` JSON payload（`type:"digest"` + 规则元数据 + `aiSummary` + `stories[]`），走既有 SSRF 防护（拒绝私网/保留地址）+ HMAC 签名头（`X-WM-Timestamp/Signature/Delivery-Id/Event`，与 hosted webhook 生产者同一契约）。
- **邮件**：复用 `sendResendEmail`，operator 的 `RESEND_API_KEY`；未配置则邮件通道跳过（webhook-only 规则仍可用）。
- **AI digest**：`callLLM`（Ollama `OLLAMA_API_URL` → OpenRouter `OPENROUTER_API_KEY` → free backup），失败降级为无摘要正文，不阻塞送达。`AI_DIGEST_ENABLED=0` 或规则 `aiDigestEnabled:false` 关闭。
- **心跳**：每次运行写 `seed-meta:digest:last-run`（与 hosted 同 key，`status`/`sentCount`/`errorReason`）。

## 5. 部署形态

compose 新增 `digest-notifications` 服务（`profiles: ["digest"]`，`--profile digest` 才起），镜像 `ghcr.io/<owner>/worldmonitor-digest-notifications`，构建自 `Dockerfile.digest-notifications-local`（整目录 `COPY scripts/`，与 seeders 镜像同策略，避免「漏一个传递 import 就崩」的维护陷阱）。规则文件 `config/alerts.json` 只读挂载进容器；仓库自带 `config/alerts.example.json`。CI 工作流 `docker-publish-self-hosted.yml` 已加第 5 个 matrix 腿。

## 6. 明确不做（v1 简化与边界）

- **不做 realtime（事件驱动）告警**：本地服务走的是 digest 调度路径；`digestMode:realtime` 依赖 hosted 的 `notification-relay` 事件管线（event → 规则匹配 → 立即推送），属另一条更重的链路，不在本 PR。
- **不做 opinion/feel-good/ephemeral-live 分类过滤**：hosted `buildDigest` 的三类编辑部过滤依赖 `server/_shared/*-classifier.js`，本地 v1 只做 sensitivity + 新鲜度 + 有标题/severity 过滤。这是有意的简化，后续可在不改变外部契约的情况下补入。
- **不做 brief 杂志 URL / 多语言 / 冷却 / 去重**：单租户自建不需要这些 hosted 多用户编辑能力。
- **国家 scope 只做 LLM 上下文（`countries`/`beats` 字段透传为 prompt 偏好）**，不在故事层硬过滤——与 hosted digest 对 followed-countries 的用法一致（audit §2.2 F4 的送达缺口另属 R6）。
- **不部署**：交付止于代码 + 设计 + 单测 + compose/CI 构建配置，实际部署走 `rd_deploy`（KO）。

## 7. 测试与自测

单测（`tests/local-digest-*.test.mjs`，node:test，通过注入的 Redis command / fetch seam 全程无真实网络）：

- `local-digest-config`：规则解析/归一化、非法 JSON/重复 id/非法渠道/非法国家/越界 hour、全有或全无、`isLocalDigestDue` 各 mode 与间隔、能力阶梯。
- `local-digest-delivery`：webhook 签名契约、SSRF 拦截、HTTP 失败码、无 secret 时无签名头。
- `local-digest-story`：sensitivity 过滤、score 排序、新鲜度丢弃、ZSET 坏响应返回 null、SMEMBERS 失败降级。

CI 回归：`tests/docker-publish-self-hosted-workflow.test.mjs`（matrix 覆盖每个 compose 服务，新增第 5 腿）。
