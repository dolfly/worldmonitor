# premium 数据集本地重造设计（DO-686 · R11）

> 上游依据：`docs/audits/self-host-feature-gap.md` §4.2 R11（原默认「不本地重造」，dolfly 已拍板「数据集本地重造」）。
> 范围：自建 docker 模式（`LOCAL_API_MODE=docker`）下，把「Pro Intelligence 套件」等 premium 数据集在本地落地，**去掉 hosted relay 依赖**，使其在无 desktop key 时可用。
> 本文是设计文档；实现见 `server/_shared/selfhost-local-datasets.ts` + `server/gateway.ts`，单测见 `server/__tests__/selfhost-local-datasets.test.ts`。

## 0. 结论先行

1. **Pro Intelligence 套件（P6）与 resilience 评分/排名 = 12 条 premium RPC**，全部已经由本地 seeders 从**免费、可再分发**的公开数据源计算入库到本地 Redis，**不花任何付费上游 key、不花 LLM 预算**。
2. 唯一缺口在**服务端门控**：这 12 条路径同时挂在 `PREMIUM_RPC_PATHS` 与 `ENDPOINT_ENTITLEMENTS`（tier 1），docker 自建浏览器无 desktop key 时在 handler 之前就被 401/403，即便数据早已在本地 Redis。
3. 实现 = 新增一个**本地可重造数据集白名单**（严格 ⊆ `PREMIUM_RPC_PATHS`），gateway 在 `LOCAL_API_MODE=docker` **且** `SELFHOST_UNLOCK_ALL=1` 时，对这 12 条路径跳过 premium/tier 门控、直接走本地 handler 读本地 Redis。
4. **不入白名单**：付费上游按次计费（AviationStack / TravelPayouts / Wingbits）、LLM 分析类、API-only 面（`/api/v2/`、MCP、OAuth）、账号私有历史（Convex）。这些保持 relay / gated 不变。

## 1. 可本地重造的数据集清单（逐项）

| # | 数据集（P6 套件） | RPC path | Redis key | seeder | 数据源 | 许可 | 需付费 key |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Physical metals（实物 vs 纸面溢价） | `/api/market/v1/get-physical-premiums` | `market:physical-premium:v1` | `scripts/seed-physical-premiums.mjs` | 上海黄金交易所（SGE）公开基准价页 + 本地 COMEX 期货快照 + FX | 公开网页数据 + 本地快照 | 否 |
| 2 | Physical 溢价背离指数 | `/api/market/v1/get-physical-divergence-index` | `market:physical-divergence:v1` | 同上（派生） | 由 #1 计算 | 派生 | 否 |
| 3 | 矿产生产/加工集中度 | `/api/supply-chain/v1/get-mineral-production` | `supply-chain:mineral-production:v1` | `scripts/seed-mineral-production.mjs` | USGS MCS + BGS（IEA 因再分发条款跳过） | USGS 公有领域 / BGS OGL | 否 |
| 4 | 商品供应脆弱性（按国） | `/api/supply-chain/v1/get-country-vulnerabilities` | `supply-chain:vulnerability:v1` | `scripts/seed-supply-vulnerability.mjs` | 矿产（#3）+ chokepoint 流量 + Comtrade | 公有领域/OGL/公开 | 否 |
| 5 | 咽喉点依赖 | `/api/supply-chain/v1/get-chokepoint-dependencies` | `supply-chain:chokepoint-dependencies:v1` | 同上 | 同上 | 同上 | 否 |
| 6 | 脆弱性排名 | `/api/supply-chain/v1/list-vulnerability-rankings` | `supply-chain:vulnerability:cohort:v1` | 同上（派生） | 由 #4 汇总 | 派生 | 否 |
| 7 | 国防工业基础（军备供应商依赖 + 军事能力） | `/api/military/v1/get-defense-industrial-base` | `military:industrial-base:v1` | `scripts/seed-defense-industrial.mjs` | SIPRI（公开 API）+ 世界银行 WDI | 公开数据 | 否 |
| 8 | 人口结构能力 | `/api/resilience/v1/get-demographics-capability` | `demographics:capability:v1` | `scripts/seed-demographics-capability.mjs` | UN WPP 2024 + UNESCO UIS（经世界银行）+ ILOSTAT | 公开数据 | 否 |
| 9 | 粮食库存 | `/api/resilience/v1/get-food-stocks` | `resilience:food-stocks:v1` | `scripts/seed-food-stocks.mjs` | USDA FAS PSD + FAOSTAT Food Balances | 公开数据（USDA 需免费注册 API key） | 否（免费注册） |
| 10 | 韧性指标（各维度） | `/api/resilience/v1/get-resilience-indicators` | `resilience:static:*` + 本地计算 | `scripts/seed-resilience-static.mjs` + `_dimension-scorers.ts` | 世界银行 WGI、FAO、IMF 等静态源 | 公开数据 | 否 |
| 11 | 韧性评分 | `/api/resilience/v1/get-resilience-score` | `resilience:score:v30:<cc>` | 本地按需计算 + `scripts/seed-resilience-scores.mjs` 预热 | 由 #10 静态源计算 | 派生 | 否 |
| 12 | 韧性排名 | `/api/resilience/v1/get-resilience-ranking` | `resilience:ranking:v30` | 同上（聚合） | 由 #11 汇总 | 派生 | 否 |

> 全部 12 条路径均在 `PREMIUM_RPC_PATHS` 内（白名单只收窄、不放大门控）；#1–#10 同时是 tier-1 gated，#11/#12 仅 legacy-Pro-bearer gated。

## 2. 不可本地重造 / 需付费 key（逐项，保持 relay / gated）

| 类别 | 路径 | 为什么不可本地重造 |
| --- | --- | --- |
| 付费上游按次计费 | `/api/aviation/v1/list-airport-flights`、`get-carrier-ops`、`get-flight-status`（AviationStack）、`/api/aviation/v1/search-flight-prices`（TravelPayouts） | 每 cache-miss 买一次付费上游调用；自建无这些 key 时不能免费等价 |
| 付费 provider 查单 | `/api/military/v1/get-aircraft-details`（Wingbits） | caller 控制的付费 provider 查单 |
| LLM 分析 | `/api/intelligence/v1/classify-event`、`/api/intelligence/v1/deduct-situation`、`/api/chat-analyst`、`/api/scenario/v1/*`、市场 backtest/analyze-stock 等 | 消耗 LLM（operator key），是「AI 分析」而非「数据集」 |
| 账号/云历史 | `/api/intelligence/v1/search-intel-history`、`get-intel-timeline`、`get-similar-events`、`/api/news/v1/list-sent-alerts`、`/api/investigations/v1/*` | 依赖 Convex 账号历史 / 私有状态 |
| 卫星/代理面 | `/api/orbital/v1/get-point-passes`、`get-country-imagery-evidence`、`/api/intelligence/v1/get-country-coverage` | hosted 卫星/agent 数据 |
| API-only 面 | `/api/v2/*`、MCP、OAuth | desktop-key relay 路径集本就拒绝（KTD4/KTD5） |

## 3. 数据链路

```
run-seeders.sh（compose `seeders` profile）
  → seed-physical-premiums / seed-mineral-production / seed-supply-vulnerability
  → seed-defense-industrial / seed-demographics-capability / seed-food-stocks
  → seed-resilience-static（WGI/FAO/IMF）→ _dimension-scorers 本地算分
  → 写入本地 Redis（redis-rest 代理）

浏览器（自建，无 desktop key，SELFHOST_UNLOCK_ALL=1）
  → 前端 hasPremiumAccess()=true（DO-680 已解锁面板）
  → premiumFetch → sidecar 无 key 不 relay、落本地 handler（DO-680 已验证）
  → gateway 命中白名单 → 跳过 premium/tier 门控 → handler 读本地 Redis → 200
```

`seed-resilience-scores.mjs` 的 `?refresh=1` 预热默认指向云 `API_BASE_URL`；自建下评分/排名改为**本地按需计算 + 缓存**（首次读冷启动，后续命中 `resilience:score:v30:`）。将 seeder 预热指向本地安装（`API_BASE_URL` + seed refresh key）留作后续优化，不影响正确性。

## 4. 实现设计

- **白名单**：`server/_shared/selfhost-local-datasets.ts` 导出 `SELFHOST_LOCAL_DATASET_PATHS`（12 条）与 `isSelfHostLocalDatasetPath()`，注释逐条记录数据源，作为单一事实源。
- **开关语义**：复用 `SELFHOST_UNLOCK_ALL=1`（DO-680 R4 的「操作员本地全开」）。R4 当时只放行前端 `hasPremiumAccess()`/tab/导出；本次把它扩展到**服务端读本地数据的 premium 数据集路由**。语义收窄而非放宽：仍不触碰 `/api/v2/`、MCP、OAuth，也不转发任何请求到云。
- **gateway 三处改动**（`server/gateway.ts`）：
  1. `selfHostLocalDataset = LOCAL_API_MODE==='docker' && SELFHOST_UNLOCK_ALL==='1' && isSelfHostLocalDatasetPath(pathname)`。
  2. `isTierGated` 与 `needsLegacyProBearerGate` 均 `&& !selfHostLocalDataset`（关掉 forceKey 与 tier 门控）。
  3. entitlement 检查块条件追加 `&& !selfHostLocalDataset`（避免 `checkEntitlementDetailed` 因无 Clerk userId 而 403）。
- **不变式**（单测锁定）：白名单 ⊆ `PREMIUM_RPC_PATHS`；付费/LLM/API-only 路径不在白名单；hosted 模式与未开开关时行为不变。

## 5. AGPL §13 与数据源许可

- 本改动只**放行读取本地已入库数据**，不新增任何对外的源码义务；对外提供访问时的源码义务仍按项目口径（AGPL-3.0，见 DO-550）。
- 数据源许可已逐项核对：USGS MCS（公有领域）、BGS（Open Government Licence）、UN WPP / UNESCO UIS / 世界银行 WDI / ILOSTAT / FAO（公开，可引用）、SIPRI（公开 API）。**IEA 明确跳过**（再分发条款严于 USGS/BGS，见 `mineral-production-parse.mjs` 注释）。
- USDA FAS PSD 需**免费注册**的 API key（`USDA_FAS_PSD_API_KEY`），非付费；缺失时 seeder 跳过、面板降级，不虚构数据。

## 6. 验收对照

| 验收标准 | 落实 |
| --- | --- |
| 明确哪些 premium 数据集可本地重造、哪些因许可/成本不可（逐项） | §1（12 项可）与 §2（逐项不可） |
| 可重造的数据集在自建无 desktop key 下可用 | §4 gateway 白名单；单测覆盖 docker+unlockAll 放行 |
| 注意 AGPL §13 与数据源许可 | §5 |
| 设计文档 → 实现 + seeders + 单测 | 本文档 + 代码 + `server/__tests__/selfhost-local-datasets.test.ts` |

## 7. 剩余风险 / 未决项

- **resilience 评分/排名的 seeder 预热**仍指向云（`seed-resilience-scores.mjs` 默认 `API_BASE_URL`）。自建下二者走本地按需计算，首次读有冷启动延迟；将预热指向本地安装列为后续优化，不阻塞本卡。
- **付费上游等价物**：AviationStack/TravelPayouts 等按次计费数据没有免费等价源，维持 relay（desktop key 持有者可用），符合「需付费 key 的数据源由 dolfly 提供」的边界。
- **次生硬编码 CTA**：个别营销/组件面（`ResilienceWidget.renderLocked`、`ProPreviewSection` 等）的字面量锁定文案不在共享门控面，DO-680 已注明「未纳入本期」，本卡同样不处理。
