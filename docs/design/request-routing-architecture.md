# 鹊枢（Portal Hub）· 最近请求改造为当前路由架构 — 设计稿

> 版本：v0.1（2026-12-28） · 状态：**已按设计稿落地（v3.6.0）**
> 配套交互稿：[request-routing-architecture-mockup.html](./request-routing-architecture-mockup.html)（浏览器直接打开；支持浅色/深色、6 种业务场景、现状/新方案一键对比、点击查看数据契约）
> 涉及范围：`magpie-portal-hub` 的 Magpie 组件页面「看板 · 最近请求」与「日志」页（`page/signal-river.js`、`page/app.js`、`page/style.css`），以及支撑路由数据的后端旁路补全（`proxy.mjs`、`requests.mjs`、`page.mjs`、新增 `route-ledger.mjs`）。
> 本阶段仅交付设计稿，**不改动线上运行代码**。

## 预览截图

新方案（路由链路视图：客户端入口 → Hub 真实准入闸 → Magpie 路由层 → 实际供应商分流 + 右侧独立轮播栏）：

![新方案预览](./request-routing-mockup-preview.png)

现状复刻（对比用：Top-2 假闸门截断正常请求 + 右下文字压线）：

![现状复刻](./request-routing-legacy-preview.png)

---

## 0. 一句话结论

把「最近请求」从**按入口模型分束、过一道假的 Top-2 精选闸门后汇入文档图标**的装饰性信号河，改成贴合 Magpie 当前真实请求链路的**「入口请求 → Hub 准入 → Magpie 路由（直连 / 路由组）→ 实际上游与命中模型」四段路由流（RouteFlow）**：

- **只有真实被 Hub 拦截的请求才在准入闸终止**（401/403/413/上传阶段 499）；正常请求 100% 继续向右流动，不再把成功请求伪装成“未入选淘汰”。
- **中间显式呈现路由层**：区分直连模型（`provider/model`）与路由组（`auto/…`、`group/…`），标出 `free` 免费路由、会话粘性（`affinity.kept`）与成员数。
- **右侧落到真实上游**：显示实际回答的供应商与模型（`provider/model`、`served`）、端点协议转换链（如 `/v1/responses → /v1/chat/completions`）、故障切换次数（`tries`）。
- **数据绝不编造**：通过「网关响应头 + 本地只读路由台账关联」旁路补全真实路由；未关联上的历史请求明确标注「仅入口视角」，反代转发主链路零阻塞。

---

## 1. 背景与现状诊断

### 1.1 用户反馈截图对应的位置

截图来自 Magpie 侧栏「鹊枢」组件页面「看板」底部的 **最近请求** 卡片：

- 卡片容器：`page/app.js` `renderBoard()`（约 L2574–L2590，`recentCard` / `boardRiver`）。
- 绘图引擎：`page/signal-river.js`（`PHSignalRiver`，Canvas 2D，约 1800 行，离线零依赖）。
- 数据来源：`page.mjs` `buildPageSnapshot()`（约 L1204–L1310）读取 `~/.cache/magpie/portal-hub-requests.jsonl`（由 `requests.mjs` `recordCall()` 写入），取最近 100 条非噪声记录放入 `snapshot.requests`。

### 1.2 当前实现与「现在请求的路由架构」的错位

| 维度 | 现状实现（代码事实） | 问题 |
|---|---|---|
| 分束依据 | `signal-river.js` `clusterRequests()` 严格按 `r.model`（**Hub 入口看到的模型名**）分束，最多 7/9 束 | 客户端请求 `auto/deepseek-v4.1-flash` 时，所有流都聚合在 `auto/...` 下，看不到它最终被路由到了 `deepseek-ai`、`tencent` 还是 `wps-lingxi` |
| 中间「闸门」 | `gateX = 0.625W`，`keptCount = Math.min(bundles.length - 1, 2)`，**永远只挑 2 个束放行**，其余束过闸后 4.5%W 渐隐 | 纯属视觉编排，与真实路由无关。大量 HTTP 200 成功的请求在图上是“被闸门截断/未入选”（Tooltip：`未入选 · xxx`），误导用户以为模型不可用或被白名单拦截 |
| 右侧终点 | 所有过闸束统一弯折到同一个 `(0.80W, 0.42H)` 汇入一个“日志文档”图标 | 终点不是上游供应商/模型，也没有体现 Magpie 的路由分发结果 |
| 轮播文案 | `r.model + " · " + r.path`（截图中的 `auto/…4.1-flash · /v1/responses`），meta 为 `DSH · 200 · 3.11s · 1 分钟前` | 只回答“客户端想调什么”，回答不了“实际谁回答了、有没有切换账号/上游、协议有没有转换”。且 `.river-spot` 位于 `left:74%` 与弯折流线重叠，截图中紫色粗流束直接压在标题后方 |
| 日志字段 | `requests.mjs` `recordCall()` 仅记录 `t, keyId, keyName, model, status, ms, in, out, ua, ip, path`（外加 `requestedModel` 别名、`aborted` 等） | **Hub 自己根本不知道上游实际命中了哪个供应商/模型**。`proxy.mjs` 原样 `fwdRes.pipe(res)`，没有解析任何上游路由信息 |

---

## 2. Magpie 当前请求路由架构（本机实测核查）

为避免凭猜测设计，本次直接对本机运行的 Magpie 网关（`127.0.0.1:3425`）与配置文件做了只读核查（2026-12-28）：

### 2.1 端到端真实链路

```text
外部客户端（DSH / Codex / 手机 / curl）
  │  HTTPS（Cloudflare 隧道 / 优选入口）或 LAN
  │  携带 ph- 密钥，请求体 model = 客户端填写的模型（可能是 auto/... 路由组或别名）
  ▼
Portal Hub 反代  127.0.0.1:3486（LAN 反代可选 0.0.0.0:3487）
  │  ① 折叠重复 /v1/v1 路径（normalizeProxyPath）
  │  ② 全局 IP CIDR 白名单 → ③ ph- 密钥校验（启停/过期/RPM/日限额）
  │  ④ 单密钥策略（allowedHosts / allowedPaths / allowedIps）
  │  ⑤ modelAliases 别名改写（requestedModel → model）
  │  ⑥ 模型白名单 + 原生开关 only_free / only_groups 校验（403 model_not_allowed）
  │  ⑦ 剥离 CF / X-Forwarded-* 头，裸转发到 127.0.0.1:3425
  ▼
Magpie 网关  127.0.0.1:3425
  │  A. 协议与端点适配：如 /v1/responses → /v1/chat/completions（ledger 字段 ep）
  │  B. 模型解析：
  │     · 直连：provider/model 或裸 model id
  │     · 路由组：客户端写 auto/deepseek-v4.1-flash，网关内部解析到 group id
  │       （实测 trace.model = "group/auto-deepseek-v4-1-flash"，
  │        同时 group.ref = "auto/deepseek-v4.1-flash"）
  │  C. 路由组策略：routing（如 "free" 免费路由）、members（候选 provider/model 列表）
  │  D. 会话亲和 / 缓存粘性：affinity（{ kept, why: "turn"|"first"|..., turn, cacheRead }）
  │  E. 账号/席位排序与尝试：order（候选账号序列）→ tries（实际尝试序列，
  │     每次含 provider/model、脱敏账号 who、status、ms、ttft_ms，可发生 429/5xx 故障切换）
  │  F. 实际应答：provider（实际供应商 id）、model、served（上游自报模型，如 hy4.1-flash-free）、
  │     swapped（应答模型与目标不一致标记）、ttft_ms、usage（in/out/cache_read）
  ▼
上游供应商账号（实测活跃供应商包括 deepseek-ai、deepseek、tencent（经 codex）、
               wps-lingxi、raccoon、autoclaw-cn、gptfree-pool 等）
```

> 补充说明：本机还装有 `magpie-gptfree`（`gptfree-pool`），它通过插件自定义 `fetch`（`poolFetch`）在**插件进程内部**做多账号轮询（`lib/codex-pool.mjs`），对 Magpie 网关表现为 `gptfree-pool/gpt-image-2.6` 等 provider/model。因此“网关内路由”在模型层落到 `gptfree-pool` 即止，号池内部的槽位切换属于供应商插件内部细节，P0 不强行穿透。

### 2.2 实测可用的网关只读数据源（关键可行性依据）

以下接口均已在本机 `http://127.0.0.1:3425` 实测返回 200：

1. **`GET /v1/magpie/usage/requests?limit=N`**（用量台账，持久化）
   - 单行包含：
     `route_id`, `t`（请求**开始**时间，RFC3339 带时区）, `ms`（总耗时）, `agent`（如 `dsh`/`codex`/`agentflow`）, `provider`, `providerName`, `providerAccount`, `model`（命中模型裸名）, `req`（发给网关的原始模型名，如 `auto/hy4.1-flash`）, `served`, `status`, `ep`（如 `"/v1/responses → /v1/chat/completions"`）, `swapped`, `ttft_ms`, `in`, `out`, `cache_read`, `session`, `response_id`。
2. **`GET /v1/magpie/trace`**（内存环形缓冲区，实测保留最近 60 条）
   - 每条包含：`id`（等于 ledger 的 `route_id`）, `time`, `ms`, `agent`, `model`（路由组调用时为 `group/<id>`）, `provider`, `group`（`{ id, ref, name, routing, members }`）, `affinity`（`{ kept, why, turn }`）, `tries`（`[{ id, model, status, ms, ttft, done, served }]`）, `usage`, `served`。
3. **`GET /v1/magpie/route?id=<route_id>`**（单条路由详情）
   - 实测返回：`{ route: { id, time, asked, asked_effort, group, group_name, model: "provider/model", served, tries: [{ model, name, who, kind, account, status, ms, ttft_ms }], order, affinity, status, ms } }`。
4. **网关响应头（候选加速通道，需 P0 首验）**
   - 二进制字符串池中确认存在 `X-Magpie-Route`、`X-Magpie-Model`、`X-Magpie-Provider`、`X-Magpie-Sent-Model`、`X-Magpie-Response-Model` 常量及说明（`route_id ... as a reply's X-Magpie-Route header says it`）。
   - 本次用无效模型探测 404 时未返回这些头（未发起真实计费补全），因此设计上把响应头提取作为**有则用、无则走台账关联**的可选快路径，不作为唯一依赖。

### 2.3 Hub 请求与网关台账的关联精度（已实测验证）

Hub `recordCall()` 的 `t` 是**响应流结束时刻**（`new Date().toISOString()`），Magpie ledger 的 `t` 是**请求开始时刻**，完成时刻为 `t_start + ms`。用本机最近 12 条真实 Hub 日志（DSH / Codex 经隧道访问 `auto/...`）做对账：

- **12 / 12 全部唯一命中**，结束时间差仅 **5–9 ms**（即本机回环转发开销）；
- 模型匹配条件：Hub 别名改写后的 `model`（如 `auto/hy4.1-flash`）与 ledger 的 `req` 完全一致。

由此确定默认关联算法（见 §5.2）稳定可靠，不需要侵入网关或修改客户端请求体。

---

## 3. 目标与非目标

### 3.1 目标（P0）

1. **视觉语义对齐真实路由**：「最近请求」河流表达「入口 → Hub 准入 → 路由层（直连/路由组）→ 实际供应商/模型」，彻底移除“固定只放行 Top 2”的假闸门逻辑。
2. **关键问题一眼可答**：
   - 外部客户端（哪个 `ph-` 密钥 / Agent）调了什么入口模型或路由组？
   - 请求是在 Hub 被拦截（401/403/413），还是进了 Magpie 网关？
   - 如果是路由组，实际落到了哪家供应商和哪个模型？有没有发生重试切换？是否命中会话粘性？
   - 接口路径发生了什么转换（`/v1/responses → /v1/chat/completions`）？
3. **卡片内直接看清路由结果**：右侧轮播与下方明细同时展示 `入口模型 → 实际 provider/model`。
4. **旁路、低耗、可降级**：路由信息补全全部在响应结束后/后台异步完成，不增加首 token 延迟（TTFT）；网关接口不可达或旧日志无路由数据时平滑退化为现有入口视图，并如实标注。

### 3.2 非目标（P0 不做）

- **不修改 Magpie 的路由决策本身**：Hub 仍是鉴权与白名单反代，不在 Hub 里另造一套负载均衡或改写路由组权重。
- **不穿透 `gptfree-pool` 等供应商插件内部号池**：只展示到网关可见的 `provider/model` 粒度。
- **不在无网络沙箱页面里直接 fetch `127.0.0.1:3425`**：严格遵守 Magpie `magpie.page` CSP（`connect-src 'none'`），所有数据仍由插件后端汇总进 `page/data.js` 快照，经现有 5s 快照刷新通道送达。
- **不把账号邮箱、`who`、`providerAccount` 原文放进页面快照**：遵循现有凭据最小暴露原则，只输出脱敏展示或省略（见 §5.4）。

---

## 4. 新视觉与交互设计：RouteFlow（路由信号流）

> 保留 `page/signal-river.js` 文件名与 `globalThis.PHSignalRiver` 导出契约（`create / buildRiverModel / layoutRiver / hitTestRiver / reqKey / statusKind`），内部重写分束、布局与绘制，降低对 `app.js` 与构建打包的扰动。卡片标题保持「最近请求」，副标题或图例点明「路由链路」。

### 4.1 整体版式与横向分区

卡片依旧采用 HyperOS 大圆角卡片，但内部划分为**左侧 78% 路由画布 + 右侧 22% 独立信息栏**（不再让文字浮在弯折流线上）：

```text
┌────────────────────────────────────────────────────────────────────────────────────┐
│ ☰ 最近请求                                        [全部][路由组][直连]  [查看全部] │
│ 最近 100 条 · 成功 94 · 平均 3.12s · 路由组命中 61% · 切换上游 3 次                  │
├───────────────────────────────────────────────────┬────────────────────────────────┤
│ ① 入口请求束        ② Hub 准入      ③ 路由层         │ ┌────────────────────────────┐ │
│ (按请求模型/密钥)    (真实策略闸)    (直连/路由组)     │ │ ● 实时路由                  │ │
│                                                   │ │                            │ │
│  ──╲                                             │ │ 最近请求 · 路由组命中        │ │
│     ──╲     ┆        ┌──────────┐                 │ │ auto/hy4.1-flash           │ │
│  ──────╲    ┆        │ auto/hy… │ ──╲              │ │   ↓ 命中                   │ │
│         ╲   ┆        └──────────┘    ╲           │ │ deepseek-ai/hy4.1-flash    │ │
│  ────────╲══╡ 通过   ┌──────────┐      ╲────────▶│ │                            │ │
│   ───────╱  ┆       │ group/…  │ ──────╱  ● 图标  │ │ DSH · 200 · 3.11s · 1分前  │ │
│  ────────╱  ┆       └──────────┘      ╱          │ │ /v1/responses → chat/...   │ │
│  ┄┄┄✕(403)┆(真实拦截，红橙渐隐，正常流量全通过)    │ │ [免费路由] [粘性命中]       │ │
│                                                   │ └────────────────────────────┘ │
│  底部阶段刻度：客户端入口      Hub 鉴权/白名单     Magpie 路由分发    实际上游响应       │
├───────────────────────────────────────────────────┴────────────────────────────────┤
│ 最近请求明细（前 5 条 · 点击流线可定位）                                   [收起明细 ⌄] │
│  DSH [200] [路由组·免费] auto/hy4.1-flash → deepseek-ai/hy4.1-flash   3.11s · 1分钟前 │
│       /v1/responses → /v1/chat/completions · TTFT 1.39s · 粘性命中 · IP …           │
└────────────────────────────────────────────────────────────────────────────────────┘
```

在 1000px 卡片宽度、日志页高度 320px / 看板紧凑高度 248px（比原 236px 微增 12px 容纳底部阶段刻度）下，关键坐标比例如下：

| 区域 / 锚点 | X 坐标（占画布宽 W 比例） | 语义 |
|---|---|---|
| 左缘入口渐显 | `0.00W – 0.06W` | 保留现有 `destination-out` 柔边入场效果 |
| **Hub 准入闸** `gateX` | `0.20W` | **只拦真实 Hub 拒绝项**（401/403/413/413 超限/上传 499） |
| 未准入短尾 `dropEndX` | `0.25W`（`gateX + 0.05W`） | 未过闸束用红/橙（403/401）或灰虚线（499）渐隐终止 |
| **路由层节点** `routeX` | `0.43W` | 按「入口路由目标」聚合：路由组节点（带圆角胶囊条 + `free`/`N成员` 标记）或直连模型节点 |
| **上游供应商束** `provX` | `0.68W` | 按**实际回答供应商 `provider`（含目标模型子标签）**分槽汇聚；连线在此完成「入口模型色 → 供应商色」渐变 |
| 汇聚终点 `outX` / 图标 `iconX` | `0.72W` / `0.755W` | 已到达上游的流线在 `provX` 槽位后继续平滑收拢，全部汇入右侧「**上游模型**」图标（芯片底座 + 四角星芒推理符号，替代原「日志文档」图标），图标下方带微标 `上游模型`；发生重试切换的流线在右段带 `尝试 N 次` 标识 |
| **右侧信息栏** | `0.79W – 0.99W`（DOM `.river-spot` 改为静态布局或绝对定位在独立右栏，背景半透明毛玻璃） | 彻底脱离 `0.43W–0.74W` 主流线弯折区，不再压线 |

> 窄屏适配（容器宽 `< 720px` 或现有 `.river-spot-mobile` 断点）：恢复为上下结构——上方整宽画布（隐藏画布内右栏，主流线区可用满 `0–88%`），下方显示移动端 `.river-spot-mobile` 信息条。

### 4.2 颜色与流线过渡规则

1. **左半段（入口 → 路由层节点，`x < routeX`）**：延续现有按入口模型分配的稳定色相（`colorIndex` 逻辑保留，用户熟悉的 `auto/hy4.1-flash` 颜色不变）。
2. **右半段（路由层 → 供应商，`routeX ≤ x ≤ provX`）**：用 Canvas 线性渐变描边，从**该流线所属路由组/入口色**平滑过渡到**目标供应商色**（供应商色板固定映射：`deepseek-ai` 蓝、`tencent` 绿、`wps-lingxi` 紫、`raccoon` 青、`autoclaw-cn` 橙、其他按稳定哈希取色板）。这样「一个紫色路由组分叉成蓝、绿、紫多条上游束」在视觉上非常直观。
3. **状态覆盖色（优先级最高）**：
   - Hub 准入被拒（401/403）：`--red` / 警示橙，细线 + 末端小叉/圆点；
   - 上游最终失败（进入网关但 5xx/429 耗尽，status ≥ 400 且非 499）：右半段用降饱和红/珊瑚色，终点画空心红圆点而非进入成功图标；
   - 客户端取消（499）：中性灰半透明短虚线，不计入错误；
   - 路由未补全（`route == null` 且已通过 Hub 准入）：正常流入网关，但路由层之后使用**半透明低饱和细线**并在 Tooltip 注明「路由详情未采集（仅显示入口模型）」，**绝不随机指定一个假供应商**。

### 4.3 分束与布局算法（替换 `clusterRequests` 语义）

`buildRiverModel(snapshot, variant)` 输出模型调整如下：

- `bundles`（左列入口束）：仍按**请求入口模型**（优先 `r.model`）聚类，用于左侧细流来源与颜色索引，保留字段 `label / model / count / ok / rejected / canceled / avgMs / colorIndex`。
- **删除 `kept` 的“Top 2 精选”含义**：
  - 新定义 `b.kept = b.requests.some(是否通过Hub准入)` 仅用于兼容旧字段名；更准确地在每条 strand 上计算 `strand.admitted`（单条请求是否通过 Hub 准入）与 `strand.reachedUpstream`（是否拿到上游响应）。
  - `clusterRequests` 返回所有束**默认均可通过 `gateX`**；`nonKeptStrands` 仅包含真实被 Hub 拒绝的请求子束。这样单束内若混有 98 条成功和 2 条 403，其中 2 条细流也会在准入闸处真实折断！（实现上以单请求 strand 或子束标记 `admitted` 绘制 `postPts` 长度。）
- 新增 `routeNodes`（路由层节点数组，按请求量降序最多 6 个，超出合并为「其他路由目标」）：
  - 分组键：`route.kind === "group"` 时取 `route.group.ref || r.model`；直连时取 `r.model`；未补全时取 `r.model` 并标 `unresolved: true`。
  - 节点字段：`{ id, key, label, kind: "group"|"model"|"unknown", routing, membersCount, count, ok, error, retries, providers: [{ provider, label, count, modelSamples }], slotY, halfSpan, colorIndex }`。
- 新增 `targetNodes`（上游供应商/目标束数组，最多 7 个，超出合并为「其他供应商」）：
  - 分组键：`route.provider`（或 `provider + "/" + targetBareModel` 作为二级展示）。为保持右半段干净，**槽位按 `provider` 聚合为 4–7 条纵向色带**，每条色带内部再按目标模型细分平行细流；轮播与明细展示完整 `provider/model` 或 `served`。
  - 若全部请求均无 `route`（如刚升级完、历史日志尚未关联），布局自动切换为 **Legacy-lite 降级模式**：隐藏虚构的上游供应商列，流线穿过路由层后按入口模型色汇入右侧日志图标，右栏与图例显示「未获取网关路由详情 · 仅展示 Hub 入口视角」。绝不伪造分流。

### 4.4 右侧「最近请求」轮播卡与点击交互

轮播候选仍优先取最近的 2xx 成功请求（`featured`），但文案改为：

- **eyebrow（橙色小字）**：
  - 有路由组命中：`最近请求 · 路由组命中`（若 `retries > 0` 则 `最近请求 · 切换 N 次后命中`）
  - 直连命中：`最近请求 · 直连模型`
  - 被 Hub 拦截：`最近请求 · 已被准入拦截`
  - 未补全：`最近请求`
- **主标题区（2 行结构化路径，替代原来的单行字符串截断）**：
  - 第 1 行（次强色 `--fg-2`，12px）：`auto/hy4.1-flash`（客户端原始名 `requestedModel` 不同时括号附注）
  - 中间小箭头 `→`（若发生多跳尝试则显示 `⇢`）
  - 第 2 行（主色 `--fg` 加粗，13.5px）：`deepseek-ai/hy4.1-flash`（若 `served` 与模型名不同，如 `hy4.1-flash-free`，以小 pill 或括号展示 `served: hy4.1-flash-free`）
  - 未补全时：只显示 1 行 `r.model` + 浅灰小字「路由详情未解析」。
- **meta 第 1 行**：`DSH · 200 · 3.11s · 1 分钟前`（保持截图中用户熟悉的节奏，500 以上/错误用对应状态色）。
- **meta 第 2 行（协议与策略行，超出省略）**：`ep`（压缩显示，如 `/v1/responses → chat/completions`）+ `· TTFT 1.39s`（若有）。
- **徽标行（可选小胶囊，最多 2 个）**：`免费路由`（`group.routing === "free"`）/ `粘性`（`affinity.kept`）/ `切换 N 次`（`retries > 0`）。
- 点击轮播卡片或流线 → 复用 `onSelectRequest(req)` → `highlightRequestRow(req)` 展开下方明细并高亮对应行（保持现有交互契约）。

### 4.5 悬停 Tooltip 与底部阶段刻度

`hitTestRiver(layout, px, py, model)` 扩展命中类型（同时保留 `strand / bundle / paper` 兼容字段）：

| 命中区域 | `region` | Tooltip 标题 | Tooltip 副标题 |
|---|---|---|---|
| 准入闸前流线 | `source` | `r.model · r.path` | `客户端 ${keyName} · 状态 ${status} · ${fmtMs(ms)}` |
| 准入闸被拒尾线 | `dropped`（新含义：准入拦截） | `未过 Hub 准入 · ${keyName}` | `HTTP ${status} · ${rejectReasonText}（未进入网关路由）` |
| 路由层节点（`x ≈ routeX`） | `route-node` | `${node.label} · ${node.kind === 'group' ? '路由组' : '直连模型'}` | `${node.count} 次请求 · 分发至：${topProvidersText} · 切换 ${node.retries} 次` |
| 右半段分流线 / 供应商束 | `provider` / `kept` | `已落地 · ${targetLabel}` | `上游 ${provider} · 成功 ${ok}/${count} · 平均 ${fmtMs(avgMs)}` |
| 右侧终点图标 | `paper` | `上游模型响应` | `已通过 Hub 准入并到达上游模型 · 已关联路由 ${matched}/${total} 条` |

底部阶段刻度（画在 `drawBase` 底部 22px 辅助带，浅色 muted 文字，鼠标悬停某刻度标签时压暗其余三段区域——复用旧版设计注释中提到的“四阶段聚焦”思路，增强可读性）：

1. `① 客户端入口`（中心 `0.09W`）
2. `② Hub 准入校验`（中心 `0.25W`）
3. `③ Magpie 路由分发`（中心 `0.45W`）
4. `④ 上游模型响应`（中心 `0.68W`）

### 4.6 下方明细列表与「日志」页联动（`page/app.js`）

1. **看板明细（`requestRows`）**：
   - 首行：`keyName` + 状态 pill `[200]` + 路由类型 pill（`路由组` 蓝 / `免费` 绿 / `直连` 灰 / `切换 1` 橙）。
   - 主行模型改为路由链：`auto/hy4.1-flash` → **`deepseek-ai/hy4.1-flash`**（等宽字体，超长省略但 title 显示全称）；未补全时显示 `r.model` + 灰字 `（未解析路由）`。
   - 次行 `row-sub`：优先 `route.ep`（如 `/v1/responses → /v1/chat/completions`），后跟 `TTFT`、`in/out tokens`、来源 IP；不再把内网/公网 IP 作为第二重要信息挤在模型旁边（IP 仍保留在末尾）。
2. **日志页（`renderLogs` + `buildLogRowsScroll`）**：
   - 顶部在现有「清空日志」左侧新增轻量筛选胶囊：`全部` / `路由组` / `直连` / `发生切换` / `异常被拒`（纯前端过滤当前快照 100 条，不新增桥接请求动作，零后端状态负担）。
   - `buildLogRowsScroll` 卡片同样展示 `req → targetModel` 双段链路与 `ep` 转换链。

---

## 5. 后端数据架构：旁路路由补全（Route Ledger）

### 5.1 模块划分与数据流

新增后端模块 **`route-ledger.mjs`**（加入 `package.json` 的 `files` 白名单与 `check`/`test` 脚本），负责与 Magpie 网关只读 API 交互，**绝不进入请求转发阻塞路径**：

```text
proxy.mjs 请求处理
  │  主链路：照旧鉴权、校验、流式 pipe（不 await 任何路由查询）
  ├─ fwdRes 响应头回调（同步、纳秒级）：
  │    若存在 x-magpie-route → 把 routeId 传给 recordCall({ ..., routeId })
  └─ finish() 调用 recordCall() 照旧写 JSONL

route-ledger.mjs（随 startProxy 启动、stopProxy 清理定时器）
  │  每 4s（且仅在最近 60s 内有新请求时激活，空闲降频到 20s）异步执行一次 syncRoutes()：
  │    1. 并发拉取（超时各 800ms，Promise.allSettled）：
  │       · GET 127.0.0.1:3425/v1/magpie/usage/requests?limit=300
  │       · GET 127.0.0.1:3425/v1/magpie/trace
  │    2. 若发现某些 routeId 缺少完整 tries（trace 里已被挤出 60 条窗口），
  │       按需补查 /v1/magpie/route?id=<routeId>（最多每次 5 个，并发上限 2）
  │    3. 与近期 Hub 未匹配请求做 1:1 匹配（见 §5.2）
  │    4. 结果写入内存 Map（key = Hub reqKey(r)）并防抖落盘到
  │       ~/.cache/magpie/portal-hub-routes.json（最多 500 条，原子写，0600 目录默认权限）
  ▼
page.mjs buildPageSnapshot() / panel.mjs GET /api/requests（P1 可选）
  │  recentCalls() 取出基础行后，调用 overlayRoutes(rows) 为每行挂载非敏感的 r.route 对象
  ▼
page/data.js（globalThis.PORTAL_HUB.requests[i].route）→ page/signal-river.js + page/app.js
```

**关键点**：
- **不改动 `portal-hub-requests.jsonl` 的历史追加写机制**（避免读改写大文件、并发覆盖与轮转竞争）；`route` 信息作为独立 overlay 在 `buildPageSnapshot()` 输出前合并进返回的新对象（不污染缓存原对象）。
- `reqKey(r)` 前后端保持一致：现 `signal-river.js` 的 `reqKey(r)` 是 `[r.t, r.model, r.keyName, r.path, r.status].join("|")`，后端 overlay 直接用同一个字符串键即可精准对应（若同一毫秒同模型同状态并发多条，内部用数组队列消费）。
- **主动刷新动作（可选 P1）**：新增轻量页面动作 `routes-refresh` 或复用右上角刷新按钮只重载快照；考虑到 `PHRequests.send` 会触发 Magpie 重载插件宿主（开销大），**P0 不新增任何路由相关的页面交互请求动作**，只做后端 4s 定时拉取 + 页面 5s 快照自然刷新，避免路由观测引起插件频繁重载！这是非常重要的红线（README 明确写了写 `plugins.json` options 会让 Magpie 重载插件）。

### 5.2 1:1 关联算法（精确且防串号）

设 Hub 未关联请求行为 `h`（已完成记录，含结束时间 `tEnd(h) = Date.parse(h.t)`，模型 `m = h.model`，耗时 `h.ms`）：

1. **直接命中（最强证据）**：若 `h.routeId` 存在（来自响应头 `x-magpie-route` 或后续支持的其他显式标记），直接匹配 ledger `route_id == h.routeId`。
2. **时间 + 模型窗口匹配（实测主路径）**：
   - 候选网关台账行 `g` 需同时满足：
     - 模型一致：`g.req === m`（兼容大小写完全相等；若 `m` 是不带 provider 的裸模型，`g.model === m` 也可作为次优候选，权重降一级）；
     - 状态非 Hub 本地拦截：凡是在 `proxy.mjs` 里未发出 `httpRequest` 就返回的错误（401/403 IP、key、host、path、model 白名单、413、上传 499），**直接标记 `route = { enrichStatus: "not_forwarded" }`，不拿去和网关台账匹配**，从根上杜绝把本地 403 错配到别人恰好同时发生的请求上！
       - 落地方式：在 `proxy.mjs` 各本地拒绝分支调用 `recordCall` 时传入 `forwarded: false`（JSONL 落一行 `fwd: 0` 或不传只进 overlay 排除名单；推荐 `recordCall` 增加 `forwarded` 字段，缺省视为 `true`，本地拦截显式传 `forwarded: false`），改动极小且语义清晰。
     - 结束时间差：`delta = |(Date.parse(g.t) + Number(g.ms)) - tEnd(h)| <= MATCH_WINDOW_MS`（默认 `1500ms`，实测仅 5–9ms；考虑队列/写盘延迟留足余量）。
   - 将所有 `(h, g)` 候选对按 `(是否精确 req 匹配, delta 升序)` 排序，**贪心 1:1 独占配对**：每个 `h` 和每个 `g.route_id` 最多被使用一次（配对成功的 `g` 立即从候选池移除，并记入短期 `consumedRouteIds` 防下一轮重复配给另一条 Hub 记录）。
3. **拼装 `route` 摘要并脱敏**：
   - 从 ledger 行 `g` 获取 `provider, providerName, model, req, served, swapped, ep, ttft_ms`；裸 `model` 拼成规范目标 ID：`targetModel = g.model.includes("/") ? g.model : (g.provider ? g.provider + "/" + g.model : g.model)`（若上游 `served` 能提供更准 slug，则把 `served` 单独展示）。
   - 若 `g.route_id` 在 `/v1/magpie/trace` 结果 `T` 中找到（用 Map 索引）：
     - `group`：若 `T.group` 存在或 `req` 以 `auto/`、`group/` 开头 → `kind = "group"`，`group = { id, ref: T.group?.ref || req, name, routing: T.group?.routing || "" }`（若仅由 `req` 前缀推断出 group，标 `partial: true`；`routing` 未知时不默认编造，留空或读本地 `providers.json` `groups` 补全 `routing`）。
     - `tries`：映射为最多 5 条 `{ provider, model, status, ms }`（**丢弃 `id/who/account` 等含账号邮箱字段**）；`retries = max(0, triesCount - 1)`（注意：`tries` 里也可能有同账号重试，定义为“上游尝试次数 - 1”，UI 文案统一用「重试/切换 N 次」或「尝试 N 次」更准确；设计文案用 **`尝试 N 次` / `重试 N 次`**，避免承诺一定是跨供应商切换）。
     - `affinity`：仅保留 `{ kept: !!T.affinity?.kept, why: String(T.affinity?.why || "") }`。
   - 若 `trace` 已被挤出（60 条窗口之外的较老请求），降级仅用 ledger 信息，`kind` 按 `auto|group/` 前缀判断，`tries` 缺省为 `[]`，仍如实展示 `provider` / `targetModel` / `ep`！
   - `providers.json` 本地补充：`group.routing` 在 trace 缺失时可只读 `~/.config/magpie/providers.json` 的 `groups` 做只读映射补全（`models.mjs` 已有读取 `providers.json` 的模式，注意缓存 30s，避免每次同步读盘解析）。

### 5.3 `requests` 行新增字段 Schema（向后兼容）

所有旧字段保持不变；新增可选字段：

```jsonc
// snapshot.requests[i]（仅示意，真实数据中 route 可能为 null 或 enrichStatus=partial）
{
  "t": "2026-12-28T00:51:10.124Z",
  "keyId": "9fa3...",
  "keyName": "DSH",
  "model": "auto/deepseek-v4.1-flash",   // Hub 入口模型（别名改写后），保持不变
  "status": 200,
  "ms": 3111,
  "path": "/v1/responses",
  // ↓↓↓ 新增（v3.6.0）↓↓↓
  "forwarded": true,                      // 是否真正转发给了 3425（false 表示 Hub 本地拒绝）
  "route": {
    "enrichStatus": "ok",                 // ok | partial | pending | not_forwarded | unmatched | unavailable
    "source": "ledger+trace",             // header | ledger+trace | ledger
    "routeId": 1798418650457,
    "kind": "group",                      // group | model
    "asked": "auto/deepseek-v4.1-flash",  // 发给网关的 model
    "group": {
      "id": "auto-deepseek-v4-1-flash",
      "ref": "auto/deepseek-v4.1-flash",
      "name": "DeepSeek V4.1 Flash",
      "routing": ""                       // "free" 表示免费路由
    },
    "provider": "tencent",
    "providerName": "腾讯 Copilot",
    "targetModel": "tencent/deepseek-v4.1-flash",
    "served": "deepseek-v4.1-flash",
    "swapped": false,
    "ep": "/v1/responses → /v1/chat/completions",
    "ttftMs": 1390,
    "retries": 0,                         // 实际尝试次数 - 1（>=0）
    "tries": [
      { "provider": "tencent", "model": "deepseek-v4.1-flash", "status": 200, "ms": 3095 }
    ],
    "affinity": { "kept": true, "why": "turn" }
  }
}
```

未匹配到网关台账的已转发请求：`route = { enrichStatus: "pending" }`（最近 30s 内，表示可能台账尚未落盘或仍在流式输出中——注意 Hub 的 `ms` 是整段流读完时间，网关 ledger 也是流结束后落账，因此**流式进行中 Hub 本就不会产生新 JSONL 行**，`pending` 窗口设 20s 足够覆盖延迟落盘）或 `"unmatched"`（超过 20s 仍未匹配上，例如网关重启清空了内存 trace 或台账接口不可用）。
如果网关拉取接口连续失败（如 `ECONNREFUSED`），`page.mjs` 快照可在 `stats.routeSync = { ok: false, lastError: "...", updatedAt }` 暴露状态，图例角落显示灰色小字「网关路由同步暂不可用」，不弹阻断式报错。

### 5.4 隐私与安全边界

1. **绝不写入快照的字段**：`providerAccount`、`who`（如 `smr1995102222@gmail.com`）、完整 `account`（`provider/accountId`）、`order` 里的 `who`、任何 `ph-` 密钥与 hash。`tries` 只抽取 `provider, model, status, ms`。
2. `routeId`、`session`：`routeId` 只是本机自增关联整数，不含敏感信息，但组件页面也无需展示，仅放在内部或省略；`session` 会话 UUID **不放进 `route` 摘要**（非必要不采集）。
3. 网关只读请求目标写死为 `GATEWAY_HOST (127.0.0.1)` + `PORTAL_HUB_GATEWAY_PORT (3425)`，不接受外部 URL 配置，避免 SSRF；请求头不带用户 `ph-` 密钥、不转发外部 Cookie。
4. `~/.cache/magpie/portal-hub-routes.json` 同样不含账号邮箱，原子写，体积上限约 500 条（< 300 KB）。

### 5.5 性能与生命周期约束

- 超时：每次网关 HTTP 读取 `timeout = 800ms`，超时立即 `destroy()`；`agent` 复用 `keepAlive` 连接（`maxSockets: 4`）。
- 退避：连续失败 3 次后轮询间隔从 4s 退避到 15s，成功后恢复 4s。
- 缓存上限：内存匹配表最多 1000 条键、消费记录 `consumedRouteIds` 用 LRU 上限 2000 个；定时器全部 `unref()`，并在 `dispose` / `stopProxy` 中 `clearInterval`（遵守项目红线：不泄漏定时器、不阻碍 Magpie 宿主退出与热重载）。
- 与热重载共存：Magpie 更新/重载插件时旧进程先关闭，`portal-hub-routes.json` 让新进程启动后立刻恢复最近 500 条路由对应关系，无需重算或重复拉取历史。

---

## 6. 兼容性与测试影响评估（重要）

现有 `test/page.test.mjs`（L596–L762）对旧 SignalRiver 语义有硬编码断言，实施时必须同步更新，**不能偷偷留旧行为**：

| 现有测试断言 | 改造后处理 |
|---|---|
| `model.bundles.filter(b => b.kept).length === 2`（Top 2 过闸） | **修改断言**：所有含准入请求的束默认可通过；测试改为构造 1 条 `forwarded:false, status:403` 记录，断言对应 strand 的 `admitted === false`、其余 200 请求 `admitted === true` |
| `layout.gateX === 900 * 0.625`、`outX === 0.80W`、`outY === 320 * 0.42` | **更新几何常量断言**为新设计值（如 `gateX = 0.20W`、`routeX = 0.43W`、`provX = 0.68W`） |
| `hitTestRiver` 的 `region === "converged"`（注释 50%W 前/后）与 `未入选` 文案 | 更新为新的四段 `region`（`source` / `dropped` / `route-node` / `provider` 等）与「未过 Hub 准入」文案；保留导出函数签名不变 |
| `modelColorAt` 24 色不重复、主题色解析、`page/index.html` 先引 `signal-river.js` 后引 `app.js` | **全部保留不变**，继续通过 |
| `buildPageSnapshot()` 的 `requests` 数量、噪声折叠、`logs-clear` 清空 | 保持不变；`logs-clear` 时同步清理 `route-ledger` 内存 overlay（或保留 overlay 无害，因为 `recentCalls` 已空，建议一并 `resetRouteLedgerCache()` 保持干净） |

新增测试文件 `test/route-ledger.test.mjs`（纳入 `package.json` `scripts.test`）：
- 时间+模型 1:1 匹配（含 5–15ms 偏差、并发同模型多条、防止同一个 `route_id` 被两条 Hub 记录重复消费）；
- 本地 `forwarded:false` 403/401 绝不匹配网关 ledger；
- `tries` 脱敏断言：输入带 `who: "a@b.com"` / `account` 的 trace fixture，断言输出 JSON 字符串中不含 `a@b.com`；
- 网关超时/500/返回非 JSON 时不抛错、不影响 `buildPageSnapshot()` 返回基础 `requests`；
- 别名映射场景：Hub 收到 `my-alias` 改写为 `auto/hy4.1-flash` 后，`h.model` 与 `g.req` 正常匹配，同时 UI 能展示 `requestedModel`。

---

## 7. 实施分期建议

### P0（本次「改成现在请求的路由架构」核心交付）
1. 新增 `route-ledger.mjs`（定时只读拉取 `usage/requests` + `trace`、1:1 匹配、脱敏、JSON 持久化与 `overlayRoutes()`）。
2. `proxy.mjs`：本地拦截分支补 `forwarded: false`；响应回调探测 `x-magpie-route` 若有则透传给 `recordCall`；启动/停止钩子接入 `startRouteLedger` / `stopRouteLedger`。
3. `requests.mjs`：`recordCall` 支持可选 `forwarded`、`routeId` 落盘；`toCsv` 增加 `provider / targetModel / served` 列（追加在末尾，不影响前列）。
4. `page.mjs`：`buildPageSnapshot()` 合并 `route` 字段与 `stats.routeSync` 摘要。
5. `page/signal-river.js`：实现 §4 的 RouteFlow 布局、双色渐变分流、真实准入闸、路由节点/供应商节点命中、右侧独立信息栏 DOM 调整与降级模式。
6. `page/app.js` + `page/style.css`：更新右侧轮播结构（双行路径 + 徽标）、`requestRows` 路由链展示、日志页 5 个筛选胶囊、`.river-spot` 防重叠布局。
7. 更新 `test/page.test.mjs`、新增 `test/route-ledger.test.mjs`，全量跑通 `npm test`；更新 `CHANGELOG.md` 与 `README.md`。

### P1（后续可选增强）
- 独立本地面板（`panel.mjs`）日志表同步展示供应商/目标模型列及 `/api/requests` 路由 overlay；
- 流式进行中「在途路由」实时显示：结合 `GET /v1/magpie/route-events/snapshot`（实测返回 `routes: [{ id, agent, provider, model, attempt, fallback, phase, ttft_ms }]`）在河流右段绘制“正在流动”的呼吸粒子；
- 供应商束点击后下钻：弹出该供应商最近请求与成功率小弹窗。

---

## 8. 验收标准

1. **真实链路一致性**：客户端请求 `auto/deepseek-v4.1-flash` 经隧道返回 200 后，5–10 秒内在看板「最近请求」与右侧轮播中能看到实际落地供应商（如 `deepseek-ai` 或 `tencent`）与 `ep` 转换链；不再出现成功 200 请求被标为「未入选」而消失的情况。
2. **准入闸语义真实**：关闭某模型白名单后用该模型调用，新流在 Hub 准入闸（`x=0.20W`）处以 403 警示色渐隐，Tooltip 显示白名单拒绝，且不占用任何网关 `route_id` 匹配。
3. **路由组与直连区分**：`group/...` 或 `auto/...` 节点显示路由组标识与成员/策略徽标，扇出到多个供应商束；直连 `provider/model` 请求显示直连路径。
4. **零文字压线与主题适配**：桌面宽度（≥720px）下右侧轮播信息区与所有主流线几何无重叠（DOM `getBoundingClientRect` 不与 `x > routeX` 的主汇聚曲线重叠）；浅色/深色主题切换后颜色对比度正常。
5. **降级诚实**：把 `PORTAL_HUB_GATEWAY_PORT` 指向不可用端口启动隔离测试时，页面正常渲染，无未捕获异常，流线不伪造供应商，提示「仅展示入口视角」；无 `route` 字段的旧版 JSONL 日志正常显示。
6. **隐私与性能红线**：`page/data.js` 与 `/api/requests` 中搜索不到测试用的账号邮箱字符串；`proxy.mjs` 转发与 TTFT 耗时不受路由补全影响；`npm test` 全绿。

---

## 9. 待确认决策（评审时请拍板）

1. **右半段汇聚粒度**：按**供应商 `provider`** 聚成 4–7 条主色带（画面最干净，推荐），还是按 **`provider/model` 完整模型 ID** 分束（目标模型更多时束数会增加，但可直接读出落地模型名，超 7 个合并「其他」）？设计稿默认：**主束按供应商聚合、轮播与明细精确到 `provider/model`**。
2. **卡片高度**：看板「最近请求」紧凑画布高度从 `236px` 微调到 `248px`（容纳底部 4 段阶段刻度）是否可接受？若希望保持 236px 不变，阶段刻度可改为悬停/图例行内展示。
3. **页面动作零新增**：P0 确认只依赖后台 4s 拉取 + 5s 快照刷新（避免 `magpie.options` 触发插件宿主重载），不在页面上放「立即同步路由」按钮。
