# 鹊枢 · 账号登录、自动填充与 DNS 同步 — 设计稿

> 版本：v0.3（2026-12-27） · 状态：设计已确认（已吸收评审意见）
> 配套界面稿：[account-sync-mockup.html](./account-sync-mockup.html)（浏览器直接打开；浅色 / 深色与 5 种场景可切换）
>
> **实现变更（v3.5.0，2026-12-27）**：账号连接简化并统一为 **API 令牌** —— Cloudflare 仅使用最小权限 API Token（`/user/tokens/verify` 校验），DNS 服务商使用 API 凭据 / Token；移除 Cloudflare OAuth 2.0 + PKCE 授权、回调端点与相关环境变量（下文涉及 OAuth 首选登录的历史设计描述以本条为准）。

## 0. 评审结论（已确认）

| 项 | 结论 |
|---|---|
| 云端配置备份 / `configDoc` 存储通道（KV / R2 / Worker） | **不做**。不引入任何云端配置存储；账号信息与本地配置只留在本机，不向云端上传配置备份 |
| 换电脑如何自动填充 | 登录 Cloudflare 与 ClouDNS 后，**只读发现**账号下现有资源（zone、隧道、DNS 记录、SaaS 状态），自动回填本机配置并确认；不依赖云端配置备份 |
| Cloudflare OAuth 2.0 公共客户端 | **已确认可以**：OAuth 2.0 + PKCE 作为首选登录路径；若实现时公共客户端不可行，P0 先上最小权限 API Token 引导，账号模型与界面不变 |
| `ph-` 密钥 | 始终仅留本机，不跨设备同步 |
| P0 DNS 服务商 | ClouDNS（样例使用）+ Cloudflare DNS（同账号直接管理）；DNSPod / 阿里云 DNS 放 P1 |
| 首次接管 | 首次遇到同名不同值记录需勾选确认接管一次，之后自动同步；TTL 默认 60 秒；自动刷新优选 IP 默认关闭 |
| 安全边界展示（评审补充） | 设置页不再单独用卡片平铺「本地凭据与同步边界」「仅留本机（不同步）」；改为设置页标题栏右侧一个盾牌图标按钮，点击弹出弹窗查看 |

## 1. 一句话定位

在 Hub 登录 **Cloudflare 账号** 和 **DNS 账号**（ClouDNS，以及同账号下的 Cloudflare DNS）后：

1. **当前配置自动填充**：向导或登录完成后从账号拉取域名、隧道、zone、现有解析记录与优选 IP，自动填好本机配置；
2. **换电脑只需登录同一账号**：新电脑登录 Cloudflare + ClouDNS 后，只读发现账号现有资源，自动回填主域名、隧道绑定、优选入口与优选 IP，并确认同步；
3. **连接之后持续同步远端 DNS**：本地配置是唯一事实来源；本地变更自动写入 Cloudflare DNS / ClouDNS，定时巡检修复云端漂移；
4. **账号信息与凭据只留本地**：全部登录凭据保存在本机配置文件；**不上传云端、不做云端配置备份**。

## 2. 背景与痛点

目前 `magpie-portal-hub` 的配置只保存在本机 `~/.cache/magpie/portal-hub-config.json`，导致：

- 换了电脑要重新填永久域名、隧道名、优选入口与优选 IP；
- 即使不换电脑，`preferredIps` 改了也不会更新到 ClouDNS：

| 来源 | `api.cf.tigerflying.top` 的 A 记录 |
|---|---|
| 本地 `preferredIps.ips` | `104.16.34.1` / `104.16.28.1` / `104.16.32.1` |
| 公网实际解析 | `104.17.160.128` / `104.19.160.64` / `104.18.192.1` |
| 结论 | 不一致；需要 ClouDNS 侧更新 |

v2.4 曾实现过 Cloudflare for SaaS + ClouDNS 手动编排，但无登录态、无自动填充、无首次之后的持续同步，已被移除。本功能重新设计为「登录即自动填充 → 首次确认 → 后续自动同步 → 换机登录账号自动回填」。

## 3. 目标与范围

### 3.1 做

| 能力 | 说明 |
|---|---|
| 账号登录 | Cloudflare（OAuth 2.0 + PKCE 首选；不可行时 API Token 引导）；ClouDNS（主/子账号 API 凭据） |
| 自动填充 | 登录后只读拉取账号下的 zone、隧道、现有解析记录，自动填入 Hub 配置表单，用户确认即可用 |
| 换机自动填充 | 新电脑登录 Cloudflare + ClouDNS 后，从账号现有资源发现主域名 / 隧道 / 优选入口 / 优选 IP 并回填本机配置；不依赖云端配置备份 |
| DNS 解析同步 | 把 `preferredIps` 等期望状态写入 ClouDNS / Cloudflare DNS，支持首次接管、后续本地变更自动推送、远端漂移修复 |
| 配置管理页 | 新增「设置」页签：账号与登录、同步规则、自动填充规则；安全边界与仅留本机清单收进标题栏盾牌图标弹窗 |
| 同步可视化 | 同步页、设置页、看板摘要、首次向导、面板「账号与同步」区块 |

### 3.2 不做

- **不做云端配置同步 / 云端配置备份**：不引入 Cloudflare KV / R2 / Worker 或任何第三方存储（GitHub Gist 等）来保存或同步 Hub 配置。
- 不把登录凭据、OAuth token 或账号信息上传到任何云端。
- 不同步纯本机配置：模型白名单 / 别名、`ph-` 密钥、端口与路径、服务状态、日志、测速样本等（见 6.2）。
- 不修改域名注册商、不购买域名、不改 Cloudflare WAF / Workers / 缓存等无关设置。
- 不自动删除未托管记录；首次接管必须确认。

## 4. 核心设计决策

### 4.1 登录与凭据：只留在本地配置文件

- 凭据文件：`~/.config/magpie/portal-hub-accounts.json`（权限 `0600`，原子写，绝不写入插件目录）。
- 不进入：`portal-hub-config.json`、页面快照 `page/data.js`、`/api/state`、配置导出、同步历史、日志、错误信息、Magpie 页面请求载荷；**更不会上传到任何云端**。
- Magpie 页面里的「登录账号」只触发服务端打开系统浏览器（OAuth）或独立面板（输入 Token / 密码），页面本身永不出现密码框或 Token 字段。
- **OAuth 2.0（已确认可以）**：Cloudflare 采用 OAuth 2.0 授权码 + PKCE 作为首选路径，回调本机回环地址；state / nonce 一次性有效（10 分钟）。若实现时公共客户端（client_id）注册不可行，P0 先上最小权限 API Token 引导（`Zone:Read`、`DNS:Edit`、`Cloudflare Tunnel:Edit`，开启优选时 `SSL and Certificates:Edit`），账号模型与界面不变。ClouDNS 无 OAuth，统一走 API 凭据（主账号 / 子账号）。

### 4.2 配置来源：本机是唯一事实来源，账号资源只用于「自动填充」与「远端解析同步」

| 方向 | 来源 | 说明 |
|---|---|---|
| **A. 自动填充（账号 → 本机）** | 已登录账号下的现有资源（只读） | 登录 / 换机后读取 Cloudflare 的 zone、命名隧道、DNS 记录、SaaS 状态与 ClouDNS 的 zone、NS、A / CNAME / TXT 记录，推导并填充本机配置；首次 / 本机已有不同配置时先预览确认 |
| **B. 解析同步（本机 → 远端 DNS / SaaS）** | 本机 Hub 配置 | 以合并 / 确认后的本地配置为准，写入 Cloudflare DNS、Cloudflare for SaaS 与 ClouDNS；定时巡检修复远端漂移 |

**不存在的方向**：本机 → 云端配置存储（不做配置上传 / 备份）；账号 → 其它设备的纯本机配置（白名单、别名、密钥等不跨设备）。

换电脑的完整链路：

```
电脑 B 登录 Cloudflare + ClouDNS
  → 校验登录（凭据只保存到本机 portal-hub-accounts.json）
  → 只读发现账号现有资源（A 面）：
       · Cloudflare：zone、命名隧道、主域名 CNAME、ingress 相关 DNS、Fallback Origin / Custom Hostname
       · ClouDNS：zone、NS、优选入口 A 记录集合、验证 TXT
  → 推导出可自动填充的本机配置：主域名、隧道绑定、优选入口、preferredIps、ingressRules…
  → 与本机现有配置对比（空本机直接预览；已有不同配置展示逐项差异）
  → 用户确认「填充并同步」
  → 写入本机配置（自动填充）
  → 以本地配置重算期望状态，对账远端 DNS（B 面）
  → 不一致则按规则同步 ClouDNS / Cloudflare DNS（首次冲突需确认）
  → 完成，状态显示「已同步」
```

> 模型白名单、模型别名、`ph-` 密钥等纯本机配置无法从 Cloudflare / ClouDNS 资源推导，**不跨设备同步**；换机后沿用本机已有配置或手动维护。

### 4.3 首次确认，之后自动

- **首次同步 / 首次自动填充**（无论本机首次连接，还是新电脑首次登录）：先展示「将要填充的配置项 + 将要写入远端的 DNS 变更」预览，用户确认后应用。尤其对已存在但值不一致的 ClouDNS 记录（如样例中的 6 个 IP），需勾选一次「接管并替换」。
- **之后**：
  - 本地配置改动 → 约 2 秒去抖后同步远端 DNS / SaaS；
  - 远端 DNS 漂移 → 定时巡检（默认 5 分钟）发现后自动按本地期望值修复并校验；
  - 同账号在另一台电脑修改了本地配置并同步到 DNS 后，本机巡检发现 DNS 变化会按托管规则修复回本机期望（本机是唯一事实来源）；换新电脑时则通过「自动填充」从账号资源回填。
- 登录失效时停止远端写入，本地配置不变，状态显示「登录已失效 · 重新登录」。

## 5. 用户流程

**信息架构（页签与入口）**

| 位置 | 内容 |
|---|---|
| Magpie 页面顶部页签 | 看板 / **同步**（新增，带待处理 / 漂移角标）/ 服务 / 密钥 / 模型 / 日志 / 局域网 / **设置**（新增，集中配置） |
| 同步页（运行态与操作） | 状态 Hero、横幅、账号状态卡（紧凑，含快速重新登录）、自动填充来源卡（紧凑，展示已发现的账号资源 / 预览自动填充）、托管资源与解析同步、最近同步记录 |
| 设置页（配置集中） | 标题栏（左：标题与副标题；右：盾牌图标按钮，点击弹出「本地凭据与同步边界」弹窗）、账号与登录（Cloudflare / ClouDNS 完整账号卡、重新登录 / 断开、首次向导入口）、同步规则（自动同步总开关、仅提示模式、巡检间隔、同步范围、自动刷新优选 IP）、自动填充规则（登录后自动发现并填充、匹配记录自动接管、首次不一致确认接管）；弹窗内含凭据保护规则与仅留本机（不同步）清单 |
| 看板 | 同步摘要卡（状态 + 指标 + 查看同步页 / 立即修复）+ 快捷操作「同步设置」 |
| 独立面板 | 同款「账号与同步」区块；**需要输入 Token / 密码的表单只在面板或浏览器 OAuth 页面中出现** |
| 现有能力入口 | 永久域名：新增「从 Cloudflare 选择域名」；客户端优选：保存按钮文案改为「保存并同步 DNS」，并显示 DNS 同步状态胶囊 |

> 配置项（账号登录、同步规则、自动填充规则）统一放在「设置」页；「同步」页只保留状态、托管资源、操作与历史，避免把监控与配置混在一起。Magpie 页面的操作通过 `magpie.options.set({ request })` 桥接，请求载荷会被 Magpie 持久化 / 回放，因此密码和 Token 绝不走页面请求通道；页面上的「登录账号」只触发服务端打开系统浏览器或独立面板。

### 5.1 首次连接（本机首次登录）：4 步向导

```
① 登录 Cloudflare  →  ② 选择域名与隧道（自动填充）  →  ③ 登录 DNS 账号（自动填充优选入口）  →  ④ 预览配置 + DNS 变更，确认开启
```

**① 登录 Cloudflare**
- 主路径「使用浏览器登录 Cloudflare」（OAuth 2.0 + PKCE，打开系统浏览器，回环回调）；备用「使用 API Token」（打开官方创建页，回到本地面板粘贴并校验）。
- 成功后显示账号标签和可访问 zone 列表。

**② 自动填充域名与隧道**
- 读取 Cloudflare 账号下的 zone，按以下优先级推荐主域名：本机已有 `permanentDomain` → 账号里匹配当前入口的 zone → 第一个 zone；默认建议 `gw.<zone>`。
- 自动列出账号下的命名隧道；若存在名为 `portal-hub` 或与当前域名匹配的隧道则默认选中；没有则提供「创建 `portal-hub` 隧道」。
- 自动填充 `config.yml` 的 hostname / tunnel / ingress 本地配置，并预览将创建的 Cloudflare DNS 记录：`gw.<zone> CNAME → <tunnelId>.cfargotunnel.com`（已代理）。
- 同时拉取 zone 里与 Hub 相关的现有 DNS 记录，标出可接管项。

**③ 登录 DNS 账号并自动填充优选入口**
- 若优选入口 zone 也在同一个 Cloudflare 账号下：直接复用，无需第二次登录。
- 否则登录 DNS 服务商（P0：ClouDNS，主 / 子账号 API 凭据），成功后自动列出 zone；自动填充 zone 与 `api.<zone>` 优选入口（若用户选了根域，提示 ClouDNS 免费版根域 CNAME 限制并建议 `api.<zone>`）。
- 自动读取该 zone 现有 A / CNAME / TXT 记录，填充到下一步预览；若 NS 未委派给该服务商，展示只读 NS 清单与「去注册商设置」说明，不阻塞保存账号。
- 可选开关：「巡检发现更优 IP 时自动替换本地优选并同步 DNS」（默认关）。

**④ 预览配置 + DNS 变更，确认开启**
- 上半部：即将写入本地的配置摘要（域名、隧道、优选入口、优选 IP、同步范围）。
- 下半部：按服务商分组的 DNS 变更清单，每项标 `新增 / 更新 / 替换 / 接管 / 冲突 / 不处理`。
- 冲突提示（样例）：`api.cf.tigerflying.top` 云端为 `104.17.160.128 / 104.19.160.64 / 104.18.192.1`，本地期望 `104.16.34.1 / 104.16.28.1 / 104.16.32.1`；勾选「接管并替换这 3 条 A 记录」后才能继续。
- 主按钮：「开启自动同步并应用 N 项变更」。首次总是先预览再应用，即使用户打开了自动同步。
- 应用进度：写隧道解析 → 设置 Fallback Origin → 创建 Custom Hostname → 写验证 TXT / 临时 CNAME → 等待证书 active（可后台继续）→ 切换优选 A 记录 → 回读 + DoH 校验。完成后进入同步页，状态「已同步」。

### 5.2 换电脑：只登录两个账号就能自动填充

这是本需求的关键场景（不依赖云端配置备份）：

```
电脑 B 打开 Hub「同步」页或「设置」页 → 点「登录并恢复配置」
  → 步骤 1：登录 Cloudflare（OAuth 2.0 + PKCE 或 Token）→ 保存到本机凭据文件
  → 步骤 2：登录 ClouDNS（若优选入口使用 ClouDNS；若同属 CF zone 则跳过）
  → 步骤 3：只读发现账号现有资源（自动，不写入远端）：
       · Cloudflare 账号：zone tigerflying.top、命名隧道 portal-hub、
         DNS 记录 gw.tigerflying.top CNAME → <tunnelId>.cfargotunnel.com、
         SaaS Fallback Origin / Custom Hostname（如有）
       · ClouDNS 账号：zone cf.tigerflying.top、NS、
         api.cf.tigerflying.top 的 3 条 A 记录 104.16.34.1 / 104.16.28.1 / 104.16.32.1
  展示「发现可自动填充的配置」：
       · 主域名 gw.tigerflying.top（来自 Cloudflare DNS）
       · 隧道 portal-hub（来自 Cloudflare Tunnel）
       · 优选入口 api.cf.tigerflying.top → 3 个 A 记录（来自 ClouDNS）
       · ingress 域名（来自 Cloudflare DNS，如可识别）
       · 白名单 / 模型别名 / ph- 密钥：仅本机，不从账号同步
  若电脑 B 已有本地配置且不同，显示逐项差异（采用发现值 / 保留本地）
  → 用户点「填充并同步」
  → 写入本地配置（自动填充）
  → 对账 DNS：远端与本地期望不一致（如仍是旧 IP）则按自动规则修复；首次冲突需确认
  → 完成：状态「已同步」，看板立即显示新的调用地址与优选入口
```

- **如果账号下没有可发现的资源**（第一台电脑尚未创建隧道 / 解析）：直接进入 5.1 的首次向导。
- **如果已登录过但本机配置为空**：直接展示「发现可自动填充的配置」确认后回填。
- **如果本机已有配置且与发现值不同**：不静默覆盖，展示差异让用户选择（见 5.3）。
- 电脑 B 登录后**不会**把电脑 A 的凭据带到本机；每台电脑各自登录，各自在本机保存凭据；也不会从云端拉取任何配置备份。

### 5.3 自动填充规则与冲突处理

**从账号资源推导本地配置的映射**

| 发现的账号资源 | 填充的本地配置 | 说明 |
|---|---|---|
| Cloudflare DNS 记录：`<host> CNAME → <tunnelId>.cfargotunnel.com` | `permanentDomain`、`tunnel` 绑定、`config.yml` hostname | 优先匹配当前本机已有 `permanentDomain`；否则取指向本账号隧道的 CNAME |
| Cloudflare Tunnel（命名隧道，如 `portal-hub`） | 隧道名 / ID | 多个隧道时优先同名或与主域名匹配；没有则引导创建 |
| Cloudflare DNS 中指向本机反代端口（如 `127.0.0.1:3486`）的其它 hostname 或 Hub 托管台账标记 | `ingressRules` | 仅自动填充可识别且安全的显式 hostname；危险规则（直指 3425 等）只提示不填充 |
| Cloudflare for SaaS：Fallback Origin、Custom Hostname | 绑定元数据（主域名 / 优选入口） | 用于识别优选入口与后续同步 |
| ClouDNS zone 中匹配 `api.<zone>` 或已有 Hub 托管 / 验证记录的 host 与 A 记录集合 | `preferredIps.host`、`preferredIps.ips`、`baselineMs` | A 记录集合按本地顺序去重（最多 10 个，仅 IPv4）；若同时存在多个候选 host，优先已托管记录，其次 `api.<zone>` |
| ClouDNS zone / NS | 绑定元数据与 NS 委派提示 | NS 未委派时提示去注册商设置，不阻塞保存 |

**填充策略**

- 本机为空：直接预览发现结果，确认后写入并立即对账 DNS。
- 本机已有配置：
  - 与发现值一致：无变化，直接进入 DNS 对账；
  - 本机为空字段 / 未配置：自动填充；
  - 两边不同：展示差异分组，由用户逐项选择「采用账号发现值 / 保留本机值」；默认推荐保留本机（本机是唯一事实来源），仅当用户选择「以账号为准」时才覆盖。
- 账号资源只读发现，不修改远端；填充完成后才按同步规则对账与写入。
- 可配置项（「设置」页 → 自动填充规则）：
  - 「登录后自动发现并填充」（默认开）：登录成功即自动读取并展示可填充预览；
  - 「发现与期望匹配的已有记录自动标记为 Hub 托管」（默认开）：免去重复确认；
  - 「首次遇到同名不同值记录需确认接管」（固定开启）：防止静默覆盖未托管记录。

### 5.4 日常同步（连接之后）

**触发方式**

| 触发 | 行为 |
|---|---|
| 本地配置变更 | `savePreferredIpsConfig`、修改永久域名、保存 ingress、修改白名单 / 别名等写入后置脏；仅同步范围涉及的变更会触发远端同步，去抖 2 秒后推送 DNS / SaaS；合并连续变更只推最终状态 |
| 定时巡检 | 默认每 5 分钟（可选 1 / 5 / 15 / 30 / 60 分钟，下限 60 秒）：拉取远端 DNS / SaaS 状态，检测漂移并修复（仅提示模式下只提醒） |
| 插件启动 / 更新后 | 延迟 15 秒做一次完整对账：比较本地期望与远端实际；有差异按策略处理 |
| 手动 | 「立即同步」对账并推送；单资源「同步 / 修复」；「预览自动填充」重新发现账号资源 |
| 账号重新连接 | 先校验并保存凭据，发现账号资源提示可填充项，再补推离线期间本地变更，最后恢复巡检 |

**同步状态清单**

| 状态 | 颜色 | 含义与主操作 |
|---|---|---|
| `unlinked` | 灰 | 未连接账号；主操作「连接账号 / 登录并恢复配置」 |
| `synced` | 绿 | 本地与远端 DNS / SaaS 一致；「立即同步」 |
| `pending` | 橙 | 有 N 项待同步（仅提示模式 / 去抖中 / 账号未登录导致排队） |
| `syncing` | 蓝 | 同步中（阶段 x/y），按钮禁用 |
| `discovering` | 蓝 | 正在只读发现账号资源并生成自动填充预览 |
| `drift` | 橙 | 发现 N 项云端漂移（DNS / SaaS 与本地不一致）；「立即修复」 |
| `conflict` | 橙 | 自动填充发现与本机配置不同，或存在未托管同名不同值记录；「查看差异 / 合并」 |
| `waiting` | 蓝 | 等待 Cloudflare 证书验证 active；后台退避轮询 |
| `auth_expired` | 红 | 登录失效，停止写入；「重新登录」；本地变更保留 |
| `error` | 红 | 部分失败；展示失败项与原因；退避重试 |
| `paused` | 灰 | 自动同步已关闭；仍可手动同步 |

**云端漂移走查（`api.cf.tigerflying.top`）**

1. 巡检拉取 ClouDNS 记录：`api`（A）为 `104.17.160.128 / 104.19.160.64 / 104.18.192.1`。
2. 读取本地期望：`preferredIps.ips = 104.16.34.1 / 104.16.28.1 / 104.16.32.1`，两者来自已托管记录。
3. 生成计划：`replace A set`（新增缺失 3 条 + 删除多余 3 条，TTL 60）。
4. 同步页顶部横幅：

   > **ClouDNS 解析与本地优选列表不一致**
   > `api.cf.tigerflying.top` 云端为 `104.17.160.128 / 104.19.160.64 / 104.18.192.1`，本地期望 `104.16.34.1 / 104.16.28.1 / 104.16.32.1`。
   > `[立即修复]` `[查看差异]`

5. 自动同步模式下后台写入 ClouDNS；资源行变为「写入成功，等待生效」。
6. 回读 ClouDNS API 并用公共 DoH（1.1.1.1 / 223.5.5.5）确认解析集合等于本地 3 个 IP 后变「已同步」，横幅消失，历史新增「漂移修复 · 成功」。
7. 若为仅提示模式，横幅保留，等待用户点「立即修复」。

**首次遇到未托管同名不同值记录**：不自动覆盖，标为 `conflict`，需用户在向导或差异抽屉勾选「接管并替换」；接管后后续更新与漂移修复不再重复确认。

### 5.5 登录失效与断开

- **登录失效**：401 / 403 认证类错误立即熔断该账号，状态 `auth_expired`，停止对远端 DNS / SaaS 的写入；本地变更保留并计数。看板横幅「ClouDNS 登录已失效，同步已暂停」+「重新登录」；重新登录后先用最新本地配置生成计划并补推，再恢复巡检。
- **断开账号**：默认只删除本机凭据并停止同步；远端记录与台账保留。勾选「同时清理 Hub 托管资源」才进入清理计划：列出将删除的记录，二次确认后只删除台账中 `managed=true` 的条目，绝不碰未托管记录。

## 6. 同步范围：哪些自动填充 / 同步、哪些只留本地

### 6.1 范围矩阵

| 分类 | 配置项 | 登录 / 换机自动填充（从账号资源） | 同步到远端 DNS / SaaS | 说明 |
|---|---|---|---|---|
| 入口与隧道 | `permanentDomain`、隧道名 / ID、主 hostname | ✅（CF DNS CNAME + Tunnel） | ✅（Cloudflare DNS CNAME） | 自动填充核心 |
| 多入口 | `ingressRules` | ✅（可识别的 CF DNS 记录） | ✅（Cloudflare zone 内显式 hostname CNAME；通配符不自动建） | 危险规则（直指 3425 等）只提示不同步 |
| 客户端优选 | `preferredIps`（host、ips、baselineMs） | ✅（ClouDNS / CF DNS A 记录） | ✅（ClouDNS / CF DNS A 集合，TTL 60） | 需求核心样例 |
| Cloudflare for SaaS | Fallback Origin、Custom Hostname | ✅（识别状态） | ✅（CF SaaS 接口） | 证书验证记录自动写入 DNS |
| 模型 | `allowedModels`、`enforceWhitelist`、`modelAliases` | ❌ | ❌ | 纯本机配置，不跨设备同步 |
| 密钥 | `ph-` 固定密钥（名称、策略、明文） | ❌ | ❌ | 始终仅留本机，各机独立签发 |
| 访问控制 / 本地开关 | `ipAllowlist`、`corsEnabled`、`lanProxy`、`keepAwake`、`serviceAutoMaintain` | ❌ | ❌ | 仅本机 |
| 同步与自动填充规则 | `syncConfig`（绑定、模式、间隔、范围、填充选项） | 绑定元数据由发现得出，其余仅本机 | — | 不云端保存 |
| **仅留本机** | 所有登录凭据、OAuth token、`ph-` 密钥、请求日志、网络波动样本、测速 / 诊断结果、页面状态 / 回执、端口号、绝对路径、cloudflared 可执行路径、服务运行态、UAC / 电源设置 | ❌ | ❌ | 见 6.2 |

### 6.2 明确只留本地的项（排除清单）

- 登录凭据、token、cookie、OAuth state（仅 `portal-hub-accounts.json` 本机文件）。
- 所有本机配置文件与运行态：`portal-hub-config.json`、`portal-hub-keys.json`、请求日志、网络波动样本、边缘 / 客户端测速结果、诊断结果、页面回执与 pending 锁、临时明文密钥弹窗状态。
- 纯本机设置：模型白名单 / 强制开关 / 模型别名、`ph-` 密钥、访问控制、LAN 开关与网关密钥、防休眠、服务自动维护、端口（`PORTAL_HUB_*`）、安装路径、`cloudflared` 二进制位置、系统 hosts、UAC / Windows 服务配置。
- **不上传任何云端配置备份**：不存在云端 `configDoc`，也不使用 Cloudflare KV / R2 / Worker 或第三方仓库存储配置。

### 6.3 自动填充的资源发现方式（只读）

- 发现发生在登录成功、换机首次登录、插件启动且本机配置为空 / 用户点击「预览自动填充」时；全部为只读 API 查询，不写远端。
- Cloudflare 发现顺序：验证账号 → 列 zone → 列命名隧道 → 列相关 zone 的 DNS 记录（筛选 `CNAME → *.cfargotunnel.com`、指向本机反代的 hostname 等）→ 查询 Fallback Origin / Custom Hostname（有权限时）。
- ClouDNS 发现顺序：验证账号 → 列 zone（匹配 `api.` 前缀或与本地 / CF zone 关联）→ 读取 NS 与 A / CNAME / TXT 记录 → 归并为优选入口候选与 A 记录集合。
- 发现结果仅保存在内存与快照的脱敏摘要中（host、IP 列表、隧道名等），写入本地配置后由 `portal-hub-config.json` 持久化；不写入任何云端。

## 7. 同步对象矩阵

| 本地来源 | 目标 | 操作 | 触发 | 冲突处理 |
|---|---|---|---|---|
| 绑定主域名（默认 `permanentDomain`） | Cloudflare DNS | 确保 `CNAME <主域名> → <tunnelId>.cfargotunnel.com`，`proxied=true`，TTL auto | 首次、主域名变更、巡检 | 未托管同名不同值 → 冲突需接管 |
| 绑定命名隧道 | Cloudflare Tunnel | 复用已有；没有则按确认创建（默认 `portal-hub`） | 首次、换机自动填充 | 只列出当前账号下隧道 |
| 主域名（Fallback Origin） | Cloudflare for SaaS | `PUT fallback_origin = 主域名`；拦截 `100::` 等占位地址 | 首次、主域名变更 | 与期望不一致 → 更新（绑定设置） |
| `preferredIps.host` | Cloudflare for SaaS | 确保 Custom Hostname；轮询证书至 `active` | 首次、host 变更、巡检 | 已存在同 hostname → 复用并跟踪 |
| 验证记录（ownership / DCV） | DNS 账号（ClouDNS） | 写入 / 更新验证 TXT；初次写临时 CNAME | 首次、host 变更、记录变化 | 同名 TXT 不同值 → 更新托管项 |
| `preferredIps.ips[]` | DNS 账号（ClouDNS） | 严格替换 `preferredIps.host` 的 A 记录集合为本地列表（TTL 60）；增缺删余 | 保存优选 IP、巡检漂移、证书 active 切换 | 未托管且值不同 → 首次接管确认；已托管 → 自动修复 |
| `ingressRules[].hostname`（CF zone） | Cloudflare DNS | 为显式 hostname 建 `CNAME → 隧道`；通配符不自动建 | 保存 ingress、巡检 | 同上；危险规则只提示 |
| `preferredIps.host` / `ips` 清空 | DNS 账号 | 生成托管记录删除计划 | 本地清空 / 更换 host | 删除需确认；只删托管资源 |
| 本机 `config.yml` / 服务 | 本机 cloudflared | 沿用现有写本地配置 + 重启流程 | 现有流程 | 同步器不在远端隧道配置里另存 ingress，避免双事实来源 |

### 7.1 优选入口两阶段状态机

```
unlinked
  └─(首次 / host 变更)→ pending_validation   写验证 TXT + 临时 CNAME（ClouDNS）+ 创建 Custom Hostname（CF）
        └─(CF 返回证书 active)→ switching    删除临时 CNAME；写入本地优选列表的 A 记录集合
              └─(回读 + DoH 校验一致)→ synced（stage=active）
                    ├─(本地 ips 变更)→ syncing_a → synced
                    ├─(云端 A 记录漂移)→ repairing → synced
                    └─(host 变更)→ 回到 pending_validation
```

- 只改 `preferredIps.ips`：无需重新验证证书，直接 `syncing_a` 替换 A 集合。
- 改 `preferredIps.host`：旧 host 托管记录进入清理计划（需确认），新 host 从 `pending_validation` 开始。
- 验证 TXT 默认保留（便于续期 / 重验）；证书进入需要重新验证的状态时自动补齐。
- 切换 `CNAME → A` 前 TTL 降到 60 秒；如 DNS 规范不允许同名 CNAME 与 A 共存，则先删 CNAME 再写 A，失败自动恢复临时 CNAME 并重试，状态如实显示。

## 8. 账号与凭据设计

### 8.1 登录方式

| 服务商 | 方式 | 说明 |
|---|---|---|
| Cloudflare | OAuth 2.0 + PKCE（首选，已确认可以） | 系统浏览器授权；回调本机回环端口；state / nonce 一次性有效（10 分钟）；保存 access / refresh token，过期自动刷新 |
| Cloudflare | API Token（备用 / 可先上线） | 打开官方 Token 创建页引导，回到本地面板粘贴并校验；权限不足时指出缺项 |
| ClouDNS | API 凭据（主账号 / 子账号 auth-id + password） | 仅本地面板表单输入；校验通过后保存；不提供 OAuth 的服务商统一用同一套「登录账号」外壳 |
| Cloudflare DNS（同 zone） | 复用 Cloudflare 账号 | 同一 zone 无需第二个账号 |
| DNSPod / 阿里云 DNS（P1） | API 凭据 / 受控 Token | 接入同一 `DnsProvider` 适配器接口 |

**Cloudflare 权限（最小集）**

- 基础：`Zone:Read`、`DNS:Edit`、`Cloudflare Tunnel:Edit`。
- 启用优选入口（Cloudflare for SaaS）时再请求：`SSL and Certificates:Edit`（或对应 Custom Hostname 权限）。
- 不请求无关权限（成员管理、计费、Workers / KV / R2 写权限等）；本方案不读写任何云端配置存储。

### 8.2 本地文件与边界

全部位于当前用户主目录，绝不写入插件目录；**没有任何云端配置文件**：

| 文件 | 内容 | 含密钥 | 进入导出 / 快照 / 云端 |
|---|---|---|---|
| `~/.config/magpie/portal-hub-accounts.json` | 账号列表：provider、label、authType、OAuth token、ClouDNS 凭据、状态 | **是** | 否；只在本地，权限 `0600`，原子写；不上传云端 |
| `~/.config/magpie/portal-hub-sync.json` | 托管台账：remoteId、desired、appliedHash、stage、driftCount、lastDiscoveredAt | 否 | 否 |
| `~/.cache/magpie/portal-hub-config.json` | 既有本地配置 + `syncConfig`（绑定、模式、间隔、范围、自动填充选项），不含凭据 | 否 | 既有导出需剔除 `syncConfig` 中的绑定，只保留本地开关；凭据永不在其中 |
| `~/.cache/magpie/portal-hub-sync-history.jsonl` | 最近同步历史（追加写、轮转、脱敏） | 否 | 否 |

**凭据保护**

- 文件权限 `0600`（Windows 当前用户目录 ACL；可选 DPAPI 加密值，仍只存在该本地文件）。
- 日志、错误、历史、`GET /api/state`、页面快照统一白名单序列化：账号只暴露 `id / provider / label / authType / status / zones / lastVerifiedAt`。
- 任何错误信息不回显 token / password / 请求头；OAuth token 交换只在服务端到服务商之间完成。
- **换电脑不会复制凭据**：另一台电脑必须自己登录账号，登录后才只读发现账号资源并自动填充本机配置。
- **不上传配置**：没有任何云端配置备份，账号信息与本地配置只保存在本机。

## 9. 同步引擎设计

### 9.1 模块关系

```mermaid
flowchart LR
  subgraph Local["本机用户目录（全部数据只留本地）"]
    C["portal-hub-config.json<br/>本地配置 + syncConfig"]
    A["portal-hub-accounts.json<br/>Cloudflare / ClouDNS 凭据（仅本地）"]
    D["discover.mjs<br/>账号资源只读发现与自动填充"]
    E["sync.mjs 同步引擎"]
    L["portal-hub-sync.json 托管台账"]
    H["portal-hub-sync-history.jsonl"]
    Y["~/.cloudflared/config.yml<br/>本地 cloudflared"]
  end
  CF["Cloudflare API<br/>DNS · Tunnel · SaaS"]
  CD["ClouDNS API"]
  V["公共 DoH 校验"]
  CF -. 只读发现 .-> D
  CD -. 只读发现 .-> D
  D --> C
  A --> D
  A --> E
  C --> E
  E <--> L
  E --> H
  E --> CF
  E --> CD
  E --> V
  E -. 本地配置写入沿用现有流程 .-> Y
```

### 9.2 新增模块

| 模块 | 职责 |
|---|---|
| `accounts.mjs` | 账号文件读写、凭据脱敏、登录会话（state / PKCE）、账号 CRUD、状态汇总；测试可注入 `fetch` |
| `providers/cloudflare.mjs` | Cloudflare OAuth / Token 校验、zone 列表、隧道查询 / 创建、Fallback Origin、Custom Hostname 与证书状态、DNS 记录 CRUD、错误码中文映射 |
| `providers/clouddns.mjs` | ClouDNS 校验、zone / NS 查询、记录列表与增删改查 |
| `providers/registry.mjs` | 适配器注册表与统一接口；P1 接入 `dnspod.mjs` / `aliyun.mjs` 只需实现接口 |
| `discover.mjs` | `discoverFromAccounts()` 只读发现账号资源 → `deriveAutoFill()` 推导本地配置候选 → `mergeAutoFill()` 与本机配置对比 / 生成差异与确认项；写入仅发生在用户确认后 |
| `sync.mjs` | `buildDesiredState()`、`buildPlan()`、`applyPlan()`、两阶段状态机、调度器、锁、去抖、校验、台账、历史、漂移修复 |
| `control.mjs` 扩展 | 供面板与页面共用的账号 / 发现 / 同步控制方法 |
| `client-edge.mjs` / `models.mjs` 钩子 | 本地配置写入后发出 `desired-changed` 通知（`preferredIps`、域名、ingress 等） |
| `index.mjs` | 启动时调用 `startSyncScheduler()`；`dispose()` 调用 `stopSyncScheduler()` 并落盘 |

### 9.3 适配器接口（伪代码）

```js
interface ProviderAdapter {
  id: "cloudflare" | "clouddns" | "dnspod" | "aliyun";
  kind: "cloudflare" | "dns";
  capabilities: { tunnel?: boolean; saas?: boolean; dns: boolean; zoneNs?: boolean };
  verify(account): Promise<{ ok, label?, expiresAt?, error? }>;
  listZones(account): Promise<Zone[]>;
  listDnsRecords(account, zoneId): Promise<DnsRecord[]>;
  applyDnsChanges(account, zoneId, ops): Promise<OpResult[]>; // create / update / delete，带幂等键
  listTunnels?(account): Promise<Tunnel[]>;
  ensureTunnel?(account, input): Promise<Tunnel>;
  getSaasState?(account, zoneId): Promise<{ fallbackOrigin, customHostnames }>;
  ensureFallbackOrigin?(account, zoneId, origin): Promise<void>;
  ensureCustomHostname?(account, zoneId, hostname): Promise<CustomHostname>;
  getCustomHostname?(account, zoneId, id): Promise<CustomHostname>;
}
```

> 没有 `ConfigStore` / `configDoc` 接口：不读写云端配置存储。

### 9.4 自动填充流程（只读发现 + 确认写入）

```text
discoverAndSuggest():
  cf = accounts.find(cloudflare, connected)
  dns = accounts.find(dns, connected) // 可能是 cloudflare 本身或 clouddns
  zones = await cf.listZones()
  tunnels = await cf.listTunnels()
  cfRecords = await cf.listDnsRecords(relevant zones)
  saas = await cf.getSaasState?(zone)
  dnsZones = await dns.listZones()
  dnsRecords = await dns.listDnsRecords(candidate zones)

  candidate = deriveAutoFill({ zones, tunnels, cfRecords, saas, dnsZones, dnsRecords })
  // candidate = { permanentDomain, tunnel, ingressRules, preferredIps: { host, ips, baselineMs }, bindings, evidence[] }

  diff = compareWithLocal(loadConfig(), candidate)
  return { candidate, diff, requiresConfirm: diff.hasConflict || !localConfigured }
```

- `evidence[]` 记录每一项候选值来自哪条账号资源（例如「Cloudflare DNS `gw.tigerflying.top` CNAME → `8f3c…cfargotunnel.com`」「ClouDNS `api.cf.tigerflying.top` A × 3」），在预览弹窗中展示，便于用户核对。
- 用户确认后，`applyAutoFill(selection)` 只写入选中的字段到 `portal-hub-config.json`（与既有配置合并），随后调用 `requestSync("auto-fill")` 对账远端。
- 发现失败或权限不足时降级：跳过无权限的部分（如 SaaS 状态），保留其它可用结果，并在界面标注缺失项。

### 9.5 触发、调度与并发

```text
本地写入成功（preferredIps / permanentDomain / ingressRules / 同步范围…）
  └─ emit desired-changed(reason)
       └─ markDirty(fields); resetDebounce(1500ms)
            └─ requestSync("local-change")

账号登录成功 / 换机首次登录
  └─ discoverAndSuggest() → 展示自动填充预览（或自动填充若本机为空且允许）
       └─ 用户确认 → applyAutoFill() → requestSync("auto-fill")

scheduler: 每 intervalSec（默认 300s，±10% 抖动）→ requestSync("timer")
plugin ready: 延迟 15s → requestSync("startup")
manual: 立即 → requestSync("manual")

requestSync(reason):
  if !syncConfig.enabled || noConnectedAccount: 保留待同步标记并返回
  if lock held: pendingReason = reason（合并触发，不排队多次）
  else: lock; run = reconcile({ latestConfig: loadConfig() }); release

reconcile:
  desired = buildDesiredState(latestConfig)
  remote  = fetchRemote(desired)
  plan    = diff(desired, remote, ledger)
  publish plan 到状态快照
  if mode == "notify" 或首次未确认: 停在这里等待用户
  apply plan（依赖顺序、逐项落台账、逐项记日志）
  verify plan（回读 API + DoH；证书阶段轮询）
  写 history；若运行中本地又有新改动 → 再触发一次
```

- **串行写入**：同一时刻只允许一个同步 run（面板与页面触发共用一把锁）。
- **最新值获胜**：不读取触发时的旧快照；同步开始后本地又变更，不打断当前原子步骤，结束后按最新配置再对账。
- **退避**：429 / 5xx / 网络错误按 5s → 15s → 60s → 5m；连续失败达到阈值状态置 `error`，定时巡检降低频率。
- **认证失效不重试写**：401 / 403 认证类错误立即熔断该账号，状态 `auth_expired`，等用户重新登录。
- **证书轮询**：`waiting` 阶段按 10s → 30s → 1m → 5m 退避，最长一轮 15 分钟；不阻塞其它资源。
- **低开销**：只在有已连接账号且开启同步时调度；zone 列表缓存 10 分钟；发现仅在登录 / 手动触发 / 本机配置为空时运行。

### 9.6 差异模型与操作分类

`buildPlan()` 为每条资源产出：

```js
{
  key: "clouddns:acc_1:zone_cf:A:api.cf.tigerflying.top",
  group: "ClouDNS · 优选入口",
  name: "api.cf.tigerflying.top",
  recordType: "A",
  action: "create | update | replace_set | delete | adopt | conflict | blocked | noop",
  risk: "auto | confirm | blocked",
  managed: true,
  desired: ["104.16.34.1", "104.16.28.1", "104.16.32.1"],
  actual:  ["104.17.160.128", "104.19.160.64", "104.18.192.1"],
  summary: "将替换 3 条 A 记录",
  requiresConfirm: false
}
```

| 情况 | action / risk | 自动同步模式下 |
|---|---|---|
| 远端不存在，本地期望存在 | `create` / auto | 直接创建 |
| 托管资源，远端值与期望不同 | `update` / `replace_set` / auto | 直接修复（漂移修复） |
| 托管资源，远端被外部删除 | `create` / auto | 自动补回（记漂移） |
| 非托管记录与期望完全一致 | `adopt` / auto（或提示可接管） | 写入台账标记托管，不写远端 |
| 非托管记录同名同类型但值不同 | `conflict` / confirm | 不写；首次向导或差异抽屉要求确认「接管并替换」 |
| 非托管记录同名但类型不同（期望 A，实际 CNAME） | `conflict` / confirm | 不写；说明需删除 / 替换，确认后接管 |
| 托管资源期望被移除（本地清空 / host 变更） | `delete` / confirm | 不自动删，生成待确认清理项 |
| 验证记录缺失或值变化（托管） | `create` / `update` / auto | 自动补齐 |
| Cloudflare for SaaS 未开通、NS 未委派、回退源非法 | `blocked` | 不写，给出可操作指引 |
| 计划为空 | `noop` | 更新 lastSyncAt / 状态为已同步 |

**归属判定**

- 期望记录唯一 key：`provider + accountId + zoneId + recordType + canonicalName`。
- 多值 A 记录是集合：比较集合相等性，不按顺序。
- `CNAME` 与其它类型互斥：同名存在 CNAME 时期望 A 属于冲突 / 切换场景，交给状态机处理。
- 首次同步若 zone 已有恰好匹配的记录，可直接接管；值不一致必须确认一次。

### 9.7 ClouDNS A 集合替换算法

以样例为例：

```text
D（本地期望） = { 104.16.34.1, 104.16.28.1, 104.16.32.1 }
R（云端实际） = { 104.17.160.128, 104.19.160.64, 104.18.192.1 }
missing = D - R = { 104.16.34.1, 104.16.28.1, 104.16.32.1 }       → 新增
extra   = R - D = { 104.17.160.128, 104.19.160.64, 104.18.192.1 } → 删除
```

执行约束：

1. **先确认归属**：3 条记录若未托管，首次需勾选「接管并替换」；已托管则直接执行（自动同步模式）。
2. **先加后删**：先创建 `missing` 的 A 记录，再删除 `extra`，避免无记录空窗；服务商支持就地更新且能保证集合严格等于 D 时优先更新以减少操作。最终集合必须严格等于 D，不允许多余 IP 残留。
3. **TTL**：优选入口 A 记录默认 TTL 60 秒；修改 TTL 属于 `update` 计划。
4. **写后校验**：
   - 回读 ClouDNS API，确认记录集合 = D；
   - 通过 DoH（至少两个公共解析器）确认最终解析集合 = D；旧 TTL 缓存进入 `propagating` 宽限期（默认最多 5 分钟），期间不重复写；
   - 两者都通过才算 `synced`；API 成功但 DoH 未一致时显示「已写入，等待生效」。
5. **失败恢复**：任何一步失败记录 journal 与远端实际；下次 run 从实际状态重新计算 diff，天然续跑，不重复创建已有记录。
6. **防抖与冷却**：同一资源 30 秒内不重复写；24 小时内自动修复超过 3 次时暂停自动修复并提醒（疑似外部系统持续改回），避免拉锯。

### 9.8 应用顺序与依赖

1. 隧道存在性确认（复用或创建）。
2. Cloudflare 主域名 / ingress CNAME。
3. Fallback Origin。
4. Custom Hostname 创建 / 复用 → 获取验证 TXT / ownership 记录。
5. DNS 账号写验证 TXT + 临时 CNAME。
6. 轮询 Custom Hostname / 证书状态到 `active`（跨多轮 run，不阻塞其它已就绪项）。
7. 删除临时 CNAME → 写入优选 A 集合（TTL 60）。
8. 回读 + DoH 校验，更新台账与历史。

同层独立操作按 provider 限速并发（默认并发 1，避免 429）；被 `blocked` 的前置依赖使下游项标为 `blocked` 并在界面说明原因。

### 9.9 失败恢复与回滚

- **journal**：每次 apply 前把操作列表、改前远端快照（仅托管项）写入历史；每个操作成功即更新台账（原子写）。
- **中断恢复**：插件退出或 crash 后，下次启动按台账与实际远端重算 diff；幂等键避免重复创建。
- **回滚（P1）**：可按某次 run 的改前快照回滚本次变更记录；仅当记录仍处于本次写入后的状态且仍托管时允许；回滚本身记一次手动同步。删除类清理不提供自动回滚。
- **不清空本地**：远端失败不影响本地配置；状态与错误提示说明哪些已写、哪些未写。

### 9.10 本地数据草案

`syncConfig`（位于 `portal-hub-config.json`，全部非敏感）：

```json
{
  "enabled": true,
  "mode": "auto",
  "intervalSec": 300,
  "autoRefreshPreferred": false,
  "autofill": {
    "autoFillOnLogin": true,
    "adoptMatching": true
  },
  "bindings": {
    "cloudflareAccountId": "cf_acc_1",
    "zoneId": "zone_1",
    "zoneName": "tigerflying.top",
    "primaryHost": "gw.tigerflying.top",
    "tunnelId": "8f3c2a1b-...-c1",
    "tunnelName": "portal-hub",
    "fallbackOrigin": "gw.tigerflying.top",
    "dnsAccountId": "cd_acc_1",
    "dnsZone": "cf.tigerflying.top",
    "preferredHost": "api.cf.tigerflying.top"
  },
  "scopes": {
    "primaryDns": true,
    "ingressDns": true,
    "saasPreferred": true,
    "syncPreferredIps": true
  }
}
```

`portal-hub-sync.json`（本地台账，不含凭据）：

```json
{
  "version": 1,
  "deviceId": "dev_a1b2",
  "resources": [
    {
      "key": "clouddns:cd_acc_1:zone_cf:A:api.cf.tigerflying.top",
      "provider": "clouddns",
      "accountId": "cd_acc_1",
      "zoneId": "zone_cf",
      "zoneName": "cf.tigerflying.top",
      "kind": "dns_record",
      "name": "api.cf.tigerflying.top",
      "recordType": "A",
      "managed": true,
      "remoteIds": ["rec_a1", "rec_a2", "rec_a3"],
      "desired": { "values": ["104.16.34.1", "104.16.28.1", "104.16.32.1"], "ttl": 60 },
      "appliedHash": "sha256:...",
      "stage": "active",
      "lastAppliedAt": "2026-12-27T18:30:00+08:00",
      "driftCount": 1,
      "lastDriftAt": "2026-12-27T18:32:10+08:00"
    }
  ],
  "lastRun": { "id": "run_...", "trigger": "timer", "status": "synced", "finishedAt": "..." }
}
```

`portal-hub-accounts.json`（仅本地凭据文件，示意，不写入快照 / 导出 / 日志 / 云端）：

```json
{
  "version": 1,
  "accounts": [
    {
      "id": "cf_acc_1",
      "provider": "cloudflare",
      "label": "TigerFlying",
      "authType": "oauth",
      "status": "connected",
      "credentials": { "accessToken": "…", "refreshToken": "…", "expiresAt": "…" },
      "scopes": ["zone:read", "dns:edit", "tunnel:edit", "ssl:edit"],
      "lastVerifiedAt": "2026-12-27T18:00:00+08:00"
    },
    {
      "id": "cd_acc_1",
      "provider": "clouddns",
      "label": "tiger***",
      "authType": "api",
      "status": "connected",
      "credentials": { "authId": "…", "authPassword": "…" },
      "lastVerifiedAt": "2026-12-27T18:00:00+08:00"
    }
  ]
}
```

### 9.11 面板 API 与页面动作

**面板（`127.0.0.1:3455/3456`，仅本机）**

| 方法与路径 | 用途 |
|---|---|
| `GET /api/accounts` | 账号概览（脱敏，不含凭据） |
| `POST /api/accounts/connect/start` | 开始 OAuth / 生成登录会话；返回 `authorizeUrl` 或 `needsCredentials` |
| `POST /api/accounts/connect/credentials` | 接收 Token / API 凭据并校验保存（仅本地面板调用；响应与日志脱敏） |
| `GET /oauth/:provider/callback` | OAuth 回调：校验 state、换取并保存 token、返回关闭提示页 |
| `POST /api/accounts/:id/reconnect` / `DELETE /api/accounts/:id` | 重新登录 / 断开（可选 `cleanup=1` 生成清理计划） |
| `GET /api/sync/state` | 同步状态、账号摘要、托管资源、当前计划、配置、最近发现摘要（无凭据） |
| `POST /api/sync/discover` | 只读发现账号现有资源，返回自动填充候选与本机差异（不写入） |
| `POST /api/sync/autofill` | 应用选中的自动填充字段（支持 `selection` 逐项采用 / 保留）并触发 DNS 对账 |
| `POST /api/sync/preview` | 拉取远端 DNS / SaaS 生成变更计划（不写） |
| `POST /api/sync/apply` | 应用指定 `planId`；支持 `confirmations` |
| `POST /api/sync/run` | 立即对账并同步（遵循当前模式） |
| `POST /api/sync/config` | 保存绑定、范围、模式、间隔、自动刷新、自动填充规则 |
| `POST /api/sync/rollback` | P1：按 runId 回滚 |
| `GET /api/sync/history` | 最近同步历史 |

- 新接口只监听回环地址；校验 `Host` 为 `127.0.0.1/localhost`，要求 `Origin` 同源或自定义头 `X-Portal-Hub`，响应 `Cache-Control: no-store`；错误响应不得带凭据。
- `/api/state` 只新增脱敏 `sync` 摘要，供面板与页面快照使用。
- `POST /api/accounts/connect/credentials` 不记录请求体，也不回显凭据。

**Magpie 页面动作（`page.mjs` 的 `ACTION_LIST`）**

| action | 载荷 | 行为 |
|---|---|---|
| `sync-connect` | `{ provider, mode }` | OAuth：服务端打开系统浏览器并返回「等待浏览器登录」；凭据类：服务端打开独立面板到账号页，页面提示「已打开面板完成登录」 |
| `sync-discover` | `{}` | 只读发现账号资源，生成自动填充预览（不写入） |
| `sync-autofill` | `{ selection }` | 应用自动填充（首次向导、换机填充、冲突选择都走这里）并触发 DNS 对账 |
| `sync-preview` | `{}` | 生成 DNS / SaaS 变更计划（不写远端） |
| `sync-apply` | `{ planId, confirmations? }` | 应用计划（首次向导、冲突接管都走这里） |
| `sync-run` | `{}` | 立即同步 / 修复漂移 |
| `sync-config` | `{ enabled?, mode?, intervalSec?, scopes?, autoRefreshPreferred?, autofill? }` | 保存「设置」页的同步规则与自动填充规则 |
| `sync-resource` | `{ key, op: "sync" | "release" }` | 单资源同步或释放托管（释放不删远端） |
| `sync-account` | `{ accountId, op: "reconnect" | "disconnect", cleanup? }` | 重新登录 / 断开（断开前用现有确认弹窗二次确认） |

- 以上动作都不含任何 Token / 密码字段；`cleanPayload()` 对未知字段丢弃。
- 页面快照新增 `sync` 字段（只读投影，无凭据）：

```js
sync: {
  status: "drift",                       // unlinked | synced | pending | syncing | discovering | drift | conflict | waiting | auth_expired | error | paused
  headline: "发现 1 项云端漂移",
  lastSyncAt: "2026-12-27T18:20:44+08:00",
  nextCheckAt: "2026-12-27T18:37:00+08:00",
  lastDurationMs: 1820,
  accounts: [ /* id, provider, label, authType, status, zones, lastVerifiedAt —— 无凭据 */ ],
  bindings: { /* 同 syncConfig.bindings */ },
  config: { enabled: true, mode: "auto", intervalSec: 300, scopes: {}, autoRefreshPreferred: false, autofill: { autoFillOnLogin: true, adoptMatching: true } },
  autofill: { hasSuggestion: false, source: "accounts", items: [ /* field, value, evidence */ ], diff: [ /* field, local, discovered */ ] },
  resources: [ /* key, group, name, recordType, desired, actual, status, managed, stage, lastSyncedAt, message */ ],
  plan: { id: "plan_...", count: 1, dangerousCount: 0, items: [ /* summary, action, risk, requiresConfirm */ ] },
  history: [ /* 最近 10 条：id, at, trigger, status, changes, message */ ]
}
```

## 10. 界面设计说明

> 视觉与交互以配套 [account-sync-mockup.html](./account-sync-mockup.html) 为准，这里列出设计规范与关键决策。

### 10.1 与现有页面语言保持一致

- 沿用 HyperOS 风格：橙色主色 `#ff6900`、28px 圆角卡片、胶囊分段页签、渐变主按钮、浅 / 深色主题 token（`--card`、`--orange-soft`、`--green-soft` 等），不新增全局主色。
- 新增内容全部基于现有 `.card / .hero / .pill / .switch / .banner / .modal` 体系扩展，避免另起一套视觉。
- 状态永远同时使用「颜色 + 文案 + 图标」，不只靠颜色区分；图标按钮保留 `aria-label` 与焦点环。
- 断点：≥ 900px 同步页主区域两栏（托管资源 1.45fr / 账号状态、自动填充来源与规则摘要 0.95fr）；设置页为单栏卡片流（账号与登录、同步规则、自动填充规则），标题栏右侧固定盾牌图标按钮；< 900px 全部单列；< 560px 操作按钮换行并占满宽度，页签可横向滚动。

### 10.2 各区域规格

| 区域 | 设计要点 |
|---|---|
| 页签 | 在看板后新增「同步」，带待处理 / 漂移状态角标；在末尾新增「设置」，集中管理账号登录、同步规则与自动填充规则 |
| 状态 Hero | 左侧：小标签「账号与自动同步」+ 大标题（已同步 / 发现 1 项云端漂移 / 等待证书验证…）+ 说明 + 操作行（含「同步设置」入口）；右侧：本地 Hub ↔ Cloudflare ↔ ClouDNS 拓扑小卡（三节点状态点；本机标注「唯一配置来源 · 只留本地」） |
| 同步页 · 账号状态 | 侧栏紧凑卡：Cloudflare / ClouDNS 两行（图标、脱敏账号、状态胶囊、zone）+ 快速「重新登录 / 管理」；底部「账号与登录设置 →」跳转设置页 |
| 同步页 · 自动填充来源 | 侧栏紧凑卡：展示从账号只读发现的资源摘要（隧道、主域名 CNAME、优选入口与 A 记录数量、最近发现时间）；按钮「预览自动填充 / 立即对账」+「自动填充规则 →」跳转设置页；明确提示「不保存云端备份，账号信息只留本机」 |
| 托管资源 | 按目标分组（ClouDNS · 优选入口 / Cloudflare · 主域名与入口 / Cloudflare for SaaS）；每行：域名、类型徽标（A / CNAME / TXT / SaaS）、期望值与云端实际值（不一致橙色高亮）、状态胶囊、托管锁图标与行内操作；超过 12 条折叠 |
| 同步页 · 同步规则摘要 | 只读摘要（模式、巡检间隔、同步范围数量、自动刷新）+「打开设置 →」；具体配置全部在设置页修改 |
| 设置页 · 标题栏 | 左侧「设置」标题 + 副标题「账号登录、同步规则与自动填充规则集中在这里；账号信息与凭据仅保存在本机。」；右侧 38px 圆形盾牌图标按钮（`aria-label` / `title`「本地凭据与同步边界」），点击弹出安全边界弹窗；页面内不再平铺这两张卡片 |
| 设置页 · 账号与登录 | Cloudflare 与 ClouDNS 完整账号卡（服务商图标、脱敏账号、状态胶囊、授权方式、zone 与能力标签、上次校验）；操作「重新登录 / 断开 / 登录账号」；顶部「首次连接向导」入口；下方一行精简安全提示并引导点击右上角盾牌图标 |
| 设置页 · 同步规则 | 自动同步总开关、仅提示模式、巡检发现更优 IP 自动刷新、定时巡检间隔下拉、同步范围 4 项复选、托管边界说明 |
| 设置页 · 自动填充规则 | 登录后自动发现并填充（默认开）、匹配记录自动标记为 Hub 托管（默认开）、首次不一致需确认接管（固定开）；发现来源映射说明（Cloudflare zone / 隧道 / DNS，ClouDNS zone / A 记录）；明确声明「不保存云端配置备份，模型 / 别名 / 密钥只留本机」 |
| 安全边界弹窗（盾牌图标触发） | 弹窗分两段：「本地凭据与同步边界」（凭据文件路径与 0600 权限、不上传云端、不保存云端备份、换机只读发现自动填充、OAuth/Token 说明、纯本机项说明）+「仅留本机（不同步）」（chips 列出凭据、本机配置文件、白名单 / 别名、`ph-` 密钥、端口路径、cloudflared 路径、服务状态、日志、测速样本、页面回执）；底部「知道了」 |
| 最近同步 | 时间线：时间、触发来源（定时巡检 / 本地变更 / 优选 IP 更新 / 自动填充 / 手动 / 启动对账）、结果、耗时；底部「查看全部」 |
| 横幅 | 漂移（橙）、登录失效（红）、证书等待（蓝）、可自动填充（蓝）、首次引导（品牌浅橙）；按钮限定 1 个主操作 + 1 个次操作 |
| 连接账号弹窗 | 标题 + 用途说明；主按钮「使用浏览器登录 Cloudflare（OAuth 2.0）」；分隔线；折叠的「使用 API Token」；权限胶囊；底部安全说明「凭据只保存在本机配置文件，不上传云端」；OAuth 等待态显示「已打开浏览器，等待完成授权…」+ 取消 |
| 首次向导 | 居中宽卡（约 860px）；顶部 4 步进度条；第 4 步包含摘要磁贴、按服务商分组的差异清单、冲突说明框、接管复选框、底部按钮组；移动端全屏化 |
| 换机自动填充弹窗 | 登录后自动弹出或由「预览自动填充」触发：展示从账号只读发现的来源（Cloudflare 隧道 / CNAME、ClouDNS zone / A 记录）与将填充的配置摘要（主域名、隧道、优选入口、优选 IP）；标注白名单 / 别名 / 密钥仅本机不同步；若有本机旧配置显示差异选择；主按钮「填充并同步」 |
| 空状态 / 未连接 | 同步页显示三节点引导卡 + 「登录 Cloudflare 与 DNS 账号，自动填充并同步设置」+ 主按钮「开始连接并自动填充」；设置页仍展示未连接的账号卡与登录按钮 |
| 已有页面入口 | 永久域名输入框右侧加「从 Cloudflare 选择」次按钮；客户端优选卡片保存按钮为「保存并同步 DNS」，说明行显示「DNS：已同步 3 条 A 记录 / 1 项待修复」；看板同步摘要卡展示状态与「查看同步 / 同步设置」 |

### 10.3 关键文案

- 设置页标题：`设置` / 「账号登录、同步规则与自动填充规则集中在这里；账号信息与凭据仅保存在本机。」
- 安全边界图标：`title` / `aria-label` = `本地凭据与同步边界`；弹窗标题 = `本地凭据与同步边界`；底部按钮 = `知道了`。
- 自动填充规则说明：`登录 Cloudflare / ClouDNS 后，只读发现账号现有资源并填充本机配置；本机是唯一事实来源，不上传配置、不保存云端备份。`
- Hero（已同步）：`本地设置已全部同步` / 「本机配置与 ClouDNS 解析一致；账号信息只保存在本机，后续本地改动会自动同步远端。」
- Hero（漂移）：`发现 1 项云端漂移` / 「ClouDNS 的优选入口解析与本地不一致，已托管记录将按本地列表修复。」
- Hero（换机待填充）：`发现账号已有配置` / 「已从 Cloudflare 与 ClouDNS 读取隧道、域名与优选 A 记录，可自动填充本机配置并同步解析。」
- Hero（待同步）：`有 3 项本地变更等待同步` / 「已登录但当前为仅提示模式，确认后将写入远端 DNS。」
- Hero（登录失效）：`ClouDNS 登录已失效，同步已暂停` / 「本地变更不会丢失；重新登录后自动补推。」
- 首次引导卡：`登录账号，自动填充并同步设置` / 「一次登录，换电脑登录同一账号即可从账号资源自动填充；之后本地变更自动写入 DNS。」
- 安全提示：`登录凭据只保存在本机 ~/.config/magpie/portal-hub-accounts.json，不上传云端；本方案不保存云端配置备份。`
- 漂移横幅（样例）：`ClouDNS 解析与本地优选列表不一致：api.cf.tigerflying.top 当前为 104.17.160.128 / 104.19.160.64 / 104.18.192.1，本地期望 104.16.34.1 / 104.16.28.1 / 104.16.32.1。`

## 11. 异常与提示

| 场景 | 状态 | 界面文案 / 操作 |
|---|---|---|
| Cloudflare 未开通 Cloudflare for SaaS（1456 / 1404） | `blocked` | 「当前 zone 尚未启用 Cloudflare for SaaS」+「打开设置页」；开启后重试 |
| CF Token 权限不足 / 失效（10000 等） | `auth_expired` / 登录失败 | 列出缺失权限；「重新登录」；不重试写入 |
| CF 回退源为 `100::` 等占位地址 | `blocked` | 「Fallback Origin 不能使用 100:: 占位地址，请使用隧道入口域名」 |
| ClouDNS 免费版根域不允许 CNAME | 向导提示 | 自动建议 `api.<zone>` 并允许一键采用 |
| ClouDNS zone NS 未委派 | 提示不阻塞 | 展示 NS 清单和「去注册商设置」说明；委派生效前不同步该 zone 的解析 |
| ClouDNS 同名 A 值不一致且未托管 | `conflict` | 「已有 3 条 A 记录与本地优选列表不一致」+ 勾选「接管并替换」后继续 |
| 账号下没有可自动填充的资源 | 引导 | 直接进入首次连接向导，不报错 |
| 自动填充发现值与本地配置不同 | `conflict` | 弹差异视图：逐项选择「采用账号发现值 / 保留本机」；默认推荐保留本机，不静默覆盖 |
| 部分资源发现权限不足（如无 SaaS 权限） | 降级提示 | 跳过该项并标注「未授权，未能发现 Custom Hostname 状态」，其余字段正常填充 |
| CF 证书仍在验证 | `waiting` | 「已写入验证记录，等待 Cloudflare 签发证书（通常 1–10 分钟）」+ 下次检查时间；后台退避轮询 |
| API 写入成功但公共 DNS 尚未变化 | `propagating` | 「已写入 ClouDNS，等待解析生效（TTL 60 秒）」；宽限期内不重复写 |
| 429 / 5xx / 网络超时 | 退避重试 | 「服务商限流 / 暂时不可用，X 秒后重试」；连续失败显示 `error` 与「重试」 |
| DoH 校验失败 / 集合仍有残留 | `error` / `drift` | 展示实际集合与期望集合差异；允许再次「修复」 |
| 外部持续改回远端记录（24h 内自动修复 > 3 次） | `error`（暂停自动修复） | 「检测到云端记录被反复修改，已暂停自动修复，请检查是否有其它工具在管理该域名」+「继续修复一次」 |
| 本地 cloudflared 写配置 / 重启需要管理员权限 | 现有 UAC 流程 | 同步状态单独标注「远端已同步，本机服务待授权」 |
| 没有可管理记录 / 未填优选入口 | 引导态 | 提示先在「客户端优选」扫描并保存 IP，或先在向导绑定优选入口 |

## 12. 实施计划

| 阶段 | 范围 | 交付判定 |
|---|---|---|
| **P0 · 登录、自动填充与持续 DNS 同步（核心需求）** | 账号中心与本地凭据文件（`portal-hub-accounts.json`，只留本机）；Cloudflare 登录（OAuth 2.0 + PKCE 首选，API Token 引导作为备用）；ClouDNS 登录；4 步首次向导 + 自动填充 zone / 隧道 / 优选入口 + 首次预览 / 接管；`discover.mjs` 账号资源只读发现 + 换机自动填充预览与确认；主域名 CNAME、Fallback Origin、Custom Hostname、两阶段验证、ClouDNS 优选 A 严格同步；本地变更自动推送、5 分钟巡检、DoH 校验、漂移修复；同步页 + 设置页 + 看板摘要 + 面板区块 | 电脑 A 登录并完成配置；用 `api.cf.tigerflying.top` 样例完成首次接管；之后本地 `preferredIps` 改动自动写 ClouDNS；电脑 B 仅登录同一 Cloudflare + ClouDNS 账号即可从账号资源自动填充配置并保持 DNS 一致；凭据与配置不上传云端 |
| **P1 · 完善与扩展** | 多入口 ingress CNAME 同步；DNSPod / 阿里云 DNS 适配器；自动刷新优选 IP 后同步；同步历史回滚；通知 / 桌面提醒；更精细的资源发现（识别更多 ingress 特征） | 换用第二个 DNS 服务商无需改同步引擎；一次 run 可回滚 |
| **P2 · 进阶** | 多账号 / 多 zone 绑定；更多 DNS 服务商；同步窗口与限速；拓扑 / 排障文档自动生成；按资源粒度的同步策略 | 扩展适配器即可接入新服务商 |

## 13. 验收标准

1. **登录与自动填充**：在向导或设置页登录 Cloudflare 与 ClouDNS 后，zone、主域名建议、隧道、优选入口、现有解析记录自动填入；用户只需确认，无需手抄域名或 zone。
2. **首次同步**：向导生成配置 + DNS 差异清单；对 `api.cf.tigerflying.top` 现有的 `104.17.160.128 / 104.19.160.64 / 104.18.192.1` 标为需接管的冲突；勾选接管并应用后，ClouDNS 该 host 的 A 记录严格等于 `104.16.34.1 / 104.16.28.1 / 104.16.32.1`，且 DoH 校验通过。
3. **换机自动填充**：电脑 A 登录并完成配置后，电脑 B 仅登录同一 Cloudflare + ClouDNS 账号，即可只读发现账号现有资源并自动填充本机配置（主域名、隧道、优选入口、优选 IP、可识别的 ingress 规则）；若电脑 B 原本为空，无需再手填；白名单 / 别名 / 密钥保持本机独立。
4. **后续本地更新**：在客户端优选保存新的 IP 列表后，无需手动点击，约 2 秒内触发同步并在一个周期内写入 ClouDNS；远端集合严格等于新列表，旧 IP 全部移除；同步页 / 看板更新为已同步。
5. **远端漂移与跨机更新**：手工把 ClouDNS 的 A 记录改回其它值，下一次巡检（≤ 5 分钟）检测到漂移并自动修复为本地列表；电脑 A 修改配置并写入 DNS 后，电脑 B 巡检发现漂移按本机期望修复（或用户可在电脑 B 重新「预览自动填充」采用账号值）；仅提示模式下不自动写，等待用户点「立即修复」。
6. **未托管保护**：zone 中与 Hub 无关的 A / CNAME / TXT / MX 记录在任何同步、清理、断开清理流程中都不被修改或删除；首次未勾选接管时，不一致的 A 记录不被写入。
7. **凭据与无云端存储边界**：`portal-hub-accounts.json` 只存在于用户本地配置目录且权限受限；页面快照、`/api/state`、`/api/config/export`、同步历史、日志、错误信息、向导载荷中均搜不到 token / password；插件目录运行后无凭据文件写入；**实现与运行期不向任何云端存储上传配置备份**（无 KV / R2 / Worker / 第三方 Gist 写入）；电脑 B 自动填充后仍没有电脑 A 的凭据。
8. **登录态**：登录失效时停止远端写入并显示重新登录；重新登录后自动补推离线期间本地变更；插件重启后已登录账号的巡检自动恢复。
9. **两阶段证书**：全新优选入口在证书未 active 前只写验证 TXT / 临时 CNAME，不提前写优选 A 记录；证书 active 后自动切换到 A 记录并通过校验；期间其它资源正常同步。
10. **并发与幂等**：同步进行中反复修改本地 `preferredIps`，最终远端与最后一次本地值一致；重复运行不产生重复记录；中途失败后下次运行可续跑。
11. **安全写入**：对任何未托管记录、删除操作、清理动作都需要明确确认；`429` / 5xx / 断网时进入退避并保留本地状态。

## 14. 决策记录与剩余待确认

**已确认（2026-12-27 评审）**

1. **不做云端配置同步**：不引入 `configDoc` 云端存储通道（KV / R2 / Worker / GitHub Gist 等）；账号信息与本地配置只留在本机，不向云端上传配置备份。换机自动填充改为登录后只读发现 Cloudflare / ClouDNS 现有资源。
2. **Cloudflare OAuth 2.0 公共客户端：可以**。首选 OAuth 2.0 + PKCE；若实现时公共客户端不可行，P0 先上最小权限 API Token 引导，账号模型与界面不变。
3. **`ph-` 密钥仅留本机**：不跨设备同步，各机独立签发。
4. **P0 DNS 服务商**：ClouDNS（样例使用）+ Cloudflare DNS（同账号直接管理）；DNSPod / 阿里云 DNS 放 P1。
5. **首次接管**：首次遇到同名不同值记录需勾选确认接管一次，之后全自动。

**默认按推荐执行（可随时调整）**

6. **优选入口 A 记录 TTL 与自动刷新**：TTL 默认 60 秒；「巡检发现更优 IP 时自动替换本地 `preferredIps` 并同步 DNS」默认关闭，可在「设置」页的同步规则开启。
7. **换机自动填充默认策略**：本机为空时登录后自动展示预览并一键填充；本机已有不同配置时默认推荐保留本机，仅用户选择「采用账号发现值」时覆盖。
