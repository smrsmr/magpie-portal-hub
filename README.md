<p align="center">
  <img src="assets/portal-hub.png" width="128" alt="鹊枢 · Portal Hub logo">
</p>

# 鹊枢 · Portal Hub

**把本机 Magpie 网关安全地交给手机、外部 Agent 和第三方 OpenAI 兼容客户端。**

鹊枢（Portal Hub）是 Magpie 的一个**供应商类型插件**。它不提供模型，而是在本机 Magpie 网关（`127.0.0.1:3425`）前面加一层反代（`3486`），再用 Cloudflare 隧道、局域网或可选的 Gradio 实验隧道把反代暴露出去。反代负责固定密钥鉴权、模型白名单和请求日志——外部客户端拿到的是一个带鉴权的 OpenAI 兼容端点，而不是裸奔的网关。

插件同时提供两个管理入口：**Magpie 内置组件页面「鹊枢」**（小米 HyperOS 风格，含真实请求耗时与隧道链路探测双视图图表、看板服务启停、密钥 / 模型 / 日志 / 局域网管理）与本地独立面板 `http://127.0.0.1:3455`（二维码、图标上传等高级功能）。

---

![License](https://img.shields.io/badge/license-MIT-blue)
[![npm](https://img.shields.io/npm/v/magpie-portal-hub.svg)](https://www.npmjs.com/package/magpie-portal-hub)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Node%20%7C%20Bun-lightgrey)
![Magpie](https://img.shields.io/badge/Magpie-provider%20plugin-6e6e73)

> 徽章说明：本项目尚无 CI workflow，因此**不提供构建状态徽章**；npm 徽章取自 registry，License 徽章指向仓库根目录的 `LICENSE`（MIT）。

> **当前版本 3.8.2**：看板延迟卡片默认展示「真实请求耗时」（基于非噪声请求日志的端到端均值 / P50 / P95、TTFT 与成功率，空闲时如实显示无请求），原健康探测改名为「隧道链路探测」并可一键切换；真实请求耗时卡片新增 **AI 测评** 按钮，自动使用本机 Magpie 网关默认路由模型（`auto/` 路由组，页面无需选择模型）分析延迟构成、慢请求归因与优化建议，仅发送脱敏统计摘要；分析在后台执行，插件重载后自动续跑，写入确认超时不会误报失败；修复 Windows 上运行中的 `cloudflared.exe` 被服务/临时隧道锁定时更新报 `EPERM` 的问题（自动停止临时隧道或经一次 UAC 暂停并重启服务后替换二进制）；同时包含 v3.6.0 的「最近请求」RouteFlow 四段路由流与 `route-ledger.mjs` 旁路路由台账补全。详见 [CHANGELOG.md](CHANGELOG.md) 与设计稿 [docs/design/request-routing-architecture.md](docs/design/request-routing-architecture.md)。

## 插件页面截图

> 以下截图均使用**演示数据**拍摄：域名 `gw.example.com`、客户端「示例客户端 / 测试设备」、示例密钥掩码与测试网 IP，不含任何真实配置或密钥。

<p align="center">
  <img src="assets/page-dashboard.png" width="760" alt="鹊枢 Magpie 组件页面：看板、指标卡与真实请求耗时图表">
</p>

<p align="center">
  <img src="assets/page-service.png" width="760" alt="鹊枢 Magpie 组件页面：cloudflared 服务启停与自动维护">
</p>

<p align="center">
  <img src="assets/page-keys.png" width="760" alt="鹊枢 Magpie 组件页面：固定密钥管理">
</p>

## 打开控制面板（最便携）

不用记端口、不用找 URL：打开 Magpie 的 **用量** 页，在 **鹊枢（Portal Hub）卡片** 右下角点 **「打开控制面板」**。

**Magpie 组件页面（侧栏）**：安装并启用插件后，Magpie 侧栏/顶部导航会出现 **鹊枢** 页面（由 `package.json` 的 `magpie.page` 注册，入口文件 `page/index.html`）。页面在 Magpie 无网络沙箱中运行：读取插件生成的 `page/data.js` 快照，并通过 `magpie.options` 提交操作请求；提供看板 / 同步 / 服务 / 密钥 / 模型 / 日志 / 局域网 / 设置八个页签，见下方「Magpie 组件页面」说明。

<p align="center">
  <img src="assets/usage-card.png" width="560" alt="Magpie 用量页卡片：右下角「打开控制面板」">
</p>

> 该入口只出现在 **用量页卡片 / 菜单栏面板**；供应商详情页没有这个按钮。面板启动后也可以直接访问 `http://127.0.0.1:3455`（占用则 `3456`）。
>
> ⚠ **版本要求：Magpie ≥ 0.1.5169** 才支持 usage card actions。低于 0.1.5169 的 Magpie 不会显示「打开控制面板」，也不会调用 `auth.action`；此时请直接用上面的面板地址访问。

## 特性

- **双模隧道** — 填永久域名即直接激活（不拉临时隧道）；留空则自动拉起 `cloudflared` 临时隧道并从日志轮询 `trycloudflare.com` 地址。临时隧道以 detached 模式运行，Magpie 热重载/重启不会杀掉它，下一任宿主按命令行收养，**临时地址保持稳定**。
- **本地 cloudflared 服务管理** — 面板可查看 Windows 服务 `cloudflared` 状态、启动/停止/重启、一键修复/安装（UAC 提权），并在永久域名模式下自动维护隧道连接。
- **防休眠保活（v3.1.0）** — 服务区一键开启「防休眠保活」：运行期间持有系统唤醒请求（Windows `SetThreadExecutionState` 同时阻止熄屏与 Modern Standby；macOS `caffeinate`；Linux `systemd-inhibit`），并在 Windows 上临时把锁屏隐藏电源项「控制台锁定显示关闭超时」（VIDEOCONLOCK）设为 0（关闭时恢复原值），锁屏后也不会熄屏待机；避免主机休眠/熄屏导致 cloudflared 隧道断连、公网请求返回 Cloudflare 530；宿主退出时自动释放，不残留孤儿进程。
- **账号连接、自动填充与 DNS 自动同步（v3.2.0 – v3.5.0）** — 在 Hub 内使用 **API 令牌 / API 凭据**连接账号（Cloudflare 使用最小权限 API Token；DNS 服务商支持 ClouDNS、DNSPod、阿里云 DNS、DigitalOcean）；连接后：只读发现账号下 zone、命名隧道、DNS 记录与 Cloudflare for SaaS 状态，自动填充主域名、隧道绑定、ingress、优选入口与优选 IP（换电脑各自连接同一账号即可恢复配置，**不保存也不拉取任何云端配置备份**）；本地是唯一事实来源，后续 `preferredIps` / 永久域名 / ingress 变更自动同步远端 DNS / SaaS，托管记录漂移自动修复，优选入口 A 集合严格替换（TTL 60，先加后删 + 回读 + DoH 校验）。**登录凭据只保存在本机 `~/.config/magpie/portal-hub-accounts.json`（0600）**，不进入插件目录、页面快照、配置导出、日志、Magpie 页面请求通道或任何云端；`ph-` 密钥、白名单、别名等纯本机配置始终不同步。
- **同步完善与进阶能力（v3.3.0 / v3.4.0）** — 新增 **DNSPod**、**阿里云 DNS**、**DigitalOcean** 适配器（按服务商自动钳制最低 TTL）；支持 **同步历史回滚**（校验托管与状态后撤销新建 / 恢复旧值）；巡检发现更优 IP 时**自动刷新优选 IP 并同步**（默认关闭，15 分钟冷却 + 15% 提升阈值）；**通知中心**（应用内列表 + Magpie 宿主 toast，顶栏铃铛未读角标）；`429 / 5xx` 指数退避重试、证书 `10s → 30s → 1m → 5m` 退避轮询、`propagating` 解析生效宽限期（写入成功但 DoH 未刷新时 90 秒内不重复写）、24h 内反复被改回暂停自动修复、ClouDNS NS 委派检查（未委派时阻塞该 zone A 记录写入）、断开账号托管资源清理计划二次确认；**同步窗口与写入限速**、**按资源粒度同步策略**（自动 / 仅提示 / 暂停自动）、**多账号 / 多 zone 绑定**（面板可勾选追加新账号，设置页展示附加账号与绑定下拉）、**拓扑 / 排障文档自动生成**（`~/.cache/magpie/portal-hub-topology.md`，绝不含凭据）；首次向导支持从 Cloudflare 选择主域名与内联差异清单一键应用。
- **Magpie 侧栏组件页面** — `magpie.page` 注册 Magpie 内置页面「鹊枢」，无需打开浏览器：小米 HyperOS 风格看板、真实请求耗时与隧道链路探测双视图、服务启停、固定密钥、模型白名单、请求日志、局域网共享一页搞定；状态通过 `page/data.js` 快照刷新，操作通过 `magpie.options` 请求交接。
- **真实请求耗时（默认视图）** — 基于最近非噪声请求日志统计端到端延迟（平均 / P50 / P95，仅统计成功且已转发请求）、TTFT（已匹配网关路由台账的成功请求）与成功率（成功 2xx/3xx ÷ 已完成，排除 499 取消与扫描噪声）；看板绘制按时间分布的端到端延迟与 TTFT 曲线、失败红点与悬停详情，支持 60 秒 / 5 分钟 / 15 分钟窗口；空闲或窗口内无请求时如实显示「无请求（空闲）」。
- **AI 延迟测评（v3.8.0）** — 真实请求耗时卡片右上角「AI 测评」按钮：点击后弹窗展示三步分析进度并生成本地缓存报告（总体评级与结论、延迟构成 TTFT vs 生成阶段、关键因子与上一窗口对比、慢请求归因 Top 3、优化建议）；**自动使用网关默认模型**（读取本机 `/v1/models` 选择首个 `auto/` 路由组，由 Magpie 在组内自动选择实际模型，页面不提供模型选择器），直连 `127.0.0.1:3425/v1/chat/completions`；仅发送脱敏统计摘要（不含密钥 / IP / UA / 请求内容 / 账号），报告数值由本地日志统计得出，模型输出异常时降级为本地统计报告；空闲窗口不调用模型，网关不可用时展示失败降级并保留上次成功报告。结果缓存于 `~/.cache/magpie/portal-hub-ai-review.json`。
- **隧道链路探测（原健康探针）** — 插件每 5 秒探测一次 `/portal-hub/health`：配置了客户端优选入口时优先探测优选地址（`preferredIps.host`，如 `api.cf.tigerflying.top`），未配置时回退隧道地址；看板可切换到该视图绘制延迟曲线、移动平均、渐变面积与失败点，显示当前 / 平均 / 峰值 / 抖动 / 成功率；支持 60 秒 / 5 分钟 / 15 分钟窗口与悬停提示，手动停止隧道服务后自动暂停采样。
- **看板直接启停隧道服务** — 看板 `cloudflared 服务` 指标卡与快捷操作通栏磁贴可直接启动 / 停止本机隧道服务，沿用确认弹窗与 UAC 提权流程，服务页保留完整启停、重启、修复与自动维护。
- **Gradio 实验隧道（可选）** — 面板可切到 Gradio 公共中继（`gradio.live`），地址随机、约1周失效，仅作临时备用；默认不启用。
- **固定密钥（`ph-…`）** — 插件自签发，密钥固定不变，只有点「重新生成」才换，旧密钥立即失效。每个密钥=一个客户端身份，用于日志归属与调用计数；列表默认掩码显示，可随时点「查看」临时查看明文。
- **单密钥策略** — 支持停用/启用、过期时间、单密钥模型白名单、每分钟（RPM）与每日调用上限；停用/过期返回 `403`，超限返回 `429`，策略与全局白名单叠加生效。
- **模型白名单闭环** — 面板扫描 Magpie 已启用模型（带 免费 / 倍率 / 上下文 徽标），反代对 `chat/completions`、`completions`、`messages`、`responses`、`embeddings` 校验并拒绝未放行模型（`403`）；`GET /v1/models` 按当前权限过滤后返回；支持失效模型检测与一键清理、模型别名映射（`modelAliases`）。路由组（`auto/`、`group/`）在网关 `/v1/models` 不可用时从本地配置兜底扫描，并识别 `routing: "free"` 的免费路由组。
- **Magpie 原生开关叠加收窄** — 供应商卡片 → *Plugin options* 的「只允许免费模型」「只允许路由组」在白名单之上再收窄，改动实时生效（每次校验实时读取，无需重启）。
- **请求日志与观测** — 反代记录每个请求（时间 / 客户端密钥 / 模型 / 状态 / 耗时 / Token / 来源 IP / 路径 / User-Agent / 别名 / 断开标记）；旁路提取真实 Token 用量（JSON 与 SSE，兼容 OpenAI / Anthropic / Responses），提供最近 24h 聚合统计（错误率 / P50 / P95 / Token / 按密钥与模型 Top）、日志筛选、噪声折叠与 CSV / JSONL 导出；客户端主动取消（`499`）单独计数，不计入错误率与延迟分位。**路由台账旁路补全（v3.6.0）**：新增 `route-ledger.mjs` 只读拉取本机 Magpie 网关 `/v1/magpie/usage/requests` 与 `/v1/magpie/trace`，按模型 + 完成时间 1:1 关联真实路由组、供应商、目标模型、协议转换与重试次数（严格脱敏，不进转发主链路），页面「最近请求」展示四段路由流与「入口模型 → 实际 `provider/model`」轮播 / 明细，网关不可达时诚实降级。
- **接入引导与自检** — 密钥明文弹窗提供 curl / Claude Code 环境变量 / OpenAI SDK 接入片段；Magpie 页面看板内置本地二维码弹窗（无外网请求）与端到端自检（本地反代 → 隧道健康 → 公网鉴权与模型可见性）。
- **局域网共享** — 面板内嵌 LAN 控件：总开关、网关密钥、LAN 地址、加入链接；可选「经反代共享」（`0.0.0.0:3487`，复用 `ph-` 密钥 / 白名单 / 日志）。
- **访问控制** — 可选来源 IP / CIDR 白名单（IPv4 / IPv6）与 CORS 开关（默认关闭）；真实客户端 IP 优先取 `cf-connecting-ip` / `x-forwarded-for`。
- **域名体检与告警** — 检查 `~/.cloudflared/config.yml` 的 tunnel / credentials / hostname / ingress 端口并给出修复指引；低频检测 cloudflared 新版本，看板横幅汇总探测失败、高频 429/502、失效模型、过期密钥与新版本提醒。
- **多入口 Ingress 与网络诊断（v2.2.0）** — 支持在主域名之外管理多条 ingress 规则（备用域名、本地端口分流、通配符与 404 兜底），保存时自动 patch `config.yml` 并同步/重启服务；体检全部入口 DNS 与端口，安全拦截直指网关 3425 的规则；诊断 `HTTP_PROXY`/`NO_PROXY` 覆盖并生成 Clash TUN 直连规则；分层归因 Portal Hub / Magpie 网关 401、CF 530/1033/522/1000 与代理超时。
- **客户端入口优选与多入口测速（v2.3.0）** — 扫描 Cloudflare 公开网段 443 端口 TLS+TTFB，输出 Top IP、P50/P95、hosts 片段与 DNS A 记录；保存优选 IP 基线并后台巡检漂移告警；横向对比主域名 / 优选入口 / LAN / 本地反代的平均延迟与提速百分比；面板以延迟 KPI、Top IP 卡片、条形对比与可复制 hosts 片段直观展示结果。
- **精细化密钥策略与自启健壮性（v3.0.0）** — 单密钥新增 `allowedPaths` / `allowedHosts` / `allowedIps` 策略；新增开机自启体检（cloudflared 自动启动 + Magpie 登录自启提示）；提供绕开 Zero Trust 绑卡的 Named Tunnel CLI 引导；支持一键启停 Pinggy 免安装 60 分钟临时验证隧道。
- **配置迁移** — 面板支持脱敏配置导出（不含明文密钥 / hash）与导入，并可管理 Agent 分类 / 图标（写入前备份 `agents-state.json`）。
- **二维码** — 面板为调用地址（优先使用已保存的优选入口，未配置时回退主隧道地址）生成二维码，手机扫码即填。
- **降级优于崩溃** — 反代 / 隧道 / 面板 / 健康探测四个子系统各自独立 try/catch，任一失败只关掉该子系统并标记 `degraded`，不影响其余功能，也不影响 Magpie 宿主。

## 架构

<p align="center">
  <img src="assets/architecture.svg" width="720" alt="Portal Hub 架构图：客户端经 Cloudflare 隧道或 LAN 进入 3486 反代，再转发 Magpie 3425">
</p>

反代五步：① 校验 `ph-` 密钥 → ② 校验模型白名单 → ③ 剥掉真实 IP 头 → ④ 流式转发 → ⑤ 写入请求日志。

反代与面板都只监听 `127.0.0.1`，**只有反代被隧道指向**，面板永远不经过公网。

## 快速开始

**前置依赖**

| 依赖 | 用途 | 必需？ |
|---|---|---|
| Magpie（本机运行，≥ 0.1.5169） | 上游网关 `3425`、模型数据源；用量卡片动作需 Magpie 0.1.5169+ | 是 |
| Node.js ≥ 18 或 Magpie 的 Bun 宿主 | 运行插件（纯 `node:*` API，无 npm 依赖） | 是 |
| `cloudflared` | 临时隧道模式 | 临时隧道时必需；**面板支持一键安装**（官方 release + SHA256 校验）；永久域名 / 纯 LAN 模式不需要 |

**安装（npm，推荐）**

```bash
magpie plugin add magpie-portal-hub
```

也可以锁定版本，或从 Git / 本地目录安装：

```bash
magpie plugin add magpie-portal-hub@1.4.3
magpie plugin add github:smrsmr/magpie-portal-hub
magpie plugin add ./magpie-portal-hub
```

更新已安装插件：

```bash
magpie plugin update
```

安装后在 Magpie → 供应商 → **鹊枢** → 点击 **启用 Portal Hub（一键）**（OAuth 形态一键启用，不弹浏览器、不需要输入任何东西）。

插件依次启动：加载配置 → 反代 `3486` → 固定密钥（首次自动签发一个「默认客户端」）→ 隧道 → 健康探测 → 面板 `3455`/`3456`。

> 安装命令以你的 Magpie 版本为准；如果 CLI 不支持某一种来源，也可以在 Magpie 的插件管理界面里添加。

## 登录、凭据与模型

- **登录什么**：Portal Hub 连接本机 Magpie 网关 `127.0.0.1:3425`，通过 Cloudflare 隧道或 LAN 对外提供 OpenAI 兼容端点。v3.2.0 起，可在 Hub 的「设置 / 同步」页或本地面板额外登录 **Cloudflare** 与 **ClouDNS** 账号，用于自动填充本机配置与同步远端 DNS / SaaS（不改变 Magpie 本身的一键启用流程）。
- **怎么登录**：Magpie 供应商卡片点「启用 Portal Hub（一键）」启用插件；账号同步统一使用 API 令牌 —— Cloudflare 在本地面板粘贴最小权限 API Token，ClouDNS / DNSPod / 阿里云 DNS / DigitalOcean 在本地面板填写 API 凭据或 Token（不进行浏览器 OAuth 授权）。外部客户端使用面板签发的 `ph-…` 固定密钥（`Authorization: Bearer ph-…`、`x-api-key` 等均可）。
- **凭据存哪**：`ph-` 密钥存放在 `~/.cache/magpie/portal-hub-keys.json`（含明文与 sha256，敏感）；Cloudflare / ClouDNS 账号登录凭据**只存在本机** `~/.config/magpie/portal-hub-accounts.json`（权限 `0600`，原子写），不上传任何云端，也不保存在 `portal-hub-config.json`、页面快照、配置导出、日志或 Magpie 页面请求载荷中。**换电脑不会复制凭据**，需各自登录同一账号后只读发现资源自动填充。
- **有哪些模型**：插件不登记自己的模型目录；通过面板「供应商列表」勾选 Magpie 已有模型，作为白名单对外中转。列表显示完整 `provider/model` ID。

**打开面板**

| 入口 | 位置 |
|---|---|
| **Magpie 组件页面** | Magpie 侧栏/顶部导航 **鹊枢**（无需浏览器，推荐） |
| 卡片动作「打开控制面板」（需 Magpie ≥ 0.1.5169） | Magpie **用量页账号卡片** / **菜单栏面板**（用本机默认浏览器打开） |
| 直接访问 | `http://127.0.0.1:3455`（3455 被占用时插件自动回退 `3456`） |

> 「打开控制面板」**不会出现在供应商详情页**；插件也**不会自动弹浏览器**——Magpie 会频繁热重载宿主，自动打开会反复弹窗。卡片动作只返回面板 URL。

## Magpie 组件页面

- **沙箱机制**：Magpie 注入 `_magpie/bridge.js`，页面 CSP 不允许访问网络（`connect-src 'none'`），所以不能直接 fetch 面板 API。插件每 5 秒把当前状态写成 `page/data.js`（`globalThis.PORTAL_HUB = {...}`），页面定时重载该快照；点击操作时通过 `magpie.options.set({ ...saved, request: { id, action, at, ... } })` 写入请求，Magpie 重载插件后由 `PortalHubPlugin` 处理并写回执。
- **界面风格**：采用小米 HyperOS / MIUI 视觉规范——橙色主色与渐变按钮、28px 圆角卡片、Hero 状态概览与边缘连接环（`n/4`）、4 个指标卡、分段胶囊页签与通知横幅；自动跟随 Magpie 的深浅主题 token。
- **页签**：看板（隧道地址 / 永久域名 / Gradio 模式 / 指标卡 / 真实请求耗时 ↔ 隧道链路探测 / 服务启停 / 摘要 / 同步摘要卡 / 最近请求）、**同步**（状态 Hero 与拓扑、账号与自动填充状态、托管资源与解析同步、规则摘要、同步历史）、服务（cloudflared 状态、启动/停止/重启/修复、自动维护）、密钥（签发 / 查看 / 重命名 / 重新生成 / 删除）、模型（白名单勾选、筛选、强制开关、保存、刷新）、日志（最近 100 条、清空）、局域网（开关、地址/加入链接、掩码密钥、查看/重置）、**设置**（账号与登录、同步规则、自动填充规则；标题栏右上角盾牌图标按钮弹出「本地凭据与同步边界」与「仅留本机（不同步）」弹窗，不在页面平铺这两张卡片）。
- **账号与自动同步（v3.2.0 – v3.5.0）**：页面里的「登录 / 连接账号」只触发服务端打开本机独立面板（API 令牌 / 凭据只在面板输入），**页面本身不出现密码 / Token 输入框**，`page.mjs` 的同步类动作会拒绝任何凭据字段并丢弃未知字段；快照只包含脱敏账号摘要与同步状态。支持只读发现预览（展示来源证据与逐项选择「采用发现值 / 保留本机」，默认保留本机不同值）、首次冲突确认接管、单资源修复 / 释放 / 按资源策略（自动 / 仅提示 / 暂停自动）、账号重连 / 断开、同步历史回滚、同步通知（顶栏铃铛）、拓扑 / 排障文档弹窗、4 步首次连接向导、同步窗口 / 写入限速 / 多账号与多 Zone 绑定设置。云端与配置导出口径均**不包含登录凭据**，且**不做云端配置备份**。
- **真实请求耗时 / 隧道链路探测双视图**：看板延迟卡片默认展示「真实请求耗时」，基于非噪声请求日志（快照 `requestLatency`：最近 15 分钟 + 1 分钟缓冲、最多 800 条脱敏计时样本，预计算 `60 / 300 / 900` 窗口统计）绘制按完成时间分布的端到端延迟、TTFT 与失败红点，展示平均 / P50 / P95 端到端延迟、TTFT 均值、成功率与请求数；空闲时如实显示无请求（不回退健康探测数据）。可切换到「隧道链路探测」（原隧道网络实时波动）：后台每 5 秒探测一次 `/portal-hub/health`（配置优选入口时优先探测 `preferredIps.host` / `bindings.preferredHost`，否则回退永久域名 / 隧道地址；成功以 HTTP 200 判定），记录延迟、状态与时间，保留最近 180 个样本并持久化到 `~/.cache/magpie/portal-hub-net.json`；快照 `net` 字段提供样本、采样间隔、来源、暂停状态与统计（当前 / 平均 / 峰值 / 抖动 / 成功率）。看板图表绘制延迟曲线、移动平均、渐变面积与失败点，支持 60 秒 / 5 分钟 / 15 分钟窗口和悬停提示；手动停止隧道服务后自动暂停采样；探测成功时同步隧道在线状态，避免热重载后的离线误报。
- **AI 延迟测评（v3.8.0）**：真实请求耗时卡片标题栏「AI 测评」按钮提交 `ai-review` 页面动作（固定分析最近 15 分钟窗口，与图表 60 秒 / 5 分钟 / 15 分钟显示窗口独立），弹窗显示 STEP 1 收集请求统计 → STEP 2 调用本地模型分析 → STEP 3 生成测评报告；报告展示评级、延迟构成、关键因子、慢请求 Top 3 与优化建议，支持复制报告 / 重新测评 / 查看上次报告，卡片摘要右侧显示「上次 AI 测评 · X 前 · 评级 Y」。后端 `page.mjs` 仅发送脱敏统计摘要到本机网关默认模型（`/v1/models` 首个 `auto/` 路由组），不经过公网隧道、不进入请求日志；分析状态与报告缓存到 `~/.cache/magpie/portal-hub-ai-review.json`，快照新增 `aiReview`（`running` / `last` / `error`）；无请求 / 网关不可用 / 超时 / 无模型时诚实降级，不影响代理与页面其它功能。
- **看板服务启停**：`cloudflared 服务` 指标卡内提供「启动 / 停止」按钮，快捷操作区提供通栏服务启停磁贴；沿用确认弹窗与 UAC 提权流程，服务页保留完整的启动 / 停止 / 重启 / 修复磁贴与自动维护开关。
- **临时明文**：创建/重新生成/查看密钥、重置/查看 LAN 网关密钥的明文只保存在插件进程内存中，合并到快照里最多 60 秒，不写入 `portal-hub-page-state.json`；过期后自动消失。
- **请求保护**：请求 `id` 去重、10 分钟有效期、处理中标记（中断后不自动重放）；同一时间只允许一个待确认请求，过期后可“解除锁定”。密钥操作使用独立的 `keyId` 载荷字段，不覆盖请求 `id`，避免回执 ID 不匹配导致页面 pending 锁死。
- **快照写入边界**：运行态中只有 `page/data.js` 是插件目录内文件（用于页面读取，已 `gitignore` 且 npm 打包排除）；其他配置/密钥/日志/服务结果仍在 `~/.cache/magpie` 与 `~/.config/magpie`。
- **高级入口**：页面顶部「打开独立面板」可打开浏览器面板 `127.0.0.1:3455`，用于二维码、密钥图标上传、复制现有 LAN 网关密钥等；面板与页面共用 `control.mjs` 中的控制逻辑。

## 面板说明

面板采用**小米 HyperOS 设计语言**（暖橙主色 `#FF6900`、MiSans 字阶、28px 连续圆角卡片、4px 栅格、控制中心风状态磁贴与悬浮胶囊页签，1120px 居中布局），支持**浅色 / 深色主题**（右上角太阳 / 月亮按钮切换，选择保存在浏览器本地）。主界面按 7 个胶囊页签组织：**概览**（状态总览 Hero、快捷磁贴、永久域名、cloudflared 服务、自动化与防休眠、更多隧道工具快捷入口）、**账号与同步**、**密钥**、**模型**、**局域网**、**运行与日志**、**高级工具**（多入口 Ingress、网络与安全诊断、客户端入口优选、开机自启与 CLI、Pinggy、Gradio 实验隧道）。

> **账号与自动同步（v3.5.0，本地面板专用凭据表单）**
> - 账号统一使用 **API 令牌 / API 凭据**连接：Cloudflare 使用最小权限 API Token（`/user/tokens/verify` 校验），DNS 账号支持 ClouDNS（主账号 / 子账号 API 凭据）、DNSPod（API Token `ID,Token`）、阿里云 DNS（RAM AccessKey）与 DigitalOcean（Personal Access Token）。**密码 / Token 表单只在独立面板出现**（不提供浏览器 OAuth 授权），保存前先调用服务商 API 校验，凭据仅写入本机 `~/.config/magpie/portal-hub-accounts.json`（0600）。
> - 登录后自动只读发现账号资源（zone / 隧道 / DNS / SaaS），展示可填充差异与证据（含 ClouDNS NS 委派检查）；点击「填充本机配置并同步」后写入本机并触发对账。
> - 显示托管资源（含按资源策略下拉）、当前同步计划、通知列表、同步历史（可回滚）、拓扑 / 排障文档导出与规则（总开关、仅提示模式、巡检间隔、同步范围、自动刷新优选 IP、同步窗口、写入限速、自动填充规则）。支持重新校验 / 断开账号（可选托管资源清理计划 + 二次确认）、勾选「连接时追加为新账号」支持多账号与单资源修复 / 释放。
> - 新增 API：`GET /api/accounts`、`POST /api/accounts/connect/credentials`、`POST /api/accounts/:id/reconnect`、`DELETE /api/accounts/:id`、`GET /api/sync/state`、`GET /api/sync/history`、`POST /api/sync/{discover,autofill,preview,apply,run,config,resource,rollback}`、`GET /api/sync/notifications`、`POST /api/sync/notifications/read`、`GET /api/sync/topology`。账号/同步接口校验 `Host` 仅回环，写请求要求同源 `Origin` 或 `X-Portal-Hub: 1`，响应 `Cache-Control: no-store`。

### ① 隧道

- 状态点 + 当前隧道地址 + 「复制地址」「立即探测」按钮；模式铭牌（临时隧道 / 永久隧道）。
- 未检测到 `cloudflared` 时，面板顶部会显示提示：可「一键安装 cloudflared」（自动下载并部署，默认经 gh-proxy 加速，SHA256 校验），或改用永久域名；更新时若旧版本正在运行，会自动停止临时隧道，或经一次 UAC 暂停 `cloudflared` 服务、替换二进制并重启服务（取消授权或仍被其它进程占用时保留原文件并给出明确提示）。
- 元信息行：在线状态 · 重启次数 · 上次探测结果 · 反代端口与运行状态。
- **调用地址（OpenAI 兼容）**：`<隧道地址>/v1`，可「复制地址」或「刷新地址」；右侧二维码即扫即用。
- **永久域名**：填入已在 Cloudflare 配好的域名 →「启用永久隧道」即停掉临时隧道、直接激活，铭牌同步变为「永久隧道」；「改用临时隧道」清空后隧道自动重拉。
- **本地 cloudflared 服务**：显示服务是否安装、运行状态、启动类型、隧道名与活跃连接数；提供「启动 / 停止 / 重启 / 修复服务」按钮。权限不足时点击操作会弹出 UAC 管理员授权；「修复服务」会把 `~/.cloudflared/config.yml` 与凭据同步到 SYSTEM 配置目录并重写服务启动参数。永久域名模式下默认开启自动维护（异常时尝试无提权拉起/重启，不自动弹 UAC；手动停止后不再自动拉起）。
- **边缘 IP 优选（v3.5.2 起隐藏，按默认）**：页面与面板不再展示「边缘 IP 优选」卡片，cloudflared 自动选择 Cloudflare 隧道边缘（`protocol=auto`、`ipVersion=auto`，不写 hosts 固定映射）。历史自定义的 `edgeConfig` 会在插件启动时自动迁回默认并清理 `~/.cloudflared/config.yml` 顶层 `protocol` / `edge-ip-version`；hosts 托管块与 SYSTEM 配置中的固定映射在下一次「修复服务」（UAC）时自动清除。`edge.mjs` 的测速与 `/api/edge/*` 接口保留兼容。
- **实验隧道（可选）**：面板「实验隧道」可启用 Gradio 公共中继（`gradio.live`），不需要 cloudflared；地址随机、约1周失效，且经第三方中转，仅建议临时测试；启用前会弹窗确认限制。

### ② 固定密钥

- 签发新密钥（可填客户端名称，如「手机」）。
- 列表显示：图标、名称（点击重命名）、**掩码密钥**（只显示头尾，中间打星）、调用次数。
- 行内操作：**换图标**、**查看**、**重新生成**、**删除**。

> ⚠ 明文弹窗临时显示约 60 秒（过期后自动从快照移除），可随时在列表中再次点击「查看」重新读取；弹窗内可复制明文（复制后弹窗内明文替换为「已复制，密钥已隐藏」，需要时可再次点击「查看」）。密钥以明文 + sha256 哈希存放在 `portal-hub-keys.json`，请按敏感文件对待。

### ③ 供应商列表（模型白名单）

- 列出 Magpie 已启用的模型，**显示完整 `provider/model` ID**（客户端配置时直接照抄），带 免费 / 倍率 / 上下文 徽标。
- 快捷筛选：**全选/全不选/只选免费**，以及 **仅所选**（只显示已勾选的模型）；勾选后点「保存」。
- **强制白名单** 复选框：关 = 放行全部（初次上手友好）；开 = 严格按勾选放行。
- 右键（或长按）模型条目可复制模型 ID。

> Portal Hub **不是模型供应商**，它只中转 Magpie 里已有的模型。因此插件**不登记供应商模型列表**——Magpie 卡片上会显示「未暴露模型」，这是有意设计，不是故障（Magpie 的 per-agent 模型勾选没有 per-provider 白名单字段，且本插件不实现 `fetch`，把模型列进 Magpie 会让 Agent 选中后请求失败）。

### ④ 局域网共享

- 总开关（关闭 / 开启）。
- LAN 地址（OpenAI 兼容）：`http://<LAN IP>:3425/v1`，可「复制地址」或「刷新地址」。
- 网关密钥：输入框**只读显示当前密钥**；「复制密钥」复制明文，「重置密钥」清空后由后端生成新的随机密钥。
- 加入链接：`http://<LAN IP>:3425/join`，可复制 / 刷新；是否已设置加入密码会在下方提示。
- 「允许地址 (CIDR)」白名单：面板**只读展示**，需在 Magpie 主设置里维护。

> ⚠ 开关/密钥写入配置后，若局域网仍连不上，**需要重启 Magpie** 使监听地址生效（面板会明确提示，不假装能热改一切）。

### ⑤ 日志

- 最近请求（最多 100 条），窗口限高 **420px**、可滚动，顶部有「清空日志」（带二次确认，不可撤销）。
- 每条显示：时间 · 客户端密钥名 · 模型 · 状态码（2xx/3xx 绿、4xx/5xx 橙）· 耗时；第二行是来源 IP、请求路径、User-Agent。
- 面板每 5 秒刷新状态、每 8 秒刷新日志。

## 客户端接入

任一 OpenAI 兼容客户端（手机 App、Agent 框架、第三方客户端）填三项：

| 项 | 值 |
|---|---|
| Base URL | `<隧道地址>/v1`（或 `http://<LAN IP>:3425/v1`） |
| API Key | 列表点「查看」或在创建 / 重新生成密钥时弹窗里复制的 `ph-…`（明文临时显示约 60 秒，可再次查看） |
| Model | 面板「供应商列表」里勾选并保存的 `provider/model` ID |

**curl**

```bash
curl -sS "$PORTAL_HUB_BASE_URL/chat/completions" \
  -H "Authorization: Bearer $PORTAL_HUB_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "<provider/model>",
    "stream": true,
    "messages": [{ "role": "user", "content": "你好" }]
  }'
```

**OpenAI SDK（Python）**

```python
import os
from openai import OpenAI

client = OpenAI(
    base_url=os.environ["PORTAL_HUB_BASE_URL"],  # 例如 https://<你的域名>/v1
    api_key=os.environ["PORTAL_HUB_KEY"],        # ph-...
)

stream = client.chat.completions.create(
    model="<provider/model>",
    messages=[{"role": "user", "content": "你好"}],
    stream=True,
)
for chunk in stream:
    print(chunk.choices[0].delta.content or "", end="", flush=True)
```

**OpenAI SDK（Node.js）**

```js
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: process.env.PORTAL_HUB_BASE_URL, // https://<你的域名>/v1
  apiKey: process.env.PORTAL_HUB_KEY,       // ph-...
});

const stream = await client.chat.completions.create({
  model: "<provider/model>",
  messages: [{ role: "user", content: "你好" }],
  stream: true,
});
for await (const chunk of stream) process.stdout.write(chunk.choices[0]?.delta?.content ?? "");
```

> 环境变量请自行设置占位值，不要把真实密钥写进脚本或提交到仓库。

**密钥传递方式**：反代兼容多种客户端习惯，任选其一即可 —— `Authorization: Bearer ph-…`、`Authorization: ph-…`、`x-api-key: ph-…`、`x-goog-api-key: ph-…`、或 URL 查询参数 `?key=ph-…`。

## 配置

**环境变量**（隔离测试 / 高级用法，全部可选）

| 变量 | 默认 | 作用 |
|---|---|---|
| `PORTAL_HUB_PROXY_PORT` | `3486` | 反代监听端口 |
| `PORTAL_HUB_PANEL_PORT` | `3455`（占用则 `3456`） | 面板端口；设置后只尝试该端口 |
| `PORTAL_HUB_GATEWAY_PORT` | `3425` | 上游网关端口（仅作转发目标，插件不监听） |
| `PORTAL_HUB_NO_TUNNEL` | — | `=1` 不拉任何隧道（纯反代 / 隔离测试） |
| `PORTAL_HUB_NO_OPEN` | — | `=1` 硬开关：点「打开控制面板」也不真的开浏览器（测试用） |
| `PORTAL_HUB_CF_BIN` | — | 指定 `cloudflared` 可执行文件路径 |
| `PORTAL_HUB_PROXY_RETRY_MS` | `1500` | 反代端口被占用时的首次重试间隔（ms，测试/高级用；不会放弃重试） |
| `PORTAL_HUB_CF_SERVICE` | `cloudflared` | 管理的 Windows 服务名 |
| `PORTAL_HUB_CF_CONFIG` | `~/.cloudflared/config.yml` | 命名隧道配置文件路径 |
| `PORTAL_HUB_CF_SYSTEM_DIR` | `C:\Windows\System32\config\systemprofile\.cloudflared` | 修复服务时复制到的 SYSTEM 配置目录（高级/测试用） |
| `PORTAL_HUB_PAGE_DATA` | `<插件目录>/page/data.js` | Magpie 页面快照输出路径（测试/高级用） |
| `PORTAL_HUB_PAGE_STATE` | `~/.cache/magpie/portal-hub-page-state.json` | 页面请求回执与去重状态（测试/高级用） |
| `PORTAL_HUB_NET_PROBE_MS` | `5000` | 页面网络波动采样间隔（ms，最小 1000，测试/高级用） |
| `PORTAL_HUB_HOSTS_FILE` | 系统 hosts | 边缘优选写入的 hosts 路径（测试/高级用） |
| `PORTAL_HUB_EDGE_TEST_FILE` | `~/.cache/magpie/portal-hub-edge-test.json` | 边缘测速结果缓存路径（测试/高级用） |
| `PORTAL_HUB_NET_STATE` | `~/.cache/magpie/portal-hub-net.json` | 网络波动样本持久化路径（测试/高级用） |
| `PORTAL_HUB_NET_MAX` | `180` | 保留的网络样本上限（最小 10） |
| `PORTAL_HUB_CF_PROXY` | `https://gh-proxy.org/` | 一键安装的 GitHub 加速前缀；设为空字符串则只直连 |
| `PORTAL_HUB_CF_API` | GitHub API 最新 release | 一键安装的元数据地址（测试 / 高级用法） |
| `PORTAL_HUB_FRPC_BIN` | — | Gradio 模式使用的 `frpc` 路径（默认自动查找 / 下载） |
| `PORTAL_HUB_FRPC_URL` | Gradio CDN | `frpc` 下载地址（测试 / 镜像） |
| `PORTAL_HUB_GRADIO_API` | `api.gradio.app/v3/tunnel-request` | Gradio 隧道元数据地址（测试） |
| `PORTAL_HUB_CF_LOG` | `~/.cache/magpie/portal-hub-tunnel.log` | cloudflared 日志路径 |
| `PORTAL_HUB_CF_TAG` | `portal-hub-tunnel.log` | 进程匹配标记（隔离测试防误杀其他 cloudflared） |
| `PORTAL_HUB_KEYS_FLUSH_MS` | `3000` | 密钥调用计数防抖落盘间隔（ms，最小 50，测试 / 高级用） |
| `PORTAL_HUB_REQUESTS_MAX_BYTES` | `5242880` | 请求日志单文件轮转阈值（字节，最小 1024） |
| `PORTAL_HUB_UPSTREAM_TIMEOUT_MS` | `300000` | 反代转发上游网关的空闲超时（ms，最小 1000） |
| `PORTAL_HUB_MODELS_CACHE_MS` | `5000` | 反代 `/v1/models` 上游原始响应缓存（ms，0 关闭） |
| `PORTAL_HUB_LAN_PROXY_PORT` | `3487` | 开启 LAN 经反代共享时的监听端口（`0.0.0.0`） |
| `PORTAL_HUB_ACCOUNTS_FILE` | `~/.config/magpie/portal-hub-accounts.json` | 账号凭据本地存储路径（0600，仅本机；测试 / 高级用） |
| `PORTAL_HUB_SYNC_FILE` | `~/.cache/magpie/portal-hub-sync.json` | 托管台账路径（无凭据） |
| `PORTAL_HUB_SYNC_HISTORY` | `~/.cache/magpie/portal-hub-sync-history.jsonl` | 同步历史追加日志路径（无凭据） |
| `PORTAL_HUB_SYNC_DOH` | `1` | `=0` 关闭优选 A 记录写入后的公共 DoH 校验（隔离测试用） |
| `PORTAL_HUB_SYNC_STARTUP_MS` | `15000` | 插件启动后延迟多久执行一次完整对账（ms） |
| `PORTAL_HUB_SYNC_TICK_MS` | `30000` | 调度器检查巡检间隔的节拍（ms，最小 1000） |
| `PORTAL_HUB_SYNC_INTERVAL_MS` | （取配置 `intervalSec`） | 强制覆盖定时巡检间隔（测试 / 高级用） |
| `PORTAL_HUB_SYNC_DEBOUNCE_MS` | `1500` | 本地配置变更后去抖同步延迟（ms，最小 10） |
| `PORTAL_HUB_CF_API_BASE` / `PORTAL_HUB_CLOUDNS_API_BASE` | 官方 API 地址 | 覆盖 Cloudflare / ClouDNS API Base（测试 / 代理） |
| `PORTAL_HUB_DNSPOD_API_BASE` / `PORTAL_HUB_ALIYUN_DNS_API_BASE` / `PORTAL_HUB_DIGITALOCEAN_API_BASE` | 官方 API 地址 | 覆盖 DNSPod / 阿里云 DNS / DigitalOcean DNS API Base（测试 / 代理） |
| `PORTAL_HUB_SYNC_NOTIFICATIONS` | `~/.cache/magpie/portal-hub-sync-notifications.json` | 同步通知本机存储路径（无凭据） |
| `PORTAL_HUB_SYNC_REFRESH_COOLDOWN_MS` | `900000` | 自动刷新优选 IP 冷却时间（ms，15 分钟） |
| `PORTAL_HUB_SYNC_REFRESH_IMPROVE_RATIO` | `0.85` | 自动刷新优选 IP 的延迟改善阈值（需优于基线比例） |
| `PORTAL_HUB_SYNC_WAIT_POLL_MS` | （按 10s / 30s / 1m / 5m 退避） | 覆盖等待证书轮询间隔（测试 / 高级用） |
| `PORTAL_HUB_SYNC_WRITE_GAP_MS` | （取配置 `writeGapMs`，默认 `60`） | 同一轮同步内相邻远端写操作最小间隔（ms，测试 / 高级用） |
| `PORTAL_HUB_SYNC_PROPAGATE_GRACE_MS` | `90000` | `propagating` 解析生效宽限期（ms，期间不重复写入） |
| `PORTAL_HUB_SYNC_PROPAGATE_POLL_MS` | `15000` | `propagating` 状态提前轮询间隔（ms） |
| `PORTAL_HUB_SYNC_NS_CHECK` | `1` | `=0` 关闭同步前的 NS 委派检查（隔离测试 / 高级用） |
| `PORTAL_HUB_PREFERRED_CHECK_MS` | `1800000` | 客户端优选 IP 后台巡检间隔（ms，最小 60000） |
| `PORTAL_HUB_PREFERRED_START_MS` | `15000` | 插件启动后延迟多久补查一次超过 5 分钟未巡检的优选 IP（ms，`0` 关闭） |
| `PORTAL_HUB_AI_REVIEW_STATE` | `~/.cache/magpie/portal-hub-ai-review.json` | AI 测评状态与报告缓存路径（无凭据；测试 / 高级用） |
| `PORTAL_HUB_AI_REVIEW_TIMEOUT_MS` | `45000` | AI 测评调用本机网关的超时时间（ms，最小 1000） |
| `PORTAL_HUB_AI_REVIEW_MAX_TOKENS` | `2400` | AI 测评请求的最大输出 tokens（512–4096） |
| `PORTAL_HUB_AI_MODEL` | （自动选择 `auto/` 默认路由） | 强制指定 AI 测评入口模型（测试 / 高级用，页面不暴露选择器） |

**Magpie 原生开关**（供应商卡片 → *Plugin options*）

| 开关 | 效果 |
|---|---|
| 只允许免费模型 | 在面板白名单基础上再收窄：只放行 `providers-state.json` 中 `free: true` 的模型，以及 `providers.json` 中 `routing: "free"` 的路由组 |
| 只允许路由组 | 只放行 `auto/`、`group/` 开头的路由组模型，不直接暴露单品模型 |

两个开关都在每次校验时实时读取，**改动立即生效，无需重启**。即使面板关掉了「强制白名单」，这两个开关依然生效。

**运行态文件**（全部在 `~/.cache/magpie` 与 `~/.config/magpie`，**绝不写插件目录**——Magpie 监听插件目录热重载，往里写文件会触发重载风暴）

| 文件 | 用途 |
|---|---|
| `~/.cache/magpie/portal-hub-config.json` | 模型白名单 + 强制开关 + 永久域名 + 优选 IP + `syncConfig`（同步范围 / 模式 / 绑定元数据，**不含凭据**） |
| `~/.cache/magpie/portal-hub-keys.json` | 固定密钥（**敏感**，含明文与 sha256 哈希） |
| `~/.config/magpie/portal-hub-accounts.json` | Cloudflare / ClouDNS / DNSPod / 阿里云 DNS / DigitalOcean 登录凭据（**敏感**，支持多账号，仅本机 `0600`，不进快照 / 导出 / 日志 / 云端） |
| `~/.cache/magpie/portal-hub-sync.json` | 托管资源台账（remoteId / desired / appliedHash / stage / driftCount / 回滚日志 / 资源策略，无凭据） |
| `~/.cache/magpie/portal-hub-sync-history.jsonl` | 同步历史（追加写、最多 50 条，脱敏无凭据） |
| `~/.cache/magpie/portal-hub-sync-notifications.json` | 同步通知（最多 50 条，脱敏无凭据） |
| `~/.cache/magpie/portal-hub-topology.md` | 最近一次生成的拓扑 / 排障文档（脱敏无凭据） |
| `~/.cache/magpie/portal-hub-requests.jsonl` | 请求日志（追加写） |
| `~/.cache/magpie/portal-hub-state.json` | 隧道运行态（地址 / 存活 / 重启次数） |
| `~/.cache/magpie/portal-hub-net.json` | 页面网络波动采样（时间 / 延迟 / 成败，最近 180 个） |
| `~/.cache/magpie/portal-hub-edge-test.json` | 边缘 IP 测速结果（按延迟排序，最近一次） |
| `~/.cache/magpie/portal-hub-tunnel.log` | cloudflared 日志（每次拉起前清空） |
| `~/.config/magpie/settings.json` | LAN 开关 `lan` / 网关密钥 `lanKey`（面板读写） |
| `~/.config/magpie/join.json` | 加入密码状态（面板只读） |
| `~/.config/magpie/icons/` + `plugin-icons.json` | 客户端自定义图标落地 |

## 安全说明

**鉴权边界在反代，不在网关。** 客户端带 `ph-` 密钥访问隧道 → 反代校验 → 通过后裸转发到 `3425`（网关在 `127.0.0.1` 上不要求鉴权）。反代转发时**不带任何网关密钥**，也**不把自己的密钥透传给网关**。

- **密钥默认掩码，可按需查看**：列表只有头尾掩码，点击「查看」后明文仅在弹窗中临时显示（约 60 秒），关闭或过期后可再次点击「查看」重新读取；明文 + sha256 哈希存放在 `portal-hub-keys.json`，请按敏感文件对待（不要提交到任何仓库 / 云同步目录）。
- **剥掉真实 IP 头再转发**：反代在转发前会删除 `X-Forwarded-For`、`X-Real-IP`、`CF-Connecting-IP`、`True-Client-IP`、`X-Client-IP`、`Forwarded`、`CF-Pseudo-IPv4`。原因：Magpie 看到这些头会把请求判定为外部请求并额外索要网关 Key，导致隧道流量被拒。Portal Hub 已完成鉴权，所以统一剥掉，让上游按本机回环处理。**Portal Hub 自己的请求日志仍保留真实来源 IP**（优先取 `cf-connecting-ip` / `x-forwarded-for`，回退 socket 地址）。
- **模型白名单是硬门**：反代对 `chat/completions`、`completions`、`messages`、`responses`、`embeddings` 端点校验请求体 `model` 字段，未放行直接 `403`。请求体上限 5 MB。
- **面板只在 `127.0.0.1` 监听**，不暴露到隧道，且面板自身不需要鉴权——因此不要把面板端口转发到公网。
- **健康检查端点** `/portal-hub/health` 无需鉴权，仅返回 `{ ok, ts }`，不含任何密钥或配置。
- **面板 API 无鉴权**：`/api/keys/create`、`/api/keys/regenerate`、`/api/keys/reveal`、`/api/lan/key-secret` 等接口会返回明文密钥。因为面板只监听 `127.0.0.1`，风险限于本机用户——但请勿把面板端口转发到公网，也勿在不受信任的机器上启用本插件。v3.2.0 新增的 `/api/accounts*`、`/api/sync*` 额外校验 `Host` 仅允许回环地址，写请求要求同源 `Origin` 或 `X-Portal-Hub: 1`，响应 `Cache-Control: no-store`，并统一脱敏不回显凭据。
- **账号凭据只留本机**：Cloudflare / ClouDNS 登录凭据保存在 `~/.config/magpie/portal-hub-accounts.json`（`0600` 原子写），不进入配置导出、页面快照、同步台账 / 历史、错误信息或任何云端。**不提供云端配置备份 / 同步通道**（无 `configDoc` / KV / R2 / Gist）。Magpie 页面同步类动作在 `cleanPayload()` 中显式拒绝任何 token / password / secret 类字段，避免持久化到 Magpie `plugins.json` 的请求载荷中。
- **隧道不是密钥的替代品**：临时 `trycloudflare.com` 域名是公开可访问的 URL，安全性完全取决于 `ph-` 密钥强度与白名单范围。建议长期使用配好鉴权的**永久域名**。
- **一键安装的信任边界**：只从 `cloudflare/cloudflared` 官方 release 下载，SHA256 取自 GitHub API；默认经 `gh-proxy.org` 加速（可用 `PORTAL_HUB_CF_PROXY` 改或清空）。下载失败或校验不符会删除临时文件，不会执行。
- **Gradio 实验隧道**：经 Gradio/Hugging Face 公共中继，地址随机且约1周失效；Gradio 的 share 机制面向其应用演示，本插件仅把它作为临时备用，不保证可用性。

## 端口与限制

| 端口 | 归属 | 本插件行为 |
|---|---|---|
| `3425` | Magpie 主网关 | **只读引用**（转发目标），插件从不监听 |
| `3486` | Portal Hub 反代 | 监听 `127.0.0.1`，隧道指向这里 |
| `3487` | Portal Hub LAN 反代（可选） | 仅开启「经反代共享」时监听 `0.0.0.0`，复用同一套鉴权 / 白名单 / 日志 |
| `3455` / `3456` | Portal Hub 面板 | 监听 `127.0.0.1`；3455 被占用则自动回退 3456，仍失败则每 1.5s 重试（最多 5 次） |

**已知限制**

- 反代端口 `3486` 是本项目相对红线登记端口（`3426`）的**例外**：实测 `3426` 已被其他插件占用，红线禁止抢占他人端口，故改用 `3486`（已在代码注释中记录）。可用 `PORTAL_HUB_PROXY_PORT` 覆盖。
- 端口被占用时**降级退出该功能，不抢占、不 kill 占用进程**；反代在 `EADDRINUSE` 时持续退避重试（前 10 次每 1.5s，之后 5s / 15s），直到端口释放，以容忍 Magpie 插件更新/重载期间旧宿主释放端口较慢。
- **请求体会被缓冲**（为了读 `model` 做白名单校验），上限 5 MB；响应流式直传不缓冲，SSE 不受影响。
- **Token 用量为旁路提取**：非流式 JSON 与 SSE 均会尝试解析 usage（OpenAI / Anthropic / Responses），只采集有限头部 / 尾部文本；若上游不返回 usage 或响应过大被截断，则记为 0，不影响转发。
- **白名单校验只对带 `model` 字段的推理端点生效**；`/v1/models` 这类元端点按当前密钥权限过滤返回（仍需通过密钥校验）。
- **白名单匹配规则**：带 provider 前缀的条目（如 `provider/model`）精确匹配同供应商模型，避免跨供应商同名模型互相掩盖；裸 ID 条目（如 `model`）仍可命中任意供应商的同名模型。失效检测与清理使用同一规则。
- **临时隧道地址可能因 Cloudflare 限流而变化**：短时间内反复创建临时隧道会触发 IP 级 429，插件会进入长退避（60s / 180s / 600s）。根治办法是在面板填永久域名。
- **本机可能解析不了 `trycloudflare.com`**（国内网络常见），所以临时隧道模式**不靠公网探测判活**，而用「cloudflared 进程存活 + 日志出现 `Registered tunnel connection`」判活，避免误杀好隧道。永久域名模式才走公网探测。
- **LAN 监听地址需要重启 Magpie 才生效**；CIDR 白名单面板只读。
- **加入密码**面板不代写（涉及 Magpie 内部 PBKDF2 落库），请在 Magpie 主设置里设置。
- **图标 / Agent 分类接口**（`/api/agent/icon`、`/api/agent/rename`）已接入面板日志区「Agent 分类 / 图标（高级）」。
- 仅在 **Windows** 宿主上完成完整实机验证；Linux `systemd` / macOS `launchd` 服务查询与启停为尽力而为实现（非 Windows 修复服务需手动配置），非 Windows 平台的临时隧道进程探测逻辑可能不可用（永久域名 / 纯 LAN 模式不受影响）。
- **永久域名配置体检**依赖 `~/.cloudflared/config.yml` 的简单字段解析（不引入 YAML 依赖）；DNS 查询超时或失败会作为提示信息返回，不影响其余检查。
- **Magpie 页面没有网络权限**：不能加载外部资源或直接访问本地面板 API；动态数据只能通过插件写出的 `page/data.js` 快照获得，操作只能通过 `magpie.options` 请求交接。
- **Magpie 页面不自动写回选项清理请求**：历史 `request` 会留在 `plugins.json` 的插件 options 中；插件按 `id` 去重并拒绝 10 分钟前的请求，不会重复执行。
- 密钥图标上传、复制当前 LAN 网关密钥需要打开独立面板（页面提供「打开独立面板」按钮）；二维码与接入片段已内置到 Magpie 组件页面。
- 一键安装支持 Windows（x64）与 Linux（x64 / arm64）；**Windows ARM64 与 macOS 暂不支持一键安装**，请手动安装 cloudflared。
- **Gradio 实验隧道**：地址随机、约1周失效、依赖 Gradio/HF 公共中继，可能被限流（HTTP 503）；首次使用会尝试从 Gradio CDN 下载 `frpc`（可用 `PORTAL_HUB_FRPC_BIN` 指定已有文件）。
- **账号自动同步**：同步统一使用 API 令牌（Cloudflare API Token、DNS 服务商 API 凭据 / Token），不提供浏览器 OAuth 授权；DNS 服务商支持 ClouDNS、DNSPod、阿里云 DNS、DigitalOcean 与同账号 Cloudflare DNS；首次遇到未托管同名不同值记录（含同名 CNAME 与 A 冲突）必须勾选确认接管，托管删除同样需确认。
- **远端写入校验**：优选 A 集合替换采用「先加后删」并在写入后回读 API + 公共 DoH 校验（可用 `PORTAL_HUB_SYNC_DOH=0` 关闭 DoH）；Cloudflare for SaaS 采用两阶段（先写验证 TXT / 临时 CNAME 并等待证书 `active`，active 后删除临时 CNAME 再切 A 记录），证书非 active 期间不会写入 A 记录。

## 故障排查

| 现象 | 可能原因 | 处理 |
|---|---|---|
| 客户端 `401 无效或缺失的 Portal Hub 密钥` | 密钥未带 / 拼错 / 已被重新生成 | 面板核对密钥名，点「查看」重新读取明文；若仍无法恢复可重新生成（旧密钥立即失效） |
| 客户端 `403 模型 … 未在 Portal Hub 白名单中` | 模型未勾选，或被 Magpie 原生开关收窄 | 面板「供应商列表」勾选并保存；检查供应商卡片的「只允许免费模型 / 只允许路由组」 |
| `502 转发到 Magpie 网关失败` | Magpie 网关未运行或端口不是 3425 | 确认 Magpie 在跑；如端口不同，设 `PORTAL_HUB_GATEWAY_PORT` |
| 面板打不开 | 3455 / 3456 都被占用 | 看 Magpie 日志里的 `[portal-hub] 面板已启动: http://127.0.0.1:<port>`；或设 `PORTAL_HUB_PANEL_PORT` |
| 面板顶部提示「未检测到 cloudflared」 | 临时隧道需要 cloudflared | 点「一键安装 cloudflared」；或装好并设 `PORTAL_HUB_CF_BIN`；或直接填永久域名 |
| 隧道频繁重启、地址变来变去 | Cloudflare 429 限流 | 面板填**永久域名**（根治）；插件会自动长退避，等待冷却 |
| 隧道流量被网关要求网关 Key | 真实 IP 头未被剥掉（不应发生） | 反代已固定剥掉 `X-Forwarded-For` / `CF-Connecting-IP` 等头；若仍出现，请附日志提 issue |
| LAN 客户端连不上 | 监听地址未生效 | 重启 Magpie；确认 CIDR 白名单没有拦掉客户端 |
| Magpie 日志出现 `the plugin host quit: exit status 1` | 宿主级崩溃（会影响全机插件） | 先在 `plugins.json` 把本插件条目设为 `"off": true`（**只改自己这一条**），再按下方开发与测试定位 |

**日志位置**：插件日志前缀 `[portal-hub]`，输出到 Magpie 宿主控制台 / Magpie 应用日志。

## 开发与测试

**项目结构**

```
index.mjs      插件入口：启动序列（含同步调度器）、卡片状态行、卡片动作、Plugin options
tunnel.mjs     隧道看护：双模启动、进程收养、健康探测、退避重排
cfservice.mjs  本地 cloudflared Windows 服务管理：状态、启停、修复、自动维护
control.mjs    共享控制编排：永久域名 / 隧道模式 / 立即探测 / 账号与同步控制桥
page.mjs       Magpie 页面控制器：page/data.js 快照 + options 请求处理（含 sync-* 动作校验）
accounts.mjs   账号中心：本机凭据文件（0600）、脱敏视图、账号与同步状态汇总
providers/     Cloudflare（DNS / Tunnel / SaaS）、ClouDNS、DNSPod、阿里云 DNS、DigitalOcean 适配器及注册表
discover.mjs   账号资源只读发现与自动填充推导 / 差异 / 选择性写入
sync.mjs       DNS / SaaS 同步引擎：期望状态、计划、两阶段 SaaS、先加后删 A 集合、回读 + DoH、台账 / 历史 / 回滚、通知、退避、窗口与限速、资源策略
topology.mjs   同步拓扑 / 排障文档自动生成（脱敏 Markdown）
proxy.mjs      反代：密钥校验、模型白名单、剥头转发、流式 pipe、请求记录
keys.mjs       固定密钥：签发 / 重新生成 / 掩码 / 校验
models.mjs     模型扫描（带徽标）+ 白名单校验 + 原生开关叠加 + syncConfig 归一化
requests.mjs   请求日志 JSONL + Agent 图标 / 重命名
lan.mjs        局域网共享读写
panel.mjs      本地 Web 面板（页面 + /api/* 路由）
page/          Magpie 组件页面（index.html / style.css / requests.js / app.js / icon.svg）
docs/design/   账号自动同步设计稿与交互界面稿
assets/        portal-hub.png（图标）、page-*.png（页面截图）、qrcode.js（MIT，二维码生成）
test/          node:test 自动化测试（页面请求 / 密钥操作 / 网络采样 / 反代重试 / 账号与同步等）
```

**语法检查**（提交前必做；注意：`node --check` 只查语法，**查不出未定义标识符**）

```bash
node --check index.mjs
node --check tunnel.mjs
node --check proxy.mjs
node --check keys.mjs
node --check models.mjs
node --check requests.mjs
node --check lan.mjs
node --check panel.mjs
node --check control.mjs
node --check page.mjs
node --check accounts.mjs
node --check discover.mjs
node --check sync.mjs
node --check topology.mjs
node --check providers/cloudflare.mjs
node --check providers/clouddns.mjs
node --check providers/dnspod.mjs
node --check providers/aliyun.mjs
node --check providers/digitalocean.mjs
node --check providers/registry.mjs
node --check page/app.js
node --check page/requests.js
```

**自动化测试**（隔离临时目录，不触碰真实配置）

```bash
npm test
# 等价于 node --test test/page.test.mjs test/proxy-retry.test.mjs test/storage.test.mjs test/proxy-forward.test.mjs test/models.test.mjs test/selfcheck.test.mjs test/observability.test.mjs test/advanced.test.mjs test/edge.test.mjs test/ingress-diagnose.test.mjs test/client-edge.test.mjs test/policies-autostart.test.mjs test/awake.test.mjs test/sync-autofill.test.mjs test/sync-p1.test.mjs test/sync-p2.test.mjs
```

**标识符双向核对**（本项目历史上两次宿主级崩溃都源于「调用了从未定义的函数」）

```bash
# 对本次新增 / 修改的每个函数名，确认同时能看到定义处与调用处
grep -rn "<函数名>" --include="*.mjs" .
```

**模块加载冒烟测试**（不建公网隧道、不开浏览器、端口可覆盖；仅 `import` 模块，**不会启动任何服务**，可安全重复执行）

```bash
PORTAL_HUB_NO_TUNNEL=1 \
PORTAL_HUB_NO_OPEN=1 \
PORTAL_HUB_PROXY_PORT=34860 \
PORTAL_HUB_PANEL_PORT=34550 \
PORTAL_HUB_GATEWAY_PORT=3425 \
node --input-type=module -e "import('./index.mjs').then(m => console.log(Object.keys(m)))"
# 期望输出：[ 'PortalHubPlugin' ]
```

> 仓库已包含自动化测试脚本（`npm test` / `node --test test/page.test.mjs test/proxy-retry.test.mjs test/storage.test.mjs test/proxy-forward.test.mjs test/models.test.mjs test/selfcheck.test.mjs test/observability.test.mjs test/advanced.test.mjs`），测试使用隔离临时目录，不会触碰真实配置。端到端验证仍需在真实 Magpie 宿主里进行：启用插件后确认 `[portal-hub]` 日志里出现「反代已启动」「面板已启动」，并在面板点「立即探测」看探测结果。

**改代码前请注意**（本插件与全机所有 Magpie 插件共用一个宿主进程）

- 任一未捕获异常会杀掉整个宿主（3425 返回 502），所以：init 整体 try/catch、所有回调体 try/catch、异步 IIFE 挂 `.catch`、日志函数永不抛错。
- 所有异步回调 / promise 必须收敛（`.catch` 或外层 try/catch）。
- 只使用本插件自己的端口，不抢占、不 kill 其他进程；不调用 `process.exit` / `process.abort` / `process.kill`。
- 运行态只写 `~/.cache/magpie` 与 `~/.config/magpie`，**不要往插件目录写文件**（会触发 Magpie 热重载风暴）。
- 修改 `~/.config/magpie/plugins.json` 时**只改本插件自己那一条**，改前先备份，改后验证 JSON 合法。

## 免责声明

- 本项目为第三方开源项目，与 Magpie、Cloudflare、Gradio、Hugging Face 均无隶属、合作或背书关系。
- **Gradio 实验隧道不是 Gradio 官方支持的使用方式**：它通过 Gradio/Hugging Face 公共中继转发本机流量，地址随机、约1周失效、可能被限流或随时停止；仅供临时测试，不保证可用性、连续性或安全性。请勿用于需要稳定地址的生产或长期客户端。
- 使用 Cloudflare 隧道、永久域名、LAN 共享或 Gradio 中继时，请自行遵守对应服务的条款与当地法律；不得用于违法、侵权、滥用或未经授权的访问。
- `ph-…` 密钥、网关配置与公网暴露风险由使用者自行保管和承担；请勿把控制面板端口转发到公网。
- 本软件按 **MIT** 许可“按现状”提供，不附带任何明示或默示担保；作者与贡献者不对因使用或无法使用本软件造成的任何直接或间接损失承担责任。

## English

**鹊枢 (Portal Hub)** is a Magpie provider plugin that exposes your local Magpie gateway (`127.0.0.1:3425`) to phones, external agents and third-party OpenAI-compatible clients. It runs a local reverse proxy on `127.0.0.1:3486` with fixed `ph-…` keys, a model allowlist and request logging, then publishes it over a Cloudflare tunnel (permanent domain or temporary `trycloudflare.com` tunnel) or LAN.

It ships a built-in Magpie page **鹊枢** in a Xiaomi HyperOS-inspired style — with a live tunnel latency chart (5-second health probes, 60s / 5m / 15m windows, moving average and failure points), start/stop controls for the local `cloudflared` service on the dashboard, fixed-key management, model allowlist, request logs and LAN sharing — plus a local web panel on `127.0.0.1:3455` (fallback `3456`) for QR codes, key icons and advanced settings.

Since **v3.5.0**, you can also connect **Cloudflare** (a least-privilege API token) and DNS providers (ClouDNS / DNSPod / Aliyun DNS / DigitalOcean API credentials or tokens) inside the plugin's Sync / Settings tabs or local panel. Account credentials are stored **only** in local `~/.config/magpie/portal-hub-accounts.json` (0600) — never uploaded, never synced to any cloud config backup. After connecting, Portal Hub performs read-only discovery of existing Cloudflare zones, tunnels, DNS records and SaaS state to auto-fill local settings (so another computer only needs to connect the same accounts), then continuously reconciles local desired state with ClouDNS / Cloudflare DNS / Cloudflare for SaaS (strict A-record set replacement with add-before-delete, readback + DoH verification, drift repair, and explicit first-time confirmation before adopting unmanaged conflicting records). `ph-` keys, model allowlists and aliases stay local-only.

**Quick start:** install with `magpie plugin add magpie-portal-hub` (or `github:smrsmr/magpie-portal-hub`), enable *鹊枢* in Magpie, open the built-in page or local panel, then use `<tunnel>/v1` plus a `ph-…` key in any OpenAI-compatible client. The key is shown **once** — copy it before closing the dialog.

**Disclaimer:** This is an unofficial third-party plugin, not affiliated with or endorsed by Magpie, Cloudflare, Gradio, or Hugging Face. The Gradio tunnel is an experimental fallback that relays local traffic through third-party public infrastructure; its address is random and expires in about a week, and it may be rate-limited or unavailable. Use it for temporary testing only. The software is provided "as is" under the MIT License, without warranties of any kind; use at your own risk and comply with the terms of the services you use.

## License

本项目以 **MIT** 许可发布（`package.json` 的 `"license": "MIT"`）。

> 仓库根目录已包含 `LICENSE`（MIT），与 `package.json`、徽章一致。

第三方：二维码生成使用 [qrcode.js](https://github.com/kazuhikoarase/qrcodejs)（Kazuhiko Arase，MIT），已随 `assets/qrcode.js` 分发。
