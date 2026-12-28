# 鹊关（原鹊枢 · Portal Hub）· 插件新名称与 Logo 设计稿

> 版本：v0.3（2026-12-28） · 状态：**已确认并落地：英文名 `Portal Gateway`（简称 `PG`）+ 方案 C（路由流门户），不使用中文名**
> 配套视觉稿：[brand-redesign-mockup.html](./brand-redesign-mockup.html)（浏览器直接打开；支持深/浅色、3 套 Logo 多尺寸与 Magpie 真实场景预览）
> 独立矢量图标：`docs/design/brand-logos/concept-a-tunnel-gateway.svg`、`concept-b-obs-shield-gate.svg`、`concept-c-routeflow-hub.svg`

---

## 0. 一句话结论

以当前插件的真实业务语义——**安全隧道接入 + 本地反代门禁 + 请求耗时/路由观测 + 自动保活保障**——为核心：

- **推荐名称：鹊关 · Magpie Gateway**（备选：鹊隧 · Magpie Tunnel、鹊驿 · Magpie Relay）
- **推荐 Logo：方案 A · 双层隧道闸门**（暖橙圆角底 + 双层隧道拱门 + 中央菱形门禁节点 + 底部兜底基线）
- 保留 npm 包名 `magpie-portal-hub` 与 `portal-hub` provider/action 标识不变，不破坏已有安装与升级。

---

## 1. 先对齐插件当前业务语义

| 业务层 | 现有功能（代码与界面事实） | 品牌需要传达的直觉 |
|---|---|---|
| **① 对外安全接入** | Cloudflare 命名/临时隧道、客户端优选域名与 IP、局域网共享与 LAN 反代 | 「通道 / 隧道入口」 |
| **② 本地反代与准入** | `127.0.0.1:3486` 反代、`ph-` 固定密钥、模型白名单/别名/限流、404 兜底 | 「网关 / 关卡门禁」 |
| **③ 请求观测与路由** | 真实请求耗时/TTFT、AI 延迟测评、RouteFlow 四段路由流、隧道链路探测 | 「观测 / 信号 / 路由流」 |
| **④ 运行保障** | cloudflared 自动维护、防休眠保活（锁屏守卫）、开机自启体检 | 「稳态 / 值守」 |

旧名「鹊枢」偏抽象，旧 Logo（黑鸟穿白底蓝环）偏插画感且与 `page/icon.svg`（绿底拱门）不一致；初版「鹊桥」偏文学/单点桥接，未能体现反代门禁与请求观测，因此本版改为直接贴合业务语义。

---

## 2. 名称候选

| 候选 | 英文名 | 业务语义映射 | 评价 |
|---|---|---|---|
| **鹊关**（推荐） | **Magpie Gateway** | 「关」一字三义：**网关（Gateway）**、**关卡门禁（Guard）**、**关哨观测（Watch）**。所有外部请求必经此关鉴权留痕，再转给本机 Magpie 网关 | 两字干净、工程感强，与「GPT号池」并列辨识度高，无歧义 |
| **鹊隧** | **Magpie Tunnel** | 直指 Cloudflare 隧道、优选入口、局域网穿透 | 隧道语义最直白，但对鉴权/观测/保障表达偏弱 |
| **鹊驿** | **Magpie Relay** | 「驿」= 中继驿站：反代中转 + 请求台账观测 + 保活值守 | 最贴近原「鹊枢」气质，略偏文雅 |

---

## 3. Logo 方案与业务语义映射

### 方案 A（推荐）· 双层隧道闸门（Tunnel Gateway）
- **外拱 + 内拱**：双层纵深拱门 = Cloudflare 隧道入口 → 本地 3486 反代通道。
- **中央菱形节点 + 暖橙核心**：门禁准入核心 = 固定 `ph-` 密钥 / 模型白名单放行。
- **底部基线**：404 兜底与稳态保障。
- **色彩**：`#FF9536 → #FF6800 → #E64A00` 暖橙渐变，与组件页面/本地面板的小米 HyperOS 橙色主视觉完全统一。
- **尺寸**：64×64（`rx=16`），在 48 / 32 / 24px 下轮廓清晰。

### 方案 B · 护盾脉冲门（Guarded Pulse）
- **深炭底 + 橙色网关拱 + 白色护盾**：直接组合「安全门禁 + 网关」。
- **护盾内脉冲折线**：直接对应「真实请求耗时 / TTFT / AI 测评 / RouteFlow 路由观测」。
- 偏深色工具/安全风格，适合深色 Magpie 侧栏。

### 方案 C · 路由流门户（RouteFlow Portal）
- **C 形橙色门户环**：Portal Hub 出站门户。
- **左侧两路汇入 → 中心准入节点 → 右侧蓝色箭头出站**：直接抽象自 v3.6 的 RouteFlow 四段路由流，橙蓝双色延续旧版蓝尾意象。

---

## 4. 确认后落地清单

| 文件 | 变更 |
|---|---|
| `package.json` | `magpie.name` / `titles` / `page.title` 更新为新名称；`magpie.icon` 替换为新图标 |
| `assets/portal-hub.png` | 输出 128×128（或 256×256）新图标 PNG |
| `page/icon.svg` | 替换为 32×32 新图标 |
| `page/index.html`、`page/style.css` | 顶栏 `Portal Hub / 鹊枢` 品牌文案、Hero 副标与 `#i-logo` 线性图标同步替换 |
| `panel.mjs`、`index.mjs`、`README.md` | 独立面板标题/Logo、供应商显示名、README 品牌头图与标题更新 |
| 保持不变 | npm 包名 `magpie-portal-hub`、provider id `portal-hub`、`ph-` 密钥前缀、配置文件名与 action 名称 |
