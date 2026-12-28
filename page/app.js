// Portal Gateway — Magpie 页面脚本（小米 HyperOS 风格）
// 沙箱页面：读取 page/data.js 快照，操作通过 magpie.options 请求桥接提交。
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const bridge = globalThis.magpie;
  if (!bridge || !globalThis.PHRequests) {
    const app = $("ph-app");
    if (app) {
      app.textContent = "Magpie 桥接不可用，无法加载 Portal Gateway 页面。";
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

  const TAB_NAMES = ["board", "service", "keys", "models", "logs", "lan"];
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
    coreExpand: { rules: false, pref: false, guardInfo: false },
    river: null,
    riverHighlightTimer: null,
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
    if (!$("ph-secret-modal").hidden) { closeSecretModal(); return true; }
    if (!$("ph-policy-modal").hidden) { closePolicyModal(); return true; }
    if (!$("ph-input-modal").hidden) { finishInput(null); return true; }
    if (!$("ph-confirm-modal").hidden) { finishConfirm(false); return true; }
    return false;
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
  }

  function renderNotice() {
    const n = $("ph-notice");
    const s = state.snapshot;
    if (!s || state.tab === "board") {
      n.hidden = true;
      n.textContent = "";
      return;
    }
    const age = Date.now() - Number(s.generated || 0);
    if (age > 60_000) {
      n.hidden = false;
      n.className = "banner warn";
      n.textContent = "后台快照已 " + Math.round(age / 1000) + " 秒未更新，请确认 Magpie 中的 Portal Gateway 插件仍在运行。";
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
      else if (state.tab === "service") renderService(panel, s);
      else if (state.tab === "keys") renderKeys(panel, s);
      else if (state.tab === "models") renderModels(panel, s);
      else if (state.tab === "logs") renderLogs(panel, s);
      else if (state.tab === "lan") renderLan(panel, s);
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

  function collectCoreAlerts(s) {
    const now = Date.now();
    const alerts = [];
    const svc = s.service || {};
    const cfg = s.config || {};
    const tunnel = s.tunnel || {};
    const proxy = s.proxy || {};
    const ing = s.ingress || {};
    const pref = s.preferredIps || {};
    const auto = s.autostart || {};
    const cfUp = s.cfUpdate || {};
    const keys = Array.isArray(s.keys) ? s.keys : [];
    const models = s.models || {};
    const age = now - Number(s.generated || 0);
    if (age > 60_000) {
      alerts.push({ level: "danger", text: "后台快照已 " + Math.round(age / 1000) + " 秒未更新", target: "refresh" });
    }
    const stopped = !!(svc.installed && svc.state === "stopped");
    if (stopped) {
      alerts.push({ level: "danger", text: "cloudflared 已停止", target: "service" });
    } else if (svc.supported && !svc.installed) {
      alerts.push({ level: "danger", text: "未安装 cloudflared 服务", target: "service" });
    } else if ((cfg.permanentDomain || tunnel.permanent) && !tunnel.alive) {
      alerts.push({ level: "danger", text: "公网隧道未在线", target: "service" });
    }
    if (proxy.retrying) {
      alerts.push({ level: "danger", text: "本地反代重试中（第 " + (proxy.attempt || 0) + " 次）", target: "service" });
    } else if (proxy.error && !proxy.running) {
      alerts.push({ level: "danger", text: "本地反代未监听", target: "service" });
    }
    const ingWarnings = ing.security && Array.isArray(ing.security.warnings) ? ing.security.warnings : [];
    const ingDanger = ingWarnings.filter((w) => w && w.level === "danger");
    if (ingDanger.length) alerts.push({ level: "danger", text: ingDanger[0].message, target: "service" });

    const netStats = s.net && s.net.stats;
    if (netStats && netStats.samples >= 3 && netStats.success < 50) {
      alerts.push({ level: "warn", text: "隧道探测成功率偏低（" + netStats.success + "%）", target: "service" });
    }
    const bad = (s.requests || []).filter((r) => r && (r.status === 429 || r.status === 502)).length;
    if (bad >= 5) alerts.push({ level: "warn", text: "最近出现 " + bad + " 次 429/502 错误", target: "logs" });
    const prefAlerts = Array.isArray(pref.alerts) ? pref.alerts : [];
    if (prefAlerts.length) alerts.push({ level: "warn", text: "优选 IP 告警：" + (prefAlerts[0].message || "巡检异常"), target: "pref" });
    const expiredKeys = keys.filter((k) => k && k.expiresAt && Date.parse(k.expiresAt) <= now).length;
    if (expiredKeys) alerts.push({ level: "warn", text: expiredKeys + " 个密钥已过期", target: "keys" });
    const stale = Array.isArray(models.stale) ? models.stale : [];
    if (stale.length) alerts.push({ level: "warn", text: stale.length + " 个白名单模型失效", target: "models" });
    const autoWarnings = Array.isArray(auto.warnings) ? auto.warnings : [];
    const autoWarnList = autoWarnings.filter((w) => w && w.level !== "info");
    if (autoWarnList.length) alerts.push({ level: "warn", text: autoWarnList[0].message, target: "guard" });
    if (cfUp.hasUpdate) alerts.push({ level: "warn", text: "cloudflared 有新版本 " + cfUp.latest, target: "service" });

    const level = alerts.some((a) => a.level === "danger") ? "danger" : (alerts.length ? "warn" : "ok");
    return { level, alerts };
  }

  function renderCorePanel(panel, s) {
    const now = Date.now();
    const svc = s.service || {};
    const cfg = s.config || {};
    const tunnel = s.tunnel || {};
    const models = s.models || {};
    const proxy = s.proxy || {};
    const ing = s.ingress || {};
    const pref = s.preferredIps || {};
    const lan = s.lan || {};
    const auto = s.autostart || {};
    const awake = s.awake || {};
    const cfUp = s.cfUpdate || {};
    const bench = s.benchmark || null;
    const keys = Array.isArray(s.keys) ? s.keys : [];
    const locked = requests.status().locked;
    const running = !!(svc.installed && svc.state === "running");
    const edgeStopped = !!(svc.installed && svc.state === "stopped");
    const keyExpired = keys.filter((k) => k && k.expiresAt && Date.parse(k.expiresAt) <= now).length;
    const keyEnabled = keys.filter((k) => k && k.enabled !== false && !(k.expiresAt && Date.parse(k.expiresAt) <= now)).length;
    const keyDisabled = Math.max(0, keys.length - keyEnabled - keyExpired);
    const keysActive24h = keys.filter((k) => {
      if (!k || k.enabled === false) return false;
      const t = k.lastUsed ? Date.parse(k.lastUsed) : NaN;
      return Number.isFinite(t) && now - t <= 24 * 60 * 60 * 1000;
    }).length;
    const totalModels = (models.list && models.list.length) || 0;
    const staleModels = Array.isArray(models.stale) ? models.stale.length : 0;
    const allowed = (cfg.allowedModels && cfg.allowedModels.length) || 0;
    const enforced = cfg.enforceWhitelist !== false;
    const ingressList = Array.isArray(ing.ingress) ? ing.ingress : [];
    const hostnames = Array.isArray(ing.hostnames) ? ing.hostnames : [];
    const ingressWarnings = ing.security && Array.isArray(ing.security.warnings) ? ing.security.warnings : [];
    const prefHost = preferredEntryHost(s);
    const prefIps = Array.isArray(pref.ips) ? pref.ips : [];
    const prefAlerts = Array.isArray(pref.alerts) ? pref.alerts : [];
    const activeConc = (s.concurrency && s.concurrency.active) || 0;
    const peakConc = (s.concurrency && s.concurrency.peak) || 0;
    const protocol = svc.protocol || ing.protocol || "auto";
    const autoWarnings = Array.isArray(auto.warnings) ? auto.warnings : [];
    const autoWarnList = autoWarnings.filter((w) => w && w.level !== "info");
    const autoInfoList = autoWarnings.filter((w) => w && w.level === "info");
    const awakeOn = !!(s.awake ? s.awake.enabled : cfg.keepAwake === true);
    const expand = state.coreExpand || (state.coreExpand = { rules: false, pref: false, guardInfo: false });

    const tipEl = (cls, tip) => {
      const node = el("div", cls);
      if (tip) {
        node.tabIndex = 0;
        node.dataset.tip = tip;
        node.classList.add("ph-tip");
      }
      return node;
    };

    // 1. 状态裁决条
    const verdict = collectCoreAlerts(s);
    const vBar = el("section", "verdict-bar " + verdict.level);
    const vLeft = el("div", "verdict-left");
    const vBadge = el("span", "verdict-badge");
    vBadge.append(icon(verdict.level === "ok" ? "check" : "alert"));
    let vText = "核心链路正常 · 可对外提供服务";
    if (verdict.level === "danger") {
      vText = edgeStopped ? "公网隧道已停止 · 外部客户端暂不可达" : (proxy.retrying ? "本地反代重试中 · 正在恢复监听" : "存在阻断异常 · 请检查服务");
    } else if (verdict.level === "warn") {
      vText = "主链路可用 · 有 " + verdict.alerts.length + " 项建议关注";
    } else if (!cfg.permanentDomain && !tunnel.permanent && cfg.tunnelMode !== "gradio") {
      vText = "临时隧道运行中 · 可对外提供测试服务";
    }
    vLeft.append(vBadge, el("span", "verdict-text", vText));
    if (verdict.alerts.length) {
      const chips = el("div", "verdict-chips");
      verdict.alerts.slice(0, 4).forEach((a) => {
        const chip = el("button", "alert-chip" + (a.level === "danger" ? " danger" : ""), a.text);
        chip.type = "button";
        chip.addEventListener("click", () => {
          if (a.target === "pref") {
            expand.pref = true;
            render();
            toast("已展开优选 IP 详情");
          } else if (a.target === "keys" || a.target === "models" || a.target === "logs" || a.target === "service") {
            setTab(a.target);
          } else if (a.target === "guard") {
            expand.guardInfo = true;
            render();
          } else if (a.target === "refresh") {
            loadSnapshot();
            toast("已重新读取快照");
          }
        });
        chips.append(chip);
      });
      if (verdict.alerts.length > 4) {
        chips.append(el("span", "verdict-meta", "+" + (verdict.alerts.length - 4)));
      }
      vLeft.append(chips);
    }
    const vRight = el("div", "verdict-right");
    const vMeta = tunnel.lastProbe
      ? "上次探测 " + (tunnel.lastProbeOk ? "通过" : "失败") + " · " + agoText(tunnel.lastProbe)
      : (svc.lastCheck ? "上次检查 " + agoText(svc.lastCheck) : (s.generated ? "快照更新于 " + agoText(s.generated) : "等待探测"));
    vRight.append(el("span", "verdict-meta", vMeta));
    const selfCheckBtn = actionButton("端到端自检", "sm", "self-check", {}, null, null, "");
    vRight.append(selfCheckBtn);
    vBar.append(vLeft, vRight);
    panel.append(vBar);

    // 2. Bento 网格
    const bento = el("div", "core-bento");

    // ===== 卡片 1：接入与入口 =====
    const entryCard = el("section", "core-card entry-card");
    const eHead = el("div", "card-head");
    const eTitle = el("h2", "card-title");
    append(eTitle, icon("cloud"), " 接入与入口");
    const eHeadRight = el("div", "card-head-right");
    if (cfg.tunnelMode === "gradio") {
      eHeadRight.append(el("span", "micro-tag warn", "Gradio 隧道"));
    } else if (!cfg.permanentDomain && !tunnel.permanent) {
      eHeadRight.append(el("span", "micro-tag warn", "临时隧道"));
    } else if (lan.lanOn && !lan.lanProxyEnabled) {
      eHeadRight.append(el("span", "micro-tag", hostnames.length >= 2 ? hostnames.length + " 个入口" : "2 个入口"));
    } else {
      eHeadRight.append(el("span", "micro-tag " + (tunnel.alive ? "green" : "red"), tunnel.alive ? "公网在线" : "公网离线"));
    }
    eHead.append(eTitle, eHeadRight);
    entryCard.append(eHead);

    let primaryBase = primaryCallBase(s);
    if (!primaryBase) {
      const fb = tunnel.permanent || cfg.permanentDomain || "";
      if (fb) primaryBase = /^https?:\/\//i.test(fb) ? fb.replace(/\/+$/, "") : "https://" + fb.replace(/\/+$/, "");
    }
    const primaryUrl = primaryBase ? primaryBase + "/v1" : "";

    const primaryBox = el("div", "primary-entry");
    const pMeta = el("div", "primary-meta");
    if (prefHost) {
      pMeta.append(el("span", "micro-tag blue", "推荐主入口 · 优选域名"));
      if (prefAlerts.length) {
        const tag = el("span", "micro-tag red");
        tag.append(el("i", "dot"), " 巡检异常 · " + (pref.lastCheckAt ? agoText(pref.lastCheckAt) : "待检查"));
        pMeta.append(tag);
      } else if (prefIps.length) {
        pMeta.append(el("span", "micro-tag green", prefIps.length + " 个优选 IP · " + (pref.lastCheckAt ? agoText(pref.lastCheckAt) + "巡检通过" : "待巡检")));
      }
      const prefBench = bench && Array.isArray(bench.entries) ? bench.entries.find((e) => e && e.id === "preferred") : null;
      if (prefBench && prefBench.ok && prefBench.vsBaselinePct != null && Number.isFinite(Number(prefBench.vsBaselinePct)) && Number(prefBench.vsBaselinePct) !== 0) {
        const pct = Number(prefBench.vsBaselinePct);
        pMeta.append(el("span", "micro-tag purple", "测速" + (pct > 0 ? "快" : "慢") + " " + Math.abs(Math.round(pct)) + "%"));
      }
    } else if (!cfg.permanentDomain && !tunnel.permanent && cfg.tunnelMode !== "gradio") {
      pMeta.append(el("span", "micro-tag warn", "当前主入口 · 临时隧道"), el("span", "micro-tag", "未配置优选 IP"));
    } else {
      pMeta.append(el("span", "micro-tag green", "推荐主入口 · 主隧道域名"));
    }
    const pUrlRow = el("div", "primary-url-row");
    const pUrlEl = el("div", "primary-url", primaryUrl || "等待分配地址");
    const pActions = el("div", "primary-actions");
    const copyPrimaryBtn = btn("复制地址", "primary sm", () => copyText(primaryUrl, "已复制调用地址"), "copy");
    copyPrimaryBtn.disabled = !primaryUrl;
    const probeBtn = actionButton("立即探测", "sm", "probe", {}, null, "probe", "");
    pActions.append(copyPrimaryBtn, probeBtn);
    pUrlRow.append(pUrlEl, pActions);
    const pSub = el("div", "primary-sub" + (tunnel.alive ? "" : " danger"), tunnel.alive
      ? "经 Portal Gateway 反代鉴权 · ph- 密钥 / 模型白名单 / 请求日志生效"
      : "当前公网隧道离线，该地址暂不可达（局域网仍可用）");
    primaryBox.append(pMeta, pUrlRow, pSub);
    entryCard.append(primaryBox);

    const entryList = el("div", "entry-list");
    // 备选：主隧道
    const otherHosts = hostnames.filter((h) => h && h.toLowerCase() !== prefHost);
    let mainHost = otherHosts[0] || "";
    if (!mainHost && prefHost) {
      const fb = tunnel.permanent || cfg.permanentDomain || tunnel.url || "";
      const cleanFb = String(fb).replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
      if (cleanFb && cleanFb.toLowerCase() !== prefHost) mainHost = cleanFb;
    }
    if (prefHost && mainHost) {
      const mainUrl = "https://" + mainHost + "/v1";
      const mRow = el("div", "entry-row");
      const mMain = el("div", "entry-row-main");
      append(mMain, el("span", "entry-role", "主隧道"), el("span", "entry-url", mainUrl), el("span", "micro-tag", "经反代 :" + (proxy.port || 3486)));
      const mActions = el("div", "entry-actions");
      mActions.append(btn("复制", "ghost sm", () => copyText(mainUrl, "已复制主隧道地址"), "copy"));
      mRow.append(mMain, mActions);
      entryList.append(mRow);
    }
    // 备选：局域网
    if (lan.lanOn && lan.lanUrl) {
      const lRow = el("div", "entry-row");
      const lMain = el("div", "entry-row-main");
      lMain.append(el("span", "entry-role", "局域网"), el("span", "entry-url", lan.lanUrl));
      if (lan.lanProxyEnabled && lan.lanProxyRunning) {
        lMain.append(el("span", "micro-tag green", "经 LAN 反代 :" + (lan.lanProxyPort || 3487) + " · 受反代鉴权"));
      } else if (lan.lanProxyEnabled && !lan.lanProxyRunning) {
        lMain.append(el("span", "micro-tag warn", "LAN 反代已启用未监听 · 当前直连网关"));
      } else {
        const lanWarn = el("span", "micro-tag warn", "直连网关 :" + (lan.port || 3425) + " · 未经反代");
        lanWarn.title = "局域网直连 Magpie 网关 3425，不经过 Portal Gateway 反代白名单与日志";
        lMain.append(lanWarn);
      }
      const lActions = el("div", "entry-actions");
      if (!lan.lanProxyEnabled) {
        const lanProxyBtn = btn("启用反代", "tonal sm", async () => {
          await confirmAndSubmit("lan-proxy", { on: true }, {
            title: "启用 LAN 反代（:3487）？",
            body: "启用后局域网流量将经 Portal Gateway 反代，复用 ph- 密钥、模型白名单与请求日志。",
            okLabel: "启用反代",
          });
        });
        lanProxyBtn.disabled = locked;
        lActions.append(lanProxyBtn);
      }
      lActions.append(
        btn("复制", "ghost sm", () => copyText(lan.lanUrl, "已复制 LAN 地址"), "copy"),
        btn("设置", "ghost sm", () => setTab("lan"))
      );
      lRow.append(lMain, lActions);
      entryList.append(lRow);
    } else {
      const lRow = el("div", "entry-row off");
      const lMain = el("div", "entry-row-main");
      append(lMain, el("span", "entry-role", "局域网"), el("span", "entry-off-text", "局域网共享未开启（仅在本地 Wi-Fi 设备需要接入时启用）"));
      const lActions = el("div", "entry-actions");
      lActions.append(btn("去开启", "ghost sm", () => setTab("lan")));
      lRow.append(lMain, lActions);
      entryList.append(lRow);
    }
    entryCard.append(entryList);

    // 渐进披露：ingress 规则 + 优选 IP
    const ingSafe = !ingressWarnings.length;
    const eFoot = el("div", "entry-foot");
    const rulesBtn = el("button", "core-disclose " + (ingSafe ? "ok" : "warn"));
    rulesBtn.type = "button";
    rulesBtn.setAttribute("aria-expanded", expand.rules ? "true" : "false");
    append(rulesBtn, icon("shield", "sm"), el("span", null, ingSafe ? "ingress 安全校验通过 · 404 兜底" : "ingress 安全提示（" + ingressWarnings.length + "）"), icon("chevron", "sm caret"));
    rulesBtn.addEventListener("click", () => { expand.rules = !expand.rules; render(); });
    eFoot.append(rulesBtn);
    if (prefHost && (prefIps.length || prefAlerts.length)) {
      const prefBtn = el("button", "core-disclose");
      prefBtn.type = "button";
      prefBtn.setAttribute("aria-expanded", expand.pref ? "true" : "false");
      const label = prefAlerts.length ? "优选 IP 告警（" + prefIps.length + "）" : "优选 IP 详情（" + prefIps.length + "）";
      append(prefBtn, el("span", null, label), icon("chevron", "sm caret"));
      prefBtn.addEventListener("click", () => { expand.pref = !expand.pref; render(); });
      eFoot.append(prefBtn);
    }
    entryCard.append(eFoot);

    if (expand.rules) {
      const drawer = el("div", "core-drawer");
      if (ingressList.length) {
        ingressList.forEach((r) => {
          const line = el("div", "rule-line");
          const target = String(r.service || "—")
            .replace(/^https?:\/\/127\.0\.0\.1:/, "反代 :")
            .replace(/^http_status:/, "HTTP ")
            .replace(/^https?:\/\//, "");
          append(line, el("span", "mono", r.hostname || "*"), el("span", "micro-tag", target));
          drawer.append(line);
        });
      } else {
        drawer.append(el("div", "muted", "未读取到 config.yml ingress"));
      }
      ingressWarnings.forEach((w) => {
        drawer.append(el("div", "core-alert-inline", w.message || String(w)));
      });
      entryCard.append(drawer);
    }
    if (prefHost && expand.pref && (prefIps.length || prefAlerts.length)) {
      const drawer = el("div", "core-drawer");
      if (prefIps.length) {
        const chipList = el("div", "ip-chip-list");
        prefIps.forEach((ip) => chipList.append(el("span", "ip-chip", ip)));
        drawer.append(chipList);
      }
      const checkNote = pref.lastCheckAt
        ? "上次巡检：" + agoText(pref.lastCheckAt) + " · " + (pref.lastCheckOk ? "全部通过" : "存在漂移") + " · 目标域名 " + prefHost
        : "尚未巡检 · 目标域名 " + prefHost;
      drawer.append(el("div", "muted", checkNote));
      if (prefAlerts.length) {
        const al = el("div", "core-alert-inline");
        al.append(el("span", null, prefAlerts[0].message + (prefAlerts.length > 1 ? "（+" + (prefAlerts.length - 1) + "）" : "")));
        const recheck = actionButton("重新巡检", "sm", "client-edge-check", {}, null, null, "");
        al.append(recheck);
        drawer.append(al);
      }
      entryCard.append(drawer);
    }
    bento.append(entryCard);

    // ===== 卡片 2：运行链路 =====
    const chainCard = el("section", "core-card chain-card");
    const cHead = el("div", "card-head");
    const cTitle = el("h2", "card-title");
    append(cTitle, icon("activity"), " 运行链路");
    cHead.append(cTitle, btn("服务详情 →", "ghost sm", () => setTab("service")));
    chainCard.append(cHead);

    const edgeBad = !svc.supported || !svc.installed || edgeStopped || (!!(tunnel.permanent || cfg.permanentDomain) && !tunnel.alive);
    const edgeState = edgeBad ? "bad" : (tunnel.alive ? "ok" : "warn");
    const edgeVal = running
      ? "已连接 " + (svc.connections != null ? svc.connections : "—") + "/4"
      : (edgeStopped ? "已停止 0/4" : serviceStateLabel(svc));
    const edgeSub = (cfg.tunnelMode === "gradio" ? "Gradio 隧道" : "cloudflared " + (cfUp.current || svc.connectorVersion || "—")) + " · 协议 " + protocol;
    const edgeTip = "协议 " + protocol + " · cloudflared " + (cfUp.current || svc.connectorVersion || "—");

    const proxyState = proxy.retrying ? "warn" : (proxy.running ? "ok" : "bad");
    const proxyVal = proxy.retrying ? "重试中" : (proxy.running ? "运行中" : "已停止");
    const proxySub = proxy.retrying
      ? "端口占用 · 重试第 " + (proxy.attempt || 0) + " 次 · 监听 :" + (proxy.port || 3486)
      : "并发 " + activeConc + " · 峰值 " + peakConc + " · 监听 :" + (proxy.port || 3486);
    const proxyTip = "监听 127.0.0.1:" + (proxy.port || 3486) + (proxy.error ? " · " + proxy.error : " · 无重试");

    const policyNodeState = (keyExpired || staleModels) ? "warn" : "ok";
    const policyNodeVal = (keyExpired || staleModels) ? "需关注" : "已放行";
    const policyNodeSub = (keyExpired || staleModels)
      ? (keyExpired ? keyExpired + " 个密钥过期" : "") + (keyExpired && staleModels ? " · " : "") + (staleModels ? staleModels + " 个模型失效" : "") + " · ph- 密钥鉴权"
      : keyEnabled + " 密钥 · " + totalModels + " 模型 · " + (enforced ? "白名单放行 " + allowed : "白名单未启用");

    const guardNodeState = awake.active ? "ok" : (awake.enabled ? "warn" : "off");
    const guardNodeVal = awake.active ? "生效中" : (awake.enabled ? "未生效" : "未开启");
    const guardNodeSub = !awakeOn
      ? "防休眠未开启 · 自动维护" + (cfg.serviceAutoMaintain !== false ? "开启" : "关闭")
      : (awake.active
        ? "防休眠运行中" + (awake.lockScreenGuarded ? " · 锁屏守卫" : "") + " · 自动维护" + (cfg.serviceAutoMaintain !== false ? "开启" : "关闭")
        : "防休眠已开启未生效" + (awake.error ? "：" + awake.error : ""));
    const guardNodeTip = awake.active
      ? "保活 PID " + (awake.pid || "—") + (awake.lockScreenGuarded ? " · 锁屏守卫已开启" : "")
      : (awake.enabled && awake.error ? "未生效：" + awake.error : "防休眠保活未开启");

    const chainNodes = [
      { name: "边缘隧道", state: edgeState, val: edgeVal, sub: edgeSub, tip: edgeTip },
      { name: "Hub 反代", state: proxyState, val: proxyVal, sub: proxySub, tip: proxyTip },
      { name: "鉴权与模型", state: policyNodeState, val: policyNodeVal, sub: policyNodeSub, tip: "ph- 密钥鉴权 · 模型白名单与请求日志由 Hub 统一管控" },
      { name: "自动保活", state: guardNodeState, val: guardNodeVal, sub: guardNodeSub, tip: guardNodeTip },
    ];
    const chainRail = el("div", "chain-rail");
    chainNodes.forEach((n, idx) => {
      const step = tipEl("chain-step" + (n.state === "bad" ? " bad" : n.state === "warn" ? " warn" : n.state === "off" ? " off" : ""), n.tip);
      const dotWrap = el("span", "chain-step-dot");
      const dotCls = n.state === "bad" ? "bad" : n.state === "warn" ? "warn" : n.state === "off" ? "off" : "pulse";
      dotWrap.append(el("i", "node-dot " + dotCls));
      if (idx < chainNodes.length - 1) dotWrap.append(el("i", "chain-step-line"));
      const body = el("div", "chain-step-body");
      const top = el("div", "chain-step-top");
      append(top, el("span", "chain-step-name", n.name), el("span", "chain-step-val", n.val));
      body.append(top, el("div", "chain-step-sub", n.sub));
      step.append(dotWrap, body);
      chainRail.append(step);
    });
    chainCard.append(chainRail);

    // 故障内联修复条
    if (svc.supported && !svc.installed) {
      const fix = el("div", "chain-fix");
      const installBtn = btn("安装服务", "primary sm", () => confirmAndSubmit("service-repair", {}));
      installBtn.disabled = locked || !!svc.busy;
      append(fix, el("span", null, "尚未安装 cloudflared 系统服务"), installBtn);
      chainCard.append(fix);
    } else if (edgeStopped) {
      const fix = el("div", "chain-fix");
      const startBtn = btn("启动隧道服务", "primary sm", () => confirmAndSubmit("service-start", {}));
      startBtn.disabled = locked || !!svc.busy;
      append(fix, el("span", null, "边缘隧道已停止，公网调用将失败"), startBtn);
      chainCard.append(fix);
    } else if (proxy.retrying) {
      const fix = el("div", "chain-fix");
      append(fix, el("span", null, "本地反代端口 " + (proxy.port || 3486) + " 占用重试中"), btn("查看服务", "sm", () => setTab("service")));
      chainCard.append(fix);
    } else if (proxy.error && !proxy.running) {
      const fix = el("div", "chain-fix");
      append(fix, el("span", null, "本地反代未监听：" + proxy.error), btn("查看服务", "sm", () => setTab("service")));
      chainCard.append(fix);
    }

    // 底部：最近探测 + 边缘摘要
    const chainFoot = el("div", "chain-foot");
    const chainFacts = el("div", "chain-facts");
    const probeText = tunnel.lastProbe ? (tunnel.lastProbeOk ? "通过 · " : "失败 · ") + agoText(tunnel.lastProbe) : "尚未探测";
    chainFacts.append(
      el("span", "micro-tag " + (tunnel.lastProbe ? (tunnel.lastProbeOk ? "green" : "red") : ""), "最近探测 " + probeText),
      el("span", "micro-tag " + (edgeBad ? "red" : "green"), "边缘 " + edgeVal)
    );
    const chainHint = el("div", "chain-facts");
    chainHint.append(el("span", "core-muted-note", "悬停节点查看详情"));
    chainFoot.append(chainFacts, chainHint);
    chainCard.append(chainFoot);
    bento.append(chainCard);

    // ===== 卡片 3：密钥与模型 =====
    const policyCard = el("section", "core-card policy-card");
    const pHead = el("div", "card-head");
    const pTitle = el("h2", "card-title");
    append(pTitle, icon("chip"), " 密钥与模型");
    const pHeadRight = el("div", "card-head-right");
    pHeadRight.append(btn("密钥", "ghost sm", () => setTab("keys")), btn("模型", "ghost sm", () => setTab("models")));
    pHead.append(pTitle, pHeadRight);
    policyCard.append(pHead);

    const kpiPair = el("div", "kpi-pair");
    const kBox1 = el("div", "kpi-box");
    const kNumRow1 = el("div", "kpi-num-row");
    append(kNumRow1, el("span", "kpi-num", String(keyEnabled)), el("span", "kpi-unit", "有效密钥"));
    const kSubText = "共 " + keys.length + " 个 · " + keysActive24h + " 个 24h 活跃" + (keyExpired ? " · 过期 " + keyExpired : "") + (keyDisabled ? " · 停用 " + keyDisabled : "");
    kBox1.append(kNumRow1, el("div", "kpi-sub" + (keyExpired ? " warn" : ""), kSubText));

    const kBox2 = el("div", "kpi-box");
    const kNumRow2 = el("div", "kpi-num-row");
    append(kNumRow2, el("span", "kpi-num", String(totalModels)), el("span", "kpi-unit", "可用模型"));
    const mSubText = "已扫描 " + totalModels + " 个" + (models.scanning ? "（刷新中）" : "") + (staleModels ? " · 失效 " + staleModels : " · 无失效");
    kBox2.append(kNumRow2, el("div", "kpi-sub" + (staleModels ? " warn" : ""), mSubText));
    kpiPair.append(kBox1, kBox2);
    policyCard.append(kpiPair);

    const policyStrip = el("div", "policy-strip");
    const psMain = el("div", "policy-strip-main");
    if (enforced) {
      append(psMain, el("span", "micro-tag green", "白名单生效"), el("b", null, "放行 " + allowed + " / " + totalModels + " 个模型"));
      policyStrip.append(psMain, btn("调整", "sm", () => setTab("models")));
    } else {
      append(psMain, el("span", "micro-tag", "白名单未启用"), el("b", null, "放行全部网关模型"));
      policyStrip.append(psMain, btn("启用白名单", "sm", () => setTab("models")));
    }
    policyCard.append(policyStrip);

    if (keyExpired || staleModels) {
      const pAlert = el("div", "core-alert-inline");
      const bits = [];
      if (keyExpired) bits.push(keyExpired + " 个密钥已过期");
      if (staleModels) bits.push(staleModels + " 个白名单模型失效");
      pAlert.append(el("span", null, bits.join(" · ")), btn("去处理", "sm", () => setTab(keyExpired ? "keys" : "models")));
      policyCard.append(pAlert);
    }
    bento.append(policyCard);

    // ===== 卡片 4：运行保障 =====
    const guardCard = el("section", "core-card guard-card");
    const gHead = el("div", "card-head");
    const gTitle = el("h2", "card-title");
    append(gTitle, icon("sun"), " 运行保障");
    const gHeadRight = el("div", "card-head-right");
    if (autoWarnList.length) {
      gHeadRight.append(pill(autoWarnList.length + " 项自启告警", "warn"));
    } else if (awakeOn && !awake.active) {
      gHeadRight.append(pill("保活未生效", "warn"));
    } else {
      const okTag = el("span", "micro-tag green");
      okTag.append(el("i", "dot"), " 自启就绪");
      gHeadRight.append(okTag);
    }
    gHead.append(gTitle, gHeadRight);
    guardCard.append(gHead);

    const toggleList = el("div", "toggle-list");
    const autoRow = el("div", "toggle-row");
    const autoInfo = el("div", "toggle-info");
    append(autoInfo, el("b", null, "服务自动维护"), el("span", null, "异常时无提权自动拉起 / 重启，不弹 UAC"));
    const autoSwitch = switchEl(cfg.serviceAutoMaintain !== false, () => {
      if (requests.status().locked) { toast("请先确认上一次请求的状态"); return; }
      submitAction("service-auto", { on: !(cfg.serviceAutoMaintain !== false) });
    }, "服务自动维护", locked || !svc.supported);
    autoRow.append(autoInfo, autoSwitch);

    const awakeRow = el("div", "toggle-row");
    const awakeInfo = el("div", "toggle-info");
    const awakeSubText = !awakeOn
      ? "未开启（电脑休眠后公网隧道可能断开 530）"
      : (awake.active ? "运行中 · " + (awake.lockScreenGuarded ? "锁屏守卫生效" : "防休眠生效") : "已开启但未生效" + (awake.error ? "：" + awake.error : ""));
    const awakeSubEl = el("span", awakeOn && !awake.active ? "warn" : "", awakeSubText);
    if (awake.active && awake.pid) awakeSubEl.title = "保活 PID " + awake.pid + (awake.lockScreenGuarded ? " · 锁屏守卫已开启" : "");
    append(awakeInfo, el("b", null, "防休眠保活"), awakeSubEl);
    const awakeSwitch = switchEl(awakeOn, () => {
      if (requests.status().locked) { toast("请先确认上一次请求的状态"); return; }
      submitAction("keep-awake", { on: !awakeOn });
    }, "防休眠保活", locked || !!(s.awake && s.awake.supported === false));
    awakeRow.append(awakeInfo, awakeSwitch);
    toggleList.append(autoRow, awakeRow);
    guardCard.append(toggleList);

    const gFoot = el("div", "guard-foot");
    const gCheck = el("div", "guard-check");
    if (autoWarnList.length) {
      const wPill = pill("自启体检发现 " + autoWarnList.length + " 项告警", "warn", true);
      gCheck.append(wPill);
    } else {
      const okPill = pill("自启体检通过", "ok");
      okPill.prepend(icon("shield", "sm"));
      gCheck.append(okPill);
    }
    const infoDot = el("button", "info-dot", "i");
    infoDot.type = "button";
    infoDot.setAttribute("aria-label", "查看自启体检说明");
    infoDot.setAttribute("aria-expanded", expand.guardInfo ? "true" : "false");
    infoDot.title = "查看自启体检说明";
    infoDot.addEventListener("click", () => { expand.guardInfo = !expand.guardInfo; render(); });
    gCheck.append(infoDot);
    const gActions = el("div", "card-head-right");
    if (cfUp.hasUpdate) {
      gActions.append(btn("更新 " + (cfUp.latest || "新版"), "tonal sm", () => setTab("service")));
    }
    gActions.append(actionButton("重新体检", "sm", "autostart-check", {}, null, null, ""));
    gFoot.append(gCheck, gActions);
    guardCard.append(gFoot);

    if (expand.guardInfo) {
      const drawer = el("div", "core-drawer");
      if (autoWarnList.length) {
        autoWarnList.forEach((w) => drawer.append(el("div", "core-alert-inline", w.message || String(w))));
      } else {
        drawer.append(el("div", "core-ok-line", auto.checkedAt ? "cloudflared 服务与 Magpie 登录自启均已就绪" : "尚未执行自启体检"));
      }
      autoInfoList.forEach((w) => drawer.append(el("div", "muted", "ℹ " + (w.message || ""))));
      const verNote = "当前 cloudflared 版本：" + (cfUp.current || svc.connectorVersion || "—") + (awake.active && awake.pid ? " · 防休眠 PID " + awake.pid : "");
      drawer.append(el("div", "core-muted-note", verNote));
      guardCard.append(drawer);
    }
    bento.append(guardCard);

    panel.append(bento);
  }

  function renderBoard(panel, s) {
    const svc = s.service || {};
    const cfg = s.config || {};
    const tunnel = s.tunnel || {};
    const stats = s.stats || {};
    const locked = requests.status().locked;
    const running = !!(svc.installed && svc.state === "running");
    const avgMs = Number(stats.avgMs) || 0;

    renderCorePanel(panel, s);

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
      quickTile("shield", "tone-green", "端到端自检", "本地 / 隧道 / 公网鉴权", () => { if (!requests.status().locked) confirmAndSubmit("self-check", {}); })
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
    const saveBtn = btn("保存优选 IP", "sm", async () => {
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
        body: "仅清空 Portal Gateway 的请求记录（最近 100 条历史），不影响 Magpie 自身的用量日志。",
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

  // ---------- 静态事件与启动 ----------

  function bindStaticHandlers() {
    for (const b of document.querySelectorAll(".tab")) {
      b.addEventListener("click", () => setTab(b.dataset.tab));
    }
    $("ph-refresh").addEventListener("click", async () => {
      await loadSnapshot();
      toast("已刷新快照");
    });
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
      const note = el("div", "banner error", "Portal Gateway 页面初始化失败：" + String((e && e.message) || e));
      app.prepend(note);
    }
  });
})();
