// Portal Hub · 鹊枢 — Magpie 页面脚本（小米 HyperOS 风格）
// 沙箱页面：读取 page/data.js 快照，操作通过 magpie.options 请求桥接提交。
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const bridge = globalThis.magpie;
  if (!bridge || !globalThis.PHRequests) {
    const app = $("ph-app");
    if (app) {
      app.textContent = "Magpie 桥接不可用，无法加载 Portal Hub 页面。";
    }
    return;
  }

  const requests = globalThis.PHRequests({
    options: {
      get: () => bridge.options.get(),
      set: (opts) => bridge.options.set(opts),
    },
  });

  const ACTION_NAMES = {
    probe: "立即探测",
    "permanent-domain": "更新永久域名",
    "gradio-enable": "启用 Gradio 隧道",
    "tunnel-auto": "切回自动隧道",
    "service-start": "启动服务",
    "service-stop": "停止服务",
    "service-restart": "重启服务",
    "service-repair": "修复服务",
    "service-auto": "更新自动维护",
    "keep-awake": "切换防休眠",
    whitelist: "保存白名单",
    "whitelist-prune": "清理失效模型",
    "model-alias": "保存模型别名",
    "models-refresh": "刷新模型",
    "key-create": "签发密钥",
    "key-regenerate": "重新生成密钥",
    "key-reveal": "查看密钥",
    "key-rename": "重命名密钥",
    "key-delete": "删除密钥",
    "key-policy": "更新密钥策略",
    "self-check": "端到端自检",
    "domain-check": "检查永久域名配置",
    "ingress-apply": "保存多入口 ingress",
    diagnose: "网络与安全诊断",
    "client-edge-scan": "客户端优选 IP 扫描",
    "client-edge-preferred": "保存优选 IP",
    "client-edge-check": "巡检优选 IP",
    benchmark: "多入口对比测速",
    "pinggy-start": "启动 Pinggy 临时隧道",
    "pinggy-stop": "停止 Pinggy 临时隧道",
    "autostart-check": "开机自启体检",
    "lan-proxy": "切换 LAN 反代入口",
    "logs-clear": "清空日志",
    "lan-enable": "切换局域网共享",
    "lan-key-reset": "重置 LAN 密钥",
    "lan-key-reveal": "查看 LAN 密钥",
    "open-panel": "打开独立面板",
    "ai-review": "AI 延迟测评",
    "sync-connect": "登录账号",
    "sync-discover": "发现账号资源",
    "sync-autofill": "应用自动填充",
    "sync-preview": "预览同步计划",
    "sync-apply": "应用同步计划",
    "sync-run": "立即同步",
    "sync-config": "保存同步规则",
    "sync-resource": "同步单资源",
    "sync-topology": "生成拓扑 / 排障文档",
    "sync-account": "账号操作",
    "sync-rollback": "回滚同步运行",
    "sync-notify-read": "标记通知已读",
  };

  const SECRET_TITLES = {
    "key-create": "新密钥（临时显示 60 秒）",
    "key-regenerate": "重新生成的密钥（临时显示 60 秒）",
    "key-reveal": "密钥明文（临时显示 60 秒）",
    "lan-key-reset": "新的 LAN 网关密钥（临时显示 60 秒）",
    "lan-key-reveal": "LAN 网关密钥（临时显示 60 秒）",
  };

  const SECRET_DESCS = {
    "key-create": "新密钥明文仅在弹窗中临时显示（约 60 秒后自动从快照移除），请及时复制保存；之后可在密钥列表点击「查看」再次显示。",
    "key-regenerate": "新密钥明文仅在弹窗中临时显示（约 60 秒后自动从快照移除），请及时复制保存；之后可在密钥列表点击「查看」再次显示。",
    "key-reveal": "明文仅在弹窗中临时显示（约 60 秒后自动从快照移除），请及时复制保存；关闭或过期后可随时再次点击「查看」重新显示。",
    "lan-key-reset": "LAN 网关密钥明文仅在弹窗中临时显示（约 60 秒后自动从快照移除），请及时复制保存；之后可在局域网页再次点击「查看」重新读取。",
    "lan-key-reveal": "LAN 网关密钥明文仅在弹窗中临时显示（约 60 秒后自动从快照移除），请及时复制保存；关闭或过期后可再次点击「查看」重新读取。",
  };

  const TAB_NAMES = ["board", "sync", "service", "keys", "models", "logs", "lan", "settings"];
  const SYNC_STATUS_META = {
    unlinked: { label: "未连接账号", cls: "", icon: "globe" },
    synced: { label: "已同步", cls: "ok", icon: "check" },
    pending: { label: "待同步", cls: "warn", icon: "clock" },
    syncing: { label: "同步中", cls: "blue", icon: "sync" },
    discovering: { label: "发现中", cls: "blue", icon: "sync" },
    drift: { label: "发现漂移", cls: "warn", icon: "alert" },
    conflict: { label: "需确认接管", cls: "warn", icon: "alert" },
    waiting: { label: "等待证书验证", cls: "blue", icon: "clock" },
    propagating: { label: "等待解析生效", cls: "blue", icon: "clock" },
    blocked: { label: "资源阻塞", cls: "warn", icon: "alert" },
    auth_expired: { label: "登录已失效", cls: "danger", icon: "alert" },
    error: { label: "同步异常", cls: "danger", icon: "alert" },
    partial: { label: "部分同步失败", cls: "warn", icon: "alert" },
    paused: { label: "自动同步已关闭", cls: "", icon: "stop" },
  };
  const SYNC_TRIGGER_LABELS = {
    startup: "插件启动对账",
    timer: "定时巡检",
    "local-change": "本地变更",
    "preferred-ips": "优选 IP 更新",
    "permanent-domain": "主域名变更",
    ingress: "ingress 变更",
    "auto-fill": "自动填充",
    "auto-refresh": "自动刷新优选 IP",
    rollback: "手动回滚",
    manual: "手动同步",
    "config-enabled": "开启自动同步",
  };
  const SYNC_ACTION_LABELS = {
    noop: "已一致",
    adopt: "接管台账",
    create: "新增",
    update: "更新",
    replace_set: "替换集合",
    "replace-set": "替换集合",
    conflict: "冲突待确认",
    delete: "删除（需确认）",
    blocked: "已跳过",
  };
  const SYNC_SCOPE_META = [
    { key: "primaryDns", title: "主域名 CNAME", desc: "确保主域名指向当前 Cloudflare 隧道" },
    { key: "ingressDns", title: "多入口 ingress CNAME", desc: "为同 zone 的显式 ingress hostname 建 CNAME（危险规则跳过）" },
    { key: "saasPreferred", title: "Cloudflare for SaaS", desc: "Fallback Origin 与 Custom Hostname 证书验证" },
    { key: "syncPreferredIps", title: "优选入口 A 记录", desc: "严格替换优选入口 A 集合（TTL 60，先加后删）" },
  ];
  const THEME = {
    serviceStates: {
      running: "运行中",
      stopped: "已停止",
      starting: "启动中",
      stopping: "停止中",
      paused: "已暂停",
      not_installed: "未安装",
    },
  };

  const state = {
    snapshot: null,
    tab: "board",
    modelsDraft: null,
    modelsDraftDirty: false,
    filterOnlySelected: false,
    policyKeyId: null,
    shownSecrets: new Set(),
    secretModal: null,
    secretCopied: false,
    renderNeeded: false,
    netRange: 60,
    netMode: "requests",
    aiModal: null,
    riverDetailsOpen: { board: true, logs: true },
    riverFilter: { board: "all", logs: "all" },
    river: null,
    riverHighlightTimer: null,
    syncShowAll: false,
    syncHistoryAll: false,
    wantTopology: false,
  };

  // ---------- DOM / 通用 ----------

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = String(text);
    return node;
  }

  function append(parent, ...children) {
    for (const child of children) {
      if (child == null || child === false) continue;
      if (Array.isArray(child)) append(parent, ...child);
      else parent.append(child.nodeType ? child : document.createTextNode(String(child)));
    }
    return parent;
  }

  function clearNode(node) {
    while (node && node.firstChild) node.removeChild(node.firstChild);
    return node;
  }

  function icon(name, cls) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "icon" + (cls ? " " + cls : ""));
    svg.setAttribute("aria-hidden", "true");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", "#i-" + name);
    svg.append(use);
    return svg;
  }

  function rawBtn(label, cls, onClick, iconName) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = cls || "";
    if (iconName) b.append(icon(iconName));
    if (label) b.append(document.createTextNode(String(label)));
    if (onClick) b.addEventListener("click", onClick);
    return b;
  }

  function btn(label, cls, onClick, iconName) {
    return rawBtn(label, "btn" + (cls ? " " + cls : ""), onClick, iconName);
  }

  function pill(text, cls, dot) {
    const p = el("span", "pill" + (cls ? " " + cls : ""));
    if (dot) p.append(el("i", "dot" + (dot === "pulse" ? " pulse" : "")));
    p.append(document.createTextNode(String(text)));
    return p;
  }

  function switchEl(on, onToggle, label, disabled) {
    const b = el("button", "switch" + (on ? " on" : ""));
    b.type = "button";
    b.setAttribute("role", "switch");
    b.setAttribute("aria-checked", on ? "true" : "false");
    if (label) b.setAttribute("aria-label", label);
    if (disabled) b.disabled = true;
    if (onToggle) b.addEventListener("click", onToggle);
    return b;
  }

  function fmtTime(t) {
    if (!t) return "—";
    const d = new Date(t);
    return Number.isNaN(d.getTime()) ? String(t) : d.toLocaleString();
  }

  function agoText(t) {
    if (!t) return "—";
    const n = typeof t === "number" ? t : Date.parse(t);
    if (!Number.isFinite(n)) return String(t);
    const s = Math.max(0, Math.round((Date.now() - n) / 1000));
    if (s < 60) return s + " 秒前";
    if (s < 3600) return Math.round(s / 60) + " 分钟前";
    if (s < 86400) return Math.round(s / 3600) + " 小时前";
    return Math.round(s / 86400) + " 天前";
  }

  function fmtMs(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n < 0) return "—";
    if (n >= 1000) return (n / 1000).toFixed(n >= 10000 ? 0 : 2) + "s";
    return Math.round(n) + "ms";
  }

  function fmtInt(n) {
    const v = Math.round(Number(n) || 0);
    return v.toLocaleString("zh-CN");
  }

  function fmtCompact(n) {
    const v = Number(n) || 0;
    const abs = Math.abs(v);
    if (abs >= 1e8) return (v / 1e8).toFixed(2) + " 亿";
    if (abs >= 1e4) return (v / 1e4).toFixed(abs >= 1e6 ? 0 : 1) + " 万";
    return fmtInt(v);
  }

  function fmtCompactParts(n) {
    const v = Number(n) || 0;
    const abs = Math.abs(v);
    if (abs >= 1e8) return { value: (v / 1e8).toFixed(2), unit: "亿" };
    if (abs >= 1e4) return { value: (v / 1e4).toFixed(abs >= 1e6 ? 0 : 1), unit: "万" };
    return { value: fmtInt(v), unit: "" };
  }

  function fmtMsParts(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n < 0) return { value: "—", unit: "" };
    if (n >= 1000) return { value: (n / 1000).toFixed(n >= 10000 ? 0 : 2), unit: "s" };
    return { value: String(Math.round(n)), unit: "ms" };
  }

  function svgNode(tag, attrs) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    if (attrs) for (const k of Object.keys(attrs)) node.setAttribute(k, attrs[k]);
    return node;
  }

  function toast(msg) {
    const t = $("ph-toast");
    if (!t) return;
    t.textContent = String(msg || "");
    t.classList.add("show");
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => t.classList.remove("show"), 2600);
  }

  async function copyText(text, okLabel) {
    const value = String(text == null ? "" : text);
    if (!value) {
      toast("没有可复制的内容");
      return false;
    }
    try {
      if (typeof bridge.copy === "function" && bridge.visible !== false) {
        const r = await bridge.copy(value);
        if (r && r.ok === false) throw new Error(r.error || "复制失败");
      } else if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(value);
      } else {
        throw new Error("剪贴板不可用");
      }
      toast(okLabel || "已复制");
      return true;
    } catch (e) {
      toast("复制失败，请手动选择复制");
      return false;
    }
  }

  // ---------- 模态框 ----------

  let confirmResolve = null;
  let inputResolve = null;

  function confirmDialog(opts) {
    const o = opts || {};
    if (confirmResolve) confirmResolve(false);
    return new Promise((resolve) => {
      confirmResolve = resolve;
      $("ph-confirm-title").textContent = o.title || "确认";
      $("ph-confirm-body").textContent = o.body || "";
      const ok = $("ph-confirm-ok");
      ok.textContent = o.okLabel || "确认";
      ok.className = "btn " + (o.danger ? "danger" : "primary");
      $("ph-confirm-modal").hidden = false;
    });
  }

  function finishConfirm(value) {
    if (!confirmResolve) return;
    const fn = confirmResolve;
    confirmResolve = null;
    $("ph-confirm-modal").hidden = true;
    fn(!!value);
  }

  function inputDialog(title, initial, placeholder) {
    if (inputResolve) inputResolve(null);
    return new Promise((resolve) => {
      inputResolve = resolve;
      $("ph-input-title").textContent = title || "输入";
      const input = $("ph-input-value");
      input.value = initial || "";
      input.placeholder = placeholder || "";
      $("ph-input-modal").hidden = false;
      setTimeout(() => { try { input.focus(); input.select(); } catch (e) {} }, 0);
    });
  }

  function finishInput(value) {
    if (!inputResolve) return;
    const fn = inputResolve;
    inputResolve = null;
    $("ph-input-modal").hidden = true;
    fn(value);
  }

  function secretRevealHint() {
    return "「查看」";
  }

  function updateSecretNote() {
    if (!state.secretModal) return;
    const hint = secretRevealHint();
    if (state.secretCopied) {
      $("ph-secret-note").textContent = "已复制，明文已隐藏；需要时可再次点击" + hint + "重新显示。";
      return;
    }
    const left = Math.max(0, Math.round((state.secretModal.until - Date.now()) / 1000));
    $("ph-secret-note").textContent = left > 0
      ? "明文约 " + left + " 秒后自动从快照移除，关闭后可再次点击" + hint + "重新显示。"
      : "明文已过期，请重新点击" + hint + "或重新生成。";
  }

  function showSecretModal(receipt) {
    if (!receipt || !receipt.secret) return;
    state.secretModal = {
      id: receipt.id,
      secret: receipt.secret,
      until: Number(receipt.secretUntil || 0),
      action: receipt.action || "",
    };
    state.secretCopied = false;
    $("ph-secret-title").textContent = SECRET_TITLES[receipt.action] || "一次性明文";
    $("ph-secret-desc").textContent = SECRET_DESCS[receipt.action] || "明文仅在弹窗中临时显示（约 60 秒后自动从快照移除），请及时复制保存；过期后可重新查看。";
    $("ph-secret-value").textContent = receipt.secret;
    $("ph-secret-copy").disabled = false;
    $("ph-secret-copy").textContent = "复制明文";
    updateSecretNote();
    renderSecretSnippets(receipt.secret);
    $("ph-secret-modal").hidden = false;
  }

  // 优先展示客户端优选入口（ClouDNS 优选域名）；未配置时回退到主隧道域名
  function preferredEntryHost(s) {
    const pref = (s && s.preferredIps) || {};
    const host = String(pref.host || "").trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "").toLowerCase();
    return host;
  }

  function primaryCallBase(s) {
    const host = preferredEntryHost(s);
    if (host) return "https://" + host;
    const url = s && s.tunnel && s.tunnel.url;
    return url ? String(url).replace(/\/+$/, "") : "";
  }

  function primaryCallUrl(s) {
    const base = primaryCallBase(s);
    return base ? base + "/v1" : "";
  }

  // 接入配置片段：使用当前调用地址、密钥明文与首个白名单模型生成
  function buildAccessSnippets(secret) {
    const s = state.snapshot || {};
    const root = primaryCallBase(s) || "https://<你的域名>";
    const base = root + "/v1";
    const allowed = (s.config && Array.isArray(s.config.allowedModels)) ? s.config.allowedModels : [];
    const model = allowed[0] || "<provider/model>";
    return [
      {
        label: "复制 curl",
        text: `curl -sS "${base}/chat/completions" -H "Authorization: Bearer ${secret}" -H "Content-Type: application/json" -d '{"model":"${model}","messages":[{"role":"user","content":"你好"}]}'`,
      },
      {
        label: "复制 Claude Code 环境变量",
        text: `export ANTHROPIC_BASE_URL="${root}"\nexport ANTHROPIC_API_KEY="${secret}"\nexport ANTHROPIC_MODEL="${model}"`,
      },
      {
        label: "复制 OpenAI SDK",
        text: `from openai import OpenAI\nclient = OpenAI(base_url="${base}", api_key="${secret}")\nresp = client.chat.completions.create(model="${model}", messages=[{"role":"user","content":"你好"}])`,
      },
    ];
  }

  function renderSecretSnippets(secret) {
    const box = $("ph-secret-snippets");
    if (!box) return;
    clearNode(box);
    if (!secret) return;
    for (const item of buildAccessSnippets(secret)) {
      const b = btn(item.label, "sm ghost", async () => { await copyText(item.text, "已复制 " + item.label.replace(/^复制\s*/, "")); });
      box.append(b);
    }
  }

  function openPolicyModal(k) {
    if (!k) return;
    if (requests.status().locked) { toast("请先确认上一次请求的状态"); return; }
    state.policyKeyId = k.id;
    $("ph-policy-title").textContent = "密钥策略 · " + (k.name || k.id);
    $("ph-policy-enabled").checked = k.enabled !== false;
    $("ph-policy-expires").value = k.expiresAt || "";
    $("ph-policy-models").value = (k.allowedModels || []).join("\n");
    if ($("ph-policy-paths")) $("ph-policy-paths").value = (k.allowedPaths || []).join("\n");
    if ($("ph-policy-hosts")) $("ph-policy-hosts").value = (k.allowedHosts || []).join("\n");
    if ($("ph-policy-ips")) $("ph-policy-ips").value = (k.allowedIps || []).join("\n");
    $("ph-policy-rpm").value = k.rpmLimit || 0;
    $("ph-policy-daily").value = k.dailyLimit || 0;
    $("ph-policy-modal").hidden = false;
  }

  function closePolicyModal() {
    $("ph-policy-modal").hidden = true;
    state.policyKeyId = null;
  }

  function closeSecretModal() {
    $("ph-secret-modal").hidden = true;
    state.secretModal = null;
    state.secretCopied = false;
    const box = $("ph-secret-snippets");
    if (box) clearNode(box);
  }

  function maybeShowSecret(receipt) {
    if (!receipt || !receipt.secret) return;
    if (Number(receipt.secretUntil || 0) <= Date.now()) return;
    if (state.shownSecrets.has(receipt.id)) return;
    state.shownSecrets.add(receipt.id);
    showSecretModal(receipt);
  }

  function refreshSecretModal(snap) {
    if (!state.secretModal || $("ph-secret-modal").hidden) return;
    const list = [];
    if (snap && snap.receipt) list.push(snap.receipt);
    if (snap && Array.isArray(snap.receipts)) list.push(...snap.receipts);
    const found = list.find((r) => r && r.id === state.secretModal.id);
    if (!found || !found.secret || Number(found.secretUntil || 0) <= Date.now()) {
      if (!state.secretCopied) {
        $("ph-secret-value").textContent = "已过期";
        $("ph-secret-copy").disabled = true;
      }
      $("ph-secret-note").textContent = "明文已过期或已移除，请重新点击" + secretRevealHint() + "或操作生成。";
      const box = $("ph-secret-snippets");
      if (box) clearNode(box);
      return;
    }
    state.secretModal.secret = found.secret;
    state.secretModal.until = Number(found.secretUntil || 0);
    if (!state.secretCopied) $("ph-secret-value").textContent = found.secret;
    updateSecretNote();
  }

  function closeTopModal() {
    if (!$("ph-ai-modal").hidden) { closeAiModal(); return true; }
    if (!$("ph-security-modal").hidden) { closeSecurityModal(); return true; }
    if (!$("ph-sync-modal").hidden) { closeSyncModal(); return true; }
    if (!$("ph-secret-modal").hidden) { closeSecretModal(); return true; }
    if (!$("ph-policy-modal").hidden) { closePolicyModal(); return true; }
    if (!$("ph-input-modal").hidden) { finishInput(null); return true; }
    if (!$("ph-confirm-modal").hidden) { finishConfirm(false); return true; }
    return false;
  }

  function closeSecurityModal() {
    const m = $("ph-security-modal");
    if (m) m.hidden = true;
  }

  function closeSyncModal() {
    const m = $("ph-sync-modal");
    if (m) m.hidden = true;
    state.syncModal = null;
  }

  // ---------- 账号与同步：状态辅助 / 弹窗 ----------

  function syncMeta(status) {
    return SYNC_STATUS_META[status] || { label: status || "未知", cls: "", icon: "sync" };
  }

  function resourceStatusMeta(r) {
    if (!r) return { label: "未知", cls: "" };
    if (r.status === "synced") return { label: r.statusText || "已同步", cls: "ok" };
    if (r.status === "conflict") return { label: r.statusText || "需确认接管", cls: "warn" };
    if (r.status === "pending_delete") return { label: r.statusText || "待清理（需确认）", cls: "warn" };
    if (r.status === "drift" || r.status === "pending" || r.status === "blocked") return { label: r.statusText || "待同步", cls: "warn" };
    if (r.status === "waiting") return { label: r.statusText || "等待证书验证", cls: "blue" };
    if (r.status === "propagating") return { label: r.statusText || "等待解析生效", cls: "blue" };
    if (r.status === "error") return { label: r.statusText || "失败", cls: "danger" };
    return { label: r.statusText || r.status || "未知", cls: "" };
  }

  function syncAccounts(s) {
    const a = (s && s.accounts) || {};
    const list = Array.isArray(a.accounts) ? a.accounts : ((s && s.sync && Array.isArray(s.sync.accounts)) ? s.sync.accounts : []);
    return list;
  }

  function accountFor(s, provider) {
    return syncAccounts(s).find((a) => a && a.provider === provider) || null;
  }

  function providerLabel(provider) {
    if (provider === "cloudflare") return "Cloudflare";
    if (provider === "clouddns") return "ClouDNS";
    if (provider === "dnspod") return "DNSPod";
    if (provider === "aliyun") return "阿里云 DNS";
    if (provider === "digitalocean") return "DigitalOcean";
    return String(provider || "未知");
  }

  const DNS_PROVIDER_META = {
    clouddns: {
      label: "ClouDNS",
      caps: ["API 凭据（主 / 子账号）", "Zone / NS 查询", "A / TXT 记录读写", "最低 TTL 60 秒"],
      lead: "ClouDNS 使用 API 凭据（主账号 / 子账号 auth-id + API 密码）。凭据表单只在本机独立面板中出现，保存后自动校验并读取 zone、NS 与 A 记录。",
      hint: "面板「账号与同步」→ 登录 ClouDNS 表单（主账号 / 子账号）。",
    },
    dnspod: {
      label: "DNSPod",
      caps: ["API Token（ID,Token）", "域名列表与 DNS 记录读写", "最低 TTL 600 秒"],
      lead: "DNSPod 使用 API Token（格式 ID,Token）。凭据表单只在本机独立面板中出现，保存后自动校验并读取域名与 DNS 记录。",
      hint: "面板「账号与同步」→ 登录 DNSPod 表单（粘贴 ID,Token）。",
    },
    aliyun: {
      label: "阿里云 DNS",
      caps: ["RAM AccessKey ID / Secret", "云解析 DNS 记录读写", "最低 TTL 600 秒"],
      lead: "阿里云 DNS 使用 RAM AccessKey（HMAC-SHA1 请求签名）。凭据表单只在本机独立面板中出现，保存后自动校验并读取域名与 DNS 解析记录。",
      hint: "面板「账号与同步」→ 登录阿里云 DNS 表单（AccessKey ID / Secret）。",
    },
    digitalocean: {
      label: "DigitalOcean",
      caps: ["Personal Access Token", "Domains / Records 读写", "最低 TTL 30 秒"],
      lead: "DigitalOcean DNS 使用 Personal Access Token（Bearer 认证）。凭据表单只在本机独立面板中出现，保存后自动校验并读取域名与 DNS 解析记录。",
      hint: "面板「账号与同步」→ 登录 DigitalOcean DNS 表单（Personal Access Token）。",
    },
  };

  function dnsAccountState(s) {
    const sync = (s && s.sync) || {};
    const bindProv = (sync.bindings && sync.bindings.dnsProvider) || "";
    const list = syncAccounts(s).filter((a) => a && a.provider !== "cloudflare");
    const primary = list.find((a) => a.provider === bindProv)
      || list.find((a) => a.status === "connected")
      || list.find((a) => a.status === "expired")
      || list[0] || null;
    const cf = accountFor(s, "cloudflare");
    const useCfDns = !list.length && bindProv === "cloudflare" && cf && cf.status === "connected";
    const provider = primary ? primary.provider : (useCfDns ? "cloudflare" : (bindProv && bindProv !== "cloudflare" ? bindProv : "clouddns"));
    return {
      list,
      primary,
      provider,
      acc: useCfDns ? cf : primary,
      connected: list.some((a) => a.status === "connected") || !!useCfDns,
    };
  }

  function authExpiredProvider(s) {
    const accounts = syncAccounts(s);
    const expired = accounts.find((a) => a && a.status === "expired");
    if (expired) return expired.provider;
    const cf = accounts.find((a) => a && a.provider === "cloudflare");
    return (!cf || cf.status !== "connected") ? "cloudflare" : "clouddns";
  }

  function accountStatusMeta(acc) {
    if (!acc) return { label: "未连接", cls: "" };
    if (acc.status === "connected") return { label: "已连接", cls: "ok" };
    if (acc.status === "expired") return { label: "登录已失效", cls: "danger" };
    return { label: "异常", cls: "danger" };
  }

  function fmtAnyValue(v) {
    if (Array.isArray(v)) return v.length ? v.join(" / ") : "未配置";
    if (v == null || v === "") return "未配置";
    if (typeof v === "object") {
      if (v.content) return String(v.content);
      if (v.values) return Array.isArray(v.values) ? v.values.join(" / ") : String(v.values);
      return JSON.stringify(v);
    }
    return String(v);
  }

  function fmtInterval(sec) {
    const n = Number(sec) || 300;
    if (n < 60) return n + " 秒";
    if (n % 3600 === 0) return (n / 3600) + " 小时";
    return Math.round(n / 60) + " 分钟";
  }

  function fmtSyncDesired(item) {
    const d = item && item.desired;
    if (!d) return "—";
    if (item.kind === "cf_saas_fallback") return "Fallback Origin = " + (d.origin || "");
    if (item.kind === "cf_saas_host") return "Custom Hostname " + (d.hostname || item.name || "") + (d.fallbackOrigin ? "（回退源 " + d.fallbackOrigin + "）" : "");
    if (item.kind === "cf_dns" || (!Array.isArray(d) && d.type === "CNAME")) {
      return (d.type || item.recordType || "CNAME") + " " + (d.name || item.name || "") + " → " + (d.content || "");
    }
    if (item.kind === "dns_a_set" || (!Array.isArray(d) && Array.isArray(d.values))) {
      return (item.name || d.name || "") + " → " + ((d.values || []).join(" / ") || "—") + (d.ttl ? "（TTL " + d.ttl + "）" : "");
    }
    if (typeof d === "string") return d;
    if (d.content) return (d.type || item.recordType || "") + " " + (d.name || item.name || "") + " → " + d.content;
    return JSON.stringify(d);
  }

  function fmtSyncActual(item) {
    const a = item && item.actual;
    if (a == null) return "远端未配置";
    if (typeof a === "string") return a;
    if (Array.isArray(a)) return a.join(" / ") || "无记录";
    if (a.type && a.content) return a.type + " " + (a.name || item.name || "") + " → " + a.content;
    if (a.hostname) return "Custom Hostname " + a.hostname + " · 证书 " + ((a.ssl && a.ssl.status) || (a.ssl && typeof a.ssl === "string" ? a.ssl : "") || a.status || "pending");
    if (Array.isArray(a.values)) return (a.name || item.name || "") + " → " + a.values.join(" / ");
    return JSON.stringify(a);
  }

  function openSyncModal(title, buildBody, buildActions) {
    const modal = $("ph-sync-modal");
    if (!modal) return;
    $("ph-sync-title").textContent = title || "自动同步";
    const body = clearNode($("ph-sync-body"));
    const actions = clearNode($("ph-sync-actions"));
    if (buildBody) buildBody(body);
    if (buildActions) buildActions(actions);
    else actions.append(btn("关闭", "ghost", closeSyncModal));
    modal.hidden = false;
  }

  function openSecurityModal() {
    const modal = $("ph-security-modal");
    const box = $("ph-security-body");
    if (!modal || !box) return;
    clearNode(box);
    const head = el("div", "sec-head");
    const title = el("h3");
    title.id = "ph-security-title";
    append(title, icon("shield"), " 本地凭据与同步边界");
    head.append(title, pill("仅本机", "ok"));
    box.append(head);

    const sec1 = el("div", "sec-section");
    sec1.append(el("div", "sec-sec-title", "本地凭据与同步边界"));
    const ul = el("ul", "sec-list");
    const addItem = (...parts) => {
      const li = el("li");
      li.append(icon("lock"));
      const span = el("span");
      append(span, ...parts);
      li.append(span);
      ul.append(li);
    };
    addItem("登录凭据只保存在本机 ", el("code", null, "~/.config/magpie/portal-hub-accounts.json"), "（权限 0600），不进入插件目录、页面快照、配置导出、日志或任何云端存储。");
    addItem("换电脑不会复制凭据：另一台电脑各自用 API 令牌连接账号，只读发现账号现有资源并自动填充本机配置；不保存也不拉取任何云端配置备份。");
    addItem("Cloudflare 与 DNS 账号（ClouDNS / DNSPod / 阿里云 DNS / DigitalOcean）均使用本机填写的 API 令牌 / API 凭据连接，不进行浏览器授权。");
    addItem("机器专属项（端口、路径、服务状态、日志、测速样本、ph- 密钥等）不参与同步，始终保留在本机。");
    sec1.append(ul);
    box.append(sec1);

    const sec2 = el("div", "sec-section");
    const sec2Head = el("div", "sec-sec-title-row");
    sec2Head.append(el("div", "sec-sec-title", "仅留本机（不同步）"), pill("机器专属", ""));
    sec2.append(sec2Head);
    sec2.append(el("p", "hint", "以下内容不会上传，也不会同步到其它电脑："));
    const chips = el("div", "sec-chips");
    [
      "登录凭据 / API 令牌",
      "端口与安装路径",
      "cloudflared 路径",
      "服务运行态 / 电源设置",
      "请求日志",
      "网络波动样本",
      "测速与诊断结果",
      "页面回执与临时明文",
      "未同步的 ph- 密钥",
    ].forEach((text) => chips.append(el("span", "sec-chip", text)));
    sec2.append(chips);
    sec2.append(el("p", "hint", "其它本机设置（防休眠、服务自动维护、端口等）沿用现有位置；本页聚焦账号登录与同步设置。"));
    box.append(sec2);
    modal.hidden = false;
  }

  function openConnectModal(provider) {
    const s = state.snapshot || {};
    const locked = requests.status().locked;
    if (provider !== "cloudflare") {
      const prov = DNS_PROVIDER_META[provider] ? provider : "clouddns";
      const meta = DNS_PROVIDER_META[prov];
      openSyncModal("登录 " + meta.label + " 账号", (body) => {
        body.append(el("p", "modal-lead", meta.lead));
        const tags = el("div", "cap-row");
        meta.caps.forEach((t) => tags.append(pill(t, "blue")));
        body.append(tags);
        const callout = el("div", "modal-callout");
        callout.append(
          el("b", null, "操作步骤"),
          el("div", "callout-line", "1. 点击下方按钮打开本机独立面板（仅监听 127.0.0.1）"),
          el("div", "callout-line", "2. 在" + meta.hint + "并保存"),
          el("div", "callout-line", "3. 返回本页刷新快照，即可看到账号与自动填充建议")
        );
        body.append(callout);
        body.append(el("p", "hint", "登录凭据只保存在本机 ~/.config/magpie/portal-hub-accounts.json（0600），不上传云端；页面不会收集任何密码或 Token。"));
      }, (actions) => {
        const go = btn("打开本地面板登录 " + meta.label, "primary", async () => {
          closeSyncModal();
          await confirmAndSubmit("sync-connect", { provider: prov, mode: "credentials" });
        }, "external");
        go.disabled = locked;
        actions.append(btn("取消", "ghost", closeSyncModal), go);
      });
      return;
    }
    openSyncModal("登录 Cloudflare 账号（API Token）", (body) => {
      body.append(el("p", "modal-lead", "使用 Cloudflare API Token 连接账号后，将只读读取 zone、命名隧道、DNS 记录与 Cloudflare for SaaS 状态，用于自动填充本机配置并同步主域名 / ingress / 优选入口解析。"));
      const tags = el("div", "cap-row");
      ["Zone:Read", "DNS:Edit", "Cloudflare Tunnel:Edit", "SSL and Certificates:Edit（优选）"].forEach((t) => tags.append(pill(t, "blue")));
      body.append(tags);
      const callout = el("div", "modal-callout");
      callout.append(
        el("b", null, "操作步骤"),
        el("div", "callout-line", "1. 点击下方按钮打开本机独立面板（仅监听 127.0.0.1）"),
        el("div", "callout-line", "2. 在「登录 Cloudflare」粘贴最小权限 API Token 并点击「连接 Cloudflare」"),
        el("div", "callout-line", "3. 返回本页刷新快照，即可看到账号与自动填充建议")
      );
      body.append(callout);
      body.append(el("p", "hint", "凭据只保存在本机配置文件（0600），不上传云端、不保存云端配置备份；网页不会要求输入 Token 或密码。"));
    }, (actions) => {
      const go = btn("打开本地面板填写 API Token", "primary", async () => {
        closeSyncModal();
        await confirmAndSubmit("sync-connect", { provider: "cloudflare", mode: "token" });
      }, "external");
      go.disabled = locked;
      actions.append(btn("取消", "ghost", closeSyncModal), go);
    });
  }

  function openAutofillModal() {
    const s = state.snapshot || {};
    const sync = s.sync || {};
    const af = sync.autofill || {};
    const items = Array.isArray(af.items) ? af.items : [];
    const evidence = Array.isArray(af.evidence) ? af.evidence : [];
    const locked = requests.status().locked;
    if (!af.hasSuggestion || !items.length) {
      openSyncModal("预览自动填充", (body) => {
        body.append(el("p", "modal-lead", "点击「只读发现账号资源」后，会读取 Cloudflare 与已登录 DNS 账号下的 zone、隧道、DNS 记录并生成可填充建议；全程只读，不修改远端。"));
        body.append(el("p", "hint", "模型白名单、模型别名与 ph- 密钥仅留本机，不会从账号发现或同步。"));
      }, (actions) => {
        const go = btn("只读发现账号资源", "primary", async () => {
          closeSyncModal();
          await confirmAndSubmit("sync-discover", {});
        }, "wand");
        go.disabled = locked;
        actions.append(btn("取消", "ghost", closeSyncModal), go);
      });
      return;
    }
    const draft = {};
    for (const it of items) {
      draft[it.field] = it.status === "new";
    }
    openSyncModal("发现可自动填充的配置", (body) => {
      body.append(el("p", "modal-lead", "以下内容来自已登录账号现有资源（只读发现，未修改远端）。确认后写入本机配置并按同步规则对账 DNS；本机已有不同值时默认保留本机，可逐项勾选采用发现值。"));
      const dnsProv = (sync.bindings && sync.bindings.dnsProvider) || dnsAccountState(s).provider;
      const dnsZone = String((sync.bindings && sync.bindings.dnsZone) || "").toLowerCase();
      const prefItem = items.find((it) => it && it.field === "preferredHost");
      const prefVal = prefItem ? String(fmtAnyValue(prefItem.discovered || "")).trim().toLowerCase() : "";
      if (dnsProv === "clouddns" && dnsZone) {
        const isApex = prefVal === dnsZone || prefVal === "@" || prefVal === "@." + dnsZone;
        body.append(el("p", isApex ? "acc-error" : "hint", isApex
          ? "ClouDNS 免费版根域不允许 CNAME：建议改用 api." + dnsZone + " 作为优选入口，避免根域解析限制。"
          : "ClouDNS 免费版根域不允许 CNAME：优选入口已建议使用 api.<zone>（当前：" + (prefVal || "api." + dnsZone) + "）。"));
      }
      if (evidence.length) {
        const evBox = el("div", "modal-callout");
        evBox.append(el("b", null, "发现来源"));
        evidence.forEach((ev) => {
          const line = el("div", "evidence-row");
          append(line,
            el("span", "evidence-label", ev.label || ev.field || ""),
            el("span", "mono evidence-value", fmtAnyValue(ev.value)),
            ev.detail ? el("span", "evidence-detail", ev.detail) : null
          );
          evBox.append(line);
        });
        body.append(evBox);
      }
      const list = el("div", "autofill-list");
      items.forEach((it) => {
        const row = el("div", "autofill-row");
        const st = it.status === "same" ? { text: "一致", cls: "ok" }
          : it.status === "new" ? { text: "可填充", cls: "blue" }
          : it.status === "diff" ? { text: "与本机不同", cls: "warn" }
          : { text: "仅本机", cls: "" };
        const head = el("div", "autofill-row-head");
        append(head, el("b", null, it.label || it.field || ""), pill(st.text, st.cls));
        const vals = el("div", "autofill-vals");
        append(vals,
          el("span", "mono", "本机：" + fmtAnyValue(it.local)),
          el("span", "autofill-arrow", "→"),
          el("span", "mono", "发现：" + fmtAnyValue(it.discovered))
        );
        row.append(head, vals);
        if (it.status === "new" || it.status === "diff") {
          const label = el("label", "confirm-check");
          const cb = el("input");
          cb.type = "checkbox";
          cb.checked = !!draft[it.field];
          cb.disabled = locked;
          cb.addEventListener("change", () => { draft[it.field] = !!cb.checked; });
          label.append(cb, document.createTextNode(it.status === "new" ? "填充此字段" : "采用账号发现值覆盖本机（默认保留本机）"));
          row.append(label);
        }
        list.append(row);
      });
      body.append(list);
      body.append(el("p", "hint", "模型白名单、模型别名与 ph- 密钥仅留本机，不从账号同步；若远端已有同名不同值记录，随后仍需首次确认接管。"));
    }, (actions) => {
      const rediscover = btn("重新发现", "ghost", async () => {
        closeSyncModal();
        await confirmAndSubmit("sync-discover", {});
      }, "probe");
      rediscover.disabled = locked;
      const applyBtn = btn("填充并同步", "primary", async () => {
        const selection = {};
        items.forEach((it) => { selection[it.field] = draft[it.field] ? "discovered" : "local"; });
        closeSyncModal();
        await confirmAndSubmit("sync-autofill", { selection, fresh: false });
      }, "check");
      applyBtn.disabled = locked;
      actions.append(rediscover, btn("取消", "ghost", closeSyncModal), applyBtn);
    });
  }

  function openSyncPlanModal() {
    const s = state.snapshot || {};
    const sync = s.sync || {};
    const plan = sync.plan || null;
    const locked = requests.status().locked;
    if (!plan || !Array.isArray(plan.items) || !plan.items.length) {
      openSyncModal("同步差异与计划", (body) => {
        body.append(el("p", "modal-lead", "当前没有缓存的同步计划。可先生成计划查看远端与本地期望的差异（不写入远端）。"));
        if (sync.headline) body.append(el("p", "hint", sync.headline + (sync.sub ? " · " + sync.sub : "")));
      }, (actions) => {
        const go = btn("预览变更", "primary", async () => {
          closeSyncModal();
          await confirmAndSubmit("sync-preview", {});
        }, "eye");
        go.disabled = locked;
        actions.append(btn("取消", "ghost", closeSyncModal), go);
      });
      return;
    }
    const confirmed = new Set();
    const changes = plan.items.filter((it) => it.action !== "noop");
    const showItems = changes.length ? changes : plan.items;
    openSyncModal("同步差异与确认", (body) => {
      const summary = el("div", "plan-summary");
      summary.append(
        pill("待变更 " + (plan.count || changes.length), changes.length ? "warn" : "ok"),
        pill("冲突 " + (plan.conflictCount || 0), plan.conflictCount ? "warn" : ""),
        pill("等待验证 " + (plan.waitingCount || 0), plan.waitingCount ? "blue" : ""),
        pill("已跳过 " + (plan.blockedCount || 0), "")
      );
      body.append(summary);
      const list = el("div", "plan-list");
      showItems.forEach((it) => {
        const row = el("div", "plan-row" + (it.requiresConfirm ? " confirm" : ""));
        const head = el("div", "plan-row-head");
        append(head,
          el("b", null, (it.name || it.key || "") + " "),
          pill(it.recordType || it.kind || "", ""),
          pill(SYNC_ACTION_LABELS[it.action] || it.action || "", it.action === "noop" ? "ok" : (it.requiresConfirm || it.action === "blocked" ? "warn" : "blue"))
        );
        row.append(head);
        if (it.summary) row.append(el("div", "plan-summary-text", it.summary));
        if (it.action !== "delete") {
          row.append(el("div", "plan-vals mono", "期望：" + fmtSyncDesired(it)));
        }
        if (it.action !== "create" && it.action !== "adopt" && it.action !== "delete") {
          row.append(el("div", "plan-vals mono", "远端：" + fmtSyncActual(it)));
        }
        if (it.requiresConfirm) {
          const label = el("label", "confirm-check");
          const cb = el("input");
          cb.type = "checkbox";
          cb.disabled = locked;
          cb.addEventListener("change", () => {
            if (cb.checked) confirmed.add(it.key);
            else confirmed.delete(it.key);
          });
          label.append(cb, document.createTextNode(it.action === "delete" ? "确认删除这条托管记录" : "确认接管并替换这条已有记录（首次需确认一次）"));
          row.append(label);
        }
        list.append(row);
      });
      body.append(list);
      if (plan.requiresConfirm || (plan.waitingCount || 0) > 0 || (plan.blockedCount || 0) > 0) {
        body.append(el("p", "hint", "未勾选的需确认项与已跳过项不会写入远端；证书未 active 时优选 A 记录会等待验证完成后自动切换。"));
      }
    }, (actions) => {
      const applyBtn = btn("应用 " + (plan.count || 0) + " 项变更", "primary", async () => {
        const confirmations = Array.from(confirmed);
        closeSyncModal();
        await confirmAndSubmit("sync-apply", { planId: plan.id, confirmations });
      }, "check");
      applyBtn.disabled = locked || !(plan.count > 0);
      actions.append(btn("取消", "ghost", closeSyncModal), applyBtn);
    });
  }

  function openWizardModal() {
    const s = state.snapshot || {};
    const sync = s.sync || {};
    const cf = accountFor(s, "cloudflare");
    const dnsState = dnsAccountState(s);
    const af = sync.autofill || {};
    const hasAf = af.hasSuggestion && Array.isArray(af.items) && af.items.length > 0;
    const cfConnected = !!(cf && cf.status === "connected");
    const dnsConnected = !!dnsState.connected && !(dnsState.acc && dnsState.acc.status === "expired");
    const hasDomain = !!(sync.bindings && sync.bindings.primaryHost) || !!(s.config && s.config.permanentDomain) || hasAf;
    const synced = sync.status === "synced";
    const steps = [
      { title: "登录 Cloudflare", done: cfConnected },
      { title: "选择域名与隧道", done: cfConnected && hasDomain },
      { title: "登录 DNS 账号", done: dnsConnected },
      { title: "预览并开启同步", done: synced },
    ];
    let currentIdx = steps.findIndex((st) => !st.done);
    if (currentIdx < 0) currentIdx = 3;
    const locked = requests.status().locked;

    openSyncModal("首次连接向导", (body) => {
      const prog = el("div", "wizard-steps");
      steps.forEach((st, i) => {
        const active = i === currentIdx;
        const item = el("div", "wizard-step" + (st.done ? " done" : "") + (active ? " current" : ""));
        item.append(el("span", "wizard-num", st.done ? "✓" : String(i + 1)));
        item.append(el("span", "wizard-label", st.title));
        prog.append(item);
      });
      body.append(prog);

      body.append(el("p", "modal-lead", "步骤 " + (currentIdx + 1) + " / 4 · " + steps[currentIdx].title + "：" + (
        currentIdx === 0 ? "登录 Cloudflare 账号（API Token），用于只读发现 zone、命名隧道、DNS 记录与 SaaS 状态。"
          : currentIdx === 1 ? "从 Cloudflare 账号读取 zone、隧道与已有 CNAME，自动推荐主域名与隧道绑定；也可手动从 zone 列表选择主域名。"
            : currentIdx === 2 ? "登录 DNS 账号（ClouDNS / DNSPod / 阿里云 DNS / DigitalOcean）并只读读取优选入口与 A 记录；若同属 Cloudflare zone 可复用。"
              : "预览本机配置差异与远端 DNS / SaaS 变更；确认后一键开启自动同步并应用变更，首次未托管同名不同值记录需确认接管后才会写入。"
      )));

      const statusBox = el("div", "modal-callout");
      statusBox.append(
        el("b", null, "账号与发现状态"),
        el("div", "callout-line", "① Cloudflare：" + (cfConnected
          ? "已连接（" + ((cf.zones || []).map((z) => z.name).join(" / ") || "无 zone") + "）"
          : (cf ? "登录已失效，请重新登录" : "未登录"))),
        el("div", "callout-line", "② 主域名与隧道：" + (
          (sync.bindings && sync.bindings.primaryHost)
            ? (sync.bindings.primaryHost + " · 隧道 " + (sync.bindings.tunnelName || sync.bindings.tunnelId || "未绑定"))
            : (s.config && s.config.permanentDomain)
              ? ("本机已填 " + s.config.permanentDomain + " · 待发现隧道")
              : "尚未选择（点击「只读发现并预览」自动推荐）"
        )),
        el("div", "callout-line", "③ " + providerLabel(dnsState.provider) + "：" + (dnsConnected
          ? "已连接（" + (((dnsState.acc && dnsState.acc.zones) || []).map((z) => z.name).join(" / ") || "无 zone") + "）"
          : (dnsState.acc && dnsState.acc.status === "expired" ? "登录已失效，请重新登录" : "未登录"))),
        el("div", "callout-line", "④ 自动填充与同步：" + (
          hasAf ? ("已发现可填充配置（" + (af.items || []).filter((it) => it.status === "new" || it.status === "diff").length + " 项差异）")
            : (synced ? "已同步" : "待发现 / 待同步")
        ))
      );
      body.append(statusBox);

      if (hasAf && Array.isArray(af.evidence) && af.evidence.length) {
        const evBox = el("div", "modal-callout");
        evBox.append(el("b", null, "账号资源摘要（只读发现）"));
        af.evidence.slice(0, 4).forEach((ev) => {
          evBox.append(el("div", "callout-line", "· " + (ev.label || ev.field || "") + "：" + fmtAnyValue(ev.value) + (ev.detail ? " — " + ev.detail : "")));
        });
        body.append(evBox);
      }
      if (currentIdx === 1 && cfConnected) {
        const tunnelLine = (sync.bindings && sync.bindings.tunnelName)
          ? ("已发现命名隧道：" + sync.bindings.tunnelName + (sync.bindings.tunnelId ? "（" + String(sync.bindings.tunnelId).slice(0, 8) + "…）" : ""))
          : "尚未发现命名隧道：可先用 cloudflared 创建 portal-hub 隧道（面板「Named Tunnel CLI 引导」），再点击只读发现自动绑定。";
        body.append(el("div", "modal-callout", tunnelLine));
      }
      if (currentIdx === 3 && hasAf && Array.isArray(af.items) && af.items.length) {
        const diffBox = el("div", "modal-callout");
        diffBox.append(el("b", null, "将应用的配置差异（本机 → 账号发现）"));
        af.items.forEach((it) => {
          if (!it) return;
          const stText = it.status === "same" ? "一致" : it.status === "new" ? "新增" : it.status === "diff" ? "保留本机" : "仅本机";
          diffBox.append(el("div", "callout-line", "· " + (it.label || it.field || "") + " [" + stText + "]：本机 " + fmtAnyValue(it.local) + " → 发现 " + fmtAnyValue(it.discovered)));
        });
        body.append(diffBox);
      }
      body.append(el("p", "hint", "模型白名单、模型别名与 ph- 密钥仅留本机，不从账号同步；不保存任何云端配置备份。"));
    }, (actions) => {
      actions.append(btn("取消", "ghost", closeSyncModal));
      if (!cfConnected) {
        const goCf = btn(cf ? "重新登录 Cloudflare" : "步骤 1：登录 Cloudflare", "primary", () => {
          closeSyncModal();
          openConnectModal("cloudflare");
        }, "globe");
        goCf.disabled = locked;
        actions.append(goCf);
        return;
      }
      if (!dnsConnected) {
        const pickDomain = btn("从 Cloudflare 选择主域名", "", () => {
          openZonePickerModal(null, (domain) => {
            closeSyncModal();
            submitAction("permanent-domain", { domain });
          });
        }, "globe");
        pickDomain.disabled = locked;
        actions.append(pickDomain);
        const prov = dnsState.provider === "cloudflare" ? "clouddns" : dnsState.provider;
        const goDns = btn("步骤 3：登录 " + providerLabel(prov), "primary", () => {
          closeSyncModal();
          openConnectModal(prov);
        }, "cloud");
        goDns.disabled = locked;
        actions.append(goDns);
        if (!hasAf) {
          const disc = btn("只读发现并预览", "", () => {
            closeSyncModal();
            confirmAndSubmit("sync-discover", {});
          }, "wand");
          disc.disabled = locked;
          actions.append(disc);
        }
        return;
      }
      const syncBtn = btn("立即同步", "", () => {
        closeSyncModal();
        confirmAndSubmit("sync-run", {});
      }, "sync");
      syncBtn.disabled = locked;
      if (hasAf) {
        const diffItems = (af.items || []).filter((it) => it && (it.status === "new" || it.status === "diff"));
        const applyAll = btn("开启自动同步并应用 " + diffItems.length + " 项变更", "primary", () => {
          const selection = {};
          (af.items || []).forEach((it) => {
            if (!it || !it.field) return;
            selection[it.field] = it.status === "new" ? "discovered" : "local";
          });
          closeSyncModal();
          confirmAndSubmit("sync-autofill", { selection, fresh: false });
        }, "check");
        applyAll.disabled = locked;
        const preview = btn("预览自动填充", "", () => {
          closeSyncModal();
          openAutofillModal();
        }, "wand");
        preview.disabled = locked;
        actions.append(syncBtn, preview, applyAll);
        return;
      }
      const preview = btn("只读发现并预览", "primary", () => {
        closeSyncModal();
        confirmAndSubmit("sync-discover", {});
      }, "wand");
      preview.disabled = locked;
      actions.append(syncBtn, preview);
    });
  }

  function openNotificationsModal() {
    const s = state.snapshot || {};
    const sync = s.sync || {};
    const ntf = sync.notifications || { unread: 0, total: 0, items: [] };
    const items = Array.isArray(ntf.items) ? ntf.items : [];
    const unread = Number(ntf.unread) || 0;
    const locked = requests.status().locked;
    const levelCls = (lv) => lv === "ok" ? "ok" : lv === "warn" ? "warn" : lv === "error" ? "danger" : (lv === "info" ? "blue" : "");
    openSyncModal("同步通知", (body) => {
      if (!items.length) {
        body.append(el("p", "modal-lead", "暂无同步通知。同步发现漂移、需要确认冲突、登录失效、自动刷新优选 IP 或完成回滚时，会在这里和应用内 / Magpie 宿主 toast 提醒（不含任何凭据）。"));
        return;
      }
      body.append(el("p", "modal-lead", unread > 0 ? "有 " + unread + " 条未读通知；通知只保存在本机，不含凭据与明文密钥。" : "全部通知已读；通知只保存在本机，不含凭据与明文密钥。"));
      const list = el("div", "notif-list");
      items.forEach((it) => {
        const row = el("div", "notif-item" + (it.read ? "" : " unread"));
        const top = el("div", "notif-top");
        const titleWrap = el("div", "notif-title");
        append(titleWrap, pill(it.read ? "已读" : "未读", it.read ? "" : "warn"), el("b", null, it.title || "自动同步"));
        append(top, titleWrap, el("span", "notif-time", it.at ? fmtTime(it.at) : "—"));
        row.append(top);
        if (it.message) row.append(el("div", "notif-msg", it.message));
        const meta = el("div", "notif-meta");
        append(meta, pill(it.type || "sync", levelCls(it.level)));
        if (!it.read && it.id) {
          const mark = btn("标为已读", "sm ghost", async () => {
            closeSyncModal();
            await confirmAndSubmit("sync-notify-read", { notifyId: it.id });
          });
          mark.disabled = locked;
          meta.append(mark);
        }
        row.append(meta);
        list.append(row);
      });
      body.append(list);
    }, (actions) => {
      if (unread > 0) {
        const markAll = btn("全部标为已读", "primary", async () => {
          closeSyncModal();
          await confirmAndSubmit("sync-notify-read", { all: true });
        }, "check");
        markAll.disabled = locked;
        actions.append(markAll);
      }
      actions.append(btn("关闭", "ghost", closeSyncModal));
    });
  }

  function openZonePickerModal(inputEl, onPick) {
    const s = state.snapshot || {};
    const cf = accountFor(s, "cloudflare");
    const zones = (cf && Array.isArray(cf.zones)) ? cf.zones : [];
    if (!cf || cf.status !== "connected" || !zones.length) {
      openSyncModal("从 Cloudflare 选择域名", (body) => {
        body.append(el("p", "modal-lead", "尚未读取到已连接 Cloudflare 账号的 zone 列表。请先登录 Cloudflare 并完成校验。"));
      }, (actions) => {
        actions.append(btn("取消", "ghost", closeSyncModal), btn("登录 Cloudflare", "primary", () => { closeSyncModal(); openConnectModal("cloudflare"); }, "globe"));
      });
      return;
    }
    openSyncModal("从 Cloudflare 选择域名", (body) => {
      body.append(el("p", "modal-lead", "选择 zone 后会填入主域名建议 gw.<zone>，仍可手动修改后再保存；不会自动修改远端 DNS。"));
      const list = el("div", "zone-picker");
      zones.forEach((z) => {
        const name = z && z.name ? String(z.name) : "";
        if (!name) return;
        const b = el("button", "zone-option");
        b.type = "button";
        b.append(el("span", "mono", name), el("span", "muted", "填入 gw." + name + (z.status ? " · " + z.status : "")));
        b.addEventListener("click", () => {
          const picked = "gw." + name;
          if (inputEl) inputEl.value = picked;
          if (typeof onPick === "function") {
            onPick(picked);
            return;
          }
          closeSyncModal();
          toast("已填入主域名建议：" + picked);
        });
        list.append(b);
      });
      body.append(list);
    }, (actions) => actions.append(btn("取消", "ghost", closeSyncModal)));
  }

  // ---------- 请求提交 / 快照轮询 ----------

  async function submitAction(action, payload) {
    try {
      await requests.send(action, payload || {});
      toast("已提交：" + (ACTION_NAMES[action] || action) + "，等待 Magpie 重载插件…");
      schedulePoll(400);
      loadSnapshot();
    } catch (e) {
      toast("提交失败：" + String((e && e.message) || e));
    }
  }

  async function confirmAndSubmit(action, payload, confirmSpec) {
    if (requests.status().locked) {
      toast("请先确认上一次请求的状态");
      return;
    }
    if (confirmSpec) {
      const o = typeof confirmSpec === "function" ? confirmSpec() : confirmSpec;
      if (o) {
        const ok = await confirmDialog(o);
        if (!ok) return;
      }
    }
    await submitAction(action, typeof payload === "function" ? payload() : payload);
  }

  function actionButton(label, cls, action, payload, confirmSpec, iconName, size = "sm") {
    const b = btn(label, (size ? size + " " : "") + (cls || ""), async () => {
      await confirmAndSubmit(action, payload, confirmSpec);
    }, iconName);
    if (requests.status().locked) b.disabled = true;
    return b;
  }

  let snapshotLoading = false;
  let pollTimer = null;
  let resizeTimer = null;

  function schedulePoll(delay) {
    if (pollTimer) clearTimeout(pollTimer);
    const ms = delay != null ? delay : (requests.status().pending ? 1500 : 5000);
    pollTimer = setTimeout(async () => {
      await loadSnapshot();
      schedulePoll();
    }, ms);
  }

  function loadSnapshot() {
    if (snapshotLoading) return Promise.resolve(false);
    snapshotLoading = true;
    return new Promise((resolve) => {
      const script = document.createElement("script");
      script.src = "data.js?t=" + Date.now();
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { script.remove(); } catch (e) {}
        snapshotLoading = false;
        if (ok) {
          const snap = globalThis.PORTAL_HUB;
          if (snap && typeof snap === "object") applySnapshot(snap);
        } else {
          renderNotice();
        }
        resolve(!!ok);
      };
      script.onload = () => {
        const snap = globalThis.PORTAL_HUB;
        finish(!!snap && typeof snap === "object");
      };
      script.onerror = () => finish(false);
      const timer = setTimeout(() => finish(false), 5000);
      document.head.append(script);
    });
  }

  function openTopologyModal(doc) {
    const text = doc && doc.markdown ? String(doc.markdown) : "";
    openSyncModal("同步拓扑与排障文档", (body) => {
      body.append(el("p", "modal-lead", "以下文档由本机只读汇总生成（不含任何凭据 / Token / 密码），可复制保存用于排障或分享给协助者。"));
      if (doc && doc.filename) body.append(el("p", "hint", "文件名：" + doc.filename + (doc.generatedAt ? " · 生成于 " + fmtTime(doc.generatedAt) : "")));
      const pre = el("pre", "topo-doc");
      pre.textContent = text || "（空文档）";
      body.append(pre);
    }, (actions) => {
      const copy = btn("复制文档", "primary", async () => {
        try {
          await navigator.clipboard.writeText(text);
          toast("已复制拓扑 / 排障文档");
        } catch {
          toast("当前环境不支持剪贴板，请手动选择文本复制");
        }
      }, "copy");
      actions.append(btn("关闭", "ghost", closeSyncModal), copy);
    });
  }

  function applySnapshot(snap) {
    state.snapshot = snap;
    const resolved = requests.observeSnapshot(snap);
    if (resolved) handleResolvedReceipt(resolved);
    const candidates = [];
    if (snap.receipt) candidates.push(snap.receipt);
    if (Array.isArray(snap.receipts)) candidates.push(...snap.receipts);
    for (const r of candidates) maybeShowSecret(r);
    refreshSecretModal(snap);
    render();
    renderAiModal();
    if (state.wantTopology && snap.sync && snap.sync.topologyDoc && snap.sync.topologyDoc.markdown) {
      state.wantTopology = false;
      openTopologyModal(snap.sync.topologyDoc);
    }
  }

  async function handleResolvedReceipt(receipt) {
    if (!receipt) return;
    if (receipt.action === "whitelist" && receipt.ok) {
      state.modelsDraft = null;
      state.modelsDraftDirty = false;
    } else if (receipt.action === "whitelist-prune" && receipt.ok) {
      if (state.modelsDraft && Array.isArray(receipt.removed)) {
        for (const id of receipt.removed) state.modelsDraft.allowed.delete(id);
      }
      if (!state.modelsDraftDirty) state.modelsDraft = null;
    }
    if (receipt.action === "ai-review") {
      const ai = (state.snapshot && state.snapshot.aiReview) || {};
      if (state.aiModal && state.aiModal.open && state.aiModal.view === "running") {
        const rid = state.aiModal.requestId || receipt.id || null;
        if (rid) state.aiModal.requestId = rid;
        state.aiModal.submitUncertain = false;
        const last = ai.last;
        const err = ai.error;
        if (receipt.ok) {
          if (last && (!rid || last.requestId === rid)) {
            state.aiModal.view = "report";
            state.aiModal.report = last;
            state.aiModal.error = null;
            state.aiModal.runningInfo = null;
            state.aiModal.waitingResult = false;
            state.aiModal.waitingSnapshot = false;
          } else if (err && rid && err.requestId === rid) {
            state.aiModal.view = "error";
            state.aiModal.error = err.error || "AI 测评失败";
            state.aiModal.runningInfo = null;
            state.aiModal.waitingResult = false;
            state.aiModal.waitingSnapshot = false;
          } else {
            // 回执仅表示后台分析已启动；结果由后续快照的 aiReview.last / error 更新
            state.aiModal.waitingResult = true;
            state.aiModal.waitingSnapshot = true;
            loadSnapshot().then(() => renderAiModal()).catch(() => {});
          }
        } else {
          state.aiModal.view = "error";
          state.aiModal.error = receipt.message || (ai.error && ai.error.error) || "AI 测评失败";
          state.aiModal.runningInfo = null;
          state.aiModal.waitingResult = false;
          state.aiModal.waitingSnapshot = false;
        }
        state.aiModal._sig = null;
        renderAiModal();
      }
    }
    toast(receipt.ok ? (receipt.message || "操作完成") : (receipt.message || "操作失败"));
    maybeShowSecret(receipt);
  }

  // ---------- 状态文案 ----------

  function serviceStateLabel(svc) {
    if (!svc || !svc.supported) return "当前平台不支持";
    if (!svc.installed) return "未安装";
    if (svc.state === "running") return "运行中";
    if (svc.state === "stopped") return "已停止";
    return svc.state || "未知";
  }

  function serviceStatePillClass(svc) {
    if (!svc || !svc.supported || !svc.installed) return "";
    if (svc.state === "running") return "ok";
    if (svc.state === "stopped") return "warn";
    return "warn";
  }

  function statusClass(status) {
    const n = Number(status) || 0;
    if (n >= 500) return "danger";
    if (n >= 400) return "warn";
    if (n >= 300) return "warn";
    return "ok";
  }

  function isTypingInMain() {
    const a = document.activeElement;
    if (!a || !a.closest || !a.closest("main")) return false;
    if (a.tagName !== "INPUT") return false;
    return !["checkbox", "radio", "button", "file"].includes(a.type);
  }

  // ---------- 渲染入口 ----------

  function render() {
    if (isTypingInMain()) {
      state.renderNeeded = true;
      renderPending();
      return;
    }
    state.renderNeeded = false;
    renderPending();
    renderChrome();
    renderNotice();
    renderActiveTab();
  }

  function renderHeroMetrics(s) {
    const box = $("ph-hero-metrics");
    if (!box) return;
    clearNode(box);
    const agg = (s && s.stats && s.stats.aggregate) || {};
    const total = Math.max(0, Number(agg.total) || 0);
    const errors = Math.max(0, Number(agg.errors) || 0);
    const canceled = Math.max(0, Number(agg.canceled) || 0);
    const success = Math.max(0, total - errors - canceled);
    const completed = Math.max(0, total - canceled);
    const errorRate = agg.errorRate != null
      ? Number(agg.errorRate) || 0
      : (completed > 0 ? Math.round((errors / completed) * 1000) / 10 : 0);
    const successRate = completed > 0 ? Math.max(0, Math.round((100 - errorRate) * 10) / 10) : 0;
    const successAvgMs = Number(agg.successAvgMs != null ? agg.successAvgMs : agg.avgMs) || 0;
    const successP50 = Number(agg.successP50 != null ? agg.successP50 : agg.p50) || 0;
    const successP95 = Number(agg.successP95 != null ? agg.successP95 : agg.p95) || 0;
    const successP99 = Number(agg.successP99 != null ? agg.successP99 : agg.p99) || 0;
    const inTokens = Math.max(0, Number(agg.inTokens) || 0);
    const outTokens = Math.max(0, Number(agg.outTokens) || 0);
    const totalTokens = inTokens + outTokens;
    const keys = Array.isArray(s && s.keys) ? s.keys : [];
    const nowMs = Date.now();
    const activeKeys = keys.filter((k) => {
      if (!k || k.enabled === false) return false;
      const t = k.lastUsed ? Date.parse(k.lastUsed) : NaN;
      return Number.isFinite(t) && nowMs - t <= 24 * 60 * 60 * 1000;
    }).length;
    const topModel = Array.isArray(agg.byModel) && agg.byModel.length ? agg.byModel[0] : null;
    const topModelPct = topModel && total > 0 ? Math.round(((Number(topModel.count) || 0) / total) * 1000) / 10 : 0;

    const add = (label, dotVar, valueText, unit, sub, tip) => {
      const tile = el("div", "hero-metric");
      tile.tabIndex = 0;
      const lab = el("div", "hero-metric-label");
      const dot = el("i", "hero-metric-dot");
      dot.style.background = dotVar;
      lab.append(dot, document.createTextNode(label));
      const val = el("div", "hero-metric-value");
      val.append(document.createTextNode(valueText));
      if (unit) val.append(el("small", null, unit));
      const subEl = el("div", "hero-metric-sub", sub || "—");
      if (sub) subEl.title = sub;
      tile.append(lab, val, subEl);
      if (tip) tile.append(el("div", "hero-metric-tip", tip));
      box.append(tile);
    };

    if (!s || !total) {
      add("24h 调用量", "var(--blue)", "—", "", "暂无调用");
      add("成功率", "var(--green)", "—", "", "暂无数据");
      add("平均延迟", "var(--orange)", "—", "", "暂无数据");
      add("Token 消耗", "var(--purple)", "—", "", "暂无数据");
      add("活跃客户端", "var(--red)", "—", "", "暂无数据");
      return;
    }

    const totalParts = fmtCompactParts(total);
    const successPct = completed > 0 ? Math.round((success / completed) * 1000) / 10 : 0;
    const canceledPct = total > 0 ? Math.round((canceled / total) * 1000) / 10 : 0;
    add(
      "24h 调用量",
      "var(--blue)",
      totalParts.value,
      totalParts.unit ? totalParts.unit + "次" : "次",
      "成功 " + fmtCompact(success) + " · 失败 " + fmtCompact(errors),
      "共 " + fmtInt(total) + " 次 · 成功 " + fmtInt(success) + " (" + successPct + "%) · 错误 " + fmtInt(errors) +
        " (" + errorRate + "%) · 取消 " + fmtInt(canceled) + " (" + canceledPct + "%)"
    );

    add(
      "成功率",
      "var(--green)",
      String(successRate),
      "%",
      "取消 " + fmtCompact(canceled) + " · 错误率 " + errorRate + "%",
      "成功率 = 1 − 错误率；错误率按已完成请求（" + fmtInt(completed) + " 条）计算，499 客户端取消单独统计"
    );

    const avgParts = fmtMsParts(successAvgMs);
    add(
      "平均延迟",
      "var(--orange)",
      avgParts.value,
      avgParts.unit,
      "P50 " + fmtMs(successP50) + " · P95 " + fmtMs(successP95),
      "仅统计 24h 成功请求（2xx/3xx，排除错误、499 取消与噪声）· 平均 " + fmtMs(successAvgMs) +
        " · P50 " + fmtMs(successP50) + " · P95 " + fmtMs(successP95) + " · P99 " + fmtMs(successP99)
    );

    const tokParts = fmtCompactParts(totalTokens);
    add(
      "Token 消耗",
      "var(--purple)",
      tokParts.value,
      tokParts.unit,
      "入 " + fmtCompact(inTokens) + " · 出 " + fmtCompact(outTokens),
      "24h 合计 " + fmtInt(totalTokens) + " Token · 输入 " + fmtInt(inTokens) + " · 输出 " + fmtInt(outTokens)
    );

    add(
      "活跃客户端",
      "var(--red)",
      String(activeKeys),
      "/ " + keys.length,
      topModel ? "Top: " + (topModel.model || "—") : "暂无模型调用",
      "24h 内有调用的启用密钥 " + activeKeys + " / " + keys.length +
        (topModel ? " · Top 模型 " + topModel.model + " " + fmtInt(topModel.count) + " 次 (" + topModelPct + "%)" : "")
    );
  }

  function renderChrome() {
    const s = state.snapshot;
    const statePill = $("ph-state-pill");
    const stateText = $("ph-state-text");
    if (!s) {
      statePill.className = "pill";
      const dot = statePill.querySelector(".dot");
      if (dot) dot.className = "dot";
      stateText.textContent = "读取中…";
      $("ph-hero-title").textContent = "正在读取网关状态…";
      $("ph-hero-url").textContent = "—";
      const loadTag = $("ph-hero-url-tag");
      if (loadTag) loadTag.hidden = true;
      renderHeroMetrics(null);
      $("ph-ring-value").textContent = "—";
      $("ph-ring-bar").style.strokeDashoffset = "264";
      $("ph-ring-pill").className = "pill";
      $("ph-ring-pill").textContent = "服务检测中";
      $("ph-ring-sub").textContent = "—";
      return;
    }
    const svc = s.service || {};
    const cfg = s.config || {};
    const tunnel = s.tunnel || {};
    const perms = cfg.permanentDomain || tunnel.permanent;
    const running = !!(svc.installed && svc.state === "running");
    const stopped = !!(svc.installed && svc.state === "stopped");

    let pillCls = "pill";
    let pillText = "未在线";
    let pulse = false;
    if (tunnel.alive) {
      pillCls = "pill ok";
      pillText = "隧道在线";
      pulse = true;
    } else if (perms && stopped) {
      pillCls = "pill warn";
      pillText = "隧道已停止";
    } else if (tunnel.url) {
      pillCls = "pill warn";
      pillText = "未在线";
    }
    statePill.className = pillCls;
    const dot = statePill.querySelector(".dot");
    if (dot) dot.className = "dot" + (pulse ? " pulse" : "");
    stateText.textContent = pillText;

    const title = $("ph-hero-title");
    if (tunnel.alive) title.innerHTML = "网关已上线，<span>服务运行中</span>";
    else if (perms && stopped) title.innerHTML = "隧道服务已停止，<span>等待启动</span>";
    else if (tunnel.url) title.innerHTML = "隧道未在线，<span>正在检查</span>";
    else title.textContent = "等待隧道地址…";
    const callBase = primaryCallBase(s);
    const prefHost = preferredEntryHost(s);
    const heroUrlEl = $("ph-hero-url");
    heroUrlEl.textContent = callBase ? callBase + "/v1" : "—";
    heroUrlEl.title = prefHost
      ? "优选入口 " + prefHost + (tunnel.url ? "（主隧道 " + tunnel.url + " 同样可用）" : "")
      : (tunnel.url || "");
    const heroUrlTag = $("ph-hero-url-tag");
    if (heroUrlTag) {
      heroUrlTag.hidden = !prefHost;
      heroUrlTag.textContent = prefHost ? "优选入口" : "";
    }
    renderHeroMetrics(s);

    const ringWrap = $("ph-ring-wrap");
    const ringValue = $("ph-ring-value");
    const ringBar = $("ph-ring-bar");
    const ringPill = $("ph-ring-pill");
    const ringSub = $("ph-ring-sub");
    ringPill.className = "pill";
    ringPill.textContent = "";
    if (!svc.supported) {
      ringValue.textContent = "—";
      ringBar.style.strokeDashoffset = "264";
      ringWrap.setAttribute("aria-label", "当前平台不支持服务管理");
      ringPill.className = "pill";
      ringPill.textContent = "当前平台不支持";
      ringSub.textContent = "—";
    } else if (running) {
      const conns = Number.isFinite(Number(svc.connections)) ? Math.max(0, Number(svc.connections)) : 0;
      ringValue.textContent = conns + "/4";
      ringBar.style.strokeDashoffset = String(264 * (1 - Math.min(1, conns / 4)));
      ringWrap.setAttribute("aria-label", "边缘连接 " + conns + "/4");
      ringPill.className = "pill ok";
      append(ringPill, el("i", "dot pulse"), " cloudflared 运行中");
      ringSub.textContent = svc.startType === "auto" ? "自动启动" : (svc.startType || "—");
    } else if (stopped) {
      ringValue.textContent = "0/4";
      ringBar.style.strokeDashoffset = "264";
      ringWrap.setAttribute("aria-label", "边缘连接 0/4");
      ringPill.className = "pill warn";
      append(ringPill, el("i", "dot"), " cloudflared 已停止");
      ringSub.textContent = svc.startType === "auto" ? "自动启动" : (svc.startType || "—");
    } else {
      ringValue.textContent = "—";
      ringBar.style.strokeDashoffset = "264";
      ringWrap.setAttribute("aria-label", "边缘连接未知");
      ringPill.className = "pill warn";
      ringPill.textContent = svc.installed ? serviceStateLabel(svc) : "未安装 cloudflared";
      ringSub.textContent = svc.startType === "auto" ? "自动启动" : (svc.startType || "—");
    }

    $("ph-tab-service").textContent = !svc.supported ? "不支持" : !svc.installed ? "未安装" : running ? "运行中" : stopped ? "已停止" : "";
    $("ph-tab-keys").textContent = String((s.keys && s.keys.length) || 0);
    $("ph-tab-models").textContent = String((cfg.allowedModels && cfg.allowedModels.length) || 0);
    $("ph-tab-logs").textContent = String((s.stats && s.stats.recent) || 0);
    const syncBadge = $("ph-tab-sync");
    if (syncBadge) {
      const sync = s.sync || {};
      const st = sync.status || "unlinked";
      const plan = sync.plan || {};
      syncBadge.className = "count";
      let txt = "";
      let cls = "";
      if (st === "synced") { txt = "已同步"; cls = "ok"; }
      else if (st === "drift") { txt = String(plan.count || "漂移"); cls = "warn"; }
      else if (st === "conflict") { txt = "待确认"; cls = "warn"; }
      else if (st === "pending") { txt = String(plan.count || "待同步"); cls = "warn"; }
      else if (st === "auth_expired") { txt = "失效"; cls = "danger"; }
      else if (st === "error") { txt = "异常"; cls = "danger"; }
      else if (st === "waiting") { txt = "等待"; cls = "blue"; }
      else if (st === "propagating") { txt = "生效中"; cls = "blue"; }
      else if (st === "blocked") { txt = "阻塞"; cls = "warn"; }
      else if (st === "paused") { txt = "暂停"; }
      else if (st === "syncing") { txt = "同步中"; cls = "blue"; }
      else if (st === "discovering") { txt = "发现中"; cls = "blue"; }
      syncBadge.textContent = txt;
      if (cls) syncBadge.classList.add(cls);
    }
    const notifDot = $("ph-notif-dot");
    const notifBtn = $("ph-notif-btn");
    if (notifDot) {
      const unread = Number(s.sync && s.sync.notifications && s.sync.notifications.unread) || 0;
      if (unread > 0) {
        notifDot.hidden = false;
        notifDot.textContent = unread > 99 ? "99+" : String(unread);
      } else {
        notifDot.hidden = true;
        notifDot.textContent = "0";
      }
      if (notifBtn) {
        notifBtn.title = unread > 0 ? "同步通知（" + unread + " 条未读）" : "同步通知";
        notifBtn.setAttribute("aria-label", notifBtn.title);
      }
    }
  }

  function renderNotice() {
    const n = $("ph-notice");
    const s = state.snapshot;
    if (!s) {
      n.hidden = true;
      n.textContent = "";
      return;
    }
    const age = Date.now() - Number(s.generated || 0);
    if (age > 60_000) {
      n.hidden = false;
      n.className = "banner warn";
      n.textContent = "后台快照已 " + Math.round(age / 1000) + " 秒未更新，请确认 Magpie 中的 Portal Hub 插件仍在运行。";
      return;
    }
    const alerts = [];
    const netStats = s.net && s.net.stats;
    if (netStats && netStats.samples >= 3 && netStats.success < 50) {
      alerts.push("隧道探测成功率偏低（" + netStats.success + "%）");
    }
    const bad = (s.requests || []).filter((r) => r && (r.status === 429 || r.status === 502)).length;
    if (bad >= 5) alerts.push("最近出现 " + bad + " 次 429/502 错误");
    const stale = (s.models && s.models.stale) || [];
    if (stale.length) alerts.push("白名单有 " + stale.length + " 个失效模型");
    const expiredKeys = (s.keys || []).filter((k) => k && k.expiresAt && Date.parse(k.expiresAt) <= Date.now());
    if (expiredKeys.length) alerts.push(expiredKeys.length + " 个密钥已过期");
    const cfUp = s.cfUpdate || {};
    if (cfUp.hasUpdate) alerts.push("cloudflared 有新版本 " + cfUp.current + " → " + cfUp.latest);
    const proxy = s.proxy || {};
    if (proxy.retrying) alerts.push("本地反代端口 " + (proxy.port || "") + " 重试中（第 " + (proxy.attempt || 0) + " 次）");
    const prefAlerts = (s.preferredIps && Array.isArray(s.preferredIps.alerts)) ? s.preferredIps.alerts : [];
    if (prefAlerts.length) alerts.push("优选 IP 告警：" + prefAlerts[0].message);
    const ingWarnings = (s.ingress && s.ingress.security && Array.isArray(s.ingress.security.warnings)) ? s.ingress.security.warnings : [];
    const ingDanger = ingWarnings.filter((w) => w.level === "danger");
    if (ingDanger.length) alerts.push(ingDanger[0].message);
    const autoWarnings = (s.autostart && Array.isArray(s.autostart.warnings)) ? s.autostart.warnings.filter((w) => w.level === "warn") : [];
    if (autoWarnings.length) alerts.push(autoWarnings[0].message);
    const sync = s.sync || {};
    if (sync.status === "auth_expired") alerts.push("账号登录已失效，自动同步已暂停");
    else if (sync.status === "drift") alerts.push("自动同步：" + (sync.headline || "发现云端漂移"));
    else if (sync.status === "conflict") alerts.push("自动同步：" + (sync.headline || "有待确认接管项"));
    else if (sync.status === "waiting") alerts.push("自动同步：" + (sync.headline || "等待 Cloudflare 证书验证"));
    else if (sync.status === "error") alerts.push("自动同步失败：" + (sync.lastError || sync.headline || "请查看同步页"));
    if (alerts.length) {
      n.hidden = false;
      n.className = "banner warn";
      n.textContent = alerts.join("；");
    } else {
      n.hidden = true;
      n.textContent = "";
    }
  }

  function renderPending() {
    const box = $("ph-pending");
    const st = requests.status();
    const txt = $("ph-pending-text");
    const dismiss = $("ph-pending-dismiss");
    if (!st.pending) {
      box.hidden = true;
      dismiss.hidden = true;
      return;
    }
    box.hidden = false;
    box.className = "banner" + (st.pending.expired ? " warn" : "");
    const name = ACTION_NAMES[st.pending.action] || st.pending.action;
    if (st.sending) txt.textContent = "正在提交：" + name + " …";
    else if (st.pending.expired) txt.textContent = "已提交「" + name + "」，等待超过 10 分钟仍无回执，状态待确认；请检查当前状态后再操作。";
    else txt.textContent = "已提交「" + name + "」，等待 Magpie 重载插件并完成…";
    dismiss.hidden = !st.pending.expired;
  }

  function setTab(tab) {
    if (!TAB_NAMES.includes(tab)) tab = "board";
    state.tab = tab;
    try { history.replaceState(null, "", location.href.split("#")[0] + "#tab=" + tab); } catch (e) {}
    render();
  }

  function syncTabs() {
    for (const b of document.querySelectorAll(".tab")) {
      const active = b.dataset.tab === state.tab;
      b.classList.toggle("on", active);
      b.setAttribute("aria-selected", active ? "true" : "false");
      b.tabIndex = active ? 0 : -1;
    }
  }

  function renderActiveTab() {
    syncTabs();
    for (const panel of document.querySelectorAll(".panel")) {
      panel.hidden = panel.dataset.panel !== state.tab;
    }
    const panel = document.querySelector('.panel[data-panel="' + state.tab + '"]');
    if (!panel) return;
    clearNode(panel);
    const s = state.snapshot;
    if (!s) {
      append(panel, el("div", "card empty", "正在读取后台快照…"));
      return;
    }
    if (state.tab !== "board" && state.tab !== "logs") disposeRiver();
    try {
      if (state.tab === "board") renderBoard(panel, s);
      else if (state.tab === "sync") renderSync(panel, s);
      else if (state.tab === "service") renderService(panel, s);
      else if (state.tab === "keys") renderKeys(panel, s);
      else if (state.tab === "models") renderModels(panel, s);
      else if (state.tab === "logs") renderLogs(panel, s);
      else if (state.tab === "lan") renderLan(panel, s);
      else if (state.tab === "settings") renderSettings(panel, s);
    } catch (e) {
      append(panel, el("div", "card empty", "页面渲染失败：" + String((e && e.message) || e)));
    }
  }

  // ---------- 看板 ----------

  function quickTile(iconName, tone, title, sub, onClick) {
    const b = el("button", "quick");
    b.type = "button";
    const qi = el("span", "quick-icon " + tone);
    qi.append(icon(iconName));
    const body = el("span");
    append(body, el("span", "quick-title", title), el("span", "quick-sub", sub));
    b.append(qi, body);
    b.addEventListener("click", onClick);
    return b;
  }

  function summarizeSeries(list) {
    const samples = Array.isArray(list) ? list : [];
    const okList = samples.filter((x) => x && x.ok);
    const lat = okList.map((x) => Number(x.ms) || 0);
    const current = samples.length ? Math.round(Number(samples[samples.length - 1].ms) || 0) : null;
    const avg = lat.length ? Math.round(lat.reduce((a, b) => a + b, 0) / lat.length) : null;
    const peak = lat.length ? Math.max(...lat) : null;
    let jitter = 0;
    if (lat.length > 1) {
      let sum = 0;
      for (let i = 1; i < lat.length; i++) sum += Math.abs(lat[i] - lat[i - 1]);
      jitter = Math.round(sum / (lat.length - 1));
    }
    const success = samples.length ? Math.round((okList.length / samples.length) * 1000) / 10 : 100;
    return { current, avg, peak, jitter, success, total: samples.length, ok: okList.length };
  }

  function smoothPath(points) {
    if (!points.length) return "";
    let d = "M " + points[0].x.toFixed(1) + " " + points[0].y.toFixed(1);
    for (let i = 0; i < points.length - 1; i++) {
      const p0 = points[i - 1] || points[i];
      const p1 = points[i];
      const p2 = points[i + 1];
      const p3 = points[i + 2] || p2;
      const c1x = p1.x + (p2.x - p0.x) / 6;
      const c1y = p1.y + (p2.y - p0.y) / 6;
      const c2x = p2.x - (p3.x - p1.x) / 6;
      const c2y = p2.y - (p3.y - p1.y) / 6;
      d += " C " + c1x.toFixed(1) + " " + c1y.toFixed(1) + ", " + c2x.toFixed(1) + " " + c2y.toFixed(1) + ", " + p2.x.toFixed(1) + " " + p2.y.toFixed(1);
    }
    return d;
  }

  function rangeLabel(sec) {
    return sec === 300 ? "5 分钟窗口" : sec === 900 ? "15 分钟窗口" : "60 秒窗口";
  }

  function makeNetChartSvg(ariaLabel) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("id", "ph-net-chart");
    svg.setAttribute("class", "net-chart");
    svg.setAttribute("viewBox", "0 0 900 214");
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", ariaLabel);
    svg.innerHTML = '<defs><linearGradient id="netFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" class="stop-a"/><stop offset="100%" class="stop-b"/></linearGradient></defs>' +
      '<g id="ph-net-grid"></g>' +
      '<path id="ph-net-area" class="net-area" fill="url(#netFill)"></path>' +
      '<path id="ph-net-avg" class="net-avg"></path>' +
      '<path id="ph-net-line" class="net-line"></path>' +
      '<g id="ph-net-fails"></g>' +
      '<line id="ph-net-cursor" class="net-cursor" x1="0" x2="0" y1="0" y2="0" style="opacity:0"></line>' +
      '<circle id="ph-net-dot-halo" class="net-dot-halo" cx="0" cy="0" r="9"></circle>' +
      '<circle id="ph-net-dot" class="net-dot" cx="0" cy="0" r="4.5"></circle>';
    return svg;
  }

  function buildAiReviewHint(s) {
    const ai = (s && s.aiReview) || {};
    const st = requests.status();
    const running = ai.running || (st.pending && st.pending.action === "ai-review" ? { at: st.pending.at } : null);
    if (running) {
      const b = el("button", "net-eval-hint");
      b.type = "button";
      b.title = "查看 AI 测评进度";
      b.append(el("span", "t", "AI 测评分析中…"));
      b.addEventListener("click", () => openLastAiReview());
      return b;
    }
    const last = ai.last;
    if (!last) return null;
    const b = el("button", "net-eval-hint");
    b.type = "button";
    b.title = "查看上次 AI 测评报告";
    b.append(el("span", "t", "上次 AI 测评 · " + agoText(last.at) + " · 评级 " + (last.rating || "—")));
    b.addEventListener("click", () => openLastAiReview());
    return b;
  }

  function buildNetCard(s) {
    const mode = state.netMode === "tunnel" ? "tunnel" : "requests";
    const isTunnel = mode === "tunnel";
    const nowMs = Number(s.generated) || Date.now();
    const rangeMs = state.netRange * 1000;
    const net = s.net || {};
    const rl = s.requestLatency || {};
    const allTunnel = Array.isArray(net.samples) ? net.samples : [];
    const tunnelList = allTunnel.filter((x) => x && Number(x.t) >= Date.now() - rangeMs);
    const allReq = Array.isArray(rl.samples) ? rl.samples : [];
    const reqList = allReq
      .filter((x) => x && Number(x.t) >= nowMs - rangeMs && Number(x.t) <= nowMs + 1000)
      .slice()
      .sort((a, b) => Number(a.t) - Number(b.t));
    const intervalSec = Math.max(1, Math.round(Number(net.intervalMs || 5000) / 1000));
    const paused = !!net.paused || !!(s.config && s.config.serviceDesired === "stopped");
    const src = net.source || (s.tunnel && s.tunnel.url) || "";
    let srcHost = "";
    try { srcHost = src ? new URL(src).host : ""; } catch { srcHost = ""; }

    const card = el("section", "card net-card");
    const head = el("div", "card-head");
    const headLeft = el("div");
    const title = el("h2", "card-title");
    append(title, icon(isTunnel ? "wifi" : "activity"), isTunnel ? " 隧道链路探测" : " 真实请求耗时");
    const subText = isTunnel
      ? "每 " + intervalSec + " 秒健康探测 · " + rangeLabel(state.netRange) + (srcHost ? " · " + srcHost : "")
      : "基于最近请求日志 · " + rangeLabel(state.netRange) + " · 排除扫描噪声";
    append(headLeft, title, el("p", "card-sub", subText));
    const headRight = el("div", "net-head-right");

    const modeSeg = el("div", "seg-mini net-mode-seg");
    modeSeg.setAttribute("role", "group");
    modeSeg.setAttribute("aria-label", "延迟视图切换");
    for (const [key, label] of [["requests", "真实请求耗时"], ["tunnel", "隧道链路探测"]]) {
      const b = el("button", "seg-chip" + (mode === key ? " on" : ""), label);
      b.type = "button";
      b.setAttribute("aria-pressed", mode === key ? "true" : "false");
      b.addEventListener("click", () => { state.netMode = key; render(); });
      modeSeg.append(b);
    }

    let livePill;
    if (isTunnel) {
      livePill = paused ? pill("已暂停", "") : (tunnelList.length ? pill("实时", "ok", "pulse") : pill("等待采样", ""));
    } else {
      livePill = reqList.length ? pill("实时", "ok", "pulse") : pill("空闲", "");
    }

    const seg = el("div", "seg-mini");
    seg.setAttribute("role", "group");
    seg.setAttribute("aria-label", "图表时间范围");
    for (const r of [60, 300, 900]) {
      const b = el("button", "seg-chip" + (state.netRange === r ? " on" : ""), r === 60 ? "60s" : r === 300 ? "5m" : "15m");
      b.type = "button";
      b.addEventListener("click", () => { state.netRange = r; render(); });
      seg.append(b);
    }
    headRight.append(modeSeg, livePill, seg);
    const aiBtn = btn("AI 测评", "primary sm net-ai-btn", () => openAiReviewFromCard(), "spark");
    aiBtn.title = "AI 测评（最近 15 分钟窗口，自动使用网关默认模型）";
    const reqSt = requests.status();
    if (reqSt.locked && !(reqSt.pending && reqSt.pending.action === "ai-review")) aiBtn.disabled = true;
    headRight.prepend(aiBtn);
    head.append(headLeft, headRight);
    card.append(head);

    const axisLabels = state.netRange === 300
      ? ["5 分钟前", "2.5 分钟前", "现在"]
      : state.netRange === 900
        ? ["15 分钟前", "7.5 分钟前", "现在"]
        : ["60 秒前", "30 秒前", "现在"];
    const appendChartShell = (ariaLabel) => {
      const wrap = el("div", "net-chart-wrap");
      const svg = makeNetChartSvg(ariaLabel);
      wrap.append(svg);
      const axis = el("div", "net-axis-x");
      axis.append(el("span", null, axisLabels[0]), el("span", null, axisLabels[1]), el("span", null, axisLabels[2]));
      const tip = el("div", "net-tooltip");
      tip.hidden = true;
      wrap.append(axis, tip);
      return wrap;
    };

    if (isTunnel) {
      if (!tunnelList.length) {
        card.append(el("div", "net-empty", paused ? "隧道服务已停止，等待重新启动后继续采样。" : (allTunnel.length ? "当前时间范围内暂无采样数据。" : "暂无链路探测数据，等待隧道探测…")));
        return card;
      }
      const stats = summarizeSeries(tunnelList);
      const last = tunnelList[tunnelList.length - 1];
      const prev = tunnelList.length > 1 ? tunnelList[tunnelList.length - 2] : null;
      const delta = prev ? Math.round((Number(last.ms) || 0) - (Number(prev.ms) || 0)) : null;

      const summary = el("div", "net-summary");
      const nowBox = el("div", "net-now");
      nowBox.append(el("span", "net-now-label", "当前延迟"));
      const nowVal = el("b");
      append(nowVal, (stats.current != null ? stats.current.toLocaleString() : "—"), el("small", null, "ms"));
      const deltaEl = el("span", "pill " + (last.ok ? (delta != null && delta > 120 ? "warn" : "ok") : "danger"));
      deltaEl.textContent = !last.ok ? "探测失败" : delta == null ? "—" : (delta >= 0 ? "+" : "") + delta + " ms";
      nowBox.append(nowVal, deltaEl);

      const metrics = el("div", "net-metrics");
      const addMetric = (label, val) => {
        const d = el("div");
        append(d, el("span", null, label), el("b", null, val));
        metrics.append(d);
      };
      addMetric("平均", stats.avg != null ? stats.avg.toLocaleString() + " ms" : "—");
      addMetric("峰值", stats.peak != null ? stats.peak.toLocaleString() + " ms" : "—");
      addMetric("抖动", stats.jitter + " ms");
      addMetric("成功率", stats.success + "%");

      const legend = el("div", "net-legend");
      legend.append(
        el("span", "lg"), el("span", "net-updated", "最近采样 " + agoText(last.t))
      );
      legend.firstChild.append(el("i"), "延迟 ms");
      const lg2 = el("span", "lg blue");
      lg2.append(el("i"), "移动平均");
      legend.insertBefore(lg2, legend.children[1]);

      summary.append(nowBox, metrics, legend);
      card.append(summary);
      const wrap = appendChartShell("隧道链路探测延迟实时波动图");
      if (paused) wrap.style.opacity = ".55";
      card.append(wrap);
      card._netData = { mode: "tunnel", list: tunnelList, stats, paused, intervalMs: Number(net.intervalMs || 5000) };
      return card;
    }

    // 真实请求耗时视图：空闲 / 无请求时如实显示无请求，不回退到健康探测数据
    if (!reqList.length) {
      const hint = allReq.length
        ? "可切到更长窗口或「隧道链路探测」查看。"
        : "可切换到「隧道链路探测」查看链路连通性。";
      card.append(el("div", "net-empty", "当前 " + rangeLabel(state.netRange) + "内无请求（空闲）。" + hint));
      const emptyAiHint = buildAiReviewHint(s);
      if (emptyAiHint) {
        const row = el("div", "net-eval-empty-hint");
        row.append(emptyAiHint);
        card.append(row);
      }
      return card;
    }
    const reqStats = (rl.windows && rl.windows[String(state.netRange)]) || null;
    const stats = reqStats || {
      total: reqList.length,
      ok: reqList.filter((x) => x.ok).length,
      completed: 0,
      errors: 0,
      canceled: 0,
      successRate: null,
      avgMs: null,
      p50: null,
      p95: null,
      ttftAvgMs: null,
      ttftCount: 0,
      lastAt: reqList[reqList.length - 1].t,
    };
    const lastReq = reqList[reqList.length - 1];
    const chartList = reqList.filter((x) => x.forwarded !== false && Number(x.status) !== 499);

    const summary = el("div", "net-summary");
    const nowBox = el("div", "net-now");
    nowBox.append(el("span", "net-now-label", "平均端到端延迟"));
    const avgParts = fmtMsParts(stats.avgMs);
    const nowVal = el("b");
    append(nowVal, avgParts.value, el("small", null, avgParts.unit));
    const p50Pill = el("span", "pill " + (stats.p50 != null ? "blue" : ""), stats.p50 != null ? "P50 " + fmtMs(stats.p50) : "P50 —");
    p50Pill.title = "仅统计成功且已转发的请求（2xx/3xx，排除 499 取消与本地拦截）";
    nowBox.append(nowVal, p50Pill);

    const metrics = el("div", "net-metrics");
    const addMetric = (label, val, tipText) => {
      const d = el("div");
      if (tipText) d.title = tipText;
      append(d, el("span", null, label), el("b", null, val));
      metrics.append(d);
    };
    addMetric("P95", stats.p95 != null ? fmtMs(stats.p95) : "—", "成功且已转发请求的 P95 端到端延迟");
    addMetric("TTFT", stats.ttftAvgMs != null ? fmtMs(stats.ttftAvgMs) : "—", stats.ttftCount ? "成功请求首字延迟均值（已匹配网关路由台账 " + stats.ttftCount + " 条）" : "当前窗口内尚无已匹配网关路由台账的 TTFT 样本");
    addMetric("成功率", stats.successRate != null ? stats.successRate + "%" : "—", "成功（2xx/3xx）/ 已完成（排除 499 取消与扫描噪声）");
    addMetric("请求", String(stats.total != null ? stats.total : reqList.length), "窗口内非噪声请求总数（含本地拒绝；不含扫描噪声）");

    const legend = el("div", "net-legend");
    const lg1 = el("span", "lg");
    lg1.append(el("i"), "端到端延迟");
    const lg2 = el("span", "lg blue");
    lg2.append(el("i"), "TTFT");
    legend.append(lg1, lg2, el("span", "net-updated", "最近请求 " + agoText(lastReq.t)));

    summary.append(nowBox, metrics, legend);
    const aiHint = buildAiReviewHint(s);
    if (aiHint) summary.append(aiHint);
    card.append(summary);

    if (!chartList.length) {
      card.append(el("div", "net-empty", "当前时间范围内无已转发的请求耗时样本（仅有被拦截或取消的请求）。"));
      return card;
    }
    const wrap = appendChartShell("真实请求端到端延迟与 TTFT 走势图");
    card.append(wrap);
    card._netData = { mode: "requests", list: chartList, stats, nowMs, rangeMs };
    return card;
  }

  function drawNetChart(card) {
    const data = card && card._netData;
    if (!data) return;
    const mode = data.mode === "requests" ? "requests" : "tunnel";
    const list = data.list;
    const svg = card.querySelector("#ph-net-chart");
    if (!svg || !Array.isArray(list) || !list.length) return;
    const rect = svg.getBoundingClientRect();
    const W = Math.max(320, Math.round(rect.width || 900));
    const H = Math.max(160, Math.round(rect.height || 214));
    svg.setAttribute("viewBox", "0 0 " + W + " " + H);
    const L = 46, R = 12, T = 14, B = 18;
    const plotW = Math.max(1, W - L - R);
    const plotH = Math.max(1, H - T - B);

    let maxVal = 0;
    for (const x of list) {
      maxVal = Math.max(maxVal, Number(x.ms) || 0);
      if (mode === "requests" && x.ttftMs != null) maxVal = Math.max(maxVal, Number(x.ttftMs) || 0);
    }
    let tickStep, yMax, axisText;
    if (mode === "requests") {
      const targetMax = Math.max(1000, maxVal * 1.12);
      const steps = [100, 200, 250, 500, 1000, 2000, 2500, 5000, 10000, 15000, 30000, 60000, 120000, 300000, 600000, 1800000];
      const ideal = targetMax / 4;
      tickStep = steps.find((v) => v >= ideal) || Math.ceil(ideal / 600000) * 600000;
      yMax = Math.max(tickStep, Math.ceil(targetMax / tickStep) * tickStep);
      axisText = (v) => v >= 1000 ? (v / 1000).toFixed(v % 1000 === 0 ? 0 : 1) + "s" : v + "ms";
    } else {
      tickStep = maxVal > 2400 ? 1000 : maxVal > 1000 ? 500 : 250;
      yMax = Math.max(tickStep, Math.ceil((Math.max(maxVal, 200) * 1.14) / tickStep) * tickStep);
      axisText = (v) => String(v);
    }
    const yOf = (v) => T + (1 - Math.min(Math.max(0, Number(v) || 0), yMax) / yMax) * plotH;
    const polyPath = (pts) => pts.length > 1
      ? pts.map((p, i) => (i ? "L " : "M ") + p.x.toFixed(1) + " " + p.y.toFixed(1)).join(" ")
      : "";

    let coords;
    if (mode === "requests") {
      const t0 = Number(data.nowMs) - Number(data.rangeMs);
      const span = Math.max(1, Number(data.rangeMs));
      coords = list.map((sample) => {
        const t = Number(sample.t);
        const ratio = Math.max(0, Math.min(1, (t - t0) / span));
        return {
          x: L + ratio * plotW,
          y: yOf(sample.ms),
          ms: Math.round(Number(sample.ms) || 0),
          t,
          ok: sample.ok !== false,
          status: Number(sample.status) || 0,
          ttftMs: sample.ttftMs != null && Number(sample.ttftMs) > 0 ? Math.round(Number(sample.ttftMs)) : null,
        };
      });
    } else {
      coords = list.map((sample, i) => ({
        x: L + (list.length === 1 ? plotW / 2 : (i / (list.length - 1)) * plotW),
        y: yOf(sample.ms),
        ms: Math.round(Number(sample.ms) || 0),
        t: sample.t,
        ok: sample.ok !== false,
      }));
    }

    let grid = "";
    for (let v = 0; v <= yMax + 1e-6; v += tickStep) {
      const y = yOf(v);
      grid += '<line class="net-grid-line" x1="' + L + '" y1="' + y.toFixed(1) + '" x2="' + (W - R) + '" y2="' + y.toFixed(1) + '"/>';
      grid += '<text class="net-grid-label" x="' + (L - 8) + '" y="' + (y + 3.5).toFixed(1) + '" text-anchor="end">' + axisText(v) + '</text>';
    }
    const gridEl = svg.querySelector("#ph-net-grid");
    if (gridEl) gridEl.innerHTML = grid;

    const lineD = mode === "requests" ? polyPath(coords) : smoothPath(coords);
    const lineEl = svg.querySelector("#ph-net-line");
    if (lineEl) lineEl.setAttribute("d", lineD);
    const areaEl = svg.querySelector("#ph-net-area");
    if (areaEl) {
      areaEl.setAttribute("d", lineD
        ? lineD + " L " + coords[coords.length - 1].x.toFixed(1) + " " + (H - B) + " L " + coords[0].x.toFixed(1) + " " + (H - B) + " Z"
        : "");
    }

    let avgCoords;
    if (mode === "requests") {
      avgCoords = coords
        .filter((p) => p.ttftMs != null)
        .map((p) => ({ x: p.x, y: yOf(p.ttftMs), ms: p.ttftMs, t: p.t }));
    } else {
      avgCoords = coords.map((p, i) => {
        const from = Math.max(0, i - 7);
        const slice = list.slice(from, i + 1).filter((x) => x && x.ok !== false);
        const src = slice.length ? slice : [list[i]];
        const ms = Math.round(src.reduce((a, x) => a + (Number(x.ms) || 0), 0) / src.length);
        return { x: p.x, y: yOf(ms), ms };
      });
    }
    const avgEl = svg.querySelector("#ph-net-avg");
    if (avgEl) avgEl.setAttribute("d", mode === "requests" ? polyPath(avgCoords) : smoothPath(avgCoords));

    const failsEl = svg.querySelector("#ph-net-fails");
    if (failsEl) {
      failsEl.innerHTML = coords.map((p) => p.ok ? "" :
        '<circle class="net-fail-dot" cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="3.4"></circle>'
      ).join("");
    }

    const dot = svg.querySelector("#ph-net-dot");
    const halo = svg.querySelector("#ph-net-dot-halo");
    const cursor = svg.querySelector("#ph-net-cursor");
    const tip = card.querySelector(".net-tooltip");
    const wrap = card.querySelector(".net-chart-wrap");

    function setDot(p) {
      if (halo) { halo.setAttribute("cx", p.x.toFixed(1)); halo.setAttribute("cy", p.y.toFixed(1)); }
      if (dot) { dot.setAttribute("cx", p.x.toFixed(1)); dot.setAttribute("cy", p.y.toFixed(1)); }
    }

    function showTip(p, avgMs) {
      if (!cursor || !tip || !wrap) return;
      cursor.setAttribute("x1", p.x.toFixed(1)); cursor.setAttribute("x2", p.x.toFixed(1));
      cursor.setAttribute("y1", T); cursor.setAttribute("y2", H - B);
      cursor.style.opacity = "1";
      const ageSec = Math.max(0, Math.round((Date.now() - Number(p.t)) / 1000));
      const ageText = ageSec > 0 ? ageSec + " 秒前" : "刚刚";
      if (mode === "requests") {
        const bits = ["<b>" + fmtMs(p.ms) + "</b> 端到端"];
        if (p.ttftMs != null) bits.push("TTFT " + fmtMs(p.ttftMs));
        bits.push("状态 " + (p.status || "—") + (p.ok ? "" : " 失败"));
        bits.push(ageText);
        tip.innerHTML = bits.join(" · ");
      } else {
        tip.innerHTML = "<b>" + p.ms.toLocaleString() + " ms</b> 延迟 · 均线 " + Math.round(avgMs).toLocaleString() + " ms" +
          (p.ok ? "" : " · 探测失败") + " · " + ageText;
      }
      tip.hidden = false;
      const sr = svg.getBoundingClientRect();
      const wr = wrap.getBoundingClientRect();
      const px = sr.left - wr.left + (p.x / W) * sr.width;
      const py = sr.top - wr.top + (p.y / H) * sr.height;
      tip.style.left = Math.max(80, Math.min(wr.width - 80, px)) + "px";
      tip.style.top = Math.max(30, py) + "px";
    }

    function resetDot() {
      setDot(coords[coords.length - 1]);
      if (cursor) cursor.style.opacity = "0";
      if (tip) tip.hidden = true;
    }
    resetDot();

    svg.addEventListener("mousemove", (e) => {
      const sr = svg.getBoundingClientRect();
      const x = ((e.clientX - sr.left) / Math.max(1, sr.width)) * W;
      if (mode === "requests") {
        let best = coords[0];
        let bestDist = Infinity;
        for (const p of coords) {
          const d = Math.abs(p.x - x);
          if (d < bestDist) { best = p; bestDist = d; }
        }
        setDot(best);
        showTip(best);
        return;
      }
      const ratio = Math.max(0, Math.min(1, (x - L) / Math.max(1, W - L - R)));
      const idx = list.length === 1 ? 0 : Math.round(ratio * (list.length - 1));
      setDot(coords[idx]);
      showTip(coords[idx], avgCoords[idx].ms);
    });
    svg.addEventListener("mouseleave", resetDot);
  }

  // ---------- AI 延迟测评弹窗 ----------

  function fmtMsShort(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n < 0) return "—";
    if (n >= 1000) return (n / 1000).toFixed(1) + "s";
    return Math.round(n) + "ms";
  }

  function formatAiReportText(report) {
    const r = report || {};
    const lines = [];
    lines.push("AI 延迟测评报告（" + rangeLabel(Number(r.windowSec) || 900) + "）");
    lines.push("评级：" + (r.rating || "—"));
    lines.push("结论：" + (r.verdict || "—"));
    if (r.split) {
      lines.push("延迟构成：TTFT " + fmtMs(r.split.ttftMs) + "（" + r.split.ttftPct + "%） · 生成 " + fmtMs(r.split.genMs) + "（" + r.split.genPct + "%）");
    }
    const factors = Array.isArray(r.factors) ? r.factors : [];
    if (factors.length) {
      lines.push("关键因子：");
      for (const f of factors) {
        const val = f.valueText != null ? f.valueText : (f.valueMs != null ? fmtMs(f.valueMs) : "—");
        let delta = "";
        if (f.deltaPct != null && Number.isFinite(Number(f.deltaPct))) {
          const d = Number(f.deltaPct);
          delta = "（" + (d > 0 ? "↑" : d < 0 ? "↓" : "→") + Math.abs(d) + "%）";
        }
        lines.push("- " + (f.label || "") + "：" + val + delta + (f.sub ? " · " + f.sub : ""));
      }
    }
    const slow = Array.isArray(r.slowRequests) ? r.slowRequests : [];
    if (slow.length) {
      lines.push("慢请求归因：");
      slow.forEach((s, i) => {
        const tag = s.tag && typeof s.tag === "object" ? s.tag.text : (s.tag || "");
        lines.push((i + 1) + ". " + (s.time || "—") + " | " + (s.route || "—") + " | " + (s.provider || s.targetModel || "—") + " | " + fmtMsShort(s.ms) + " | TTFT " + (s.ttftMs != null ? fmtMsShort(s.ttftMs) : "—") + " | " + (s.outTokens ? fmtInt(s.outTokens) + " tok" : "—") + " | " + (tag || "—"));
      });
    }
    const sugs = Array.isArray(r.suggestions) ? r.suggestions : [];
    if (sugs.length) {
      lines.push("优化建议：");
      sugs.forEach((s, i) => lines.push((i + 1) + ". " + s));
    }
    const p = r.privacy || {};
    lines.push("模型：" + (r.model || p.model || "网关默认模型") + "（自动使用网关默认路由，脱敏统计）");
    if (p.promptTokens || p.completionTokens) {
      lines.push("用量：输入 " + fmtInt(p.promptTokens || 0) + " / 输出 " + fmtInt(p.completionTokens || 0) + " tokens");
    }
    if (r.at) lines.push("时间：" + fmtTime(r.at));
    return lines.join("\n");
  }

  function openAiReviewFromCard() {
    const st = requests.status();
    if (st.pending && st.pending.action === "ai-review") {
      const ai = (state.snapshot && state.snapshot.aiReview) || {};
      state.aiModal = {
        open: true,
        view: "running",
        windowSec: 900,
        requestId: st.pending.id || null,
        startedAt: st.pending.at || Date.now(),
        runningInfo: ai.running || null,
        submitUncertain: !ai.running,
      };
      renderAiModal();
      return;
    }
    if (st.locked) { toast("请先确认上一次请求的状态"); return; }
    // 设计稿口径：AI 测评固定分析最近 15 分钟窗口（与卡片图表的 60s / 5m / 15m 显示窗口独立）
    submitAiReview(900);
  }

  function openLastAiReview() {
    const s = state.snapshot || {};
    const ai = s.aiReview || {};
    const st = requests.status();
    if (ai.running || (st.pending && st.pending.action === "ai-review")) {
      const r = ai.running || {};
      state.aiModal = {
        open: true,
        view: "running",
        windowSec: Number(r.windowSec) || 900,
        requestId: r.requestId || (st.pending && st.pending.id) || null,
        startedAt: Number(r.startedAt || r.at) || (st.pending && st.pending.at) || Date.now(),
        runningInfo: ai.running || null,
        submitUncertain: !ai.running && !!(st.pending && st.pending.action === "ai-review"),
      };
    } else if (ai.last) {
      state.aiModal = {
        open: true,
        view: "report",
        windowSec: Number(ai.last.windowSec) || 900,
        report: ai.last,
      };
    } else if (ai.error) {
      state.aiModal = {
        open: true,
        view: "error",
        windowSec: Number(ai.error.windowSec) || 900,
        error: ai.error.error || "AI 测评失败",
      };
    } else {
      return;
    }
    renderAiModal();
  }

  async function submitAiReview(windowSec) {
    const st = requests.status();
    if (st.locked) {
      if (st.pending && st.pending.action === "ai-review") {
        state.aiModal = {
          open: true,
          view: "running",
          windowSec: Number(windowSec) || 900,
          requestId: st.pending.id || null,
          startedAt: st.pending.at || Date.now(),
          submitUncertain: true,
        };
        renderAiModal();
        return;
      }
      toast("请先确认上一次请求的状态");
      return;
    }
    const sec = [60, 300, 900].includes(Number(windowSec)) ? Number(windowSec) : 900;
    state.aiModal = {
      open: true,
      view: "running",
      windowSec: sec,
      startedAt: Date.now(),
      requestId: null,
      runningInfo: null,
      submitUncertain: false,
      waitingResult: false,
      _sig: null,
    };
    renderAiModal();
    try {
      const req = await requests.send("ai-review", { windowSec: sec }, { timeoutMs: 30000 });
      if (state.aiModal && state.aiModal.open) {
        state.aiModal.requestId = req && req.id ? req.id : null;
        state.aiModal.submitUncertain = false;
        state.aiModal._sig = null;
        renderAiModal();
      }
    } catch (e) {
      const m = state.aiModal;
      // 写入超时/迟到错误：若回执已到达或已有结果，忽略，不覆盖正在展示的报告/进度
      if (m && m.open && (m.view !== "running" || m.waitingResult || m.requestId)) return;
      const pend = requests.status().pending;
      if (pend && pend.action === "ai-review") {
        // 写入可能已生效但 Magpie 重载较慢：保留 pending，继续等待快照回执/分析结果，不直接判失败
        if (m && m.open) {
          m.requestId = m.requestId || pend.id || null;
          m.submitUncertain = true;
          m.submitError = String((e && e.message) || e);
          m._sig = null;
          renderAiModal();
        }
        loadSnapshot();
        return;
      }
      state.aiModal = {
        open: true,
        view: "error",
        windowSec: sec,
        error: "提交失败：" + String((e && e.message) || e),
        startedAt: Date.now(),
        _sig: null,
      };
      renderAiModal();
    }
  }

  function closeAiModal() {
    const modal = $("ph-ai-modal");
    if (modal) modal.hidden = true;
    if (state.aiModal) {
      state.aiModal.open = false;
      state.aiModal._sig = null;
    }
  }

  function syncAiModal(snap) {
    const m = state.aiModal;
    if (!m || !m.open || m.view !== "running") return;
    const ai = (snap && snap.aiReview) || {};
    const st = requests.status();
    const running = ai.running;
    if (running && (!m.requestId || running.requestId === m.requestId)) {
      m.runningInfo = running;
      m.submitUncertain = false;
      if (running.windowSec) m.windowSec = Number(running.windowSec);
      if (!m.requestId && running.requestId) m.requestId = running.requestId;
    }
    const rid = m.requestId
      || (running && running.requestId)
      || (st.pending && st.pending.action === "ai-review" ? st.pending.id : null);
    const startedAt = Number(m.startedAt) || 0;
    const last = ai.last;
    const err = ai.error;
    if (last && rid && last.requestId === rid) {
      m.view = "report";
      m.report = last;
      m.error = null;
      m.runningInfo = null;
      m.submitUncertain = false;
      m.waitingResult = false;
      m.waitingSnapshot = false;
      m._sig = null;
      return;
    }
    if (err && rid && err.requestId === rid) {
      m.view = "error";
      m.error = err.error || "AI 测评失败";
      m.runningInfo = null;
      m.submitUncertain = false;
      m.waitingResult = false;
      m.waitingSnapshot = false;
      m._sig = null;
      return;
    }
    if (!rid && last && !running && Number(last.at) >= startedAt - 1500) {
      m.view = "report";
      m.report = last;
      m.error = null;
      m.runningInfo = null;
      m.submitUncertain = false;
      m.waitingResult = false;
      m._sig = null;
      return;
    }
    if (!rid && err && !running && Number(err.at) >= startedAt - 1500) {
      m.view = "error";
      m.error = err.error || "AI 测评失败";
      m.runningInfo = null;
      m.submitUncertain = false;
      m.waitingResult = false;
      m._sig = null;
      return;
    }
    const elapsed = Date.now() - startedAt;
    if (m.submitUncertain && !running && elapsed > 45000) {
      m.view = "error";
      m.error = "写入状态长时间未确认，请检查状态或解除锁定后重试";
      m._sig = null;
      return;
    }
    if (m.waitingResult && !running && elapsed > 90000) {
      m.view = "error";
      m.error = "分析超时未返回结果，请重试";
      m._sig = null;
      return;
    }
    if (!st.pending && !st.locked && !running && !m.waitingResult && !m.submitUncertain && elapsed > 8000) {
      m.view = "error";
      m.error = "分析请求已结束，但未收到结果，请重试";
      m._sig = null;
    }
  }

  function renderAiRunning(body, m, ai) {
    const info = m.runningInfo || ai.running || null;
    const stage = info && info.stage ? info.stage : "collect";
    const progress = (info && info.progress) || {};
    const order = { collect: 0, analyze: 1, report: 2 };
    const cur = order[stage] != null ? order[stage] : 0;
    const steps = el("div", "ai-steps");
    const defs = [
      { n: "STEP 1", t: "收集请求统计" },
      { n: "STEP 2", t: "调用本地模型分析" },
      { n: "STEP 3", t: "生成测评报告" },
    ];
    defs.forEach((d, i) => {
      const box = el("div", "ai-step" + (i < cur ? " done" : (i === cur ? " doing" : "")));
      box.append(el("div", "n", d.n), el("div", "t", d.t));
      steps.append(box);
    });
    body.append(steps);
    const prog = el("div", "ai-progress");
    prog.append(el("i"));
    body.append(prog);

    const log = el("div", "ai-log");
    if (progress.total != null) {
      const line = el("div");
      append(line, el("span", "ok", "✓"), " 已汇总 " + progress.total + " 条请求（" + rangeLabel(Number(m.windowSec) || 900) + "，成功 " + (progress.ok || 0) + " / 失败 " + (progress.errors || 0) + "）");
      log.append(line);
    } else {
      log.append(el("div", null, "… 正在汇总最近请求统计，等待 Magpie 处理…"));
    }
    if (progress.routed != null) {
      const line = el("div");
      append(line, el("span", "ok", "✓"), " 已匹配 " + progress.routed + " 条路由台账（TTFT 样本 " + (progress.ttftCount || 0) + " 条）");
      log.append(line);
    }
    if (progress.total != null) {
      const line = el("div");
      append(line, el("span", "ok", "✓"), " 脱敏完成：不含密钥 / IP / UA / 请求内容");
      log.append(line);
    }
    const lastLine = el("div");
    if (progress.model) {
      append(lastLine, "… 自动使用网关默认模型（入口 ", el("span", "mono", progress.model), "，auto 路由，无需选择）生成测评报告");
    } else {
      append(lastLine, "… 自动使用网关默认模型（", el("span", "mono", "auto"), " 路由，无需选择）分析延迟构成与慢请求归因");
    }
    log.append(lastLine);
    if (m.submitUncertain) {
      log.append(el("div", null, "… 写入结果待确认，正在等待 Magpie 回执（不会重复提交）…"));
    } else if (m.waitingResult && progress.total == null) {
      log.append(el("div", null, "… 分析已启动，等待结果…"));
    }
    body.append(log);

    const privacy = el("div", "ai-privacy");
    privacy.append(icon("lock"), el("span", null, "分析仅上报脱敏统计摘要（模型名、耗时分位数、状态码分布、路由组 / 供应商、token 区间），不含密钥、IP、UA 与任何请求内容；结果由本机 Magpie 网关模型生成，不经过公网隧道。"));
    body.append(privacy);
  }

  function renderAiReport(body, m, report) {
    const verdictCls = (report.rating === "一般" || report.rating === "需关注") ? "ai-verdict warn" : "ai-verdict";
    const verdict = el("div", verdictCls);
    verdict.append(el("div", "badge", report.rating || "—"), el("p", null, report.verdict || "—"));
    body.append(verdict);

    // 延迟构成
    const splitSec = el("div", "ai-sec");
    splitSec.append(el("h4", null, "延迟构成"));
    const split = report.split;
    if (split && split.ttftPct != null) {
      const bar = el("div", "ai-split-bar");
      const a = el("div", "a", split.ttftPct >= 24 ? ("TTFT " + fmtMs(split.ttftMs) + " · " + split.ttftPct + "%") : (split.ttftPct + "%"));
      a.style.width = Math.max(0, Math.min(100, Number(split.ttftPct) || 0)) + "%";
      a.title = "首字等待 " + fmtMs(split.ttftMs) + "（" + split.ttftPct + "%）";
      const b = el("div", "b", split.genPct >= 24 ? ("生成 " + fmtMs(split.genMs) + " · " + split.genPct + "%") : (split.genPct + "%"));
      b.title = "流式生成阶段 " + fmtMs(split.genMs) + "（" + split.genPct + "%）";
      bar.append(a, b);
      const leg = el("div", "ai-split-legend");
      const l1 = el("span");
      l1.append(el("i", "a"), "首字等待（上游 prefill + 排队）");
      const l2 = el("span");
      l2.append(el("i", "b"), "流式生成阶段");
      leg.append(l1, l2);
      splitSec.append(bar, leg);
    } else {
      splitSec.append(el("p", "ai-muted", "当前窗口暂无已匹配网关路由台账的 TTFT 样本，无法拆分首字等待与生成阶段。"));
    }
    body.append(splitSec);

    // 关键因子
    const factorSec = el("div", "ai-sec");
    factorSec.append(el("h4", null, "关键因子（对比上一窗口）"));
    const fgrid = el("div", "ai-factor-grid");
    for (const f of (Array.isArray(report.factors) ? report.factors : [])) {
      const card = el("div", "ai-factor");
      card.append(el("div", "k", f.label || ""));
      const v = el("div", "v");
      const mainVal = f.valueText != null ? String(f.valueText) : (f.valueMs != null ? fmtMs(f.valueMs) : "—");
      v.append(document.createTextNode(mainVal));
      if (f.deltaPct != null && Number.isFinite(Number(f.deltaPct))) {
        const d = Number(f.deltaPct);
        const arrow = d > 0 ? "↑" : d < 0 ? "↓" : "→";
        v.append(el("span", d > 0 ? "up" : (d < 0 ? "down" : ""), " " + arrow + Math.abs(d) + "%"));
      }
      card.append(v, el("div", "s", f.sub || ""));
      fgrid.append(card);
    }
    factorSec.append(fgrid);
    body.append(factorSec);

    // 慢请求归因
    const slowSec = el("div", "ai-sec");
    const slow = Array.isArray(report.slowRequests) ? report.slowRequests : [];
    slowSec.append(el("h4", null, slow.length ? "慢请求归因（Top " + slow.length + "）" : "慢请求归因"));
    if (!slow.length) {
      slowSec.append(el("p", "ai-muted", "窗口内暂无慢请求样本。"));
    } else {
      const wrap = el("div", "ai-table-wrap");
      const table = el("table", "ai-slow-table");
      const thead = el("thead");
      const hr = el("tr");
      for (const h of ["时间", "路由", "实际供应商", "耗时", "TTFT", "输出", "标记"]) hr.append(el("th", null, h));
      thead.append(hr);
      const tbody = el("tbody");
      for (const s of slow) {
        const tr = el("tr");
        tr.append(el("td", null, s.time || "—"));
        tr.append(el("td", "mono", s.route || "—"));
        const provTd = el("td");
        provTd.append(document.createTextNode(s.provider || s.targetModel || "—"));
        if (s.free) provTd.append(" ", el("span", "tag free", "免费"));
        tr.append(provTd);
        tr.append(el("td", null, fmtMsShort(s.ms)));
        tr.append(el("td", null, s.ttftMs != null ? fmtMsShort(s.ttftMs) : "—"));
        tr.append(el("td", null, s.outTokens > 0 ? fmtInt(s.outTokens) + " tok" : "—"));
        const tag = s.tag && typeof s.tag === "object" ? s.tag : { text: s.tag || "—", tone: "" };
        const tagTd = el("td");
        tagTd.append(el("span", "tag" + (tag.tone ? " " + tag.tone : ""), tag.text || "—"));
        tr.append(tagTd);
        tbody.append(tr);
      }
      table.append(thead, tbody);
      wrap.append(table);
      slowSec.append(wrap);
    }
    body.append(slowSec);

    // 优化建议
    const sugSec = el("div", "ai-sec");
    sugSec.append(el("h4", null, "优化建议"));
    const sugList = el("div", "ai-suggestions");
    const sugs = Array.isArray(report.suggestions) ? report.suggestions : [];
    sugs.forEach((text, i) => {
      const row = el("div", "ai-sug");
      row.append(el("div", "idx", String(i + 1)), el("div", null, String(text || "")));
      sugList.append(row);
    });
    sugSec.append(sugList);
    body.append(sugSec);

    // 隐私与模型说明
    const privacy = el("div", "ai-privacy");
    const p = report.privacy || {};
    const modelText = report.model || p.model || "网关默认模型";
    const usageBits = [];
    if (p.promptTokens) usageBits.push("输入 " + fmtInt(p.promptTokens) + " tokens（脱敏统计）");
    if (p.completionTokens) usageBits.push("输出 " + fmtInt(p.completionTokens) + " tokens");
    const degradedText = report.degraded ? " · 模型输出格式异常，已使用本地统计兜底" : "";
    privacy.append(icon("lock"), el("span", null,
      "本次分析自动使用网关默认模型（入口 " + modelText + "，由 Magpie 自动选择实际模型，无需手动指定）" +
      (usageBits.length ? " · " + usageBits.join(" · ") : "") +
      " · 报告已缓存，不自动上传" + degradedText + "。"));
    body.append(privacy);

    // 底部操作
    const foot = el("div", "ai-modal-foot");
    const copyBtn = btn("复制报告", "", async () => {
      await copyText(formatAiReportText(report), "已复制 AI 测评报告");
    }, "copy");
    const reBtn = btn("重新测评", "primary", () => {
      if (requests.status().locked) { toast("请先确认上一次请求的状态"); return; }
      submitAiReview(Number(report.windowSec) || 900);
    }, "restart");
    reBtn.disabled = requests.status().locked;
    const meta = el("span", "meta", "上次测评 " + agoText(report.at) + " · 结果缓存于本机");
    foot.append(copyBtn, reBtn, meta);
    body.append(foot);
  }

  function renderAiError(body, m) {
    const err = el("div", "ai-err");
    const msg = String(m.error || "本地网关暂不可用或网关默认路由无可用模型").replace(/[。.]+$/, "");
    const box = el("div");
    box.append(el("b", null, "AI 测评失败："), msg + "。请确认 Magpie 正在运行后再试；失败不影响请求统计与页面其它功能。");
    err.append(icon("alert"), box);
    body.append(err);
    const foot = el("div", "ai-modal-foot");
    const st = requests.status();
    const closeBtn = btn("关闭", "ghost", () => closeAiModal());
    foot.append(closeBtn);
    if (st.locked) {
      const checkBtn = btn("检查状态", "", async () => {
        await loadSnapshot();
        toast("已重新读取快照");
      }, "probe");
      const unlockBtn = btn("解除锁定", "", () => {
        requests.clearPending();
        state.aiModal._sig = null;
        render();
        renderAiModal();
        toast("已解除本地请求锁定");
      }, "shield");
      foot.append(checkBtn, unlockBtn);
    }
    const retryBtn = btn("重试", "primary", () => {
      if (requests.status().locked) { toast("请先确认上一次请求的状态"); return; }
      submitAiReview(Number(m.windowSec) || 900);
    }, "restart");
    retryBtn.disabled = st.locked;
    foot.append(retryBtn, el("span", "meta", "连续失败自动退避，不阻塞快照与代理转发"));
    body.append(foot);
  }

  function renderAiModal() {
    const modal = $("ph-ai-modal");
    const body = $("ph-ai-body");
    if (!modal || !body) return;
    const m = state.aiModal;
    if (!m || !m.open) { modal.hidden = true; return; }
    const s = state.snapshot || {};
    const ai = s.aiReview || {};
    syncAiModal(s);
    if (!m.open) { modal.hidden = true; return; }
    const view = m.view || "running";
    if (view === "report" && !m.report && ai.last) m.report = ai.last;
    const st = requests.status();
    const report = view === "report" ? (m.report || ai.last || null) : null;
    const sig = JSON.stringify({
      view,
      windowSec: m.windowSec,
      requestId: m.requestId,
      reportAt: report ? report.at : null,
      reportRequestId: report ? report.requestId : null,
      error: m.error || null,
      running: m.runningInfo || null,
      submitUncertain: !!m.submitUncertain,
      waitingResult: !!m.waitingResult,
      locked: st.locked,
      pendingAction: st.pending ? st.pending.action : null,
    });
    if (m._sig === sig && !modal.hidden) return;
    m._sig = sig;
    modal.hidden = false;
    const titleEl = $("ph-ai-title");
    if (titleEl) titleEl.textContent = view === "error" ? "AI 延迟测评 · 失败" : "AI 延迟测评";
    clearNode(body);
    if (view === "running") {
      renderAiRunning(body, m, ai);
    } else if (view === "error") {
      renderAiError(body, m);
    } else if (report) {
      renderAiReport(body, m, report);
    } else {
      renderAiError(body, { error: "暂无缓存的测评报告，请重新测评", windowSec: m.windowSec });
    }
  }

  function reqKey(r) {
    if (!r) return "";
    return globalThis.PHSignalRiver && typeof globalThis.PHSignalRiver.reqKey === "function"
      ? globalThis.PHSignalRiver.reqKey(r)
      : [r.t, r.model, r.keyName, r.path, r.status].join("|");
  }

  function disposeRiver() {
    if (state.river && state.river.widget) {
      try { state.river.widget.destroy(); } catch (e) {}
    }
    state.river = null;
  }

  const RIVER_FILTERS = [
    { key: "all", label: "全部" },
    { key: "group", label: "路由组" },
    { key: "direct", label: "直连" },
    { key: "retry", label: "重试/切换" },
    { key: "err", label: "异常/被拒" },
  ];

  function filterRiverRequests(rows, filter) {
    const list = Array.isArray(rows) ? rows : [];
    if (filter === "group") return list.filter((r) => r && r.route && r.route.provider && r.route.kind === "group");
    if (filter === "direct") return list.filter((r) => r && r.route && r.route.provider && r.route.kind !== "group");
    if (filter === "retry") return list.filter((r) => r && r.route && (Number(r.route.retries) || 0) > 0);
    if (filter === "err") return list.filter((r) => r && Number(r.status || 0) >= 400);
    return list;
  }

  function riverFilterOf(variant) {
    return (state.riverFilter && state.riverFilter[variant]) || "all";
  }

  function riverRequests(s, variant) {
    return filterRiverRequests((s && s.requests) || [], riverFilterOf(variant));
  }

  function riverRouteStats(s) {
    const list = (s && s.requests) || [];
    let group = 0, direct = 0, retries = 0, enriched = 0, pending = 0;
    for (const r of list) {
      if (!r) continue;
      const rt = r.route;
      if (rt && rt.provider) {
        enriched++;
        if (rt.kind === "group") group++; else direct++;
        retries += Math.max(0, Number(rt.retries) || 0);
      } else if (r.forwarded !== false && rt && (rt.enrichStatus === "unmatched" || rt.enrichStatus === "unavailable" || rt.enrichStatus === "pending")) {
        pending++;
      }
    }
    return { total: list.length, group, direct, retries, enriched, pending };
  }

  function routeBadgeSpecs(r) {
    const badges = [];
    if (!r) return badges;
    const rt = r.route;
    const denied = globalThis.PHSignalRiver && typeof globalThis.PHSignalRiver.isDeniedReq === "function"
      ? globalThis.PHSignalRiver.isDeniedReq(r)
      : (r.forwarded === false || ((Number(r.status) === 401 || Number(r.status) === 403 || Number(r.status) === 413) && !(rt && rt.provider)));
    if (denied) {
      badges.push({ text: "准入被拒 " + (r.status || 0), cls: "danger" });
      return badges;
    }
    if (!rt || !rt.provider) {
      badges.push({ text: "路由未解析", cls: "" });
      return badges;
    }
    badges.push({ text: rt.kind === "group" ? "路由组" : "直连", cls: rt.kind === "group" ? "purple" : "blue" });
    if (rt.group && rt.group.routing === "free") badges.push({ text: "免费", cls: "ok" });
    const retries = Math.max(0, Number(rt.retries) || 0);
    if (retries > 0) badges.push({ text: "尝试 " + (retries + 1) + " 次", cls: "warn" });
    else if (rt.affinity && rt.affinity.kept) badges.push({ text: "粘性", cls: "" });
    if (rt.swapped) badges.push({ text: "模型替换", cls: "warn" });
    return badges;
  }

  function buildRiverFilterPills(variant) {
    const cur = riverFilterOf(variant);
    const wrap = el("div", "river-filter-pills");
    const keys = variant === "board" ? ["all", "group", "direct", "retry"] : ["all", "group", "direct", "retry", "err"];
    for (const k of keys) {
      const item = RIVER_FILTERS.find((f) => f.key === k);
      if (!item) continue;
      const b = el("button", "river-filter-btn" + (cur === k ? " on" : ""), item.label);
      b.type = "button";
      b.addEventListener("click", () => {
        if (!state.riverFilter) state.riverFilter = { board: "all", logs: "all" };
        state.riverFilter[variant] = k;
        render();
      });
      wrap.append(b);
    }
    return wrap;
  }

  function buildRouteChain(r, cls) {
    const wrap = el("div", cls || "row-route-chain");
    const rt = r && r.route;
    const denied = globalThis.PHSignalRiver && typeof globalThis.PHSignalRiver.isDeniedReq === "function"
      ? globalThis.PHSignalRiver.isDeniedReq(r)
      : (r && r.forwarded === false);
    wrap.append(el("span", "route-asked mono", (r && r.model) || "—"));
    if (rt && rt.provider) {
      wrap.append(el("span", "route-arrow", "→"));
      wrap.append(el("b", "route-target mono", rt.targetModel || rt.provider));
      if (rt.served && rt.targetModel && !String(rt.targetModel).endsWith(rt.served)) {
        wrap.append(el("span", "route-served mono", "· " + rt.served));
      }
    } else if (denied) {
      wrap.append(el("span", "route-arrow danger", "✕ 未进网关"));
    } else {
      wrap.append(el("span", "route-unresolved", "（上游待补全）"));
    }
    if (r && r.requestedModel && r.requestedModel !== r.model) {
      wrap.append(el("span", "route-alias", "别名 " + r.requestedModel));
    }
    return wrap;
  }

  function appendRouteBadges(parent, r) {
    for (const spec of routeBadgeSpecs(r)) {
      parent.append(pill(spec.text, spec.cls));
    }
  }

  function buildRiverModel(s, variant) {
    if (!globalThis.PHSignalRiver || typeof globalThis.PHSignalRiver.buildRiverModel !== "function") return null;
    return globalThis.PHSignalRiver.buildRiverModel({
      requests: riverRequests(s, variant),
      stats: (s && s.stats) || {},
      concurrency: (s && s.concurrency) || {},
    }, variant);
  }

  function ensureRiverWidget(variant) {
    if (!globalThis.PHSignalRiver) {
      return { root: el("div", "empty", "流线组件未加载"), update: () => {} };
    }
    if (state.river && state.river.key === variant) return state.river.widget;
    disposeRiver();
    const widget = globalThis.PHSignalRiver.create({
      variant,
      onSelectRequest: (req) => highlightRequestRow(req),
    });
    state.river = { key: variant, widget };
    return widget;
  }

  function highlightRequestRow(req) {
    const tab = state.tab;
    if (tab !== "board" && tab !== "logs") return;
    if (state.riverDetailsOpen[tab] === false) {
      state.riverDetailsOpen[tab] = true;
      render();
    }
    const panel = document.querySelector('.panel[data-panel="' + tab + '"]');
    if (!panel) return;
    const key = reqKey(req);
    const modelName = req ? (req.model || "") : "";
    let target = null;
    const rows = panel.querySelectorAll("[data-req-key]");
    for (const row of rows) {
      if (row.dataset.reqKey === key) { target = row; break; }
    }
    if (!target && modelName) {
      for (const row of rows) {
        if (row.dataset.reqModel === modelName) { target = row; break; }
      }
    }
    if (target) {
      if (typeof target.scrollIntoView === "function") {
        try { target.scrollIntoView({ block: "nearest", behavior: "smooth" }); } catch (e) {}
      }
      panel.querySelectorAll(".river-row-active").forEach((node) => node.classList.remove("river-row-active"));
      target.classList.add("river-row-active");
      if (state.riverHighlightTimer) clearTimeout(state.riverHighlightTimer);
      state.riverHighlightTimer = setTimeout(() => {
        if (target && target.classList) target.classList.remove("river-row-active");
        state.riverHighlightTimer = null;
      }, 1800);
    } else if (req) {
      toast("最近请求：" + (req.model || "未指定模型") + " · " + (req.status || 0) + " · " + fmtMs(req.ms));
    }
  }

  function buildLogRowsScroll(rows) {
    const scroll = el("div", "log-scroll");
    if (!rows.length) {
      scroll.append(el("div", "empty", "暂无请求记录"));
      return scroll;
    }
    for (const r of rows) {
      const item = el("div", "log-card");
      item.dataset.reqKey = reqKey(r);
      item.dataset.reqModel = r.model || "";
      const top = el("div", "log-top");
      append(top,
        pill(String(r.status || 0), statusClass(r.status)),
        el("b", null, r.keyName || "未命名密钥")
      );
      appendRouteBadges(top, r);
      top.append(el("span", "log-time", fmtMs(r.ms) + " · " + fmtTime(r.t)));
      const chain = buildRouteChain(r, "log-route-chain");
      const rt = r.route;
      const metaBits = [];
      metaBits.push(rt && rt.ep ? rt.ep : (r.path || "—"));
      if (rt && rt.ttftMs) metaBits.push("TTFT " + fmtMs(rt.ttftMs));
      if (r.in || r.out) metaBits.push("tokens " + (r.in || 0) + "→" + (r.out || 0));
      metaBits.push(r.ip || "—");
      if (r.aborted) metaBits.push("aborted=" + r.aborted);
      if (r.ua) metaBits.push(r.ua);
      const meta = el("div", "log-meta", metaBits.join(" · "));
      item.append(top, chain, meta);
      scroll.append(item);
    }
    return scroll;
  }

  function buildRiverDetailsBlock(variant, s, limit) {
    const allRows = riverRequests(s, variant);
    const rows = allRows.slice(0, limit || (variant === "logs" ? 100 : 5));
    const open = state.riverDetailsOpen[variant] !== false;
    const wrap = el("div", "river-details-wrap");
    const bar = el("div", "river-details-bar");
    const filterLabel = riverFilterOf(variant) !== "all" ? "（已筛选）" : "";
    const titleText = variant === "logs"
      ? "请求路由明细（" + rows.length + " 条）" + filterLabel
      : "最近请求明细（前 " + rows.length + " 条）" + filterLabel;
    const toggleBtn = btn(open ? "收起明细" : "展开明细", "sm ghost river-details-toggle" + (open ? " open" : ""), () => {
      state.riverDetailsOpen[variant] = !state.riverDetailsOpen[variant];
      render();
    }, "chevron");
    toggleBtn.setAttribute("aria-expanded", open ? "true" : "false");
    bar.append(el("span", "river-details-label", titleText), toggleBtn);
    wrap.append(bar);
    if (open) {
      const body = el("div", "river-details");
      if (variant === "logs") body.append(buildLogRowsScroll(rows));
      else body.append(requestRows(s, limit, rows));
      wrap.append(body);
    }
    return wrap;
  }

  function requestRows(s, limit, rowsOverride) {
    const src = Array.isArray(rowsOverride) ? rowsOverride : (s.requests || []);
    const rows = src.slice(0, limit || 5);
    const list = el("div", "list");
    if (!rows.length) {
      list.append(el("div", "empty", "暂无请求记录"));
      return list;
    }
    rows.forEach((r, idx) => {
      const row = el("div", "list-row");
      row.dataset.reqKey = reqKey(r);
      row.dataset.reqModel = r.model || "";
      const iconCls = ["grad-orange", "grad-blue", "grad-purple"][idx % 3];
      row.append(el("div", "row-icon " + iconCls, (r.keyName || "?").slice(0, 1)));
      const main = el("div", "row-main");
      const title = el("div", "row-title");
      append(title, r.keyName || "未命名密钥 ", pill(String(r.status || 0), statusClass(r.status)));
      appendRouteBadges(title, r);
      const chain = buildRouteChain(r, "row-route-chain");
      const rt = r.route;
      const bits = [];
      bits.push(rt && rt.ep ? rt.ep : (r.path || "—"));
      if (rt && rt.ttftMs) bits.push("TTFT " + fmtMs(rt.ttftMs));
      if (r.in || r.out) bits.push("tokens " + (r.in || 0) + "→" + (r.out || 0));
      bits.push(r.ip || "—");
      append(main, title, chain, el("div", "row-sub", bits.join(" · ")));
      const side = el("div", "row-side");
      append(side, el("span", "num", fmtMs(r.ms)), el("span", "time", agoText(r.t)));
      row.append(main, side);
      list.append(row);
    });
    return list;
  }

  function primarySyncSpec(s) {
    const sync = (s && s.sync) || {};
    const st = sync.status || "unlinked";
    if (st === "syncing" || st === "discovering") {
      return { label: st === "syncing" ? "同步中…" : "发现中…", icon: "sync", disabled: true, action: null };
    }
    if (st === "unlinked") {
      const cf = accountFor(s, "cloudflare");
      const provider = (!cf || cf.status !== "connected") ? "cloudflare" : "clouddns";
      return { label: "开始连接并自动填充", icon: "globe", action: () => openConnectModal(provider) };
    }
    if (st === "auth_expired") {
      const provider = authExpiredProvider(s);
      return { label: "重新登录", icon: "globe", action: () => openConnectModal(provider) };
    }
    if (st === "conflict") {
      return { label: "查看差异 / 确认接管", icon: "eye", action: () => openSyncPlanModal() };
    }
    if (st === "drift" || st === "error") {
      return { label: "立即修复", icon: "wrench", action: () => confirmAndSubmit("sync-run", {}) };
    }
    if (st === "waiting") {
      return { label: "立即检查证书", icon: "probe", action: () => confirmAndSubmit("sync-run", {}) };
    }
    if (st === "propagating") {
      return { label: "立即检查解析", icon: "probe", action: () => confirmAndSubmit("sync-run", {}) };
    }
    if (st === "blocked") {
      return { label: "查看阻塞 / 设置", icon: "settings", action: () => openSyncPlanModal() };
    }
    return { label: "立即同步", icon: "sync", action: () => confirmAndSubmit("sync-run", {}) };
  }

  function primarySyncButton(s, cls) {
    const spec = primarySyncSpec(s);
    const b = btn(spec.label, (cls ? cls + " " : "") + "sm", spec.action, spec.icon);
    b.disabled = requests.status().locked || !!spec.disabled;
    return b;
  }

  function buildBoardSyncCard(s) {
    const sync = s.sync || {};
    const meta = syncMeta(sync.status || "unlinked");
    const card = el("section", "card board-sync-card");
    const head = el("div", "card-head");
    const left = el("div");
    const title = el("h2", "card-title");
    append(title, icon("sync"), " 账号与自动同步");
    append(left, title, el("p", "card-sub", sync.headline || meta.label));
    const right = el("div", "row");
    right.append(pill(meta.label, meta.cls, sync.status === "synced" ? "pulse" : false));
    head.append(left, right);
    card.append(head);
    card.append(el("p", "hint", sync.sub || "登录 Cloudflare 与 DNS 账号后自动填充并同步远端 DNS；账号信息只保存在本机、不上传云端。"));

    const metrics = el("div", "board-sync-metrics");
    const cf = accountFor(s, "cloudflare");
    const dnsState = dnsAccountState(s);
    const connCount = (cf && cf.status === "connected" ? 1 : 0) + (dnsState.connected ? 1 : 0);
    const resources = Array.isArray(sync.resources) ? sync.resources : [];
    const syncedCount = resources.filter((r) => r && r.status === "synced").length;
    const addMetric = (label, val, sub) => {
      const box = el("div", "board-sync-metric");
      append(box, el("span", null, label), el("b", null, val), sub ? el("small", null, sub) : null);
      metrics.append(box);
    };
    addMetric("已连接账号", connCount + " / 2", (cf ? "CF" : "CF 未连") + " · " + (dnsState.connected ? providerLabel(dnsState.provider) : "DNS 未连"));
    addMetric("托管资源", resources.length ? syncedCount + " / " + resources.length : "0", resources.length ? "已同步 / 总计" : "尚未对账");
    addMetric("上次同步", sync.lastSyncAt ? agoText(sync.lastSyncAt) : "尚未同步", sync.nextCheckAt ? "下次巡检 " + fmtTime(sync.nextCheckAt) : "尚未安排巡检");
    card.append(metrics);

    const actions = el("div", "row board-sync-actions");
    actions.append(
      primarySyncButton(s, "primary"),
      btn("查看同步页", "tonal sm", () => setTab("sync"), "sync"),
      btn("同步设置", "ghost sm", () => setTab("settings"), "settings")
    );
    card.append(actions);
    return card;
  }

  function renderBoard(panel, s) {
    const svc = s.service || {};
    const cfg = s.config || {};
    const tunnel = s.tunnel || {};
    const stats = s.stats || {};
    const models = s.models || {};
    const locked = requests.status().locked;
    const running = !!(svc.installed && svc.state === "running");
    const stopped = !!(svc.installed && svc.state === "stopped");
    const allowed = (cfg.allowedModels && cfg.allowedModels.length) || 0;
    const enforced = cfg.enforceWhitelist !== false;
    const totalModels = (models.list && models.list.length) || 0;

    const avgMs = Number(stats.avgMs) || 0;
    const now = Date.now();
    const proxy = s.proxy || {};
    const ing = s.ingress || {};
    const pref = s.preferredIps || {};
    const scan = s.clientEdge || {};
    const lan = s.lan || {};
    const auto = s.autostart || {};
    const awake = s.awake || {};
    const cfUp = s.cfUpdate || {};
    const keys = Array.isArray(s.keys) ? s.keys : [];
    const keyExpired = keys.filter((k) => k && k.expiresAt && Date.parse(k.expiresAt) <= now).length;
    const keyEnabled = keys.filter((k) => k && k.enabled !== false && !(k.expiresAt && Date.parse(k.expiresAt) <= now)).length;
    const keyDisabled = Math.max(0, keys.length - keyEnabled - keyExpired);
    const staleModels = Array.isArray(models.stale) ? models.stale.length : 0;
    const ingressList = Array.isArray(ing.ingress) ? ing.ingress : [];
    const hostnames = Array.isArray(ing.hostnames) ? ing.hostnames : [];
    const ingressWarnings = ing.security && Array.isArray(ing.security.warnings) ? ing.security.warnings : [];
    const modeLabel = cfg.tunnelMode === "gradio" ? "Gradio 隧道" : (tunnel.permanent || cfg.permanentDomain ? "永久域名" : "临时隧道");
    const hostCount = hostnames.length || (tunnel.permanent || cfg.permanentDomain ? 1 : 0);

    // 关键信息总览：把分散在其他页签的核心状态直接展示在首页
    const keyCard = el("section", "card keyinfo-card");
    const kHead = el("div", "card-head");
    const kLeft = el("div");
    const kTitle = el("h2", "card-title");
    append(kTitle, icon("shield"), " 关键信息");
    append(kLeft, kTitle, el("p", "card-sub", "入口、边缘、客户端优选、局域网与运行保障"));
    kHead.append(kLeft, btn("服务详情", "sm ghost", () => setTab("service"), "external"));
    keyCard.append(kHead);
    const kGrid = el("div", "keyinfo-grid");
    const addTile = (iconName, label, value, lines, opts) => {
      const o = opts || {};
      const tile = el("div", "keyinfo-tile" + (o.tone ? " " + o.tone : ""));
      const head = el("div", "keyinfo-head");
      const lab = el("span", "keyinfo-label");
      lab.append(icon(iconName), label);
      head.append(lab);
      if (o.pill) head.append(pill(o.pill.text, o.pill.cls || "", o.pill.dot));
      tile.append(head, el("div", "keyinfo-value", value));
      (lines || []).forEach((line) => {
        if (!line) return;
        if (typeof line === "string") { tile.append(el("div", "keyinfo-line", line)); return; }
        const ln = el("div", "keyinfo-line" + (line.cls ? " " + line.cls : ""), line.text || "");
        if (line.title) ln.title = line.title;
        tile.append(ln);
      });
      if (o.extra) tile.append(o.extra);
      kGrid.append(tile);
    };

    // 1. 接入入口
    const hostLine = hostnames.length ? hostnames.join(" · ") : (tunnel.url || tunnel.permanent || "等待分配地址");
    const routeText = ingressList.length
      ? ingressList.map((r) => (r.hostname || "*") + " → " + String(r.service || "—").replace(/^https?:\/\/127\.0\.0\.1:/, ":")).join("；")
      : "未读取到 config.yml ingress";
    addTile("cloud", "接入入口", hostCount ? hostCount + " 个入口" : modeLabel, [
      { text: "模式：" + modeLabel + " · " + hostLine, title: hostLine },
      { text: routeText, title: routeText, cls: ingressWarnings.length ? "warn" : "" },
      { text: ingressWarnings.length ? "安全提示：" + ingressWarnings[0].message : "安全规则正常 · 404 兜底", cls: ingressWarnings.length ? "warn" : "ok" },
    ], { pill: { text: tunnel.alive ? "在线" : "未在线", cls: tunnel.alive ? "ok" : "warn", dot: tunnel.alive } });

    // 2. 边缘与反代（边缘使用 cloudflared 默认）
    const protocol = svc.protocol || ing.protocol || "auto";
    const connText = svc.connections != null ? svc.connections + "/4 连接" : "连接未知";
    const activeConc = (s.concurrency && s.concurrency.active) || 0;
    const peakConc = (s.concurrency && s.concurrency.peak) || 0;
    addTile("activity", "边缘与反代", protocol + " · " + connText, [
      { text: "反代 " + (proxy.port || 3486) + " " + (proxy.running ? "运行中" : "已停止") + " · 并发 " + activeConc + "（峰值 " + peakConc + "）", cls: proxy.running ? "" : "warn" },
    ], { pill: { text: serviceStateLabel(svc), cls: serviceStatePillClass(svc), dot: running } });

    // 3. 客户端优选
    const prefHost = pref.host || scan.host || "";
    const prefIps = Array.isArray(pref.ips) ? pref.ips : [];
    const prefAlerts = Array.isArray(pref.alerts) ? pref.alerts : [];
    const prefLines = [];
    if (prefIps.length) {
      prefLines.push({ text: "优选 IP：" + prefIps.slice(0, 3).join(", ") + (prefIps.length > 3 ? " 等 " + prefIps.length + " 个" : ""), title: prefIps.join(", ") });
      prefLines.push({ text: "巡检：" + (pref.lastCheckAt ? (pref.lastCheckOk ? "通过" : "异常") + "（" + agoText(pref.lastCheckAt) + "）" : "尚未巡检"), cls: pref.lastCheckAt && !pref.lastCheckOk ? "warn" : "" });
    } else if (scan.host && scan.total) {
      prefLines.push("最近扫描：可用 " + (scan.availableCount || 0) + "/" + scan.total + " · P50 " + (scan.p50 || "—") + "ms");
    } else {
      prefLines.push("尚未配置客户端优选 IP");
    }
    if (prefAlerts.length) prefLines.push({ text: "告警：" + prefAlerts[0].message + (prefAlerts.length > 1 ? "（+" + (prefAlerts.length - 1) + "）" : ""), cls: "warn", title: prefAlerts.map((a) => a.message).join("\n") });
    addTile("probe", "客户端优选", prefHost || "未配置", prefLines, {
      pill: prefAlerts.length ? { text: "告警", cls: "warn" } : (prefIps.length ? { text: "已配置", cls: "ok" } : { text: "未配置", cls: "" }),
    });

    // 4. 局域网入口
    const lanLines = [];
    if (lan.lanOn) lanLines.push({ text: lan.lanUrl || "已开启，等待地址分配", title: lan.lanUrl || "", cls: lan.lanUrl ? "mono" : "" });
    else lanLines.push("局域网共享未开启");
    lanLines.push({ text: "LAN 反代：" + (lan.lanProxyEnabled ? (lan.lanProxyRunning ? "运行中" + (lan.lanProxyUrl ? " · " + lan.lanProxyUrl : "") : "已启用未监听") : "未开启"), cls: lan.lanProxyEnabled && !lan.lanProxyRunning ? "warn" : "" });
    lanLines.push("加入密码：" + (lan.joinPasswordSet ? "已设置" : "未设置"));
    const lanExtra = el("div", "keyinfo-actions");
    if (lan.lanOn && lan.lanUrl) lanExtra.append(btn("复制 LAN 地址", "sm tonal", () => copyText(lan.lanUrl, "已复制 LAN 地址"), "copy"));
    lanExtra.append(btn("局域网设置", "sm ghost", () => setTab("lan"), "wifi"));
    addTile("wifi", "局域网入口", lan.lanOn ? "已开启" : "已关闭", lanLines, {
      pill: lan.lanOn ? { text: "共享中", cls: "ok", dot: "pulse" } : { text: "关闭", cls: "" },
      extra: lanExtra,
    });

    // 5. 密钥与模型
    const keyLine = "有效 " + keyEnabled + (keyDisabled ? " · 停用 " + keyDisabled : "") + (keyExpired ? " · 过期 " + keyExpired : "");
    const modelLine = "已扫描 " + totalModels + (models.scanning ? "（刷新中）" : "") + " · " + (enforced ? "强制白名单" : "不强制") + (staleModels ? " · 失效 " + staleModels + " 个" : "");
    const kmExtra = el("div", "keyinfo-actions");
    kmExtra.append(btn("密钥", "sm ghost", () => setTab("keys"), "shield"), btn("模型", "sm ghost", () => setTab("models"), "chip"));
    addTile("chip", "密钥与模型", keys.length + " 密钥 · " + (enforced ? allowed : "不限") + " 模型", [
      { text: keyLine, cls: keyExpired ? "warn" : "" },
      { text: modelLine, cls: staleModels ? "warn" : "" },
    ], {
      pill: keyExpired || staleModels ? { text: "有告警", cls: "warn" } : { text: "正常", cls: "ok" },
      extra: kmExtra,
    });

    // 6. 运行保障
    const autoWarnings = Array.isArray(auto.warnings) ? auto.warnings : [];
    const autoWarnCount = autoWarnings.length;
    const autoTitle = [auto.note].concat(autoWarnings.map((w) => w && w.message)).filter(Boolean).join("\n");
    addTile("sun", "运行保障", auto.ok ? "自启正常" : (auto.checkedAt ? "自启待检查" : "尚未体检"), [
      "自动维护：" + (cfg.serviceAutoMaintain !== false ? "开启" : "关闭") + " · 防休眠：" + (awake.active ? "运行中 PID " + awake.pid + (awake.lockScreenGuarded ? " · 锁屏守卫" : "") : (awake.enabled ? "已开启未生效" : "未开启")),
      { text: "cloudflared " + (cfUp.current || svc.connectorVersion || "—") + (cfUp.hasUpdate ? " → 新版 " + cfUp.latest : ""), cls: cfUp.hasUpdate ? "warn" : "" },
      { text: "自启体检：" + (auto.ok ? "通过" : (auto.checkedAt ? "待检查" : "未检查")) + (autoWarnCount ? " · " + autoWarnCount + " 条提示" : ""), cls: auto.ok === false ? "warn" : "", title: autoTitle },
    ], {
      pill: awake.active ? { text: "保活运行中", cls: "ok", dot: "pulse" } : (awake.enabled ? { text: "保活未生效", cls: "warn" } : { text: "保活关闭", cls: "" }),
    });

    keyCard.append(kGrid);
    panel.append(keyCard);

    const netCard = buildNetCard(s);
    panel.append(netCard);

    const grid2 = el("div", "grid-2");

    // 隧道与访问
    const tunnelCard = el("section", "card");
    const tHead = el("div", "card-head");
    const tTitle = el("h2", "card-title");
    append(tTitle, icon("cloud"), " 隧道与访问");
    tHead.append(tTitle);
    const modeText = cfg.tunnelMode === "gradio" ? "Gradio 隧道" : (tunnel.permanent || cfg.permanentDomain ? "永久隧道" : "临时隧道");
    tHead.append(pill(modeText, cfg.tunnelMode === "gradio" || tunnel.permanent || cfg.permanentDomain ? "accent" : ""));
    tunnelCard.append(tHead);

    const field = el("div", "field");
    field.append(el("span", "field-label", "永久域名（留空则用临时隧道）"));
    const row = el("div", "row");
    const input = el("input", "input mono");
    input.type = "text";
    input.value = cfg.permanentDomain || "";
    input.placeholder = "https://your-domain.com";
    input.setAttribute("aria-label", "永久域名");
    row.append(
      input,
      actionButton("启用永久隧道", "primary", "permanent-domain", () => ({ domain: input.value }), null, null, ""),
      actionButton("改用临时隧道", "", "permanent-domain", { domain: "" }, () => {
        if (!cfg.permanentDomain) return null;
        return {
          title: "改用临时隧道？",
          body: "将清空永久域名配置，并尝试停止本机 cloudflared 服务、重新拉起临时隧道。",
          okLabel: "改用临时隧道",
          danger: true,
        };
      }, null, "")
    );
    field.append(row);
    tunnelCard.append(field);
    tunnelCard.append(el("p", "hint", "启用永久域名后会尝试启动本机 cloudflared 服务；若需要管理员权限，请到「服务」页启动并确认 UAC。"));
    const domainCheckRow = el("div", "row");
    domainCheckRow.style.marginTop = "8px";
    domainCheckRow.append(
      btn("从 Cloudflare 选择域名", "sm", () => openZonePickerModal(input), "globe"),
      actionButton("检查域名配置", "", "domain-check", {}, null, "wrench", "sm ghost")
    );
    tunnelCard.append(domainCheckRow);

    const gRow = el("div", "switch-row");
    gRow.style.marginTop = "12px";
    const gInfo = el("div");
    append(gInfo, el("b", null, "Gradio 实验隧道"), el("span", null, "经公共中继（gradio.live），地址随机、约 1 周失效，仅作临时备用。"));
    const gradioOn = cfg.tunnelMode === "gradio";
    const gSwitch = switchEl(gradioOn, async () => {
      if (requests.status().locked) { toast("请先确认上一次请求的状态"); return; }
      if (gradioOn) {
        await submitAction("tunnel-auto", {});
      } else {
        const ok = await confirmDialog({
          title: "启用 Gradio 实验隧道？",
          body: "地址随机、约 1 周失效，并经 Gradio / Hugging Face 第三方公共中继转发；仅建议临时测试使用。",
          okLabel: "仍要启用",
          danger: true,
        });
        if (ok) await submitAction("gradio-enable", {});
      }
    }, "Gradio 实验隧道", locked);
    gRow.append(gInfo, gSwitch);
    tunnelCard.append(gRow);
    grid2.append(tunnelCard);

    // 快捷操作（自适应等宽网格）
    const quickCard = el("section", "card");
    const qHead = el("div", "card-head");
    const qTitle = el("h2", "card-title");
    append(qTitle, icon("probe"), " 快捷操作");
    qHead.append(qTitle);
    quickCard.append(qHead);
    const quickGrid = el("div", "quick-grid");
    quickGrid.append(
      quickTile("probe", "tone-orange", "立即探测", "检查隧道连通性", () => { if (!requests.status().locked) confirmAndSubmit("probe", {}); }),
      quickTile("copy", "tone-blue", "复制调用地址", preferredEntryHost(s) ? "优选入口 /v1" : "OpenAI 兼容 /v1", () => copyText(primaryCallUrl(state.snapshot), "已复制调用地址")),
      quickTile("chip", "tone-purple", "刷新模型", "重新扫描可用模型", () => { if (!requests.status().locked) confirmAndSubmit("models-refresh", {}); }),
      quickTile("external", "tone-green", "打开独立面板", "图标上传 / 高级设置", () => { if (!requests.status().locked) confirmAndSubmit("open-panel", {}); }),
      quickTile("shield", "tone-green", "端到端自检", "本地 / 隧道 / 公网鉴权", () => { if (!requests.status().locked) confirmAndSubmit("self-check", {}); }),
      quickTile("settings", "tone-blue", "同步设置", (s.sync && s.sync.headline) ? s.sync.headline : "账号登录 · 同步规则 · 自动填充", () => setTab("settings"))
    );

    // 服务启停磁贴（与其他快捷操作同尺寸）
    const qSvc = el("button", "quick quick-service");
    qSvc.type = "button";
    let qsIcon = "stop", qsTone = "tone-red", qsTitle = "停止隧道服务", qsSub = "停止 cloudflared（需 UAC 授权）";
    let qsClick = async () => confirmAndSubmit("service-stop", {}, {
      title: "停止隧道服务？",
      body: "将停止本机 cloudflared 服务；若需要管理员权限会弹出 UAC 授权，期间公网隧道不可用。",
      okLabel: "停止",
      danger: true,
    });
    if (!svc.installed) {
      qsIcon = "wrench"; qsTone = "tone-orange"; qsTitle = "安装 cloudflared 服务"; qsSub = "修复并配置本机服务（需 UAC 授权）";
      qsClick = async () => confirmAndSubmit("service-repair", {});
    } else if (!running) {
      qsIcon = "play"; qsTone = "tone-green"; qsTitle = "启动隧道服务"; qsSub = "启动 cloudflared 并连接边缘";
      qsClick = async () => confirmAndSubmit("service-start", {});
    }
    const qsIconEl = el("span", "quick-icon " + qsTone);
    qsIconEl.append(icon(qsIcon));
    const qsBody = el("span");
    append(qsBody, el("span", "quick-title", qsTitle), el("span", "quick-sub", qsSub));
    qSvc.append(qsIconEl, qsBody);
    qSvc.disabled = locked || !svc.supported || !!svc.busy;
    qSvc.addEventListener("click", qsClick);
    quickGrid.append(qSvc);
    quickCard.append(quickGrid);
    grid2.append(quickCard);
    panel.append(grid2);

    // 账号与自动同步摘要卡
    panel.append(buildBoardSyncCard(s));

    // 自动化与保活（独立双列卡片）
    const policyCard = el("section", "card policy-card");
    const pHead = el("div", "card-head");
    const pTitle = el("h2", "card-title");
    append(pTitle, icon("sun"), " 自动化与保活");
    pHead.append(pTitle);
    policyCard.append(pHead);
    const policyGrid = el("div", "policy-grid");

    const autoItem = el("div", "policy-item");
    const autoInfo = el("div", "policy-info");
    append(autoInfo, el("b", null, "服务自动维护"), el("span", null, "异常时无提权自动拉起/重启，不弹 UAC"));
    const autoSwitch = switchEl(cfg.serviceAutoMaintain !== false, () => {
      if (requests.status().locked) { toast("请先确认上一次请求的状态"); return; }
      submitAction("service-auto", { on: !(cfg.serviceAutoMaintain !== false) });
    }, "服务自动维护", locked || !svc.supported);
    autoItem.append(autoInfo, autoSwitch);
    policyGrid.append(autoItem);

    const awakeOn = !!(s.awake ? s.awake.enabled : cfg.keepAwake === true);
    const awakeItem = el("div", "policy-item");
    const awakeInfo = el("div", "policy-info");
    append(awakeInfo,
      el("b", null, "防休眠保活"),
      el("span", null, "阻止熄屏与 Modern Standby，避免隧道断开 530"
        + (s.awake && s.awake.active ? " · 运行中 PID " + s.awake.pid + (s.awake.lockScreenGuarded ? " · 锁屏守卫已开启" : "") : (s.awake && s.awake.enabled && s.awake.error ? " · 未生效：" + s.awake.error : ""))));
    const awakeSwitch = switchEl(awakeOn, () => {
      if (requests.status().locked) { toast("请先确认上一次请求的状态"); return; }
      submitAction("keep-awake", { on: !awakeOn });
    }, "防休眠保活", locked || !!(s.awake && s.awake.supported === false));
    awakeItem.append(awakeInfo, awakeSwitch);
    policyGrid.append(awakeItem);

    policyCard.append(policyGrid);
    panel.append(policyCard);

    const recentCard = el("section", "card river-card river-compact");
    const rHead = el("div", "card-head");
    const rHeadLeft = el("div");
    const rTitle = el("h2", "card-title");
    append(rTitle, icon("list"), " 最近请求");
    const boardRows = s.requests || [];
    const boardSuccess = Math.max(0, boardRows.length - (stats.rejected || 0) - (stats.canceled || 0));
    const rStats = riverRouteStats(s);
    const routeSync = stats.routeSync || s.routeSync || {};
    let boardSub = "最近 " + (boardRows.length || stats.recent || 0) + " 条 · 成功 " + boardSuccess + " · 平均 " + fmtMs(avgMs);
    if (rStats.group || rStats.retries) boardSub += " · 路由组命中 " + rStats.group + " · 重试 " + rStats.retries + " 次";
    if (stats.noise) boardSub += " · 已折叠噪声 " + stats.noise;
    if (routeSync && routeSync.ok === false) boardSub += " · 网关路由同步暂不可用（仅入口视角）";
    else if (rStats.total > 0 && rStats.enriched === 0 && rStats.pending > 0) boardSub += " · 路由详情待补全";
    append(rHeadLeft, rTitle, el("p", "card-sub", boardSub));
    const boardHeadRight = el("div", "row river-head-right");
    boardHeadRight.append(buildRiverFilterPills("board"), btn("查看全部", "sm tonal", () => setTab("logs")));
    rHead.append(rHeadLeft, boardHeadRight);
    const boardRiver = ensureRiverWidget("board");
    recentCard.append(rHead, boardRiver.root, buildRiverDetailsBlock("board", s, 5));
    panel.append(recentCard);
    if (boardRiver && typeof boardRiver.update === "function") {
      const boardModel = buildRiverModel(s, "board");
      if (boardModel) boardRiver.update(boardModel);
    }

    // 图表需在挂载 DOM 后测量宽度
    drawNetChart(netCard);
  }

  // ---------- 服务 ----------

  function buildIngressCard(s) {
    const ing = s.ingress || {};
    const rules = Array.isArray(s.config && s.config.ingressRules) ? s.config.ingressRules : [];
    const locked = requests.status().locked;
    const card = el("section", "card");
    const head = el("div", "card-head");
    const title = el("h2", "card-title");
    append(title, icon("server"), " 多入口 Ingress 管理");
    const secOk = ing.security && ing.security.ok !== false && (!ing.security.warnings || !ing.security.warnings.length);
    head.append(title, pill(secOk ? "安全" : "注意", secOk ? "ok" : "warn"));
    card.append(head);
    card.append(el("p", "card-sub", "管理主域名之外的备用域名、自定义主机名或本地端口分流规则；保存时自动写入 config.yml 的 ingress 段并同步/重启 cloudflared 服务。"));

    const ta = el("textarea", "input");
    ta.rows = 3;
    ta.placeholder = "每行一条：hostname=service（例如 api.cf.example.com=http://127.0.0.1:3486）";
    ta.value = rules.map((r) => (r.hostname || "") + "=" + (r.service || "")).join("\n");
    card.append(ta);

    const btnRow = el("div", "row");
    btnRow.style.marginTop = "10px";
    const applyBtn = btn("保存并同步", "primary sm", async () => {
      if (requests.status().locked) { toast("请先确认上一次请求的状态"); return; }
      const parsed = String(ta.value || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
        const idx = line.indexOf("=");
        if (idx < 0) return null;
        return { hostname: line.slice(0, idx).trim(), service: line.slice(idx + 1).trim() };
      }).filter(Boolean);
      await confirmAndSubmit("ingress-apply", { rules: parsed }, {
        title: "保存多入口 ingress？",
        body: "将更新 config.yml 的 ingress 段并同步/重启 cloudflared 服务；Windows 会弹出管理员 UAC 授权窗口。",
        okLabel: "继续",
      });
    }, "check");
    applyBtn.disabled = locked;
    const diagBtn = btn("运行网络与安全诊断", "sm", async () => {
      if (requests.status().locked) { toast("请先确认上一次请求的状态"); return; }
      await submitAction("diagnose", {});
    }, "probe");
    diagBtn.disabled = locked;
    btnRow.append(applyBtn, diagBtn);
    card.append(btnRow);

    const list = Array.isArray(ing.ingress) ? ing.ingress : [];
    card.append(el("p", "hint", ing.exists
      ? "当前 config.yml 共 " + list.length + " 条 ingress（主机 " + ((ing.hostnames || []).length) + " 个）：" + list.map((r) => (r.hostname || "*") + " → " + (r.service || "—")).join("；")
      : "未找到 config.yml：" + (ing.configPath || "—")));

    const warnings = ing.security && Array.isArray(ing.security.warnings) ? ing.security.warnings : [];
    if (warnings.length) {
      card.append(el("p", "hint", "安全提示：" + warnings.map((w) => w.message).join("；")));
    }

    const diag = s.diagnose || {};
    const pe = diag.proxyEnv || {};
    const diagLines = [];
    if (diag.summary) diagLines.push("诊断：" + diag.summary);
    if (pe.enabled) diagLines.push("系统代理：" + pe.activeProxy + (pe.uncovered && pe.uncovered.length ? "（未排除：" + pe.uncovered.map((x) => x.host).join(", ") + "）" : "（NO_PROXY 已覆盖）"));
    if (Array.isArray(diag.errorAttribution) && diag.errorAttribution.length) {
      diagLines.push("错误归因：" + diag.errorAttribution.map((e) => e.summary + "×" + e.count).join("；"));
    }
    if (diagLines.length) card.append(el("p", "hint", diagLines.join(" · ")));
    return card;
  }

  function buildClientEdgeCard(s) {
    const scan = s.clientEdge || {};
    const pref = s.preferredIps || {};
    const bench = s.benchmark || null;
    const locked = requests.status().locked;
    const card = el("section", "card");
    const head = el("div", "card-head");
    const title = el("h2", "card-title");
    append(title, icon("activity"), " 客户端入口优选与多入口测速");
    const hasAlert = Array.isArray(pref.alerts) && pref.alerts.length > 0;
    head.append(title, pill(hasAlert ? "漂移告警" : ((pref.ips && pref.ips.length) ? "已配置" : "未配置"), hasAlert ? "warn" : ((pref.ips && pref.ips.length) ? "ok" : "")));
    const syncResList = (s.sync && Array.isArray(s.sync.resources)) ? s.sync.resources : [];
    const ipRes = syncResList.find((r) => r && r.recordType === "A" && (!pref.host || !r.name || r.name === pref.host))
      || syncResList.find((r) => r && r.recordType === "A");
    if (ipRes) {
      const ipMeta = resourceStatusMeta(ipRes);
      head.append(pill("DNS：" + ipMeta.label, ipMeta.cls));
    } else if ((s.sync && s.sync.status && s.sync.status !== "unlinked") || (pref.host && pref.ips && pref.ips.length)) {
      head.append(pill("DNS 未托管", ""));
    }
    card.append(head);
    card.append(el("p", "card-sub", "对调用端 443 端口扫描 Cloudflare 公开网段优选 IP（TLS + TTFB），导出 hosts / DNS A 记录，并支持定时漂移巡检与多入口横向对比测速。"));

    const grid = el("div", "detail-grid");
    const hostInp = el("input", "input");
    hostInp.type = "text";
    hostInp.placeholder = "目标域名（如 api.cf.example.com）";
    hostInp.value = scan.host || pref.host || "";
    const ipsInp = el("input", "input");
    ipsInp.type = "text";
    ipsInp.placeholder = "优选 IP（逗号分隔，留空使用扫描前 3 名）";
    ipsInp.value = (pref.ips || []).join(", ");
    const mkField = (label, inputEl) => {
      const item = el("div", "detail-item");
      item.append(el("span", null, label), inputEl);
      return item;
    };
    grid.append(mkField("目标域名", hostInp), mkField("优选 IP 列表", ipsInp));
    card.append(grid);

    const btnRow = el("div", "row");
    btnRow.style.marginTop = "10px";
    const scanBtn = btn("扫描优选 IP", "primary sm", async () => {
      const host = String(hostInp.value || "").trim();
      if (!host) { toast("请先填写目标域名"); return; }
      if (requests.status().locked) { toast("请先确认上一次请求的状态"); return; }
      toast("已提交客户端优选扫描…");
      await submitAction("client-edge-scan", { host, timeoutMs: 1500, limit: 20 });
    }, "probe");
    scanBtn.disabled = locked;
    const saveBtn = btn("保存并同步 DNS", "sm", async () => {
      const host = String(hostInp.value || "").trim();
      let ips = String(ipsInp.value || "").split(/[,\s]+/).filter(Boolean);
      if (!ips.length && Array.isArray(scan.results)) ips = scan.results.slice(0, 3).map((r) => r.ip);
      if (!host || !ips.length) { toast("请先填写域名并扫描或输入 IP"); return; }
      if (requests.status().locked) { toast("请先确认上一次请求的状态"); return; }
      await submitAction("client-edge-preferred", { host, ips });
    }, "check");
    saveBtn.disabled = locked;
    const checkBtn = btn("巡检优选", "sm", async () => {
      if (requests.status().locked) { toast("请先确认上一次请求的状态"); return; }
      await submitAction("client-edge-check", {});
    }, "shield");
    checkBtn.disabled = locked || !(pref.ips && pref.ips.length);
    const benchBtn = btn("多入口对比测速", "sm", async () => {
      if (requests.status().locked) { toast("请先确认上一次请求的状态"); return; }
      toast("已提交多入口对比测速…");
      await submitAction("benchmark", { rounds: 3 });
    }, "activity");
    benchBtn.disabled = locked;
    btnRow.append(scanBtn, saveBtn, checkBtn, benchBtn);
    card.append(btnRow);

    if (scan.running) {
      card.append(el("p", "hint", "扫描中：已测 " + (scan.tested || 0) + " / " + (scan.total || 0)));
    } else if (Array.isArray(scan.results) && scan.results.length) {
      card.append(el("p", "hint", "最近扫描 " + scan.host + "：可用 " + (scan.availableCount || scan.results.length) + " / 共测 " + (scan.total || 0) + " · P50=" + (scan.p50 || "—") + "ms · P95=" + (scan.p95 || "—") + "ms"));
    }
    if (pref.host && pref.ips && pref.ips.length) {
      card.append(el("p", "hint", "当前优选：" + pref.host + " → " + pref.ips.join(", ") + (pref.lastCheckAt ? "（上次巡检：" + (pref.lastCheckOk ? "通过" : "异常") + "）" : "")));
    }
    if (ipRes) {
      card.append(el("p", "hint", "DNS 同步：" + (ipRes.desired || "—") + " · 实际：" + (ipRes.actual || "—") + " · " + (ipRes.statusText || ipRes.status || "")));
    }
    if (hasAlert) {
      card.append(el("p", "hint", "告警：" + pref.alerts.map((a) => a.message).join("；")));
    }
    if (bench && Array.isArray(bench.entries) && bench.entries.length) {
      card.append(el("p", "hint", "入口对比：" + bench.entries.map((e) => e.label + "=" + (e.ok ? e.avgMs + "ms" : "失败") + (e.vsBaselinePct != null && e.vsBaselinePct !== 0 ? "（" + (e.vsBaselinePct > 0 ? "快" : "慢") + Math.abs(e.vsBaselinePct) + "%）" : "")).join("；")));
    }
    return card;
  }

  function buildRobustnessCard(s) {
    const auto = s.autostart || {};
    const cli = s.tunnelCli || {};
    const pinggy = s.pinggy || {};
    const locked = requests.status().locked;
    const card = el("section", "card");
    const head = el("div", "card-head");
    const title = el("h2", "card-title");
    append(title, icon("wrench"), " 自启体检、CLI 引导与临时验证隧道");
    head.append(title, pill(auto.ok ? "自启正常" : "待检查", auto.ok ? "ok" : "warn"));
    card.append(head);
    card.append(el("p", "card-sub", "体检 cloudflared 服务自动启动与 Magpie 登录自启；提供绕开 Zero Trust 绑卡的 Named Tunnel CLI 步骤；支持一键启停 Pinggy 免安装临时验证隧道。"));

    const warnings = Array.isArray(auto.warnings) ? auto.warnings : [];
    card.append(el("p", "hint", auto.note || "尚未执行自启体检"));
    warnings.forEach((w) => {
      card.append(el("p", "hint", (w.level === "warn" ? "⚠ " : "ℹ ") + w.message));
    });

    const btnRow = el("div", "row");
    btnRow.style.marginTop = "10px";
    const autoBtn = btn("运行自启体检", "sm", async () => {
      if (requests.status().locked) { toast("请先确认上一次请求的状态"); return; }
      await submitAction("autostart-check", {});
    }, "shield");
    autoBtn.disabled = locked;
    const pStartBtn = btn(pinggy.running ? "Pinggy 运行中" : "启动 Pinggy 临时隧道", "sm", async () => {
      if (requests.status().locked) { toast("请先确认上一次请求的状态"); return; }
      await confirmAndSubmit("pinggy-start", {}, {
        title: "启动 Pinggy 临时隧道？",
        body: "将通过系统 ssh 连接 a.pinggy.io，生成 60 分钟临时 HTTPS 地址指向 127.0.0.1:3486（仍受 ph- 密钥保护）。",
        okLabel: "启动",
      });
    }, "cloud");
    pStartBtn.disabled = locked || !!pinggy.running;
    const pStopBtn = btn("停止 Pinggy", "ghost sm", async () => {
      if (requests.status().locked) { toast("请先确认上一次请求的状态"); return; }
      await submitAction("pinggy-stop", {});
    }, "stop");
    pStopBtn.disabled = locked || !pinggy.running;
    btnRow.append(autoBtn, pStartBtn, pStopBtn);
    card.append(btnRow);

    if (pinggy.running) {
      card.append(el("p", "hint", "Pinggy 临时地址：" + (pinggy.url || "等待分配…") + (pinggy.remainingMinutes ? "（剩余约 " + pinggy.remainingMinutes + " 分钟）" : "")));
    } else if (pinggy.error) {
      card.append(el("p", "hint", "Pinggy 未运行：" + pinggy.error));
    }

    const steps = Array.isArray(cli.steps) ? cli.steps : [];
    if (steps.length) {
      card.append(el("p", "hint", "Named Tunnel CLI 引导：" + steps.map((st) => (st.done ? "✓ " : "○ ") + st.title).join(" · ")));
      const cmdBox = el("pre", "hint");
      cmdBox.style.whiteSpace = "pre-wrap";
      cmdBox.style.fontFamily = "monospace";
      cmdBox.style.fontSize = "11px";
      cmdBox.textContent = steps.map((st) => st.command).join("\n");
      card.append(cmdBox);
    }
    return card;
  }

  function renderService(panel, s) {
    const svc = s.service || {};
    const locked = requests.status().locked;
    const running = !!(svc.installed && svc.state === "running");
    const stopped = !!(svc.installed && svc.state === "stopped");
    const card = el("section", "card");

    const hero = el("div", "service-hero");
    const heroLeft = el("div", "service-hero-left");
    const badge = el("div", "service-badge");
    badge.append(icon("server"));
    const heroText = el("div");
    append(heroText,
      el("h3", null, "本地 cloudflared 服务"),
      el("p", null,
        (svc.name || "cloudflared") + " · " + (svc.startType === "auto" ? "自动启动" : (svc.startType || "启动类型未知")) +
        (svc.tunnelName ? " · 隧道 " + svc.tunnelName : "") +
        (svc.connections != null && running ? " · 连接 " + svc.connections : "")
      )
    );
    heroLeft.append(badge, heroText);
    hero.append(heroLeft, pill(serviceStateLabel(svc), serviceStatePillClass(svc), running ? "pulse" : false));
    card.append(hero);

    const actionGrid = el("div", "action-grid");
    const mkTile = (iconName, title, sub, cls, action, confirmSpec, disabled) => {
      const b = el("button", "action-tile" + (cls ? " " + cls : ""));
      b.type = "button";
      append(b, icon(iconName), el("b", null, title), el("span", null, sub));
      b.disabled = !!disabled || locked;
      b.addEventListener("click", () => confirmAndSubmit(action, {}, confirmSpec));
      return b;
    };
    actionGrid.append(
      mkTile("play", "启动", running ? "已在运行" : "启动服务", "primary", "service-start", null, !svc.installed || running || !!svc.busy),
      mkTile("stop", "停止", "暂停隧道", "danger", "service-stop", {
        title: "停止隧道服务？",
        body: "将停止本机 cloudflared 服务；若需要管理员权限会弹出 UAC 授权，期间公网隧道不可用。",
        okLabel: "停止",
        danger: true,
      }, !svc.installed || stopped || !!svc.busy),
      mkTile("restart", "重启", "重新连接边缘", "", "service-restart", null, !svc.installed || !!svc.busy),
      mkTile("wrench", svc.installed ? "修复服务" : "安装服务", "同步配置并启动", "", "service-repair", {
        title: svc.installed ? "修复 cloudflared 服务？" : "安装 cloudflared 服务？",
        body: "将通过管理员权限（UAC）同步配置与凭据到 SYSTEM 配置目录，重写服务启动参数并重启服务。",
        okLabel: "继续（弹出 UAC）",
        danger: true,
      }, !svc.supported || !!svc.busy)
    );
    card.append(actionGrid);

    const autoRow = el("div", "switch-row");
    autoRow.style.marginTop = "12px";
    const autoInfo = el("div");
    append(autoInfo, el("b", null, "自动维护"), el("span", null, "异常时尝试无提权拉起 / 重启服务，不自动弹 UAC；手动停止后不再自动拉起。"));
    const autoSwitch = switchEl(s.config.serviceAutoMaintain !== false, () => {
      if (requests.status().locked) { toast("请先确认上一次请求的状态"); return; }
      submitAction("service-auto", { on: !(s.config.serviceAutoMaintain !== false) });
    }, "自动维护", locked || !svc.supported);
    autoRow.append(autoInfo, autoSwitch);
    card.append(autoRow);
    const awakeOn2 = !!(s.awake ? s.awake.enabled : s.config.keepAwake === true);
    const awakeRow2 = el("div", "switch-row");
    awakeRow2.style.marginTop = "12px";
    const awakeInfo2 = el("div");
    append(awakeInfo2,
      el("b", null, "防休眠保活"),
      el("span", null, "阻止熄屏 / Modern Standby（锁屏时也保持亮屏不熄屏），避免隧道断开 530；开启时屏幕保持常亮。"
        + (s.awake && s.awake.active ? "（运行中 PID " + s.awake.pid + (s.awake.lockScreenGuarded ? " · 锁屏守卫已开启" : "") + "）" : (s.awake && s.awake.enabled && s.awake.error ? "（未生效：" + s.awake.error + "）" : ""))));
    const awakeSwitch2 = switchEl(awakeOn2, () => {
      if (requests.status().locked) { toast("请先确认上一次请求的状态"); return; }
      submitAction("keep-awake", { on: !awakeOn2 });
    }, "防休眠保活", locked || !!(s.awake && s.awake.supported === false));
    awakeRow2.append(awakeInfo2, awakeSwitch2);
    card.append(awakeRow2);
    card.append(el("p", "hint", "启动 / 停止 / 重启 / 修复需要管理员权限时会弹出 UAC 授权窗口。"));
    panel.append(card);

    const detailCard = el("section", "card");
    const dHead = el("div", "card-head");
    const dTitle = el("h2", "card-title");
    append(dTitle, icon("server"), " 服务详情");
    dHead.append(dTitle, pill(svc.lastCheck ? "上次检查 " + agoText(svc.lastCheck) : "等待检查", ""));
    detailCard.append(dHead);
    const dGrid = el("div", "detail-grid");
    const addDetail = (label, value, full) => {
      const item = el("div", "detail-item" + (full ? " full" : ""));
      item.append(el("span", null, label));
      const b = el("b", null, value == null || value === "" ? "—" : String(value));
      if (label === "ImagePath" || label === "配置文件" || label === "入口服务") b.classList.add("mono");
      item.append(b);
      dGrid.append(item);
    };
    addDetail("服务名", svc.name || "cloudflared");
    addDetail("状态", serviceStateLabel(svc) + (svc.busy ? "（处理中）" : ""));
    addDetail("启动类型", svc.startType || "—");
    addDetail("隧道名", svc.tunnelName || "—");
    addDetail("活跃连接", svc.connections == null ? (svc.tunnelInfoError || "—") : String(svc.connections) + (svc.connectorVersion ? " · " + svc.connectorVersion : ""));
    const awake = s.awake || {};
    addDetail("防休眠保活", awake.active ? "运行中（保活 PID " + awake.pid + (awake.lockScreenGuarded ? " · 锁屏守卫已开启" : "") + "）" : (awake.enabled ? "已开启（未生效" + (awake.error ? "：" + awake.error : "") + "）" : "未开启"));
    addDetail("入口域名", svc.hostname || "—");
    addDetail("入口服务", svc.ingressService || "—");
    addDetail("配置文件", (svc.configPath || "—") + (svc.configExists ? "" : "（缺失）"));
    addDetail("凭据文件", svc.credentialsFile ? (svc.credentialsFile + (svc.credentialsExists ? "" : "（缺失）")) : "—", true);
    addDetail("ImagePath", svc.imagePath || "—", true);
    addDetail("上次操作", svc.lastAction ? (svc.lastAction.ok ? "成功：" : "失败：") + (svc.lastAction.message || "") : "—", true);
    if (svc.tunnelInfoError || svc.lastError) addDetail("错误", svc.tunnelInfoError || svc.lastError, true);
    detailCard.append(dGrid);
    if (svc.needsRepair && svc.installed) detailCard.append(el("p", "hint", "服务启动参数或配置不完整，建议点击「修复服务」重新同步配置。"));
    if (svc.needsElevation) detailCard.append(el("p", "hint", "服务未运行或需要提权重启，请点击上方按钮并确认 UAC。"));
    if (!svc.supported) detailCard.append(el("p", "hint", "当前平台不支持 Windows 服务管理。"));
    panel.append(detailCard);
    panel.append(buildIngressCard(s));
    panel.append(buildClientEdgeCard(s));
    panel.append(buildRobustnessCard(s));
  }

  // ---------- 密钥 ----------

  function renderKeys(panel, s) {
    const locked = requests.status().locked;
    const card = el("section", "card");
    const head = el("div", "card-head");
    const headLeft = el("div");
    const title = el("h2", "card-title");
    append(title, icon("shield"), " 固定密钥");
    headLeft.append(title, el("p", "card-sub", "每个密钥 = 一个客户端身份；点击眼睛图标可随时查看明文（临时显示约 60 秒）。"));
    head.append(headLeft, pill(((s.keys && s.keys.length) || 0) + " 个客户端", "ok"));
    card.append(head);

    const row = el("div", "row");
    row.style.marginBottom = "12px";
    const nameInput = el("input", "input");
    nameInput.type = "text";
    nameInput.placeholder = "新客户端名称（如 手机 / 平板）";
    nameInput.setAttribute("aria-label", "新客户端名称");
    const createBtn = btn("签发新密钥", "primary", async () => {
      await confirmAndSubmit("key-create", { name: nameInput.value.trim() });
    }, "plus");
    createBtn.disabled = locked;
    row.append(nameInput, createBtn);
    card.append(row);

    const list = el("div", "list");
    if (!s.keys || !s.keys.length) {
      list.append(el("div", "empty", "暂无密钥，点击上方「签发新密钥」创建。"));
    } else {
      s.keys.forEach((k, idx) => {
        const rowEl = el("div", "list-row");
        if (k.icon) {
          const img = el("img", "row-icon");
          img.src = k.icon;
          img.alt = "";
          img.style.objectFit = "cover";
          rowEl.append(img);
        } else {
          const grad = ["grad-orange", "grad-blue", "grad-purple"][idx % 3];
          rowEl.append(el("div", "row-icon " + grad, (k.name || "?").slice(0, 1)));
        }
        const main = el("div", "row-main");
        const titleRow = el("div", "row-title");
        const nameBtn = el("button", "row-name-link", k.name || "未命名");
        nameBtn.type = "button";
        nameBtn.addEventListener("click", async () => {
          if (requests.status().locked) { toast("请先确认上一次请求的状态"); return; }
          const name = await inputDialog("重命名客户端", k.name || "", "客户端名称");
          if (name == null) return;
          const trimmed = name.trim();
          if (!trimmed || trimmed === k.name) return;
          await confirmAndSubmit("key-rename", { keyId: k.id, name: trimmed });
        });
        append(titleRow, nameBtn, " ", pill(((k.callCount || 0)) + " 次调用", ""));
        if (k.enabled === false) titleRow.append(" ", pill("已停用", "warn"));
        if (k.expiresAt && Date.parse(k.expiresAt) <= Date.now()) titleRow.append(" ", pill("已过期", "danger"));
        if (k.allowedModels && k.allowedModels.length) titleRow.append(" ", pill(k.allowedModels.length + " 模型", ""));
        if (k.allowedPaths && k.allowedPaths.length) titleRow.append(" ", pill(k.allowedPaths.length + " 路径", ""));
        if (k.allowedHosts && k.allowedHosts.length) titleRow.append(" ", pill(k.allowedHosts.length + " Host", ""));
        if (k.allowedIps && k.allowedIps.length) titleRow.append(" ", pill(k.allowedIps.length + " IP", ""));
        if (k.rpmLimit) titleRow.append(" ", pill(k.rpmLimit + "/分", ""));
        if (k.dailyLimit) titleRow.append(" ", pill(k.dailyLimit + "/日", ""));
        const sub = el("div", "row-sub key-mask-row");
        const mask = el("span", "mask-chip", k.masked || "****");
        sub.append(mask);
        if (k.lastUsed) sub.append(document.createTextNode(" · 最近使用 " + agoText(k.lastUsed)));
        main.append(titleRow, sub);

        const side = el("div", "ph-actions-inline");
        const renameBtn = btn("", "sm ghost", async () => {
          if (requests.status().locked) { toast("请先确认上一次请求的状态"); return; }
          const name = await inputDialog("重命名客户端", k.name || "", "客户端名称");
          if (name == null) return;
          const trimmed = name.trim();
          if (!trimmed || trimmed === k.name) return;
          await confirmAndSubmit("key-rename", { keyId: k.id, name: trimmed });
        }, "edit");
        renameBtn.setAttribute("aria-label", "重命名");
        renameBtn.title = "重命名";
        renameBtn.disabled = locked;
        const policyBtn = btn("", "sm ghost", () => openPolicyModal(k), "wrench");
        policyBtn.setAttribute("aria-label", "密钥策略");
        policyBtn.title = "密钥策略";
        policyBtn.disabled = locked;
        const revealBtn = btn("", "sm ghost", async () => {
          await confirmAndSubmit("key-reveal", { keyId: k.id });
        }, "eye");
        revealBtn.setAttribute("aria-label", "查看密钥");
        revealBtn.title = "查看密钥";
        revealBtn.disabled = locked;
        const regenBtn = btn("重新生成", "sm", async () => {
          await confirmAndSubmit("key-regenerate", { keyId: k.id }, {
            title: "重新生成密钥？",
            body: "旧密钥将立即失效，正在使用它的客户端需要更新配置。",
            okLabel: "重新生成",
            danger: true,
          });
        });
        regenBtn.disabled = locked;
        const delBtn = btn("", "sm danger", async () => {
          await confirmAndSubmit("key-delete", { keyId: k.id }, {
            title: "删除密钥？",
            body: "「" + (k.name || k.id) + "」将立即失效，此操作不可撤销。",
            okLabel: "删除",
            danger: true,
          });
        }, "trash");
        delBtn.setAttribute("aria-label", "删除");
        delBtn.title = "删除";
        delBtn.disabled = locked;
        side.append(renameBtn, policyBtn, revealBtn, regenBtn, delBtn);
        rowEl.append(main, side);
        list.append(rowEl);
      });
    }
    card.append(list);
    panel.append(card);
  }

  // ---------- 模型 ----------

  function ensureModelDraft(s) {
    const allowed = (s.config && s.config.allowedModels) || [];
    const enforce = !s.config || s.config.enforceWhitelist !== false;
    const key = JSON.stringify(allowed) + "|" + enforce;
    if (!state.modelsDraft || (!state.modelsDraftDirty && state.modelsDraft.key !== key)) {
      state.modelsDraft = { allowed: new Set(allowed), enforce, key };
      state.modelsDraftDirty = false;
    }
    return state.modelsDraft;
  }

  function renderModels(panel, s) {
    const draft = ensureModelDraft(s);
    const models = (s.models && s.models.list) || [];
    const modelIds = new Set(models.map((m) => m.id));
    const selectedValid = Array.from(draft.allowed).filter((id) => modelIds.has(id)).length;
    const draftStale = models.length ? Array.from(draft.allowed).filter((id) => !modelIds.has(id)) : [];
    const locked = requests.status().locked;
    const card = el("section", "card");
    const head = el("div", "card-head");
    const headLeft = el("div");
    const title = el("h2", "card-title");
    append(title, icon("chip"), " 模型白名单");
    headLeft.append(title, el("p", "card-sub", "已选 " + selectedValid + " / " + models.length + " 个模型" + (draftStale.length ? " · 含 " + draftStale.length + " 个失效" : "") + " · 强制白名单" + (draft.enforce ? "开启" : "关闭")));
    const saveBtn = btn("保存白名单", "tonal", async () => {
      await confirmAndSubmit("whitelist", {
        allowed: Array.from(draft.allowed),
        enforceWhitelist: !!draft.enforce,
      });
    });
    saveBtn.disabled = locked;
    head.append(headLeft, saveBtn);
    card.append(head);

    const toolbar = el("div", "toolbar");
    const addFilter = (label, onClick, on) => {
      const b = el("button", "chip-btn" + (on ? " on" : ""), label);
      b.type = "button";
      b.disabled = locked && label !== "仅所选";
      b.addEventListener("click", onClick);
      toolbar.append(b);
      return b;
    };
    addFilter("全选", () => {
      draft.allowed = new Set(models.map((m) => m.id));
      state.modelsDraftDirty = true;
      render();
    });
    addFilter("全不选", () => {
      draft.allowed = new Set();
      state.modelsDraftDirty = true;
      render();
    });
    addFilter("只选免费", () => {
      draft.allowed = new Set(models.filter((m) => m.free).map((m) => m.id));
      state.modelsDraftDirty = true;
      render();
    });
    addFilter("仅所选", () => {
      state.filterOnlySelected = !state.filterOnlySelected;
      render();
    }, state.filterOnlySelected);

    const spacer = el("span", "toolbar-spacer");
    toolbar.append(spacer);
    const refreshBtn = actionButton("刷新模型", "", "models-refresh", {}, null, "restart", "sm ghost");
    toolbar.append(refreshBtn);

    const enforceLabel = el("label", "ph-check-label");
    enforceLabel.style.cssText = "display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:600;cursor:pointer;";
    const enforceBox = el("input");
    enforceBox.type = "checkbox";
    enforceBox.checked = !!draft.enforce;
    enforceBox.disabled = locked;
    enforceBox.addEventListener("change", () => {
      draft.enforce = !!enforceBox.checked;
      state.modelsDraftDirty = true;
      render();
    });
    enforceLabel.append(enforceBox, document.createTextNode("强制白名单"));
    toolbar.append(enforceLabel);
    card.append(toolbar);

    const stale = (s.models && s.models.stale) || [];
    if (stale.length) {
      const staleNote = el("p", "hint", "白名单中有 " + stale.length + " 个失效模型（当前模型列表已不存在）：" + stale.join("、"));
      staleNote.style.cssText = "color:#c2410c;margin:6px 0;";
      const pruneBtn = actionButton("清理失效模型", "", "whitelist-prune", {}, {
        title: "清理失效模型？",
        body: "将从白名单移除以下失效条目：" + stale.join("、"),
        okLabel: "清理",
        danger: true,
      }, "trash", "sm ghost");
      card.append(staleNote, pruneBtn);
    }

    const grid = el("div", "models");
    const filtered = models.filter((m) => !state.filterOnlySelected || draft.allowed.has(m.id));
    if (!models.length) {
      grid.append(el("div", "empty", s.models && s.models.scanning ? "正在读取模型列表…" : "暂无可用模型（请确认 Magpie 网关与供应商已启用）。"));
    } else if (!filtered.length) {
      grid.append(el("div", "empty", "当前筛选下没有模型。"));
    } else {
      for (const m of filtered) {
        const on = draft.allowed.has(m.id);
        const item = el("label", "model" + (on ? " selected" : ""));
        const cb = el("input");
        cb.type = "checkbox";
        cb.checked = on;
        cb.disabled = locked;
        cb.addEventListener("change", () => {
          if (cb.checked) draft.allowed.add(m.id);
          else draft.allowed.delete(m.id);
          state.modelsDraftDirty = true;
          render();
        });
        const check = el("span", "check-circle");
        check.append(icon("check"));
        const body = el("span", "model-body");
        append(body, el("div", "model-id", m.id));
        if (m.name && m.name !== m.id) body.append(el("div", "model-name", m.name));
        const badges = el("div", "badges");
        const list = Array.isArray(m.badges) && m.badges.length
          ? m.badges
          : [m.free ? "免费" : null, m.rate && m.rate !== 1 ? m.rate + "×" : null, m.context ? fmtContext(m.context) : null].filter(Boolean);
        for (const b of list) {
          const cls = b === "免费" ? "free" : /^[0-9.]+M$|^[0-9]+K$/i.test(b) ? "blue" : "accent";
          badges.append(el("span", "badge" + (cls ? " " + cls : ""), b));
        }
        body.append(badges);
        const copyBtn = btn("复制 ID", "sm ghost", (e) => {
          if (e) { e.preventDefault(); e.stopPropagation(); }
          copyText(m.id, "已复制模型 ID");
        });
        copyBtn.style.marginTop = "6px";
        copyBtn.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); });
        body.append(copyBtn);
        item.append(cb, check, body);
        grid.append(item);
      }
    }
    card.append(grid);
    if (state.modelsDraftDirty) card.append(el("p", "hint", "有未保存的白名单改动，点击「保存白名单」生效。"));
    panel.append(card);
  }

  function fmtContext(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return "";
    if (v >= 1_000_000) return Math.round(v / 1_000_000) + "M";
    if (v >= 1000) return Math.round(v / 1000) + "K";
    return String(v);
  }

  // ---------- 日志 ----------

  function renderLogs(panel, s) {
    const card = el("section", "card river-card river-full");
    const stats = s.stats || {};
    const rStats = riverRouteStats(s);
    const head = el("div", "card-head");
    const headLeft = el("div");
    const title = el("h2", "card-title");
    append(title, icon("list"), " 最近请求");
    let logSub = "最近 " + (stats.recent || 0) + " 条 · 被拒 " + (stats.rejected || 0) + " · 取消 " + (stats.canceled || 0) + " · 平均 " + fmtMs(stats.avgMs || 0);
    if (rStats.group || rStats.retries) logSub += " · 路由组命中 " + rStats.group + " · 重试 " + rStats.retries + " 次";
    if (stats.noise) logSub += " · 已折叠噪声 " + stats.noise;
    if (stats.routeSync && stats.routeSync.ok === false) logSub += " · 网关路由同步暂不可用";
    headLeft.append(title, el("p", "card-sub", logSub));
    const clearBtn = btn("清空日志", "sm danger", async () => {
      await confirmAndSubmit("logs-clear", {}, {
        title: "清空调用日志？",
        body: "仅清空 Portal Hub 的请求记录（最近 100 条历史），不影响 Magpie 自身的用量日志。",
        okLabel: "清空",
        danger: true,
      });
    }, "trash");
    clearBtn.disabled = requests.status().locked;
    const logsHeadRight = el("div", "row river-head-right");
    logsHeadRight.append(buildRiverFilterPills("logs"), clearBtn);
    head.append(headLeft, logsHeadRight);
    const logsRiver = ensureRiverWidget("logs");
    card.append(head, logsRiver.root, buildRiverDetailsBlock("logs", s, 100));
    panel.append(card);
    if (logsRiver && typeof logsRiver.update === "function") {
      const logsModel = buildRiverModel(s, "logs");
      if (logsModel) logsRiver.update(logsModel);
    }
  }

  // ---------- 局域网 ----------

  function renderLan(panel, s) {
    const lan = s.lan || {};
    const cfg = s.config || {};
    const locked = requests.status().locked;
    const card = el("section", "card");
    const banner = el("div", "lan-banner");
    const info = el("div");
    append(info, el("b", null, "局域网共享"), el("span", null, "同一 Wi-Fi 下的设备可直接访问 Magpie 网关。"));
    const right = el("div", "row");
    right.append(pill(lan.lanOn ? "已开启" : "已关闭", lan.lanOn ? "ok" : "", lan.lanOn ? "pulse" : false));
    const lanSwitch = switchEl(!!lan.lanOn, () => {
      if (requests.status().locked) { toast("请先确认上一次请求的状态"); return; }
      submitAction("lan-enable", { on: !lan.lanOn });
    }, "局域网共享", locked);
    right.append(lanSwitch);
    banner.append(info, right);
    card.append(banner);

    const proxyRow = el("div", "switch-row");
    const proxyInfo = el("div");
    append(proxyInfo,
      el("b", null, "经反代共享（端口 " + (lan.lanProxyPort || 3487) + "）"),
      el("span", null, "局域网设备使用 ph- 密钥 / 白名单 / 日志；开启后监听 0.0.0.0:" + (lan.lanProxyPort || 3487) + "，需自行确保网络可信。"));
    const proxySwitch = switchEl(!!lan.lanProxyEnabled, async () => {
      if (requests.status().locked) { toast("请先确认上一次请求的状态"); return; }
      if (!lan.lanProxyEnabled) {
        const ok = await confirmDialog({
          title: "开启 LAN 反代入口？",
          body: "将在 0.0.0.0:" + (lan.lanProxyPort || 3487) + " 监听，局域网设备需携带 ph- 密钥访问；请确认当前网络可信。",
          okLabel: "开启",
        });
        if (!ok) return;
      }
      await submitAction("lan-proxy", { on: !lan.lanProxyEnabled });
    }, "LAN 反代入口", locked);
    proxyRow.append(proxyInfo, proxySwitch);
    card.append(proxyRow);

    const urlField = el("div", "field");
    urlField.append(el("span", "field-label", "LAN 地址（OpenAI 兼容）"));
    const urlRow = el("div", "row");
    urlRow.append(
      el("span", "url-box", lan.lanUrl || "—"),
      btn("复制", "tonal", () => copyText(lan.lanUrl || "", "已复制 LAN 地址"), "copy")
    );
    urlField.append(urlRow);
    card.append(urlField);

    const joinField = el("div", "field");
    joinField.append(el("span", "field-label", "加入链接"));
    const joinRow = el("div", "row");
    joinRow.append(
      el("span", "url-box", lan.joinUrl || "—"),
      btn("复制", "", () => copyText(lan.joinUrl || "", "已复制加入链接"), "copy")
    );
    joinField.append(joinRow);
    card.append(joinField);

    const keyField = el("div", "field");
    keyField.append(el("span", "field-label", "网关密钥"));
    const keyRow = el("div", "row");
    const revealBtn = actionButton("查看", "", "lan-key-reveal", {}, null, null, "");
    const resetBtn = actionButton("重置密钥", "danger", "lan-key-reset", {}, {
      title: "重置 LAN 网关密钥？",
      body: "将生成新的随机网关密钥并立即显示；旧密钥立即失效。",
      okLabel: "重置",
      danger: true,
    }, null, "");
    keyRow.append(el("span", "url-box", lan.lanKeyMasked || "未设置网关密钥"), revealBtn, resetBtn);
    keyField.append(keyRow);
    card.append(keyField);

    const detail = el("div", "detail-grid");
    const add = (label, val) => {
      const item = el("div", "detail-item");
      item.append(el("span", null, label), el("b", null, val));
      detail.append(item);
    };
    add("加入密码", lan.joinPasswordSet ? "已设置" + (lan.joinPasswordSetAt ? "（" + fmtTime(lan.joinPasswordSetAt) + "）" : "") : "未设置");
    add("端口", String(lan.port || 3425));
    add("LAN 反代入口", lan.lanProxyEnabled ? (lan.lanProxyRunning ? "运行中 · " + lan.lanProxyUrl : "已启用但未监听" + (lan.lanProxyError ? "（" + lan.lanProxyError + "）" : "")) : "未开启");
    add("来源 IP 白名单", cfg.ipAllowlist && cfg.ipAllowlist.length ? cfg.ipAllowlist.join(", ") : "不限制");
    add("CORS", cfg.corsEnabled ? "已开启" : "关闭");
    const cidr = el("div", "detail-item full");
    cidr.append(el("span", null, "允许地址 (CIDR)"), el("b", null, (lan.allowedAddresses && lan.allowedAddresses.length ? lan.allowedAddresses.join(", ") : "—")));
    detail.append(cidr);
    card.append(detail);
    card.append(el("p", "hint", "开关与密钥写入 Magpie 配置；若局域网仍连不上，请重启 Magpie 使监听地址生效。" + (lan.allowedAddressesNote ? " " + lan.allowedAddressesNote : "")));
    panel.append(card);
  }

  // ---------- 同步 ----------

  function buildSyncTopo(s) {
    const box = el("div", "sync-topo");
    const head = el("div", "sync-topo-head");
    head.append(el("span", "sync-topo-title", "同步拓扑"), pill("账号凭据仅本机", ""));
    box.append(head);
    const cf = accountFor(s, "cloudflare");
    const dns = accountFor(s, "clouddns");
    const node = (iconName, title, sub, acc, tone) => {
      const row = el("div", "topo-node " + (tone || ""));
      const ic = el("span", "topo-icon");
      ic.append(icon(iconName));
      const main = el("div", "topo-main");
      append(main, el("b", null, title), el("span", null, sub));
      const am = accountStatusMeta(acc);
      row.append(ic, main, pill(am.label, am.cls, acc && acc.status === "connected"));
      return row;
    };
    box.append(node("server", "本机 Hub", "唯一配置来源 · 只留本地", { status: "connected" }, "local"));
    box.append(el("div", "topo-link-line"));
    box.append(node("cloud", "Cloudflare", "zone · 隧道 · DNS · SaaS", cf, "cf"));
    box.append(el("div", "topo-link-line"));
    const dnsState = dnsAccountState(s);
    const dnsSub = dnsState.provider === "cloudflare"
      ? "同账号 DNS · 优选入口"
      : (dnsState.provider === "clouddns" ? "优选入口 A 记录 · NS" : "优选入口 A 记录 · DNS");
    box.append(node(dnsState.provider === "cloudflare" ? "cloud" : "globe", providerLabel(dnsState.provider), dnsSub, dnsState.acc, "dns"));
    return box;
  }

  function buildSyncBanners(s, locked) {
    const sync = s.sync || {};
    const st = sync.status || "unlinked";
    const banners = [];
    const mk = (cls, text, primary, secondary) => {
      const b = el("div", "banner " + cls);
      b.append(el("span", null, text));
      const acts = el("span", "banner-actions");
      if (primary) acts.append(primary);
      if (secondary) acts.append(secondary);
      b.append(acts);
      return b;
    };
    if (st === "auth_expired") {
      const provider = authExpiredProvider(s);
      const login = btn("重新登录", "primary sm", () => openConnectModal(provider), "globe");
      login.disabled = locked;
      banners.push(mk("error", "账号登录已失效，自动同步已暂停；本地变更不会丢失，重新登录后自动补推。", login, btn("前往设置", "sm ghost", () => setTab("settings"))));
    } else if (st === "conflict") {
      const openPlan = btn("查看差异 / 合并", "primary sm", () => openSyncPlanModal(), "eye");
      openPlan.disabled = locked;
      banners.push(mk("warn", "发现未托管同名不同值记录或配置冲突；未托管记录不会被自动覆盖，需确认接管后才会写入远端。", openPlan, btn("重新预览", "sm ghost", () => confirmAndSubmit("sync-preview", {}))));
    } else if (st === "drift" || st === "error" || st === "partial") {
      const fix = btn(st === "error" ? "重试同步" : "立即修复", "primary sm", () => confirmAndSubmit("sync-run", {}), "wrench");
      fix.disabled = locked;
      const backoffNote = st === "error" && sync.retryAt
        ? "（已连续失败 " + (sync.consecutiveFailures || 1) + " 次，退避至 " + fmtTime(sync.retryAt) + " 自动重试）"
        : "";
      const text = (sync.lastError || (sync.plan && sync.plan.count ? "发现 " + sync.plan.count + " 项远端与本地不一致，将按本地配置同步远端 DNS。" : (sync.sub || "远端与本地不一致"))) + backoffNote;
      banners.push(mk(st === "error" ? "error" : "warn", text, fix, btn("查看差异", "sm ghost", () => openSyncPlanModal())));
    } else if (st === "waiting") {
      const check = btn("立即检查", "primary sm", () => confirmAndSubmit("sync-run", {}), "probe");
      check.disabled = locked;
      banners.push(mk("info", "已写入 Cloudflare / DNS 验证记录，等待证书 active；active 后自动删除临时 CNAME 并切换为优选 A 记录。", check, null));
    } else if (st === "propagating") {
      const check = btn("立即检查解析", "primary sm", () => confirmAndSubmit("sync-run", {}), "probe");
      check.disabled = locked;
      banners.push(mk("info", sync.sub || "已写入 DNS，等待解析生效（TTL 60 秒）；宽限期内不会重复写入。", check, btn("查看差异", "sm ghost", () => openSyncPlanModal())));
    } else if (st === "blocked") {
      const retry = btn("重新同步", "primary sm", () => confirmAndSubmit("sync-run", {}), "sync");
      retry.disabled = locked;
      const text = (sync.sub || "部分资源被阻塞，已跳过写入") + "（常见原因：Cloudflare for SaaS 未启用、Fallback Origin 为 100:: 占位地址、ingress 指向网关端口、DNS zone NS 未委派）";
      banners.push(mk("warn", text, retry, btn("打开设置", "sm ghost", () => setTab("settings"))));
    } else if (st === "pending") {
      const run = btn("立即同步", "primary sm", () => confirmAndSubmit("sync-run", {}), "sync");
      run.disabled = locked;
      const text = (sync.config && sync.config.mode === "notify")
        ? "当前为仅提示模式：已发现差异但不会自动写入远端，点击「立即同步」应用。"
        : (sync.sub || "本地有变更等待同步。");
      banners.push(mk("warn", text, run, btn("预览变更", "sm ghost", () => confirmAndSubmit("sync-preview", {}))));
    }
    const af = sync.autofill || {};
    if (af.hasSuggestion && st !== "auth_expired" && st !== "unlinked" && st !== "syncing" && st !== "discovering") {
      const n = Array.isArray(af.items) ? af.items.filter((it) => it && (it.status === "new" || it.status === "diff")).length : 0;
      if (n > 0) {
        const preview = btn("预览并填充", "primary sm", () => openAutofillModal(), "wand");
        preview.disabled = locked;
        banners.push(mk("info", "账号只读发现 " + n + " 项可自动填充配置（不会自动覆盖本机已有不同配置）。", preview, btn("重新发现", "sm ghost", () => confirmAndSubmit("sync-discover", {}))));
      }
    }
    return banners;
  }

  function buildSyncAccountsCard(s, locked) {
    const card = el("section", "card sync-side-card");
    const head = el("div", "card-head");
    const title = el("h2", "card-title");
    append(title, icon("cloud"), " 账号状态");
    head.append(title, btn("管理", "sm ghost", () => setTab("settings"), "chevron"));
    card.append(head);
    const list = el("div", "acc-compact-list");
    const dnsState = dnsAccountState(s);
    const providers = ["cloudflare", ...dnsState.list.map((a) => a.provider)];
    if (dnsState.list.length === 0) providers.push(dnsState.provider === "cloudflare" ? "clouddns" : dnsState.provider);
    Array.from(new Set(providers)).forEach((provider) => {
      const acc = accountFor(s, provider);
      const row = el("div", "acc-compact-row");
      const isCf = provider === "cloudflare";
      const ic = el("span", "row-icon " + (isCf ? "grad-orange" : "grad-blue"));
      ic.append(icon(isCf ? "cloud" : "globe"));
      const main = el("div", "row-main");
      const titleRow = el("div", "row-title");
      const am = accountStatusMeta(acc);
      append(titleRow, providerLabel(provider) + " ", pill(am.label, am.cls, acc && acc.status === "connected"));
      const zones = acc && Array.isArray(acc.zones) && acc.zones.length ? acc.zones.map((z) => z.name).slice(0, 3).join(" / ") : "";
      const subText = acc
        ? ((acc.authType === "api" ? "API 凭据" : "API Token") + (acc.label ? " · " + acc.label : "") + (zones ? " · " + zones : ""))
        : "尚未登录账号";
      append(main, titleRow, el("div", "row-sub", subText));
      const actionBtn = (!acc || acc.status === "expired")
        ? btn(acc ? "重新登录" : "登录", "primary sm", () => openConnectModal(provider), "globe")
        : btn("重新登录", "sm ghost", () => openConnectModal(provider), "globe");
      actionBtn.disabled = locked;
      row.append(ic, main, actionBtn);
      list.append(row);
    });
    card.append(list);
    const foot = el("div", "card-foot-link");
    foot.append(btn("账号与登录设置", "sm ghost", () => setTab("settings"), "chevron"));
    card.append(foot);
    return card;
  }

  function buildSyncAutofillCard(s, locked) {
    const sync = s.sync || {};
    const af = sync.autofill || {};
    const st = sync.status || "unlinked";
    const card = el("section", "card sync-side-card");
    const head = el("div", "card-head");
    const title = el("h2", "card-title");
    append(title, icon("wand"), " 自动填充来源");
    head.append(title, pill("只读发现", "blue"));
    card.append(head);
    const evidence = Array.isArray(af.evidence) ? af.evidence : [];
    const items = Array.isArray(af.items) ? af.items : [];
    if (evidence.length) {
      const evList = el("div", "evidence-list");
      evidence.slice(0, 4).forEach((ev) => {
        const row = el("div", "evidence-item");
        const top = el("div", "evidence-top");
        append(top, el("span", "evidence-label", ev.label || ev.field || ""), el("span", "mono", fmtAnyValue(ev.value)));
        row.append(top);
        if (ev.detail) row.append(el("div", "evidence-detail", ev.detail));
        evList.append(row);
      });
      card.append(evList);
      if (Array.isArray(af.errors) && af.errors.length) {
        card.append(el("p", "hint", "部分资源读取失败（已降级）：" + af.errors[0].message));
      }
      if (af.discoveredAt) card.append(el("p", "hint", "最近发现：" + agoText(af.discoveredAt)));
    } else {
      card.append(el("p", "hint", st === "unlinked"
        ? "登录 Cloudflare 与 DNS 账号后，将只读发现 zone、隧道、DNS 记录并生成自动填充建议。"
        : "尚未读取到可自动填充的资源；点击「预览自动填充」开始只读发现。"));
    }
    const row = el("div", "row sync-side-actions");
    if (af.hasSuggestion && items.length) {
      const preview = btn("预览自动填充", "primary sm", () => openAutofillModal(), "wand");
      preview.disabled = locked || st === "discovering" || st === "syncing";
      row.append(preview);
    } else {
      const discover = btn(st === "discovering" ? "发现中…" : "预览自动填充", "primary sm", () => confirmAndSubmit("sync-discover", {}), "wand");
      discover.disabled = locked || st === "discovering" || st === "syncing";
      row.append(discover);
    }
    const run = btn("立即对账", "sm", () => confirmAndSubmit("sync-run", {}), "sync");
    run.disabled = locked || st === "syncing" || st === "discovering";
    row.append(run);
    card.append(row);
    card.append(el("p", "hint", "不保存云端备份，账号信息只留本机；模型白名单 / 别名 / ph- 密钥仅本机不同步。"));
    const foot = el("div", "card-foot-link");
    foot.append(btn("自动填充规则", "sm ghost", () => setTab("settings"), "chevron"));
    card.append(foot);
    return card;
  }

  function buildSyncRulesSummary(s) {
    const sync = s.sync || {};
    const cfg = sync.config || {};
    const scopes = cfg.scopes || {};
    const enabledScopes = SYNC_SCOPE_META.filter((x) => scopes[x.key] !== false).map((x) => x.title);
    const card = el("section", "card sync-side-card");
    const head = el("div", "card-head");
    const title = el("h2", "card-title");
    append(title, icon("settings"), " 同步规则摘要");
    head.append(title, pill(cfg.enabled === false ? "自动同步关闭" : (cfg.mode === "notify" ? "仅提示" : "自动同步"), cfg.enabled === false ? "" : (cfg.mode === "notify" ? "warn" : "ok")));
    card.append(head);
    const dl = el("div", "rule-summary");
    const add = (k, v) => {
      const r = el("div", "rule-row");
      append(r, el("span", null, k), el("b", null, v));
      dl.append(r);
    };
    add("同步模式", cfg.mode === "notify" ? "仅提示（不自动写入）" : "自动同步（本地改动自动推送）");
    add("巡检间隔", fmtInterval(cfg.intervalSec || 300));
    add("同步范围", enabledScopes.length ? enabledScopes.join("、") : "未选择");
    add("自动刷新优选 IP", cfg.autoRefreshPreferred ? "开启" : "关闭");
    add("同步窗口", cfg.window && cfg.window.enabled ? (cfg.window.start + " – " + cfg.window.end) : "全天（未限制）");
    add("写入限速", (Number.isFinite(Number(cfg.writeGapMs)) ? Number(cfg.writeGapMs) : 60) + " ms / 次");
    card.append(dl);
    const foot = el("div", "card-foot-link");
    foot.append(btn("打开设置", "sm ghost", () => setTab("settings"), "chevron"));
    card.append(foot);
    return card;
  }

  function buildSyncResourcesCard(s, locked) {
    const sync = s.sync || {};
    const st = sync.status || "unlinked";
    const all = Array.isArray(sync.resources) ? sync.resources : [];
    const card = el("section", "card sync-resources-card");
    const head = el("div", "card-head");
    const left = el("div");
    const title = el("h2", "card-title");
    append(title, icon("server"), " 托管资源与解析同步");
    const synced = all.filter((r) => r && r.status === "synced").length;
    append(left, title, el("p", "card-sub", all.length ? "共 " + all.length + " 项 · 已同步 " + synced + " 项" : "尚未生成托管资源计划"));
    const right = el("div", "row");
    const previewBtn = btn("预览变更", "sm ghost", () => confirmAndSubmit("sync-preview", {}), "eye");
    previewBtn.disabled = locked || st === "syncing" || st === "discovering";
    right.append(previewBtn);
    head.append(left, right);
    card.append(head);
    if (!all.length) {
      card.append(el("div", "empty", st === "unlinked"
        ? "连接 Cloudflare 与 DNS 账号后，这里会列出主域名、ingress、SaaS 与优选入口 A 记录的同步状态。"
        : "暂无托管资源；点击「预览变更」或「立即同步」生成差异计划。"));
      return card;
    }
    const showAll = state.syncShowAll || all.length <= 12;
    const shown = showAll ? all : all.slice(0, 12);
    const groups = new Map();
    shown.forEach((r) => {
      const g = r.group || (r.provider === "cloudflare" ? "Cloudflare" : providerLabel(r.provider || "clouddns"));
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(r);
    });
    groups.forEach((list, groupName) => {
      const sec = el("div", "res-group");
      sec.append(el("div", "res-group-title", groupName));
      list.forEach((r) => {
        const meta = resourceStatusMeta(r);
        const row = el("div", "res-row");
        const main = el("div", "res-row-main");
        const titleRow = el("div", "res-row-title");
        append(titleRow,
          el("span", "res-name mono", r.name || "—"),
          pill(r.recordType || "", ""),
          pill(meta.label, meta.cls)
        );
        if (r.managed) {
          const lock = el("span", "res-managed");
          lock.title = "Hub 托管记录";
          lock.append(icon("lock"));
          titleRow.append(lock);
        }
        main.append(titleRow);
        const desiredStr = typeof r.desired === "string" ? r.desired : fmtAnyValue(r.desired);
        const actualStr = typeof r.actual === "string" ? r.actual : fmtAnyValue(r.actual);
        const isDiff = ["drift", "pending", "conflict", "error"].includes(r.status);
        const valBox = el("div", "res-vals mono");
        valBox.append(el("div", "res-val", "期望：" + (desiredStr || "—")));
        valBox.append(el("div", "res-val" + (isDiff ? " diff" : ""), "实际：" + (actualStr || "—")));
        main.append(valBox);
        if (r.message) main.append(el("div", "res-message", r.message));
        row.append(main);

        const acts = el("div", "res-actions");
        const policySel = el("select", "input select-inline res-policy");
        policySel.setAttribute("aria-label", "资源同步策略");
        policySel.title = "按资源粒度的同步策略：自动 / 仅提示 / 暂停自动写入";
        [["auto", "策略：自动"], ["notify", "策略：仅提示"], ["manual", "策略：暂停自动"]].forEach(([val, label]) => {
          const o = el("option", null, label);
          o.value = val;
          if ((r.policy || "auto") === val) o.selected = true;
          policySel.append(o);
        });
        policySel.disabled = locked;
        policySel.addEventListener("change", () => {
          submitAction("sync-resource", { key: r.key, op: "policy", policy: policySel.value });
        });
        acts.append(policySel);
        if (r.status === "conflict" || r.status === "pending_delete") {
          const view = btn(r.status === "conflict" ? "确认接管" : "确认清理", "sm primary", () => openSyncPlanModal(), "eye");
          view.disabled = locked;
          acts.append(view);
        } else if (r.status === "drift" || r.status === "pending" || r.status === "error") {
          const fix = btn(r.status === "error" ? "重试" : "修复", "sm", () => confirmAndSubmit("sync-resource", { key: r.key, op: "sync" }, {
            title: "同步该资源？",
            body: "将按本机期望写入远端：" + (desiredStr || r.name || "") + (r.managed ? "。" : "（未托管记录确认后接管）。"),
            okLabel: "同步",
          }), "wrench");
          fix.disabled = locked || st === "syncing" || st === "discovering";
          acts.append(fix);
        }
        if (r.managed) {
          const release = btn("释放", "sm ghost", () => confirmAndSubmit("sync-resource", { key: r.key, op: "release" }, {
            title: "释放该托管记录？",
            body: "仅解除本机托管标记，不会删除远端记录。",
            okLabel: "释放",
            danger: true,
          }));
          release.disabled = locked;
          acts.append(release);
        }
        if (acts.childNodes.length) row.append(acts);
        sec.append(row);
      });
      card.append(sec);
    });
    if (all.length > 12) {
      card.append(btn(showAll ? "收起部分资源" : "展开全部 " + all.length + " 项", "sm ghost", () => {
        state.syncShowAll = !state.syncShowAll;
        render();
      }, "chevron"));
    }
    return card;
  }

  function buildSyncHistoryCard(s) {
    const sync = s.sync || {};
    const all = Array.isArray(sync.history) ? sync.history : [];
    const card = el("section", "card sync-history-card");
    const head = el("div", "card-head");
    const left = el("div");
    const title = el("h2", "card-title");
    append(title, icon("clock"), " 最近同步记录");
    append(left, title, el("p", "card-sub", all.length ? "共 " + all.length + " 条 · 最近一次 " + agoText(all[0].at) : "暂无同步历史"));
    const right = el("div", "row");
    right.append(btn("拓扑 / 排障文档", "sm ghost", () => {
      if (requests.status().locked) { toast("请先确认上一次请求的状态"); return; }
      state.wantTopology = true;
      submitAction("sync-topology", {});
    }, "server"));
    if (all.length > 5) {
      right.append(btn(state.syncHistoryAll ? "收起" : "查看全部", "sm ghost", () => {
        state.syncHistoryAll = !state.syncHistoryAll;
        render();
      }));
    }
    head.append(left, right);
    card.append(head);
    if (!all.length) {
      card.append(el("div", "empty", "完成首次同步后，这里会记录每次同步、漂移修复与自动填充的结果。"));
      return card;
    }
    const list = el("div", "hist-list");
    const rows = state.syncHistoryAll ? all : all.slice(0, 5);
    rows.forEach((h) => {
      const meta = syncMeta(h.status || "synced");
      const row = el("div", "hist-row");
      const main = el("div", "hist-main");
      const top = el("div", "hist-title");
      append(top,
        pill(meta.label, meta.cls),
        el("b", null, SYNC_TRIGGER_LABELS[h.trigger] || h.trigger || "同步"),
        el("span", "hist-msg", h.message || (h.changes ? "变更 " + h.changes + " 项" : ""))
      );
      const sub = [];
      if (h.changes) sub.push("变更 " + h.changes + " 项");
      if (h.conflicts) sub.push("冲突 " + h.conflicts + " 项");
      if (h.errors) sub.push("错误 " + h.errors + " 项");
      if (h.durationMs != null) sub.push("耗时 " + fmtMs(h.durationMs));
      main.append(top);
      if (sub.length) main.append(el("div", "hist-meta", sub.join(" · ")));
      const side = el("div", "hist-side");
      side.append(el("span", "time", fmtTime(h.at)));
      if (h.rolledBackAt) {
        side.append(pill("已回滚", ""));
      } else if (h.rollbackable && /^run_/.test(String(h.id || ""))) {
        const rb = btn("回滚", "sm ghost", () => confirmAndSubmit("sync-rollback", { runId: h.id }, {
          title: "回滚本次同步？",
          body: "将把本次运行修改的托管记录恢复到运行前状态（仅当记录仍处于本次写入后的状态且仍托管）；回滚本身会记一次手动同步。",
          okLabel: "回滚",
          danger: true,
        }));
        rb.disabled = requests.status().locked;
        side.append(rb);
      } else if (h.rollbackReason) {
        const note = el("span", "hist-no-rb", "不可回滚");
        note.title = h.rollbackReason;
        side.append(note);
      }
      row.append(main, side);
      list.append(row);
    });
    card.append(list);
    return card;
  }

  function renderSync(panel, s) {
    const sync = s.sync || {};
    const st = sync.status || "unlinked";
    const meta = syncMeta(st);
    const locked = requests.status().locked;

    const hero = el("section", "sync-hero");
    const heroLeft = el("div", "sync-hero-left");
    const eyebrow = el("div", "sync-eyebrow");
    append(eyebrow, icon("sync"), " 账号与自动同步");
    const h3 = el("h3", null, sync.headline || meta.label);
    const sub = el("p", "sync-hero-sub", sync.sub || "登录 Cloudflare 与 DNS 账号后自动填充并同步设置；账号信息只保存在本机、不上传云端。");
    const metaRow = el("div", "sync-hero-meta");
    append(metaRow,
      pill(meta.label, meta.cls, st === "synced" ? "pulse" : false),
      el("span", "sync-meta-text", sync.lastSyncAt ? "上次同步 " + agoText(sync.lastSyncAt) : "尚未同步"),
      sync.nextCheckAt ? el("span", "sync-meta-text", "下次巡检 " + fmtTime(sync.nextCheckAt)) : null
    );
    const actions = el("div", "row sync-hero-actions");
    const previewBtn = btn("预览变更", "sm", () => confirmAndSubmit("sync-preview", {}), "eye");
    previewBtn.disabled = locked || st === "syncing" || st === "discovering";
    actions.append(
      primarySyncButton(s, "primary"),
      previewBtn,
      btn("同步设置", "sm ghost", () => setTab("settings"), "settings")
    );
    heroLeft.append(eyebrow, h3, sub, metaRow, actions);
    hero.append(heroLeft, buildSyncTopo(s));
    panel.append(hero);

    buildSyncBanners(s, locked).forEach((b) => panel.append(b));

    const grid = el("div", "sync-grid");
    grid.append(buildSyncResourcesCard(s, locked));
    const side = el("div", "sync-side");
    side.append(
      buildSyncAccountsCard(s, locked),
      buildSyncAutofillCard(s, locked),
      buildSyncRulesSummary(s)
    );
    grid.append(side);
    panel.append(grid);
    panel.append(buildSyncHistoryCard(s));
  }

  // ---------- 设置 ----------

  function settingSwitchRow(title, desc, checked, onToggle, disabled) {
    const row = el("div", "switch-row");
    const info = el("div");
    append(info, el("b", null, title), el("span", null, desc));
    row.append(info, switchEl(!!checked, onToggle, title, disabled));
    return row;
  }

  function saveSyncConfig(patch) {
    if (requests.status().locked) { toast("请先确认上一次请求的状态"); return; }
    submitAction("sync-config", patch);
  }

  function renderSettings(panel, s) {
    const locked = requests.status().locked;
    const sync = s.sync || {};
    const cfg = sync.config || {};
    const scopes = cfg.scopes || {};
    const afCfg = cfg.autofill || {};

    // 标题栏：右侧盾牌图标按钮打开安全边界弹窗（不在页面平铺两张边界卡片）
    const headRow = el("div", "settings-head");
    const headText = el("div");
    append(headText, el("h2", null, "设置"), el("p", null, "账号登录、同步规则与自动填充规则集中在这里；账号信息与凭据仅保存在本机。"));
    const shieldBtn = el("button", "icon-orb");
    shieldBtn.type = "button";
    shieldBtn.id = "ph-security-btn";
    shieldBtn.setAttribute("aria-label", "本地凭据与同步边界");
    shieldBtn.title = "本地凭据与同步边界";
    shieldBtn.append(icon("shield"));
    shieldBtn.addEventListener("click", openSecurityModal);
    headRow.append(headText, shieldBtn);
    panel.append(headRow);

    // 1. 账号与登录
    const accCard = el("section", "card");
    const accHead = el("div", "card-head");
    const accLeft = el("div");
    const accTitle = el("h2", "card-title");
    append(accTitle, icon("shield"), " 账号与登录");
    append(accLeft, accTitle, el("p", "card-sub", "登录 Cloudflare 与 DNS 账号（ClouDNS / DNSPod / 阿里云 DNS / DigitalOcean）后，只读发现账号资源并自动填充本机配置；换电脑只需各自登录同一账号即可恢复。"));
    const wizardBtn = btn("首次连接向导", "sm tonal", openWizardModal, "wand");
    wizardBtn.disabled = locked;
    accHead.append(accLeft, wizardBtn);
    accCard.append(accHead);

    const accGrid = el("div", "settings-accounts");
    ["cloudflare", "clouddns", "dnspod", "aliyun", "digitalocean"].forEach((provider) => {
      const acc = accountFor(s, provider);
      const providerAccs = syncAccounts(s).filter((a) => a && a.provider === provider);
      const am = accountStatusMeta(acc);
      const card = el("div", "acc-card");
      const cHead = el("div", "acc-card-head");
      const cTitle = el("div", "acc-card-title");
      const badge = el("span", "acc-provider-icon " + (provider === "cloudflare" ? "tone-orange" : "tone-blue"));
      badge.append(icon(provider === "cloudflare" ? "cloud" : "globe"));
      cTitle.append(badge);
      const nameWrap = el("div");
      const authText = acc ? (acc.authType === "api" ? "API 凭据" : "API Token") : "";
      const defaultAuth = provider === "cloudflare" ? "API Token"
        : provider === "clouddns" ? "API 凭据（主/子账号）"
          : provider === "dnspod" ? "API Token（ID,Token）"
            : provider === "aliyun" ? "RAM AccessKey"
              : "Personal Access Token";
      append(nameWrap, el("b", null, providerLabel(provider)), el("span", "muted", authText || defaultAuth));
      cTitle.append(nameWrap);
      cHead.append(cTitle, pill(am.label, am.cls, acc && acc.status === "connected"));
      card.append(cHead);

      const body = el("div", "acc-card-body");
      if (acc) {
        body.append(el("div", "acc-line", "账号：" + (acc.label || providerLabel(provider))));
        const zones = Array.isArray(acc.zones) && acc.zones.length ? acc.zones.map((z) => z.name).join(" / ") : "未读取到 zone";
        body.append(el("div", "acc-line", "Zone：" + zones));
        if (providerAccs.length > 1) {
          body.append(el("div", "acc-line muted", "共 " + providerAccs.length + " 个 " + providerLabel(provider) + " 账号（可在下方「账号与 Zone 绑定」选择用于同步的账号）："));
          providerAccs.slice(1).forEach((extra) => {
            const exRow = el("div", "acc-line");
            const ez = Array.isArray(extra.zones) && extra.zones.length ? extra.zones.map((z) => z.name).slice(0, 3).join(" / ") : "无 zone";
            exRow.append(el("span", null, "附加账号：" + (extra.label || extra.id) + "（" + accountStatusMeta(extra).label + " · " + ez + "）"));
            const exBtn = btn("断开", "sm ghost", () => confirmAndSubmit("sync-account", { accountId: extra.id, op: "disconnect" }, {
              title: "断开附加账号？",
              body: "将删除该账号在本机保存的登录凭据；远端 DNS 记录与托管台账保留。",
              okLabel: "断开账号",
              danger: true,
            }), "trash");
            exBtn.disabled = locked;
            exRow.append(exBtn);
            body.append(exRow);
          });
        }
      } else {
        body.append(el("div", "acc-line muted", "尚未登录；登录后凭据只保存在本机 ~/.config/magpie/portal-hub-accounts.json。"));
      }
      const tags = el("div", "acc-tags");
      (provider === "cloudflare"
        ? ["Zone 读取", "DNS 编辑", "Tunnel 管理", "SaaS / SSL"]
        : provider === "clouddns"
          ? ["Zone / NS 查询", "A / TXT 记录读写", "优选入口同步"]
          : provider === "dnspod"
            ? ["域名 / 记录读写", "优选入口同步", "TTL ≥ 600"]
            : provider === "aliyun"
              ? ["云解析读写", "优选入口同步", "TTL ≥ 600"]
              : ["Domains / Records 读写", "优选入口同步", "TTL ≥ 30"]
      ).forEach((t) => tags.append(pill(t, "")));
      body.append(tags);
      if (acc) {
        body.append(el("div", "acc-line muted", "上次校验：" + (acc.lastVerifiedAt ? fmtTime(acc.lastVerifiedAt) : "—")
          + (Array.isArray(acc.scopes) && acc.scopes.length ? " · 权限：" + acc.scopes.slice(0, 4).join(" / ") : "")));
      }
      if (acc && acc.error) body.append(el("div", "acc-error", "错误：" + acc.error));
      card.append(body);

      const acts = el("div", "acc-card-actions");
      if (!acc) {
        const login = btn("登录 " + providerLabel(provider), "primary sm", () => openConnectModal(provider), provider === "cloudflare" ? "globe" : "cloud");
        login.disabled = locked;
        acts.append(login);
      } else {
        const relogin = btn("重新登录", acc.status === "expired" ? "primary sm" : "sm", () => openConnectModal(provider), "globe");
        relogin.disabled = locked;
        acts.append(relogin);
        if (acc.status === "expired") {
          const retry = btn("重试校验", "sm", () => confirmAndSubmit("sync-account", { accountId: acc.id, op: "reconnect" }), "probe");
          retry.disabled = locked;
          acts.append(retry);
        }
        const disconnect = btn("断开", "sm danger", () => confirmAndSubmit("sync-account", { accountId: acc.id, op: "disconnect" }, {
          title: "断开 " + providerLabel(provider) + " 账号？",
          body: "将删除本机保存的登录凭据并停止自动同步；远端 DNS 记录与托管台账保留，不会自动删除。",
          okLabel: "断开账号",
          danger: true,
        }), "trash");
        disconnect.disabled = locked;
        acts.append(disconnect);
        const addMore = btn("添加其他账号", "sm ghost", () => confirmAndSubmit("sync-connect", {
          provider,
          mode: provider === "cloudflare" ? "token" : "credentials",
        }), "globe");
        addMore.disabled = locked;
        acts.append(addMore);
      }
      card.append(acts);
      accGrid.append(card);
    });
    accCard.append(accGrid);
    accCard.append(el("p", "hint", "登录凭据只保存在本机 ~/.config/magpie/portal-hub-accounts.json（权限 0600），不上传云端；点击右上角盾牌图标查看完整边界。"));
    panel.append(accCard);

    // 2. 同步规则
    const ruleCard = el("section", "card");
    const rHead = el("div", "card-head");
    const rLeft = el("div");
    const rTitle = el("h2", "card-title");
    append(rTitle, icon("sync"), " 同步规则");
    append(rLeft, rTitle, el("p", "card-sub", "本机是唯一事实来源；开启后本地域名、ingress 与优选 IP 变更会自动写入远端 DNS / SaaS，并定时巡检修复漂移。"));
    rHead.append(rLeft, pill(cfg.enabled === false ? "已关闭" : (cfg.mode === "notify" ? "仅提示模式" : "自动同步中"), cfg.enabled === false ? "" : (cfg.mode === "notify" ? "warn" : "ok")));
    ruleCard.append(rHead);

    ruleCard.append(settingSwitchRow(
      "自动同步总开关",
      "关闭后账号保持连接但不自动写入远端，仍可手动点击「立即同步」。",
      cfg.enabled !== false,
      () => saveSyncConfig({ enabled: !(cfg.enabled !== false) }),
      locked
    ));
    ruleCard.append(settingSwitchRow(
      "仅提示模式",
      "发现远端差异时只在同步页提示并等待确认，不自动写入远端。",
      cfg.mode === "notify",
      () => saveSyncConfig({ mode: cfg.mode === "notify" ? "auto" : "notify" }),
      locked
    ));
    ruleCard.append(settingSwitchRow(
      "巡检发现更优 IP 自动刷新",
      "巡检发现更优 IP 时自动更新本机 preferredIps 并同步远端 DNS（默认关闭）。",
      cfg.autoRefreshPreferred === true,
      () => saveSyncConfig({ autoRefreshPreferred: !(cfg.autoRefreshPreferred === true) }),
      locked
    ));

    const intervalRow = el("div", "switch-row");
    const intervalInfo = el("div");
    append(intervalInfo, el("b", null, "定时巡检间隔"), el("span", null, "定期读取远端 DNS / SaaS 状态，发现漂移时按同步模式处理（60–3600 秒）。"));
    const intervalSel = el("select", "input select-inline");
    intervalSel.setAttribute("aria-label", "定时巡检间隔");
    [[60, "1 分钟"], [300, "5 分钟"], [900, "15 分钟"], [1800, "30 分钟"], [3600, "60 分钟"]].forEach(([val, label]) => {
      const o = el("option", null, label);
      o.value = String(val);
      if (Number(cfg.intervalSec || 300) === val) o.selected = true;
      intervalSel.append(o);
    });
    intervalSel.disabled = locked;
    intervalSel.addEventListener("change", () => saveSyncConfig({ intervalSec: Number(intervalSel.value) }));
    intervalRow.append(intervalInfo, intervalSel);
    ruleCard.append(intervalRow);

    // 同步窗口与写入限速（P2）
    ruleCard.append(settingSwitchRow(
      "同步窗口",
      "仅在设定时间段内执行自动同步与巡检；窗口外延后到下一次窗口开始，手动同步不受限制（支持跨午夜）。",
      !!(cfg.window && cfg.window.enabled),
      () => saveSyncConfig({
        window: {
          enabled: !(cfg.window && cfg.window.enabled),
          start: (cfg.window && cfg.window.start) || "00:00",
          end: (cfg.window && cfg.window.end) || "23:59",
        },
      }),
      locked
    ));
    if (cfg.window && cfg.window.enabled) {
      const winRow = el("div", "switch-row");
      const winInfo = el("div");
      append(winInfo, el("b", null, "窗口时间段"), el("span", null, "开始 / 结束时间（HH:MM）；开始晚于结束表示跨午夜。"));
      const winCtrl = el("div", "row");
      const startInput = el("input", "input mono");
      startInput.type = "time";
      startInput.value = cfg.window.start || "00:00";
      startInput.disabled = locked;
      startInput.setAttribute("aria-label", "同步窗口开始时间");
      const endInput = el("input", "input mono");
      endInput.type = "time";
      endInput.value = cfg.window.end || "23:59";
      endInput.disabled = locked;
      endInput.setAttribute("aria-label", "同步窗口结束时间");
      const saveWin = () => saveSyncConfig({ window: { enabled: true, start: startInput.value || "00:00", end: endInput.value || "23:59" } });
      startInput.addEventListener("change", saveWin);
      endInput.addEventListener("change", saveWin);
      winCtrl.append(startInput, endInput);
      winRow.append(winInfo, winCtrl);
      ruleCard.append(winRow);
    }
    const gapRow = el("div", "switch-row");
    const gapInfo = el("div");
    append(gapInfo, el("b", null, "写入限速间隔"), el("span", null, "同一轮同步内相邻远端写操作的最小间隔（毫秒），避免触发服务商限流。"));
    const gapSel = el("select", "input select-inline");
    gapSel.setAttribute("aria-label", "写入限速间隔");
    [[0, "不限速"], [60, "60 ms"], [120, "120 ms"], [250, "250 ms"], [500, "500 ms"], [1000, "1000 ms"]].forEach(([val, label]) => {
      const o = el("option", null, label);
      o.value = String(val);
      if ((Number.isFinite(Number(cfg.writeGapMs)) ? Number(cfg.writeGapMs) : 60) === val) o.selected = true;
      gapSel.append(o);
    });
    gapSel.disabled = locked;
    gapSel.addEventListener("change", () => saveSyncConfig({ writeGapMs: Number(gapSel.value) }));
    gapRow.append(gapInfo, gapSel);
    ruleCard.append(gapRow);

    // 多账号 / 多 zone 绑定（P2）
    const allAccs = syncAccounts(s);
    if (allAccs.length) {
      const bindings = sync.bindings || {};
      const cfAccs = allAccs.filter((a) => a.provider === "cloudflare");
      const dnsAccs = allAccs.filter((a) => a.provider !== "cloudflare");
      const bindBlock = el("div", "setting-block");
      bindBlock.append(el("div", "setting-block-title", "账号与 Zone 绑定"), el("p", "hint", "多账号 / 多 zone 时，选择用于同步的 Cloudflare 账号与 DNS 账号，以及对应的 zone；未显式绑定时使用首个已连接账号。"));
      const bindRow = el("div", "row bind-grid");
      const mkSelect = (labelText, options, current, onPick) => {
        const wrap = el("label", "bind-item");
        wrap.append(el("span", "muted", labelText));
        const sel = el("select", "input select-inline");
        options.forEach(([val, text]) => {
          const o = el("option", null, text);
          o.value = val;
          if (String(current || "") === String(val)) o.selected = true;
          sel.append(o);
        });
        sel.disabled = locked;
        sel.addEventListener("change", () => onPick(sel.value));
        wrap.append(sel);
        return wrap;
      };
      if (cfAccs.length) {
        const curCf = cfAccs.find((a) => a.id === bindings.cloudflareAccountId) || cfAccs.find((a) => a.status === "connected") || cfAccs[0];
        bindRow.append(mkSelect("Cloudflare 账号", cfAccs.map((a) => [a.id, (a.label || "Cloudflare") + (a.status === "connected" ? "" : "（未连接）")]), curCf && curCf.id, (id) => {
          saveSyncConfig({ bindings: { cloudflareAccountId: id, zoneId: "", zoneName: "" } });
        }));
        const zones = (curCf && Array.isArray(curCf.zones)) ? curCf.zones : [];
        if (zones.length) {
          const curZone = zones.find((z) => (z.id && z.id === bindings.zoneId) || z.name === bindings.zoneName) || zones[0];
          bindRow.append(mkSelect("Cloudflare Zone", zones.map((z) => [z.name, z.name]), curZone && curZone.name, (name) => {
            const z = zones.find((x) => x.name === name);
            saveSyncConfig({ bindings: { zoneId: (z && z.id) || "", zoneName: name } });
          }));
        }
      }
      if (dnsAccs.length) {
        const curDns = dnsAccs.find((a) => a.id === bindings.dnsAccountId) || dnsAccs.find((a) => a.provider === bindings.dnsProvider) || dnsAccs.find((a) => a.status === "connected") || dnsAccs[0];
        bindRow.append(mkSelect("DNS 账号", dnsAccs.map((a) => [a.id, providerLabel(a.provider) + " · " + (a.label || a.id)]), curDns && curDns.id, (id) => {
          const a = dnsAccs.find((x) => x.id === id);
          saveSyncConfig({ bindings: { dnsAccountId: id, dnsProvider: a ? a.provider : "", dnsZone: "" } });
        }));
        const dzones = (curDns && Array.isArray(curDns.zones)) ? curDns.zones : [];
        if (dzones.length) {
          const curDz = dzones.find((z) => z.name === bindings.dnsZone) || dzones[0];
          bindRow.append(mkSelect("DNS Zone", dzones.map((z) => [z.name, z.name]), curDz && curDz.name, (name) => {
            saveSyncConfig({ bindings: { dnsZone: name } });
          }));
        }
      }
      bindBlock.append(bindRow);
      ruleCard.append(bindBlock);
    }

    const scopeBlock = el("div", "setting-block");
    scopeBlock.append(el("div", "setting-block-title", "同步范围"), el("p", "hint", "选择需要同步到远端的资源类别；未勾选的类别保持仅本机。"));
    const scopeGrid = el("div", "scope-grid");
    SYNC_SCOPE_META.forEach((sc) => {
      const enabled = scopes[sc.key] !== false;
      const label = el("label", "scope-item" + (enabled ? " on" : ""));
      const cb = el("input");
      cb.type = "checkbox";
      cb.checked = enabled;
      cb.disabled = locked;
      cb.addEventListener("change", () => {
        const next = {};
        SYNC_SCOPE_META.forEach((x) => { next[x.key] = scopes[x.key] !== false; });
        next[sc.key] = !!cb.checked;
        saveSyncConfig({ scopes: next });
      });
      const text = el("span", "scope-text");
      append(text, el("b", null, sc.title), el("span", null, sc.desc));
      label.append(cb, text);
      scopeGrid.append(label);
    });
    scopeBlock.append(scopeGrid);
    ruleCard.append(scopeBlock);
    ruleCard.append(el("p", "hint", "托管边界：只管理 Hub 接管的记录；未托管记录首次同名不同值需确认接管，删除托管记录也需确认；不同步白名单、别名与 ph- 密钥。"));
    panel.append(ruleCard);

    // 3. 自动填充规则
    const afCard = el("section", "card");
    const aHead = el("div", "card-head");
    const aLeft = el("div");
    const aTitle = el("h2", "card-title");
    append(aTitle, icon("wand"), " 自动填充规则");
    append(aLeft, aTitle, el("p", "card-sub", "登录 Cloudflare / DNS 账号后，只读发现账号现有资源并填充本机配置；本机是唯一事实来源，不上传配置、不保存云端备份。"));
    aHead.append(aLeft, pill(afCfg.autoFillOnLogin !== false ? "登录后自动发现" : "仅手动发现", afCfg.autoFillOnLogin !== false ? "blue" : ""));
    afCard.append(aHead);

    afCard.append(settingSwitchRow(
      "登录后自动发现并填充",
      "账号登录成功后立即只读读取 zone、隧道、DNS 记录并展示可填充预览（不修改远端）。",
      afCfg.autoFillOnLogin !== false,
      () => saveSyncConfig({ autofill: { autoFillOnLogin: !(afCfg.autoFillOnLogin !== false), adoptMatching: afCfg.adoptMatching !== false } }),
      locked
    ));
    afCard.append(settingSwitchRow(
      "发现与期望匹配的已有记录自动标记为 Hub 托管",
      "免去重复确认；仅在远端记录与本地期望完全一致时写入托管台账，不改远端。",
      afCfg.adoptMatching !== false,
      () => saveSyncConfig({ autofill: { autoFillOnLogin: afCfg.autoFillOnLogin !== false, adoptMatching: !(afCfg.adoptMatching !== false) } }),
      locked
    ));
    afCard.append(settingSwitchRow(
      "首次遇到同名不同值记录需确认接管",
      "固定开启：未托管记录不会被自动覆盖，首次需勾选确认接管一次。",
      true,
      null,
      true
    ));

    const mapBox = el("div", "modal-callout");
    mapBox.append(
      el("b", null, "发现来源映射"),
      el("div", "callout-line", "Cloudflare zone / 命名隧道 / DNS CNAME → 主域名、隧道绑定、ingress 规则"),
      el("div", "callout-line", "DNS 账号（ClouDNS / DNSPod / 阿里云 DNS 或同账号 CF DNS）zone / NS / A 记录 → 优选入口与优选 IP 列表"),
      el("div", "callout-line", "模型白名单 / 别名 / ph- 密钥仅留本机，不从账号发现也不同步；不保存任何云端配置备份。")
    );
    afCard.append(mapBox);

    const afActs = el("div", "row settings-actions");
    const af = sync.autofill || {};
    const hasAf = af.hasSuggestion && Array.isArray(af.items) && af.items.length > 0;
    const preview = btn(hasAf ? "预览自动填充" : "发现并预览", "primary sm", () => {
      if (hasAf) openAutofillModal();
      else confirmAndSubmit("sync-discover", {});
    }, "wand");
    preview.disabled = locked || sync.status === "discovering";
    const reDiscover = btn("重新发现", "sm", () => confirmAndSubmit("sync-discover", {}), "probe");
    reDiscover.disabled = locked || sync.status === "discovering";
    afActs.append(preview, reDiscover);
    afCard.append(afActs);
    panel.append(afCard);
  }

  // ---------- 静态事件与启动 ----------

  function bindStaticHandlers() {
    for (const b of document.querySelectorAll(".tab")) {
      b.addEventListener("click", () => setTab(b.dataset.tab));
    }
    $("ph-refresh").addEventListener("click", async () => {
      await loadSnapshot();
      toast("已刷新快照");
    });
    const notifBtnEl = $("ph-notif-btn");
    if (notifBtnEl) notifBtnEl.addEventListener("click", openNotificationsModal);
    $("ph-open-panel").addEventListener("click", async () => {
      await confirmAndSubmit("open-panel", {});
    });
    $("ph-hero-copy").addEventListener("click", () => {
      const url = primaryCallUrl(state.snapshot);
      copyText(url, "已复制调用地址");
    });
    $("ph-hero-probe").addEventListener("click", async () => {
      await confirmAndSubmit("probe", {});
    });
    $("ph-pending-check").addEventListener("click", async () => {
      await loadSnapshot();
      toast("已重新读取快照");
    });
    $("ph-pending-dismiss").addEventListener("click", () => {
      if (requests.dismissExpired()) {
        toast("已解除过期请求锁定");
        render();
      } else {
        toast("请求仍在等待结果");
      }
    });

    $("ph-confirm-ok").addEventListener("click", () => finishConfirm(true));
    $("ph-confirm-cancel").addEventListener("click", () => finishConfirm(false));
    $("ph-confirm-modal").addEventListener("click", (e) => {
      if (e.target === $("ph-confirm-modal")) finishConfirm(false);
    });

    $("ph-input-ok").addEventListener("click", () => finishInput($("ph-input-value").value));
    $("ph-input-cancel").addEventListener("click", () => finishInput(null));
    $("ph-input-modal").addEventListener("click", (e) => {
      if (e.target === $("ph-input-modal")) finishInput(null);
    });
    $("ph-input-value").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        finishInput($("ph-input-value").value);
      }
    });

    $("ph-secret-close").addEventListener("click", closeSecretModal);
    $("ph-secret-modal").addEventListener("click", (e) => {
      if (e.target === $("ph-secret-modal")) closeSecretModal();
    });
    $("ph-secret-copy").addEventListener("click", async () => {
      if (!state.secretModal || state.secretCopied) return;
      const ok = await copyText(state.secretModal.secret, "明文已复制");
      if (!ok) return;
      state.secretCopied = true;
      $("ph-secret-value").textContent = "已复制，明文已隐藏";
      $("ph-secret-copy").disabled = true;
      $("ph-secret-copy").textContent = "已复制";
      updateSecretNote();
      const box = $("ph-secret-snippets");
      if (box) clearNode(box);
    });

    $("ph-policy-cancel").addEventListener("click", closePolicyModal);
    $("ph-policy-modal").addEventListener("click", (e) => {
      if (e.target === $("ph-policy-modal")) closePolicyModal();
    });

    $("ph-security-close").addEventListener("click", closeSecurityModal);
    $("ph-security-modal").addEventListener("click", (e) => {
      if (e.target === $("ph-security-modal")) closeSecurityModal();
    });
    $("ph-sync-modal").addEventListener("click", (e) => {
      if (e.target === $("ph-sync-modal")) closeSyncModal();
    });
    const aiCloseBtn = $("ph-ai-close");
    if (aiCloseBtn) aiCloseBtn.addEventListener("click", closeAiModal);
    const aiModalBackdrop = $("ph-ai-modal");
    if (aiModalBackdrop) {
      aiModalBackdrop.addEventListener("click", (e) => {
        if (e.target === aiModalBackdrop) closeAiModal();
      });
    }
    $("ph-policy-ok").addEventListener("click", async () => {
      const keyId = state.policyKeyId;
      if (!keyId) return;
      const expiresRaw = $("ph-policy-expires").value.trim();
      if (expiresRaw && !Number.isFinite(Date.parse(expiresRaw))) {
        toast("过期时间格式无效，请使用 ISO 时间（如 2026-12-31T23:59）");
        return;
      }
      const models = $("ph-policy-models").value.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean);
      const paths = ($("ph-policy-paths") ? $("ph-policy-paths").value : "").split(/[\n,]+/).map((x) => x.trim()).filter(Boolean);
      const hosts = ($("ph-policy-hosts") ? $("ph-policy-hosts").value : "").split(/[\n,]+/).map((x) => x.trim()).filter(Boolean);
      const ips = ($("ph-policy-ips") ? $("ph-policy-ips").value : "").split(/[\n,]+/).map((x) => x.trim()).filter(Boolean);
      const rpm = Number($("ph-policy-rpm").value || 0);
      const daily = Number($("ph-policy-daily").value || 0);
      if (!Number.isFinite(rpm) || rpm < 0 || !Number.isFinite(daily) || daily < 0) {
        toast("限流参数无效");
        return;
      }
      closePolicyModal();
      await confirmAndSubmit("key-policy", {
        keyId,
        enabled: !!$("ph-policy-enabled").checked,
        expiresAt: expiresRaw || null,
        allowedModels: models,
        allowedPaths: paths,
        allowedHosts: hosts,
        allowedIps: ips,
        rpmLimit: Math.floor(rpm),
        dailyLimit: Math.floor(daily),
      });
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && closeTopModal()) e.preventDefault();
    });

    requests.subscribe(() => {
      renderPending();
      if (!isTypingInMain()) render();
      else state.renderNeeded = true;
      renderAiModal();
      schedulePoll();
    });

    window.addEventListener("resize", () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (state.tab === "board" && !isTypingInMain()) render();
      }, 120);
    });
    window.addEventListener("pagehide", disposeRiver);
  }

  async function init() {
    const hashTab = (location.hash.match(/tab=([a-z]+)/) || [])[1];
    if (TAB_NAMES.includes(hashTab)) state.tab = hashTab;
    bindStaticHandlers();
    await loadSnapshot();
    await requests.restore();
    render();
    schedulePoll();
  }

  init().catch((e) => {
    const app = $("ph-app");
    if (app) {
      const note = el("div", "banner error", "Portal Hub 页面初始化失败：" + String((e && e.message) || e));
      app.prepend(note);
    }
  });
})();
