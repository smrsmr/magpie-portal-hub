# 更新记录

## 3.8.2 — 2026-12-28

**修复独立面板更新 cloudflared 报 `EPERM: operation not permitted, rename` 的问题**

- **根因**：Windows 上正在运行的 `cloudflared.exe` 会被锁住（本机为 `Cloudflared` Windows 服务运行 `~/.cache/magpie/cloudflared.exe`）。旧实现先 `rmSync` 再 `renameSync`，`rmSync` 的失败被 `try/catch` 静默吞掉，随后 `renameSync(tmp, CF_INSTALL_PATH)` 抛出 `EPERM`，更新失败且只显示原始错误。
- **原子替换与占用处理（`panel.mjs` / `cfservice.mjs` / `tunnel.mjs`）**：改为直接 `renameSync` 原子覆盖（不再预先删除旧二进制）；Windows 上遇到 `EPERM/EBUSY/EACCES` 时，先停止本插件拉起的临时隧道并重试；仍被占用则检查 `cloudflared` 服务是否引用目标路径，必要时停止服务 → 替换 → 重启服务。非管理员环境通过一次 UAC 提权脚本（新增 `upgrade` 动作）完成三步，避免两次弹窗；取消授权或仍被其它进程占用时保留原文件、清理 `.download` 并返回明确中文错误。
- **更新状态与文案（`panel.mjs` / `cfservice.mjs`）**：安装/更新完成后立即刷新版本状态，消除「有新版本」横幅；更新弹窗区分「更新 cloudflared / 安装 cloudflared」及对应完成提示；同时修复提权助手脚本外层异常分支中无效的 PowerShell `String(...)` 写法。
- **测试与文档**：新增 `test/cf-upgrade.test.mjs`（服务 ImagePath 匹配、直接替换、`upgrade` 助手脚本、被占用时保留原文件与明确报错）；版本升至 `3.8.2`，`README.md` 与 `CHANGELOG.md` 同步更新。

## 3.8.1 — 2026-12-28

**修复 AI 测评在 Magpie 重载插件时误报「提交失败：未能确认写入结果」与「上次请求中断」**

- **根因**：页面通过 `magpie.options.set({ request })` 提交 `ai-review` 会触发 Magpie 重载插件，本机重载耗时可能超过原 10 秒写入确认超时；同时旧实现把模型调用放在页面请求处理流程内，分析期间一旦再次重载，新实例看到同 id pending 就写入「上次请求中断」回执并锁定页面，重试按钮被禁用。
- **异步后台分析（`page.mjs`）**：`ai-review` 动作改为立即完成统计收集并返回「AI 测评已开始，正在分析…」回执，模型调用在后台执行，不再长时间占用页面请求 pending；快照 `aiReview.running / last / error` 持续更新进度与结果。
- **插件重载自动续跑（`page.mjs`）**：`startPageBridge` 启动后检查残留的 `running` 状态（120 秒内）并用同一请求 id 自动续跑（最多恢复 2 次，超过后诚实写入错误）；`handlePageRequestNow` 对同 id 的 `ai-review` pending 不再写「中断」失败回执，而是复用已有 running / 结果或自动续跑。
- **提交超时与锁定处理（`page/requests.js` / `page/app.js`）**：`PHRequests.send()` 支持单次 `timeoutMs`（AI 测评用 30 秒）并新增 `clearPending()`；写入未确认时弹窗保持分析中并提示「写入结果待确认」而不是直接判失败；迟到的写入超时不会覆盖已到达的回执或报告；长时间未确认/分析超时后展示错误并额外提供「检查状态」「解除锁定」按钮。
- **测试与文档**：`test/page.test.mjs` 新增 `startAiReviewJob` 后台完成、`recoverAiReviewJob` 续跑 / 多次中断停止、同 id pending 不判中断、`requests.js clearPending` 用例；版本升至 `3.8.1`，`README.md` 与 `CHANGELOG.md` 同步更新。

## 3.8.0 — 2026-12-28

**「真实请求耗时」卡片新增 AI 测评：自动使用网关默认路由模型分析延迟并生成报告**

- **入口与交互（`page/app.js` / `page/index.html` / `page/style.css`）**：真实请求耗时卡片标题栏新增橙色「AI 测评」按钮，点击后弹出三步分析弹窗（收集请求统计 → 调用本地模型分析 → 生成测评报告）；报告展示总体评级（优秀 / 良好 / 一般 / 需关注）与结论、延迟构成条（TTFT vs 生成阶段）、关键因子（P50 / TTFT / 重试切换，对比上一窗口）、慢请求归因 Top 3（时间 / 路由 / 实际供应商 / 耗时 / TTFT / 输出 tokens / 标记）、优化建议、隐私与模型说明；支持复制报告、重新测评、查看上次报告；卡片摘要右侧显示「上次 AI 测评 · X 前 · 评级 Y」。
- **自动使用网关默认模型（`page.mjs`）**：页面不提供模型选择器；后端读取本机网关 `/v1/models`，自动选择首个 `auto/` 默认路由组（由 Magpie 在组内自动选择实际模型与供应商），直连本机 `127.0.0.1:3425/v1/chat/completions`（不经过公网隧道，不进入 Hub 请求日志）；`PORTAL_HUB_AI_MODEL` 可覆盖入口模型（仅高级 / 测试用）。
- **脱敏统计与本地兜底（`page.mjs`）**：新增导出 `buildAiReviewSummary()` / `buildAiReviewPrompt()` / `parseAiReviewJson()` / `buildAiReviewReport()` / `resolveGatewayDefaultModel()` / `callGatewayAiReview()` / `runAiReviewNow()`；仅向模型发送脱敏统计摘要（模型名、路由组 / 供应商、耗时分位、状态码分布、重试 / 切换、token 区间、链路探测均值），不含密钥、IP、UA、请求内容与账号信息；报告数值（分位、TTFT、慢请求表、上一窗口对比）全部来自本地日志统计，模型只负责定性结论、归因说明与建议；模型输出无法解析时降级为本地统计报告并标注 `degraded`。
- **状态与失败降级（`page.mjs`）**：新增页面动作 `ai-review`（前端固定分析最近 15 分钟窗口，后端校验窗口 60 / 300 / 900 秒），分析阶段（collect / analyze / report）与结果缓存到 `~/.cache/magpie/portal-hub-ai-review.json`（无凭据），快照新增 `aiReview` 字段（`running` / `last` / `error`）；当前窗口无请求时如实提示「无请求（空闲）」且不调用模型；本地网关不可用、超时或默认路由无可用模型时展示失败弹窗与重试，保留上次成功报告，不影响代理转发与页面其它功能。
- **主题对比度修复（`page/style.css`）**：为 `html[data-theme="dark"]` 补充 `--bg` / `--fg` 默认值，宿主未注入 `--magpie-*` 时弹窗与卡片文字仍保持足够对比度。
- **测试与文档**：`test/page.test.mjs` 新增 `ai-review` 参数校验、摘要统计与脱敏、AI JSON 解析与报告合并 / 兜底、网关默认模型选择与真实调用 mock、空闲 / 网关不可用 / 无模型 / 非 JSON 降级、页面资源静态断言；版本升至 `3.8.0`，`README.md` 与 `CHANGELOG.md` 同步更新。

## 3.7.0 — 2026-12-28

**看板默认展示「真实请求耗时」，原健康探针更名为「隧道链路探测」**

- **双视图切换（`page/app.js` / `page/style.css`）**：原「隧道网络 · 实时波动」卡片改为可切换双视图，默认展示「真实请求耗时」，右上角分段按钮可随时切到「隧道链路探测」（原 `/portal-hub/health` 健康探测，改名为「隧道链路探测」）；60s / 5m / 15m 时间窗与悬停提示两种视图共享。
- **真实请求耗时视图**：基于 `portal-hub-requests.jsonl` 非噪声请求日志绘制端到端延迟曲线与 TTFT 虚线与失败红点；摘要展示成功且已转发请求的平均端到端延迟（大字）、P50 / P95、TTFT 均值、成功率和请求数。端到端分位数只统计成功（2xx/3xx）且已转发请求；成功率 = 成功数 / 已完成数（排除 499 取消与扫描噪声，本地拦截计入失败）；TTFT 仅使用已匹配网关路由台账且 `ttft_ms > 0` 的成功请求。空闲或窗口内无请求时如实显示「无请求（空闲）」，不回退展示健康探测数据。
- **快照与统计（`page.mjs`）**：新增导出 `summarizeRequestLatency()` 与快照 `requestLatency` 字段（最近 15 分钟 + 1 分钟缓冲、最多 800 条脱敏计时样本 `{t, ms, status, ok, forwarded, ttftMs}`，不含密钥 / IP / UA / 模型名），并预计算 `60 / 300 / 900` 三个窗口的统计；原 `net` 字段保持不变。
- **测试与文档**：`test/page.test.mjs` 新增 `summarizeRequestLatency` 统计 / 空闲用例、快照脱敏与窗口断言、双视图静态集成断言；版本升至 `3.7.0`，`README.md` 与 `CHANGELOG.md` 同步更新。

## 3.6.0 — 2026-12-28

**「最近请求」改造为当前 Magpie 路由架构（RouteFlow 四段路由流 + 旁路路由台账补全）**

- **视觉与语义重构（`page/signal-river.js`）**：移除按入口模型固定只放行 Top-2 的假闸门；改为四段真实链路：客户端入口 → Hub 准入闸（20%W，仅 `forwarded:false` 的 401/403/413/上传 499 拦截以警示色终止）→ Magpie 路由层（43%W，区分路由组 `auto/` / `group/`、免费路由与直连模型，并展示路由节点）→ 实际上游模型（67%W，从入口色渐变到供应商色并汇聚到新的「上游模型」芯片星芒图标）。未解析路由时诚实降级为「仅入口视角」，不伪造供应商。
- **右侧独立轮播与防压线（`page/signal-river.js` / `page/style.css`）**：`.river-spot` 改为独立右栏（桌面 248px，窄屏堆叠），双行展示「入口模型 → 实际 `provider/model`」、协议转换 `ep`、TTFT 与「路由组 / 免费 / 粘性 / 尝试 N 次」徽标；移除压在流线上的旧绝对定位。
- **路由台账旁路补全（新增 `route-ledger.mjs`）**：反代流式转发主链路零阻塞；后台只读拉取网关 `/v1/magpie/usage/requests` 与 `/v1/magpie/trace`（3s 超时，空闲 20s / 活跃 4s 同步，连续失败退避），按显式 `x-magpie-route` 或「入口模型 + 完成时间（≤1.5s）」1:1 独占匹配；严格脱敏（不输出 `who` / `providerAccount` / `account` / `session`），原子写入 `~/.cache/magpie/portal-hub-routes.json` 供重启恢复；网关不可达时降级标注。
- **反代与快照（`proxy.mjs` / `requests.mjs` / `page.mjs` / `panel.mjs`）**：本地拦截分支记录 `forwarded:false` 与拒绝原因 `error`；响应回调探测 `x-magpie-route`；`recordCall` 持久化 `forwarded` / `routeId`；`buildPageSnapshot()` 与面板 `/api/requests` 合并 `route` 字段并暴露 `stats.routeSync`；CSV 导出追加 `provider` / `targetModel` / `served` 列；`logs-clear` 同步清理路由缓存。
- **页面交互（`page/app.js`）**：看板与日志新增路由筛选胶囊（全部 / 路由组 / 直连 / 重试切换 / 异常被拒）；明细行与日志卡改为展示 `入口模型 → 实际目标模型` 路由链与 `ep` / TTFT / tokens 信息；副标题汇总路由组命中与重试次数。
- **测试**：新增 `test/route-ledger.test.mjs`（脱敏、1:1 匹配、本地拦截不误配、持久化幂等、失败降级），更新 `test/page.test.mjs` 覆盖四段布局与新命中语义；`npm test` 共 130 项全部通过；已用本机 Magpie 网关实测关联 12/12 条最近请求。
- **公网扫描噪声折叠（`requests.mjs`）**：新增 `isScannerProbe()`，将未携带有效 `ph-` 密钥（401 / `keyId` 为空）且访问非 `/v1`、`/api` 业务路径的探测请求（如 `/.git/config`、`/.svn/*`、`/.hg/store/requires`、`/.env`、`/wp-*` 及随机路径）归入 `isNoiseCall()` 噪声；页面看板 / 日志与面板「折叠噪声」自动过滤，看板副标题同步显示 `已折叠噪声 N`；真实 `/v1/*` 401 与有效密钥的 401 仍保留可见。

## 3.5.3 — 2026-12-27

**隧道网络波动采样改用优选入口地址**

- **探测目标优先优选地址**：`page.mjs` 新增 `preferredNetBaseFromConfig()` 与 `currentNetBaseUrl(cfg)`；每 5 秒一次的 `/portal-hub/health` 采样地址优先级改为：`preferredIps.host`（优选入口，如 `api.cf.tigerflying.top`）→ `syncConfig.bindings.preferredHost` → 永久域名 / 隧道地址；Gradio 模式仍探测 Gradio 地址。未配置优选入口时保持原有行为。
- **看板展示**：快照 `net.source` 与实际探测目标一致，「隧道网络 · 实时波动」副标题自动显示优选入口域名（如 `api.cf.tigerflying.top`）。
- **测试**：`test/page.test.mjs` 新增优选地址解析与采样目标用例，`npm test` 共 127 项全部通过；版本升至 `3.5.3`。

## 3.5.2 — 2026-12-27

**移除「边缘 IP 优选」页面 / 面板卡片，cloudflared 边缘按默认即可**

- **页面与面板**：Magpie 页面「服务」页不再渲染「边缘 IP 优选」卡片（移除 `buildEdgeCard`、测速结果列表与 `edge-speedtest` / `edge-config` 页面动作入口）；看板「边缘与反代」磁贴不再展示边缘优选状态行；本地面板移除 `#edge-block` 表单与 `renderEdge` 渲染 / 事件处理（后端 `/api/edge/*` 与 `edge.mjs` 测速函数保留兼容）。
- **历史配置自动恢复默认**：新增 `resetLegacyEdgePreference()`（`edge.mjs`），插件启动时自动把 `edgeConfig` 迁回默认（`protocol=auto`、`ipVersion=auto`、无固定 region1/region2 IP），并去除 `~/.cloudflared/config.yml` 顶层的 `protocol` / `edge-ip-version`；hosts 托管块与 SYSTEM 配置中的固定映射在下次「修复服务」提权时自动清除。
- **测试与文档**：`test/edge.test.mjs` 增至 8 项（新增历史配置迁移与页面 / 面板不再渲染边缘优选卡片的静态断言），`npm test` 全部通过；版本升至 `3.5.2`。

## 3.5.1 — 2026-12-27

**客户端优选 IP 巡检抗抖动修复（避免瞬时 timeout / 502 误报并自动清除陈旧告警）**

- **巡检重试与超时**：`checkPreferredIps` 默认超时由 2500ms 提高到 4000ms，单个 IP 失败或明显偏慢（默认阈值 2000ms / 基线 2.2 倍）自动重试一次（间隔 250ms）并取最快成功结果，各 IP 并发探测并保留输入顺序；避免 Cloudflare 隧道链路瞬时抖动导致一条 timeout 或一次慢响应就把优选 IP 标为异常。
- **区分 5xx 与不可达**：HTTP 5xx（如 Cloudflare 502）归类为 `preferred_ip_origin_error`，提示“边缘可连通，疑似隧道 / 源站异常”，不再误报为“优选 IP 不可达”。
- **清除陈旧告警**：`savePreferredIpsConfig` 仅在域名与 IP 列表都未变化时保留上次巡检结果；列表变化时清空旧基线 / `lastCheckAt` / `lastCheckOk` / `alerts`；自动填充（`discover.mjs`）与自动刷新优选 IP（`sync.mjs` `maybeAutoRefreshPreferred`）更新 `preferredIps` 时同样清空旧告警；`startPreferredIpWatch` 启动 15 秒后对超过 5 分钟未巡检的配置补查一次（`PORTAL_HUB_PREFERRED_START_MS` 可调），已恢复的告警会自动消失。
- **测试与文档**：`test/client-edge.test.mjs` 增至 8 项（新增瞬时失败重试、502 分类、列表变更清告警、启动补查用例），`npm test` 共 124 项全部通过；版本升至 `3.5.1`。

## 3.5.0 — 2026-12-27

**同步连接简化为 API 令牌（移除 Cloudflare OAuth 2.0 + PKCE）**

- **统一使用 API 令牌**：Cloudflare 连接改为仅使用最小权限 API Token（`/user/tokens/verify` 校验 + Bearer 认证），不再提供浏览器 OAuth 2.0 + PKCE 授权；移除后端 OAuth 会话 / 回调 / token 交换（`accounts.mjs` 的 `createOAuthSession` / `consumeOAuthSession` / `oauthConfig`、`control.mjs` 的 `startAccountConnectNow` / `handleOAuthCallbackNow`、`providers/cloudflare.mjs` 的 OAuth 分支）；`getAccountsOverview()` 不再返回 `oauth` 字段。
- **移除 OAuth 路由与环境变量**：删除 `POST /api/accounts/connect/start`、`GET /oauth/cloudflare/callback` 与 `PORTAL_HUB_CF_OAUTH_*`；本地面板「账号与自动同步」卡片只保留 Cloudflare API Token 输入框与「连接 Cloudflare」按钮。
- **页面与文案**：页面「登录 Cloudflare」弹窗与首次连接向导不再出现 OAuth 按钮 / `PORTAL_HUB_CF_OAUTH_CLIENT_ID` 说明，统一为「打开本地面板填写 API Token」；`sync-connect` 动作始终只打开本地面板并提示填写对应 API Token / API 凭据（页面本身仍不收集凭据）；「本地凭据与同步边界」弹窗与「仅留本机」标签更新为 API 令牌说明（不再出现 OAuth 2.0 + PKCE）。
- **测试与文档**：`test/sync-autofill.test.mjs` 的 OAuth 用例替换为「Cloudflare 仅 API Token 连接」用例（校验 `/user/tokens/verify`、Bearer 头、脱敏存储、OAuth 相关导出已移除），新增页面 / 面板不含 OAuth 登录的静态断言；`npm test` 共 121 项全部通过；版本升至 `3.5.0`。

## 3.4.0 — 2026-12-27

**同步边界补齐（propagating 宽限期 / NS 委派保护）与多账号 / 向导体验完善**

- **`propagating` 解析生效宽限期**：优选 A 记录写入成功但公共 DoH 尚未刷新时，整体状态与资源状态标为 `propagating`（「已写入 DNS，等待解析生效（TTL 60 秒）」），台账记录 `stage=propagating` 与 `propagatingSince`；宽限期（默认 90 秒，`PORTAL_HUB_SYNC_PROPAGATE_GRACE_MS`）内再次巡检不重复写入，DoH 生效后自动清除标记回到 `synced`，宽限期过后按 API 回读结果视为已同步；每 15 秒提前轮询（`PORTAL_HUB_SYNC_PROPAGATE_POLL_MS`），页面/面板状态表、角标、横幅、通知与看板主按钮均支持。
- **NS 未委派保护**：同步对账前在线校验 DNS zone 的 NS 委派（ClouDNS 等提供 `getZoneNs` 的适配器）；若当前 NS 未委派到该服务商，该 zone 的 A 记录写入标为 `blocked` 并给出当前 NS 清单与委派说明（不阻塞账号保存与发现；离线校验失败时不阻塞；`PORTAL_HUB_SYNC_NS_CHECK=0` 可关闭）；概览新增 `ns` 字段。
- **多账号 / 多 zone 界面补齐**：设置页账号卡展示同一服务商下的附加账号（可单独断开）并提供「添加其他账号」入口；本地面板新增「连接时追加为新账号」勾选（Cloudflare / ClouDNS / DNSPod / 阿里云 / DigitalOcean 全部生效），不再只能覆盖同服务商账号。
- **首次连接向导完善**：第 2 步展示命名隧道绑定情况并提供「从 Cloudflare 选择主域名」（直接写入主域名建议）；第 4 步内联展示本机 → 账号发现差异清单，主按钮改为「开启自动同步并应用 N 项变更」（新增项采用发现值、已有不同值默认保留本机）。
- **细节提示**：Cloudflare API Token 权限不足 / 失效错误信息直接列出所需权限（Zone:Read、DNS:Edit、Cloudflare Tunnel:Edit、SSL and Certificates:Edit）；自动填充弹窗对 ClouDNS 免费版根域 CNAME 限制给出显式提示。
- **测试**：`test/sync-p2.test.mjs` 增至 9 项（新增 propagating 宽限期、NS 委派保护、多账号 addNew 与界面接线测试），`npm test` 共 121 项全部通过；版本升至 `3.4.0`。

## 3.3.0 — 2026-12-27

**账号同步完善（P1）与进阶能力（P2）**

- **更多 DNS 服务商（P1 / P2）**：新增 `providers/dnspod.mjs`（DNSPod Token API `login_token`，最低 TTL 600 钳制）、`providers/aliyun.mjs`（阿里云云解析 RPC，HMAC-SHA1 签名，最低 TTL 600）与 `providers/digitalocean.mjs`（DigitalOcean REST v2 Bearer Token，最低 TTL 30）；注册表 `providers/registry.mjs` 统一暴露 `minTtl` 元数据，同步引擎按服务商自动钳制 TTL，账号中心 / 控制编排 / 面板 / 页面全部支持连接与绑定这些服务商。
- **同步历史回滚（P1）**：同步引擎为每次 run 记录可回滚日志（最多 20 次），支持 `POST /api/sync/rollback`、页面 `sync-rollback` 动作与历史行内「回滚」按钮；回滚会校验记录仍托管且仍处于本次写入后的状态，再撤销新建 / 恢复旧值（A 集合先加后删 + 回读校验），并追加一条 `rollback` 历史与通知；首次接管 / 冲突替换 / 删除 / SaaS 变更标注为不可回滚。
- **自动刷新优选 IP 后同步（P1）**：设置开启 `autoRefreshPreferred` 后，巡检先扫描更优 IP（15 分钟冷却、需优于基线 15% 才替换，Top 3），更新本机 `preferredIps` 并持久化，再以 `auto-refresh` 触发同步；环境变量 `PORTAL_HUB_SYNC_REFRESH_COOLDOWN_MS` / `PORTAL_HUB_SYNC_REFRESH_IMPROVE_RATIO` 可调。
- **通知中心与宿主提醒（P1）**：新增本机通知存储（`portal-hub-sync-notifications.json`，无凭据，状态类去重），在登录失效、冲突、等待证书、阻塞、失败、自动刷新、自动填充、回滚时写入通知，并通过 `setSyncNotifier` 调用 Magpie 宿主 toast；页面顶栏新增铃铛按钮与未读角标、`sync-notify-read` 动作，面板同步卡片展示通知与「全部标为已读」；新增 `GET /api/sync/notifications`、`POST /api/sync/notifications/read`。
- **健壮性（P1）**：`429 / 5xx / 网络错误` 指数退避重试（5s → 15s → 60s → 300s，定时触发退避期跳过、手动 force 立即重试）；等待 Cloudflare 证书按 10s → 30s → 1m → 5m 退避轮询；同一 A 集合 24 小时内被反复改回 ≥ 3 次暂停自动修复并提示（手动可继续一次）；ClouDNS 发现阶段在线校验 NS 委派（不阻塞）；断开账号支持「托管资源清理计划 + 二次确认」（仅列出并删除 Hub 托管记录，绝不触碰未托管记录）。
- **资源发现增强（P1）**：`deriveAutoFill` 跳过指向其它隧道的 CNAME、通配符 CNAME 仅记录在 `candidate.wildcards` 不自动生成 ingress、识别 `portal-hub / hub-ingress` 注释作为备注、优选入口优先 `api.*` 且 A 记录最多的主机；首次连接向导改为 4 步进度条向导（登录 Cloudflare → 选择域名与隧道 → 登录 DNS 账号 → 预览并开启同步）。
- **进阶能力（P2）**：同步窗口（`syncConfig.window`，支持跨午夜，自动触发窗口外延后到窗口开始，手动同步不受限）与写入限速（`syncConfig.writeGapMs`，默认 60ms，`PORTAL_HUB_SYNC_WRITE_GAP_MS` 可覆盖）；按资源粒度同步策略（`auto / notify / manual`，`sync-resource` 的 `policy` 操作，页面资源行与面板下拉切换）；多账号 / 多 zone 绑定（账号文件支持 `addNew` / 显式 `id` 追加多账号，`bindings.cloudflareAccountId` / `dnsAccountId` / `zoneName` / `dnsZone` 选择绑定，设置页提供绑定下拉）；拓扑 / 排障文档自动生成（`topology.mjs`，`GET /api/sync/topology`、页面 `sync-topology` 动作与弹窗复制，同时写入 `~/.cache/magpie/portal-hub-topology.md`，文档绝不含凭据）。
- **面板与页面**：面板「账号与自动同步」卡片新增 DNSPod / 阿里云 / DigitalOcean 凭据表单、同步窗口与写入限速设置、资源策略下拉、通知列表、带回滚按钮的同步历史、拓扑文档下载、断开清理计划确认；页面同步页与设置页新增同步窗口 / 写入限速 / 账号与 Zone 绑定 / 拓扑文档弹窗 / 资源策略选择。
- **测试与文档**：新增 `test/sync-p1.test.mjs`（13 项）与 `test/sync-p2.test.mjs`（6 项）；`npm test` 纳入全部套件；版本升至 `3.3.0`。

## 3.2.0 — 2026-12-27

**账号登录、只读自动填充与 DNS / SaaS 持续同步**

- **账号中心（仅本机凭据）**：新增 `accounts.mjs`，Cloudflare / ClouDNS 登录凭据只保存在 `~/.config/magpie/portal-hub-accounts.json`（`0600` 原子写），不进入插件目录、页面快照、配置导出、日志、错误信息或任何云端；对外只输出脱敏账号摘要（`id / provider / label / authType / status / zones / scopes / lastVerifiedAt`）。**不做云端配置备份 / 同步通道**（无 `configDoc` / KV / R2 / Gist）。
- **服务商适配器**：新增 `providers/cloudflare.mjs`、`providers/clouddns.mjs` 与 `providers/registry.mjs`；Cloudflare 支持 OAuth 2.0 + PKCE（授权码、一次性 state、10 分钟有效）与最小权限 API Token 备用、zone / 隧道 / DNS CRUD、Fallback Origin / Custom Hostname；ClouDNS 支持主/子账号 API 校验、zone / NS / 记录读写；错误码中文映射（如 1456 SaaS 未启用、10000 权限不足）。
- **只读发现与自动填充**：新增 `discover.mjs`，登录后只读读取账号现有资源，推导主域名、隧道绑定、ingress、优选入口与优选 IP，并给出每项发现的证据（Cloudflare zone / 隧道 / DNS、ClouDNS zone / A 记录）；与本机配置逐项对比（`same / new / diff / local_only`），本机已有不同值时默认保留本机、按需逐项采用发现值；不修改远端。换电脑只需各自登录同一账号即可恢复配置。
- **DNS / SaaS 同步引擎**：新增 `sync.mjs`，以本机配置为唯一事实来源：主域名 CNAME、多入口 ingress CNAME（危险网关端口规则安全跳过）、Cloudflare for SaaS 两阶段（先设 Fallback Origin，创建/复用 Custom Hostname，写验证 TXT 与临时 CNAME，证书 `active` 后删除临时 CNAME 再切 A 记录）、优选入口 A 集合严格替换（TTL 60，先加后删，回读 API + 公共 DoH 校验）；首次遇到未托管同名不同值记录（含同名 A / CNAME 冲突）或清理托管记录必须确认接管 / 删除，之后托管记录改动与漂移自动修复；401/403 熔断判定登录失效；支持仅提示模式、本地变更去抖（1.5s）、启动对账（15s）与定时巡检；台账 `portal-hub-sync.json` 与历史 `portal-hub-sync-history.jsonl` 均无凭据。
- **设置页与同步页（Magpie 页面）**：新增「同步」页签（状态 Hero 与同步拓扑、账号状态、自动填充来源证据与预览确认弹窗、按目标分组的托管资源与单资源修复 / 释放、同步规则摘要、同步历史）与「设置」页签（账号与登录、同步规则、自动填充规则集中配置）；**不在设置页平铺安全边界卡片**，改为标题栏右侧圆形盾牌图标按钮打开「本地凭据与同步边界 / 仅留本机（不同步）」弹窗。看板新增同步摘要卡与「同步设置」快捷磁贴；永久域名新增「从 Cloudflare 选择域名」；客户端优选保存按钮改为「保存并同步 DNS」并展示 DNS 同步状态。页面不收集凭据，`page.mjs` 同步动作显式拒绝任何凭据字段。
- **独立面板与 API**：`panel.mjs` 新增「账号与自动同步」卡片（唯一提供 Token / API 凭据输入的地方）、`/oauth/cloudflare/callback` 回调页，以及 `/api/accounts*`、`/api/sync/*` 接口（回环 Host 校验、同源或 `X-Portal-Hub: 1`、`Cache-Control: no-store`）；面板动作改为直接调用系统协议处理器打开浏览器，避免 OAuth 查询串中的 `&` / `%` 被 `cmd start` 截断。`index.mjs` 启动时拉起同步调度器并在 `dispose()` 中停止，卡片新增「账号与自动同步」状态窗口。
- **其它（此前未发布补充）**：移除旧版无登录态的 Cloudflare for SaaS 与 ClouDNS 编排卡片 / 接口，按新设计由账号与同步引擎替代；首页 Hero 新增 5 项核心业务指标条（24h 调用量、成功率、平均延迟、Token 消耗、活跃客户端）；`requests.mjs` 新增成功请求延迟字段；Hero 主调用地址优先展示优选入口域名。
- **测试与文档**：新增 `test/sync-autofill.test.mjs`（凭据存储脱敏、OAuth PKCE、服务商适配器、只读发现与自动填充、首次冲突确认 / 先加后删 / 漂移修复 / 两阶段 SaaS / CNAME 冲突 / 阻塞项 / 登录失效 / 仅提示模式 / 调度器、页面快照与请求校验）；设计稿与交互稿位于 `docs/design/account-sync.md`、`docs/design/account-sync-mockup.html`；版本升至 `3.2.0`。

## 3.1.0 — 2026-12-27

**防休眠保活（keep-awake）**

- 新增 `awake.mjs`：开启后启动受管保活子进程，阻止系统熄屏 / 进入睡眠（Windows 通过 `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED)` 阻止 Modern Standby；macOS 使用 `caffeinate`；Linux 使用 `systemd-inhibit`）；内置父进程 PID 看门狗与 30 秒巡检，宿主退出后自动退出，不残留孤儿进程。
- **Windows 锁屏守卫**：锁屏后 Windows 由隐藏电源项「控制台锁定显示关闭超时」（VIDEOCONLOCK）接管熄屏，`ES_DISPLAY_REQUIRED` 在锁屏桌面不生效；开启防休眠时自动把交流/直流 VIDEOCONLOCK 设为 `0`（从不），原值保存到 `~/.cache/magpie/portal-hub-awake-state.json`，关闭或插件卸载时恢复原值。
- 面板与 Magpie 页面「服务」区域新增「防休眠保活」开关与状态展示（配置项 `keepAwake`，默认关闭）；新增 `GET/POST /api/awake`、页面动作 `keep-awake`，配置导入导出同步支持。
- 解决 Windows Modern Standby 机型「睡眠已设为从不」但熄屏仍进入 S0 低电量待机导致 cloudflared 隧道断连、公网请求返回 Cloudflare 530（Error 1033）的问题。
- 新增 `test/awake.test.mjs`；版本升至 `3.1.0`。

## 3.0.0 — 2026-12-27

**精细化密钥策略（路径/Host/IP）与自启健壮性**

- **单密钥入口维度策略**：`keys.mjs` 新增 `allowedPaths`（如 `/v1/*`）、`allowedHosts`（支持 `*.example.com` / `.example.com`）、`allowedIps`（IP/CIDR）字段，`proxy.mjs` 在鉴权后立即校验并分别返回 `403 host_not_allowed` / `path_not_allowed` / `ip_not_allowed`；面板与 Magpie 页面策略弹窗及配置导入导出同步支持。
- **开机自启体检**：`cfservice.mjs` 新增 `checkAutostart()` / `getAutostartStatus()`，检查 `cloudflared` 服务自动启动、Magpie 登录自启（Windows 注册表 Run / Linux systemd & autostart / macOS LaunchAgents）、代理端口重试状态，并提示“Magpie 为登录自启，未登录 Windows 时隧道会返回 502”。
- **Named Tunnel CLI 引导**：新增 `getNamedTunnelGuide()`，检查 `~/.cloudflared/cert.pem` 与凭据文件并输出绕开 Zero Trust 绑卡的 5 步命令行引导与 `config.yml` 模板。
- **Pinggy 免安装临时验证隧道**：新增 `pinggy.mjs`，通过系统 `ssh -R0:127.0.0.1:3486 a.pinggy.io` 启停 60 分钟临时验证隧道并展示剩余分钟数；面板与 Magpie 页面均提供控制入口，看板异常横幅汇总代理重试、优选漂移、ingress 危险配置与自启告警。
- 新增 `test/policies-autostart.test.mjs`，全量 82 项测试通过；版本升至 `3.0.0`。

## 2.4.0 — 2026-12-27

**国内优选全链路编排（Cloudflare for SaaS + ClouDNS）与拓扑文档生成**

- 新增 `saas.mjs`：集成 Cloudflare API（Token 校验、zone 查询、Fallback Origin 设置并拦截 `100::` Worker 占位地址、Custom Hostname 创建/轮询、CF 错误码 1456/1404/10000/1406 中文指引）与 ClouDNS API（建 zone、NS 查询、记录增删）。
- **两阶段自动编排**：自动识别 ClouDNS 免费版根域 CNAME 限制并建议 `api.<zone>` → 写入验证 TXT 与临时 CNAME → 轮询 SaaS SSL 证书 `active` → 自动切换为优选 IP A 记录，并生成外部 DNS（如 DNSPod）NS 委派清单；支持 `syncPreferredIpsToCloudDns()` 一键同步优选 A 记录。
- 凭据安全：CF Token 与 ClouDNS 密码独立保存到 `~/.cache/magpie/portal-hub-saas-secrets.json`，不写入 `portal-hub-config.json`、快照或导出。
- **接入拓扑与排障文档生成**：新增 `generateTopologyDoc()`（HTML / Markdown）与接口 `GET /api/doc/topology`，自动根据当前配置生成整条链路图、入口表、ingress 规则与故障排查表。
- 面板与 Magpie 页面新增「Cloudflare for SaaS 与 ClouDNS 编排」卡片；新增 `test/saas-orchestrate.test.mjs`；版本升至 `2.4.0`。

## 2.3.0 — 2026-12-27

**客户端入口侧优选 IP 扫描、漂移巡检与多入口对比测速**

- 新增 `client-edge.mjs`：对 Cloudflare 公开 IPv4 网段按 `/24` 抽样并发测 TLS + TTFB（443 端口，直连不走代理），按延迟排序输出 Top N、可用数、P50/P95，并生成 hosts 托管片段与 DNS A 记录清单；结果落盘 `portal-hub-client-edge-test.json`。
- **优选 IP 配置与漂移巡检**：保存优选 IP 与延迟基线，`checkPreferredIps()` 检测不可达或延迟劣化告警并并入网络诊断与看板异常横幅；支持后台定时巡检 `startPreferredIpWatch()`。
- **多入口对比测速**：`benchmarkEntries()` 对主域名、额外 ingress 入口、优选入口、LAN 反代、本地反代横向测速，输出平均/中位数/最快及相对基线提速百分比。
- 面板与 Magpie 页面新增「客户端入口优选与多入口测速」卡片与 API；新增 `test/client-edge.test.mjs`；版本升至 `2.3.0`。

## 2.2.0 — 2026-12-27

**多入口 Ingress 管理与网络诊断**

- 新增 `ingress.mjs`：解析并管理 `~/.cloudflared/config.yml` 完整 ingress 规则（SaaS 自定义主机名 / 备用域名 / 本地端口分流 / 通配符 / 404 兜底），支持一键保存并同步/重启 cloudflared 服务；安全防呆拦截直接指向网关端口 3425 绕过鉴权的规则。
- 升级 `checkDomainConfig()` 为多入口体检：遍历全部 ingress 域名校验端口、DNS 解析与兜底规则；`cfservice.mjs` 的 `readUserTunnelConfig()` 同步返回完整 `ingress` 与 `hostnames`。
- 新增 `diagnose.mjs`：诊断 `HTTP_PROXY`/`NO_PROXY` 覆盖缺失并生成补全建议与 Clash/mihomo TUN 直连规则片段；新增分层错误归因 `classifyError()`，区分 Portal Hub 401、Magpie 网关 401、CF 530/1033/522/1000/1014 与代理超时。
- 面板与 Magpie 页面新增「多入口 Ingress 管理」与「网络与安全诊断」卡片与 API；新增 `test/ingress-diagnose.test.mjs`；版本升至 `2.2.0`。

## 2.1.0 — 2026-12-23

**新增 Cloudflare 隧道边缘 IP 优选（测速 + 可配置更换）**

- 新增 `edge.mjs`：对 `198.41.192.0/24`、`198.41.200.0/24` 的 7844 端口并发 TCP 测速，按延迟排序返回候选 IP；测速结果落盘 `portal-hub-edge-test.json`。
- 面板（3455）与 Magpie 页面「服务」页新增「边缘 IP 优选」卡片：一键测速、点击结果填入 region1/region2、选择协议（auto / http2 / quic）与边缘 IP 版本（auto / 4 / 6）；应用后写入 hosts 托管块（`region1/region2.v2.argotunnel.com`）、更新 `config.yml` 的 `protocol` / `edge-ip-version`，并通过提权助手同步 SYSTEM 配置并重启 cloudflared 服务。
- 支持一键「清除优选」：移除 hosts 托管块并恢复默认协议。
- 修复/安装服务助手同步支持写入 hosts 托管块与边缘配置；新增 `/api/edge`、`/api/edge/speedtest`、`/api/edge/config` 接口与页面动作 `edge-speedtest` / `edge-config`。
- 新增 `test/edge.test.mjs`；版本升至 `2.1.0`。

## 2.0.2 — 2026-12-23

**修复模型白名单失效检测、清理与路由组免费识别**

- 失效模型检测改为：带 `provider/` 前缀的白名单条目必须精确命中同供应商模型，裸 ID 条目仍可命中任意供应商同名模型；修复 `wps-lingxi/...` 等模型消失后因其他供应商同名模型存在而未被标为失效的问题（`已选 19 / 18` 且无失效提示）。
- 白名单校验同步采用同一匹配规则，避免带前缀的条目跨供应商放行同名模型；裸请求 / 裸白名单条目保持兼容。
- 模型扫描跳过已关闭供应商（`off: true`），并只从 `/v1/models` 补充路由组，避免已禁用模型被网关列表重新带回。
- 路由组（`auto/`、`group/`）在 `/v1/models` 不可用时从本地 `providers-state.json` / `providers.json` 兜底扫描，避免自动清理误删仍可调用的路由组并导致无法重新勾选。
- 路由组免费识别：读取 `providers.json` 的 `routing: "free"`、网关零价（`pricing` 全 0）或全免费成员，将 `auto/...` 路由组标记为免费并显示「免费」徽标；「只选免费」与原生 `only_free` 开关均会正确识别。
- 页面与面板：页面工具栏「全选 / 全不选 / 只选免费」重建草稿并清除失效项；清理失效模型回执携带 `removed`，前端同步从草稿移除；模型计数显示有效已选数量与失效数量。
- 新增/更新测试：跨供应商失效检测、关闭供应商跳过、本地路由组兜底与免费识别、`only_free` 路由组、清理回执（共 45 项测试）。
- 版本升至 `2.0.2`。

## 2.0.1 — 2026-12-22

**区分客户端取消（499）与错误，修复上传中断误报 400**

- 反代 `readBody` 改为返回 `{ body, aborted, tooLarge }`：客户端在上传阶段断开时直接记录 `499 / aborted=client / phase=upload`，不再把不完整 body 转发给 Magpie（避免误报 `400`）；请求体超过 5 MB 返回 `413 request_too_large`。
- 响应阶段客户端断开记录补充 `phase=response`；请求日志新增可选 `phase` 字段（upload / response）并纳入 CSV 导出。
- 聚合统计 `summarizeCalls` 将 `499` 从错误数与延迟分位中拆分，新增 `canceled` / `canceledRate`，错误率按已完成请求（排除 499）计算；按密钥 / 模型统计同步新增 `canceled`。
- 面板与 Magpie 页面：被拒数不再计入 499，新增「客户端取消」计数；看板用量统计新增「客户端取消」指标；日志详情显示 `aborted=client(phase)`。
- 新增/更新测试：上传中断记 499 且不转发上游、499 与错误/延迟分离（共 41 项测试）。
- 版本升至 `2.0.1`。

## 2.0.0 — 2026-12-22

**网络模式扩展、访问控制与跨平台完善**

- **LAN 经反代共享（可选）**：配置项 `lanProxy`（默认关闭）；开启后在 `0.0.0.0:3487`（`PORTAL_HUB_LAN_PROXY_PORT` 可调）监听独立反代入口，局域网设备使用 `ph-` 密钥并复用白名单 / 单密钥策略 / 请求日志；面板与 Magpie 页面均提供开关与地址展示。
- **访问控制**：支持来源 IP / CIDR 白名单（IPv4 / IPv6 / IPv4-mapped，`ipAllowlist`，空 = 不限制；回环地址始终放行供 cloudflared / 本地探测使用），真实客户端 IP 优先取 `cf-connecting-ip` / `x-forwarded-for` 并写入请求日志；支持可选 CORS（`corsEnabled`，默认关闭，含 `OPTIONS` 预检）。面板局域网区可编辑并保存，Magpie 页面展示当前策略。
- **永久域名配置体检**：新增 `checkDomainConfig` 与面板 `GET /api/domain-check`、Magpie 页面 `domain-check` 动作：检查 `~/.cloudflared/config.yml` 的 tunnel / credentials / hostname / ingress 是否指向当前反代端口，附带 DNS 解析与隧道连接数，并给出具体修复指引。
- **跨平台服务管理**：`cfservice.mjs` 在 Windows `sc.exe` 基础上补充 Linux `systemd` 与 macOS `launchd` 的状态查询与启停/重启（权限不足时提示 `sudo` 命令）；非 Windows 平台修复服务会给出人工配置指引。
- **配置导出 / 导入**：面板新增 `GET /api/config/export`（脱敏，不含明文密钥与 hash，仅导出配置与密钥策略元数据）与 `POST /api/config/import`，顶部提供导出 / 导入按钮。
- **Agent 分类 / 图标接口接线**：面板日志区新增「Agent 分类 / 图标（高级）」入口，调用已有 `/api/agent/icon`、`/api/agent/rename` 接口（写入前自动备份 `agents-state.json`）。
- 新增 `test/advanced.test.mjs`，并扩展 `test/proxy-forward.test.mjs`（共 39 项测试）。
- 版本升至 `2.0.0`。

## 1.8.0 — 2026-12-22

**观测能力：真实 Token 提取、24h 聚合、日志筛选导出与告警提示**

- 反代新增旁路 Token 用量提取（`extractUsageFromResponse`）：支持 JSON 与 SSE，兼容 OpenAI `prompt_tokens/completion_tokens`、Anthropic `input_tokens/output_tokens` 与 Responses `response.usage`；仅收集有限头部 / 尾部文本，不缓冲、不阻塞主响应流，提取失败静默回退为 0。
- 请求日志新增 `summarizeCalls`（默认最近 24 小时）：总请求数、错误率、平均 / P50 / P95 / P99 延迟、输入 / 输出 Token、按密钥 / 模型 Top 排行；Magpie 页面看板新增「用量统计」卡片。
- 请求日志新增 `filterCalls`（密钥 / 模型 / 状态段 / 路径 / 折叠噪声）与 `toCsv` 导出；独立面板日志区新增筛选栏、噪声折叠开关、导出 CSV / JSONL 按钮；`/api/requests` 返回筛选结果与聚合统计，新增 `/api/requests/export`。
- 噪声折叠：页面快照默认过滤 `/api/hello` 等高频探测噪声并单独统计 `stats.noise`；日志行显示 Token、别名与客户端断开标记。
- cloudflared 新版本检测：面板与页面低频检查 GitHub 最新 release（失败静默降级），有新版本时面板顶部提示并提供更新入口（复用 SHA256 校验安装流程），页面看板异常横幅同步提醒。
- 看板异常横幅统一汇总：连续探测失败、近 15 分钟高频 429/502、失效白名单模型、已过期密钥、cloudflared 新版本。
- 新增 `test/observability.test.mjs`，并扩展 `test/proxy-forward.test.mjs`（共 33 项测试）。
- 版本升至 `1.8.0`。

## 1.7.0 — 2026-12-22

**单密钥策略、接入引导与端到端自检**

- 密钥新增策略字段（向后兼容旧 `portal-hub-keys.json`）：`enabled`（停用 / 启用，停用返回 `403 key_disabled`）、`expiresAt`（过期返回 `403 key_expired`）、`allowedModels`（单密钥模型白名单，与全局白名单叠加）、`rpmLimit` / `dailyLimit`（进程内滑动窗口 / 每日上限，超限返回 `429 rate_limit_exceeded`）。
- 反代改用 `validateKeyDetailed` 区分无效 / 停用 / 过期 / 限流；`/v1/models` 过滤与推理白名单校验均按单密钥权限叠加。
- 独立面板密钥列表新增「策略」弹窗与状态标签（已停用 / 已过期 / 限制摘要）；Magpie 页面密钥列表新增策略按钮、策略弹窗与状态胶囊，并新增 `key-policy` 动作。
- Magpie 页面密钥明文弹窗新增接入片段按钮（curl / Claude Code 环境变量 / OpenAI SDK）；看板新增「接入二维码」弹窗（本地 `page/qrcode.js`，无外网请求，符合 CSP）。
- 新增端到端自检 `runSelfCheck`：依次检查本地反代 `/portal-hub/health` → 公网隧道 `/portal-hub/health` → 指定/首个可用密钥公网 `/v1/models`（可校验指定模型是否可见），返回分段耗时与失败归因；面板新增 `POST /api/self-check`，Magpie 页面新增 `self-check` 动作与看板快捷磁贴。
- 新增 `test/selfcheck.test.mjs`，扩展 `test/page.test.mjs` 与 `test/proxy-forward.test.mjs`（共 29 项测试）。
- 版本升至 `1.7.0`。

## 1.6.0 — 2026-12-22

**模型白名单闭环：`/v1/models` 过滤、`/v1/responses` 校验、失效清理与模型别名**

- 反代对 `GET /v1/models` 按当前白名单 / Magpie 原生开关（只允许免费 / 只允许路由组）过滤响应，并为允许的别名补充模型条目；上游原始响应带 5 秒短缓存（`PORTAL_HUB_MODELS_CACHE_MS` 可调，0 关闭）。
- 模型白名单校验端点补齐 `/v1/responses`（Codex CLI 等协议）。
- 新增模型别名映射（`portal-hub-config.json` 的 `modelAliases`）：转发前改写请求体 `model` 字段，白名单按改写后的实际模型校验，请求日志记录 `requestedModel`；独立面板「供应商列表」提供别名 JSON 编辑，Magpie 页面新增 `model-alias` 动作。
- 新增失效模型检测与清理：快照 / `/api/models` 返回 `stale`（白名单中已不存在的模型），面板与 Magpie 页面均可一键清理（`whitelist-prune` / `/api/whitelist/prune`）；模型列表为空时不误判。
- 新增 `test/models.test.mjs`，并扩展 `test/proxy-forward.test.mjs`、`test/page.test.mjs`。
- 版本升至 `1.6.0`。

## 1.5.3 — 2026-12-22

**热路径性能与反代健壮性优化**

- 密钥模块新增内存缓存（按文件 `mtimeMs` / `size` 自动失效）与调用计数防抖落盘（默认 3 秒，`PORTAL_HUB_KEYS_FLUSH_MS` 可调）；`validateKey` 热路径不再逐请求同步写盘，插件 `dispose` 时调用 `flushKeys()` 立即落盘。
- 请求日志 `tailBytes()` 改用 `statSync().size` 取文件大小，避免每次读取把整个 JSONL 读入内存；日志超过阈值（默认 5 MB，`PORTAL_HUB_REQUESTS_MAX_BYTES` 可调）自动轮转为 `.1` / `.2` 两代。
- 反代转发启用上游 HTTP keep-alive 连接复用与空闲超时（默认 5 分钟，`PORTAL_HUB_UPSTREAM_TIMEOUT_MS` 可调）；区分客户端提前断开（记录 `499` / `aborted=client`）与上游中断 / 异常；路径归一化命中时日志额外记录 `rawPath` / `pathFixed`。
- 新增 `test/storage.test.mjs` 与 `test/proxy-forward.test.mjs`（共 19 项测试）。
- 版本升至 `1.5.3`。

## 1.5.2 — 2026-12-21

**反代兼容重复的 `/v1/v1/...` 路径**

- 客户端（如 Claude Code / LoopForge）把 `ANTHROPIC_BASE_URL` 配成 `https://域名/v1` 时，会拼出 `/v1/v1/messages` 并得到 404（Claude Code 可能报 `unrecognized_model`）。
- `proxy.mjs` 新增 `normalizeProxyPath`，在鉴权、白名单校验与转发前自动折叠重复的 `/v1` 前缀（`/v1/v1/messages` → `/v1/messages`，`/v1/v1/chat/completions` → `/v1/chat/completions`），其他路径不变；请求日志记录归一化后的路径。
- 新增单元测试覆盖重复前缀折叠与正常路径不变。
- 版本升至 `1.5.2`。

## 1.5.1 — 2026-12-21

**同步更新密钥查看相关文案，去掉「仅显示一次」表述**

- 密钥明文弹窗标题改为「密钥明文（临时显示 60 秒）」，描述按操作动态更新：明文仅在弹窗中临时显示约 60 秒，关闭或过期后可随时再次点击「查看」重新显示；新建 / 重新生成的密钥之后也可在列表点击「查看」再次显示。
- 弹窗倒计时与复制后提示同步改为「可再次点击查看重新显示」；后端回执文案（签发 / 重新生成 / 查看 / LAN 密钥）同步去掉「仅显示一次」。
- LAN 网关密钥按钮由「显示一次」改为「查看」，重置确认文案同步更新；独立面板密钥弹窗提示同步更新。
- README / CHANGELOG 相关描述同步为「临时显示约 60 秒，可随时再次查看」。
- 版本升至 `1.5.1`。

## 1.5.0 — 2026-12-21

**新增固定密钥「查看」功能**

- `keys.mjs` 新增 `revealKey(id)`，读取指定密钥明文与名称（不写日志、不落盘新文件）。
- Magpie 组件页：密钥列表每行新增眼睛图标按钮「查看密钥」，提交 `key-reveal` 请求（使用独立 `keyId` 字段）；后端通过一次性明文机制把明文合并进快照最多 60 秒，弹窗展示并支持复制一次；密钥列表与 `page/data.js` 的 `keys` 字段仍只含掩码，不含明文。
- 独立面板：新增 `POST /api/keys/reveal` 接口，密钥表格行内新增「查看」按钮，复用一次性明文弹窗。
- 页面文案更新：提示密钥可随时查看，明文在弹窗中临时显示约 60 秒；补充 `key-reveal` 的请求校验与自动化测试（共 14 项）。
- 版本升至 `1.5.0`。

## 1.4.5 — 2026-12-17

**隧道探活改走 `/portal-hub/health`，消除请求日志中的 `(无效key) 401` 噪声**

- 根因：永久域名模式下 `tunnel.mjs` 的 60 秒健康探测、`control.mjs` 的「立即探测」及保存永久域名后的即时探测都请求 `/v1/models` 且不带密钥，被反代按无密钥请求拦下并记录为 `(无效key) 401 /v1/models`（来源 IP 为 cloudflared 回环 `127.0.0.1`，UA 为 `Go-http-client/2.0`）。
- 上述探活统一改为请求反代自身的免鉴权健康端点 `/portal-hub/health`（返回 200 且不写入请求日志），与 Gradio 模式及页面网络采样保持一致；探活语义不再依赖业务 API 鉴权。
- 版本升至 `1.4.5`。

## 1.4.4 — 2026-12-17

**README 补充脱敏插件页面截图**

- 新增 3 张使用纯演示数据拍摄的 Magpie 组件页面截图（看板与隧道网络实时波动图、服务启停、固定密钥），域名 / 客户端名称 / 密钥掩码 / IP 均为示例值，不含真实信息：`assets/page-dashboard.png`、`assets/page-service.png`、`assets/page-keys.png`。
- README 新增「插件页面截图」章节展示上述截图，并说明截图使用演示数据。
- 页面密钥输入框占位文案由具体客户端示例改为通用示例「手机 / 平板」，避免源码中出现真实客户端名称。
- `package.json` 打包文件列表纳入新增截图资源。

## 1.4.3 — 2026-12-17

**修复密钥重新生成 / 重命名 / 删除导致页面卡死**

- 根因：`page/requests.js` 用 `Object.assign({ id, action, at }, payload)` 拼装请求，密钥操作的载荷 `{ id: k.id }` 覆盖了请求唯一 `id`；后端又用 `request.id` 当密钥 ID，导致回执 `id` 等于密钥 ID 而非页面 pending 的请求 ID。页面永远等不到匹配回执，进入 pending 锁定状态（按钮全部禁用、约 10 分钟后才能解除），看起来像「卡死」；同时同一密钥再次操作会被旧回执去重拦截。
- `page/requests.js`：业务载荷改为先拷贝并删除保留字段 `id` / `action` / `at`，再由信封字段覆盖，确保请求 `id` 不被载荷篡改。
- `page/app.js` + `page.mjs`：密钥操作（重新生成 / 重命名 / 删除）载荷改用 `keyId` 传递密钥 ID，与请求 `id` 彻底分离；`cleanPayload` 与 `dispatchPageAction` 同步改为校验 / 使用 `keyId`。
- 新增测试：密钥重新生成两次 / 重命名 / 删除的回执 `id` 与请求 `id` 一致；`requests.js` 保留字段防覆盖测试。
- 版本升至 `1.4.3`。

## 1.4.2 — 2026-12-15

**Magpie 中插件/页面名称精简为「鹊枢」**

- `package.json` 的 `magpie.name`、`magpie.page.title`、`magpie.page.titles.zh` 由「Portal Hub · 鹊枢」改为「鹊枢」，Magpie 插件列表与页面标签直接显示中文名。
- 供应商显示名（`cfg.provider["portal-hub"].name`）、组件页 `<title>`、独立面板标题 / 页头 / 页脚同步改为「鹊枢」。

## 1.4.1 — 2026-12-15

**修复快捷操作磁贴文字粘连**

- 看板「快捷操作」磁贴的标题与副标题原为行内 `span`，中文连排显示（如「立即探测检查隧道连通性」）。现在 `.quick > span:last-child` 使用纵向 flex 布局，`.quick-title` / `.quick-sub` 设为块级显示并补充副标题行高，标题和说明分行显示，长文案正常换行。
- 同步修正设计稿 HTML 的对应样式。

## 1.4.0 — 2026-12-15

**Magpie 页面小米 HyperOS 风格重构 + 隧道网络实时波动图表 + 看板服务启停**

- 组件页面按小米 HyperOS / MIUI 视觉规范重做：橙色 `#FF6900` 主色与渐变按钮、28px 圆角卡片、顶部品牌栏与状态胶囊、Hero 概览与边缘连接环（`n/4`）、4 个指标卡、分段胶囊页签（看板 / 服务 / 密钥 / 模型 / 日志 / 局域网），自动跟随 Magpie 深浅主题 token。
- 新增看板「隧道网络 · 实时波动」图表：插件侧每 5 秒探测 `<隧道地址>/portal-hub/health`，保留最近 180 个样本（`~/.cache/magpie/portal-hub-net.json`），快照新增 `net` 字段（`samples` / `intervalMs` / `source` / `paused` / `stats`）。页面绘制延迟曲线、移动平均虚线、渐变面积、失败采样点，展示当前延迟 / 平均 / 峰值 / 抖动 / 成功率，支持 60 秒 / 5 分钟 / 15 分钟窗口与悬停提示；隧道服务手动停止时采样暂停。探测成功时同步 `tunnelState.alive`，避免插件热重载后 60 秒健康探测周期内的离线误报。
- 看板新增隧道服务启停控制：`cloudflared 服务` 指标卡内提供「启动 / 停止」小按钮，快捷操作区新增通栏服务启停磁贴；沿用确认弹窗与 UAC 提权流程，服务页保留完整的启动 / 停止 / 重启 / 修复磁贴与自动维护开关。
- 修复页面通知条 / 待确认条容器 `hidden` 被 `display:flex` 覆盖导致的空白横条；页面不使用内联事件处理器，保持 CSP 沙箱兼容。
- 密钥、模型、日志、局域网页签同步换用新组件样式；模型徽标按上下文 / 倍率格式识别，密钥行操作改为图标按钮。
- 新增环境变量 `PORTAL_HUB_NET_PROBE_MS`、`PORTAL_HUB_NET_STATE`、`PORTAL_HUB_NET_MAX`（测试 / 高级用）；`test/page.test.mjs` 新增 `summarizeNet` 汇总与健康探测采样 / 停止暂停测试。

## 1.3.1 — 2026-12-15

**修复插件更新/重载时反代端口占用导致隧道 502**

- `proxy.mjs` 由“每 1.5s 重试、最多 10 次（≈15s）后放弃”改为**持续退避重试**：前 10 次每 1.5s，之后 5s，再后 15s，持续直到端口释放并成功绑定；日志首次与每 10 次输出一次，避免刷屏。
- `stopProxy()` 会递增代际并清除待执行的重试定时器，避免旧宿主卸载后仍尝试占端口；重试成功/停止时同步更新 `getProxyStatus()` 的 `retrying` / `attempt` 状态。
- 新增回归测试 `test/proxy-retry.test.mjs`（占用端口 → 释放后反代自动恢复并响应健康检查）。

## 1.3.0 — 2026-12-15

**Magpie 组件页面**

- 新增 `magpie.page`：Magpie 侧栏出现 **Portal Hub · 鹊枢** 页面（看板 / 服务 / 密钥 / 模型 / 日志 / 局域网六个页签）。
- 页面在 Magpie 无网络沙箱中运行：读取插件生成的 `page/data.js` 快照，通过 `magpie.options.get/set` 提交操作请求并由插件重载后执行。
- 请求带唯一 `id`、10 分钟有效期、持久化回执与处理中标记，防止重载/重复投递重复执行；支持过期提醒与状态待确认展示。
- 敏感信息边界：快照不含 `ph-` 明文密钥、hash 或 LAN 网关密钥；新密钥 / 重置密钥 / 查看 LAN 密钥的一次性明文只在内存保留，合并进快照最多 60 秒，不写入 `portal-hub-page-state.json`。
- 新增共享控制模块 `control.mjs`，浏览器面板与 Magpie 页面共用永久域名 / 隧道模式 / 立即探测逻辑。
- 保留独立浏览器面板 `http://127.0.0.1:3455` 作为高级入口（二维码、密钥图标上传、复制现有 LAN 密钥等），页面顶部可直接打开。
- 新增环境变量 `PORTAL_HUB_PAGE_DATA`、`PORTAL_HUB_PAGE_STATE`（测试/高级用）；新增 `test/page.test.mjs`。

## 1.2.0 — 2026-12-15

**本地 cloudflared 服务管理**

- 面板新增「本地 cloudflared 服务」区块：显示服务状态、启动类型、隧道名、连接数；支持启动 / 停止 / 重启 / 修复服务。
- 权限不足时通过 UAC 提权助手脚本执行；修复服务会同步配置到 SYSTEM 配置目录、重写 `ImagePath`（带 `--config ... tunnel run <name>`）并设置自动启动。
- 新增自动维护：永久域名模式下检测服务停止或隧道无连接时尝试无提权拉起/重启，不自动弹 UAC；用户手动停止后不再自动拉起。
- 永久域名模式不再虚报在线，由真实探测结果更新状态；「改用临时隧道」现在会真正重新拉起临时隧道。
- 临时隧道清理逻辑跳过命名隧道服务进程（`tunnel run`），避免误杀 Windows 服务。
- 新增环境变量 `PORTAL_HUB_CF_SERVICE`、`PORTAL_HUB_CF_CONFIG`、`PORTAL_HUB_CF_SYSTEM_DIR`。

## 1.1.0 — 2026-12-13

**新增 Gradio 实验隧道与「仅所选」筛选**

- 新增（实验）**Gradio 临时隧道**：面板「实验隧道」可切换；地址随机、约1周失效，经 Gradio/Hugging Face 公共中继，仅作临时备用；启用前弹窗确认限制。
- 供应商列表新增 **仅所选** 筛选，只显示已勾选的模型。
- `frpc` 自动查找（`PORTAL_HUB_FRPC_BIN` / Gradio 缓存 / PATH），缺失时从 Gradio CDN 下载并按官方 SHA256 校验；可用 `PORTAL_HUB_FRPC_URL` 指定镜像。
- 隧道模式持久化到 `portal-hub-config.json` 的 `tunnelMode`（`auto` / `gradio`），切换时自动停止另一条隧道。

## 1.0.0 — 2026-12-11

**首个稳定版**

- 面板采用与 Magpie 一致的视觉语言：浅色 `#f4f4f6` / 深色 `#1a1a1e`、1px 细线卡片、14px 圆角、960px 宽；新增右上角深浅主题切换（选择保存在浏览器本地）。
- 隧道：状态行移到隧道地址上方；操作改为「复制地址 / 立即探测 / 刷新地址」；永久域名按钮改为「启用永久隧道」，铭牌随状态在「临时隧道 / 永久隧道」间切换。
- 固定密钥：按钮统一 90×28、两列对齐；创建 / 重新生成 / 删除逻辑不变。
- 供应商列表：新的模型网格与徽标，新增「已选 x / y」计数。
- 局域网共享：地址行增加「刷新地址」；网关密钥改为只读直接显示，提供「复制密钥 / 重置密钥」。
- 日志：新增「最近请求 / 被拒绝 / 平均耗时」实时统计，日志行新样式。
- 修复：运行状态徽标内的指示灯颜色不随状态变化（灰色 → 绿色）。
- 安全：移除 `tunnel.mjs` 中写死的本机 cloudflared 路径，改为 `PORTAL_HUB_CF_BIN` 环境变量或 PATH 查找。
- 新手引导：面板首次启动检测不到 `cloudflared` 时，顶部显示醒目提示，提供「使用永久域名」与「一键安装 cloudflared」两个选择。
- 一键安装：从 `cloudflare/cloudflared` 官方 release 下载（默认经 `gh-proxy.org` 加速），按 GitHub API 的 SHA256 校验后部署到 `~/.cache/magpie`，弹窗居中显示下载进度；完成后提示重启 Magpie 生效。
- 修复：`cfBin()` 现在真正检查 PATH；找不到 `cloudflared` 时不再盲目 spawn，而是给出明确日志与面板提示。
