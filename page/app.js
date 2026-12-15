// Portal Hub · 鹊枢 — Magpie 组件页面脚本
// 页面运行在 Magpie 无网络沙箱中：只读取 page/data.js 快照，操作通过 magpie.options 提交。
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const bridge = globalThis.magpie;
  if (!bridge || !globalThis.PHRequests) {
    const app = $("ph-app");
    if (app) app.textContent = "Magpie 桥接不可用，无法加载 Portal Hub 页面。";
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
    whitelist: "保存白名单",
    "models-refresh": "刷新模型",
    "key-create": "签发密钥",
    "key-regenerate": "重新生成密钥",
    "key-rename": "重命名密钥",
    "key-delete": "删除密钥",
    "logs-clear": "清空日志",
    "lan-enable": "切换局域网共享",
    "lan-key-reset": "重置 LAN 密钥",
    "lan-key-reveal": "查看 LAN 密钥",
    "open-panel": "打开独立面板",
  };

  const SECRET_TITLES = {
    "key-create": "新密钥（仅显示一次）",
    "key-regenerate": "重新生成的密钥（仅显示一次）",
    "lan-key-reset": "新的 LAN 网关密钥（仅显示一次）",
    "lan-key-reveal": "LAN 网关密钥（仅显示一次）",
  };

  const TAB_NAMES = ["board", "service", "keys", "models", "logs", "lan"];

  const state = {
    snapshot: null,
    tab: "board",
    modelsDraft: null,
    modelsDraftDirty: false,
    filterOnlySelected: false,
    shownSecrets: new Set(),
    secretModal: null,
    secretCopied: false,
    renderNeeded: false,
  };

  // ---------- DOM 小工具 ----------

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

  function btn(label, cls, onClick) {
    const b = el("button", "ph-btn" + (cls ? " " + cls : ""), label);
    b.type = "button";
    if (onClick) b.addEventListener("click", onClick);
    return b;
  }

  function tag(text, cls) {
    return el("span", "ph-tag" + (cls ? " " + cls : ""), text);
  }

  function kvList(pairs) {
    const dl = el("dl", "ph-kv");
    for (const [k, v] of pairs) {
      if (v == null) continue;
      dl.append(el("dt", null, k));
      const dd = el("dd");
      if (v && v.nodeType) dd.append(v);
      else dd.textContent = String(v);
      dl.append(dd);
    }
    return dl;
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

  function toast(msg) {
    const t = $("ph-toast");
    if (!t) return;
    t.textContent = String(msg || "");
    t.classList.add("show");
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => { t.classList.remove("show"); }, 2600);
  }

  async function copyText(text, okLabel) {
    const value = String(text == null ? "" : text);
    if (!value) return false;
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
      ok.className = "ph-btn " + (o.danger ? "danger" : "primary");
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
    $("ph-secret-value").textContent = receipt.secret;
    $("ph-secret-copy").disabled = false;
    $("ph-secret-copy").textContent = "复制明文";
    updateSecretNote();
    $("ph-secret-modal").hidden = false;
  }

  function updateSecretNote() {
    if (!state.secretModal) return;
    if (state.secretCopied) {
      $("ph-secret-note").textContent = "已复制。关闭后将无法再次查看。";
      return;
    }
    const left = Math.max(0, Math.round((state.secretModal.until - Date.now()) / 1000));
    $("ph-secret-note").textContent = left > 0
      ? "明文仅显示一次，约 " + left + " 秒后自动从快照移除。"
      : "一次性明文已过期，请重新操作生成。";
  }

  function closeSecretModal() {
    $("ph-secret-modal").hidden = true;
    state.secretModal = null;
    state.secretCopied = false;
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
      $("ph-secret-note").textContent = "一次性明文已过期或已移除，请重新操作生成。";
      return;
    }
    state.secretModal.secret = found.secret;
    state.secretModal.until = Number(found.secretUntil || 0);
    if (!state.secretCopied) $("ph-secret-value").textContent = found.secret;
    updateSecretNote();
  }

  async function handleResolvedReceipt(receipt) {
    if (!receipt) return;
    if (receipt.action === "whitelist" && receipt.ok) {
      state.modelsDraft = null;
      state.modelsDraftDirty = false;
    }
    toast(receipt.ok ? (receipt.message || "操作完成") : (receipt.message || "操作失败"));
    maybeShowSecret(receipt);
  }

  // ---------- 请求提交与快照轮询 ----------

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

  function actionButton(label, cls, action, payload, confirmOpts) {
    const b = btn(label, "small " + (cls || ""), async () => {
      if (requests.status().locked) {
        toast("请先确认上一次请求的状态");
        return;
      }
      if (confirmOpts) {
        const o = typeof confirmOpts === "function" ? confirmOpts() : confirmOpts;
        if (o) {
          const ok = await confirmDialog(o);
          if (!ok) return;
        }
      }
      await submitAction(action, typeof payload === "function" ? payload() : payload);
    });
    if (requests.status().locked) b.disabled = true;
    return b;
  }

  let snapshotLoading = false;
  let pollTimer = null;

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
  }

  // ---------- 渲染：头部 / 页签 / 提示 ----------

  function isTypingInMain() {
    const a = document.activeElement;
    if (!a || !a.closest || !a.closest(".ph-main")) return false;
    if (a.tagName !== "INPUT") return false;
    return !["checkbox", "radio", "button", "file"].includes(a.type);
  }

  function render() {
    if (isTypingInMain()) {
      state.renderNeeded = true;
      renderPending();
      return;
    }
    state.renderNeeded = false;
    renderPending();
    renderHeader();
    renderTabs();
    renderNotice();
    renderActiveTab();
  }

  function renderHeader() {
    const s = state.snapshot;
    if (!s) return;
    $("ph-version").textContent = s.version ? "v" + s.version : "";
    const pill = $("ph-state-pill");
    const text = $("ph-state-text");
    const svc = s.service || {};
    let cls = "ph-pill";
    let label = "未在线";
    if (s.tunnel && s.tunnel.alive) { cls += " ok"; label = "隧道在线"; }
    else if (s.tunnel && s.tunnel.permanent && svc.installed && svc.state === "stopped") { cls += " warn"; label = "服务已停止"; }
    else if (s.tunnel && s.tunnel.url) { cls += " warn"; label = "未在线"; }
    pill.className = cls;
    text.textContent = label;
    const proxy = s.proxy || {};
    const sub = $("ph-sub");
    sub.textContent = "隧道 " + ((s.tunnel && s.tunnel.url) || "未就绪") +
      " · 反代 " + (proxy.running ? "运行中 :" + proxy.port : "未运行") +
      " · 密钥 " + ((s.keys && s.keys.length) || 0) + " 个";
  }

  function renderTabs() {
    const s = state.snapshot;
    for (const b of document.querySelectorAll(".ph-tab")) {
      const on = b.dataset.tab === state.tab;
      b.classList.toggle("on", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    }
    if (!s) return;
    const svc = s.service || {};
    $("tab-count-service").textContent = !svc.supported ? "不支持" : !svc.installed ? "未安装" : svc.state === "running" ? "运行中" : svc.state === "stopped" ? "已停止" : "";
    $("tab-count-keys").textContent = String((s.keys && s.keys.length) || 0);
    $("tab-count-models").textContent = String((s.config && s.config.allowedModels && s.config.allowedModels.length) || 0);
    $("tab-count-logs").textContent = String((s.stats && s.stats.recent) || 0);
  }

  function renderNotice() {
    const n = $("ph-notice");
    const s = state.snapshot;
    if (!s) {
      n.hidden = false;
      n.textContent = "正在读取后台快照…";
      return;
    }
    const age = Date.now() - Number(s.generated || 0);
    if (age > 60_000) {
      n.hidden = false;
      n.textContent = "后台快照已 " + Math.round(age / 1000) + " 秒未更新，请确认 Magpie 中的 Portal Hub 插件仍在运行。";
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

  function renderActiveTab() {
    for (const panel of document.querySelectorAll(".ph-panel")) {
      panel.hidden = panel.dataset.panel !== state.tab;
    }
    const panel = document.querySelector('.ph-panel[data-panel="' + state.tab + '"]');
    if (!panel) return;
    clearNode(panel);
    const s = state.snapshot;
    if (!s) {
      append(panel, el("div", "ph-card ph-empty", "正在读取后台快照…"));
      return;
    }
    try {
      if (state.tab === "board") renderBoard(panel, s);
      else if (state.tab === "service") renderService(panel, s);
      else if (state.tab === "keys") renderKeys(panel, s);
      else if (state.tab === "models") renderModels(panel, s);
      else if (state.tab === "logs") renderLogs(panel, s);
      else if (state.tab === "lan") renderLan(panel, s);
    } catch (e) {
      append(panel, el("div", "ph-card ph-empty", "页面渲染失败：" + String((e && e.message) || e)));
    }
  }

  // ---------- 看板 ----------

  function serviceStateLabel(svc) {
    if (!svc || !svc.supported) return "当前平台不支持";
    if (!svc.installed) return "未安装";
    if (svc.state === "running") return "运行中";
    if (svc.state === "stopped") return "已停止";
    return svc.state || "未知";
  }

  function serviceStateClass(svc) {
    if (!svc || !svc.supported || !svc.installed) return "warn";
    if (svc.state === "running") return "ok";
    if (svc.state === "stopped") return "urgent";
    return "warn";
  }

  function summaryCard(title, value, sub, tone, tabName) {
    const card = el("div", "ph-card compact");
    card.append(el("p", "ph-card-label", title));
    card.append(el("div", "ph-card-value" + (tone ? " " + tone : ""), value));
    if (sub) card.append(el("div", "ph-card-sub", sub));
    if (tabName) {
      card.style.cursor = "pointer";
      card.addEventListener("click", () => setTab(tabName));
    }
    return card;
  }

  function renderBoard(panel, s) {
    const svc = s.service || {};
    const grid = el("div", "ph-grid");
    grid.append(
      summaryCard(
        "隧道状态",
        s.tunnel.alive ? "在线" : (s.tunnel.url ? "未在线" : "未就绪"),
        (s.tunnel.url || "等待地址") + (s.tunnel.permanent ? " · 永久域名" : " · 临时隧道"),
        s.tunnel.alive ? "ok" : "warn",
        "service"
      ),
      summaryCard(
        "cloudflared 服务",
        serviceStateLabel(svc),
        (svc.installed ? (svc.startType === "auto" ? "自动启动" : "启动类型 " + (svc.startType || "未知")) : "可一键修复") +
          (svc.tunnelName ? " · 隧道 " + svc.tunnelName : "") +
          (svc.connections != null ? " · 连接 " + svc.connections : ""),
        serviceStateClass(svc),
        "service"
      ),
      summaryCard(
        "对外模型",
        s.config.enforceWhitelist ? s.config.allowedModels.length + " 个白名单" : "不限制",
        "已扫描 " + ((s.models && s.models.list && s.models.list.length) || 0) + " 个模型" + (s.models && s.models.scanning ? "（刷新中）" : ""),
        "",
        "models"
      ),
      summaryCard(
        "最近请求",
        String((s.stats && s.stats.recent) || 0),
        "被拒 " + ((s.stats && s.stats.rejected) || 0) + " · 平均 " + ((s.stats && s.stats.avgMs) || 0) + " ms",
        s.stats && s.stats.rejected > 0 ? "warn" : "",
        "logs"
      )
    );
    append(panel, grid);

    // 隧道控制
    const tunnelCard = el("div", "ph-card");
    const modeLabel = s.config.tunnelMode === "gradio" ? "Gradio 隧道" : (s.tunnel.permanent ? "永久隧道" : "临时隧道");
    const head = el("div", "ph-card-head");
    head.append(el("h2", "ph-card-title", "隧道地址"));
    head.append(tag(modeLabel, s.config.tunnelMode === "gradio" || s.tunnel.permanent ? "accent" : ""));
    tunnelCard.append(head);

    const urlRow = el("div", "ph-row");
    urlRow.style.marginBottom = "10px";
    const urlBox = el("span", "ph-url-box", s.tunnel.url || "等待地址（临时隧道启动中或未配置永久域名）");
    const activeUrl = s.tunnel.url || "";
    urlRow.append(
      urlBox,
      btn("复制调用地址", "small", () => copyText(activeUrl ? activeUrl.replace(/\/+$/, "") + "/v1" : "", "已复制调用地址")),
      actionButton("立即探测", "", "probe", {})
    );
    tunnelCard.append(urlRow);

    const pdLabel = el("p", "ph-card-label", "永久域名（留空则用临时隧道）");
    const domainInput = el("input", "ph-input");
    domainInput.type = "text";
    domainInput.placeholder = "https://your-domain.com";
    domainInput.value = s.config.permanentDomain || "";
    const pdRow = el("div", "ph-row");
    pdRow.style.marginBottom = "8px";
    pdRow.append(
      domainInput,
      actionButton("启用永久隧道", "primary", "permanent-domain", () => ({ domain: domainInput.value })),
      actionButton("改用临时隧道", "", "permanent-domain", { domain: "" }, () => {
        if (!s.config.permanentDomain) return null;
        return { title: "改用临时隧道？", body: "将清空永久域名配置，并尝试停止本机 cloudflared 服务、重新拉起临时隧道。", okLabel: "改用临时隧道", danger: true };
      })
    );
    tunnelCard.append(pdLabel, pdRow);
    tunnelCard.append(el("p", "ph-hint", "启用永久域名后会尝试启动本机 cloudflared 服务；若需要管理员权限，请到「服务」页点击启动并确认 UAC。"));

    // 实验隧道
    const expRow = el("div", "ph-row");
    expRow.style.marginTop = "12px";
    expRow.append(el("p", "ph-hint", "实验隧道：经 Gradio 公共中继（gradio.live），地址随机、约 1 周失效，仅作临时备用。"));
    expRow.append(el("span", "ph-spacer"));
    if (s.config.tunnelMode === "gradio") {
      expRow.append(actionButton("切回自动隧道", "", "tunnel-auto", {}));
    } else {
      expRow.append(actionButton("启用 Gradio 隧道", "", "gradio-enable", {}, {
        title: "启用 Gradio 实验隧道？",
        body: "地址随机、约 1 周失效，并经 Gradio/Hugging Face 第三方公共中继转发；仅建议临时测试使用。",
        okLabel: "仍要启用",
        danger: true,
      }));
    }
    tunnelCard.append(expRow);
    append(panel, tunnelCard);

    // 最近请求预览
    const logsCard = el("div", "ph-card");
    const lh = el("div", "ph-card-head");
    lh.append(el("h2", "ph-card-title", "最近请求"));
    lh.append(btn("查看全部日志", "small", () => setTab("logs")));
    logsCard.append(lh);
    renderLogList(logsCard, (s.requests || []).slice(0, 5));
    append(panel, logsCard);
  }

  // ---------- 服务 ----------

  function renderService(panel, s) {
    const svc = s.service || {};
    const card = el("div", "ph-card");
    const head = el("div", "ph-card-head");
    head.append(el("h2", "ph-card-title", "本地 cloudflared 服务"));
    const stateTag = tag(serviceStateLabel(svc), serviceStateClass(svc));
    head.append(stateTag);
    card.append(head);

    const summaryRow = el("div", "ph-row");
    summaryRow.style.marginBottom = "10px";
    summaryRow.append(
      el("span", "ph-url-box", !svc.supported
        ? "当前平台不支持 Windows 服务管理"
        : !svc.installed
          ? "未安装 cloudflared 服务（点击“安装服务”修复配置）"
          : "服务 " + (svc.name || "cloudflared") + " · " + serviceStateLabel(svc) +
            (svc.startType === "auto" ? " · 自动启动" : "") +
            (svc.tunnelName ? " · 隧道 " + svc.tunnelName : "") +
            (svc.connections != null && svc.state === "running" ? " · 连接 " + svc.connections : ""))
    );
    card.append(summaryRow);

    const acts = el("div", "ph-actions");
    const running = svc.installed && svc.state === "running";
    const stopped = svc.installed && svc.state === "stopped";
    const locked = requests.status().locked;
    const startBtn = actionButton("启动", "", "service-start", {});
    if (!svc.installed || running) startBtn.disabled = true;
    const stopBtn = actionButton("停止", "", "service-stop", {});
    if (!stopped) stopBtn.disabled = true;
    const restartBtn = actionButton("重启", "", "service-restart", {});
    if (!svc.installed) restartBtn.disabled = true;
    const repairBtn = actionButton(svc.installed ? "修复服务" : "安装服务", "primary", "service-repair", {}, {
      title: svc.installed ? "修复 cloudflared 服务？" : "安装 cloudflared 服务？",
      body: "将通过管理员权限（UAC）同步配置与凭据到 SYSTEM 配置目录，重写服务启动参数并重启服务。",
      okLabel: "继续（弹出 UAC）",
      danger: true,
    });
    if (!svc.supported) {
      startBtn.disabled = true; stopBtn.disabled = true; restartBtn.disabled = true; repairBtn.disabled = true;
    }
    acts.append(startBtn, stopBtn, restartBtn, repairBtn);
    if (locked) acts.append(el("span", "ph-hint", "有请求处理中…"));
    card.append(acts);

    const autoLabel = el("label", "ph-check-label");
    autoLabel.style.marginTop = "10px";
    const autoBox = el("input");
    autoBox.type = "checkbox";
    autoBox.checked = s.config.serviceAutoMaintain !== false;
    autoBox.disabled = locked || !svc.supported;
    autoBox.addEventListener("change", () => {
      submitAction("service-auto", { on: !!autoBox.checked });
    });
    autoLabel.append(autoBox, "自动维护（异常时无提权尝试拉起/重启服务，不自动弹 UAC；手动停止后不再自动拉起）");
    card.append(autoLabel);
    card.append(el("p", "ph-hint", "启动 / 停止 / 重启 / 修复需要管理员权限时会弹出 UAC 授权窗口。"));

    const pairs = [
      ["服务名", svc.name || "cloudflared"],
      ["状态", serviceStateLabel(svc) + (svc.busy ? "（处理中）" : "")],
      ["启动类型", svc.startType || "—"],
      ["隧道名", svc.tunnelName || "—"],
      ["活跃连接", svc.connections == null ? (svc.tunnelInfoError || "—") : String(svc.connections) + (svc.connectorVersion ? " · " + svc.connectorVersion : "")],
      ["配置文件", (svc.configPath || "—") + (svc.configExists ? "（已找到）" : "（缺失）")],
      ["凭据文件", svc.credentialsFile ? svc.credentialsFile + (svc.credentialsExists ? "（已找到）" : "（缺失）") : "—"],
      ["入口域名", svc.hostname || "—"],
      ["入口服务", svc.ingressService || "—"],
      ["ImagePath", svc.imagePath || "—"],
      ["上次检查", svc.lastCheck ? fmtTime(svc.lastCheck) + "（" + agoText(svc.lastCheck) + "）" : "—"],
      ["上次操作", svc.lastAction ? (svc.lastAction.ok ? "成功：" : "失败：") + (svc.lastAction.message || "") : "—"],
      ["错误", svc.tunnelInfoError || svc.lastError || null],
    ];
    card.append(kvList(pairs));
    if (svc.needsRepair) card.append(el("p", "ph-hint ph-warn-text", "服务启动参数或配置不完整，建议点击「修复服务」重新同步配置。"));
    if (svc.needsElevation) card.append(el("p", "ph-hint ph-warn-text", "服务未运行或需要提权重启，请点击上方按钮并确认 UAC。"));
    append(panel, card);
  }

  // ---------- 密钥 ----------

  function renderKeys(panel, s) {
    const locked = requests.status().locked;
    const createCard = el("div", "ph-card");
    const head = el("div", "ph-card-head");
    head.append(el("h2", "ph-card-title", "签发新密钥"));
    head.append(el("span", "ph-hint", "每个密钥 = 一个客户端身份"));
    createCard.append(head);

    const nameInput = el("input", "ph-input");
    nameInput.type = "text";
    nameInput.placeholder = "新客户端名称（如 手机 / LoopForge）";
    const createBtn = actionButton("签发新密钥", "primary", "key-create", () => ({ name: nameInput.value.trim() }));
    const row = el("div", "ph-row");
    row.append(nameInput, createBtn);
    createCard.append(row);
    createCard.append(el("p", "ph-hint", "明文只在生成/重新生成时显示一次，列表只显示头尾掩码；重新生成会使旧密钥立即失效。"));
    append(panel, createCard);

    const tableCard = el("div", "ph-card");
    const tableHead = el("div", "ph-card-head");
    tableHead.append(el("h2", "ph-card-title", "固定密钥"));
    tableHead.append(el("span", "ph-hint", "共 " + s.keys.length + " 个"));
    tableCard.append(tableHead);

    const wrap = el("div", "ph-table-wrap");
    const table = el("table", "ph-table");
    const thead = el("thead");
    const hr = el("tr");
    for (const h of ["图标", "名称", "密钥", "调用", "操作"]) hr.append(el("th", null, h));
    thead.append(hr);
    table.append(thead);
    const tbody = el("tbody");
    if (!s.keys.length) {
      const tr = el("tr");
      const td = el("td", "ph-hint", "暂无密钥，点击上方「签发新密钥」创建。");
      td.colSpan = 5;
      tr.append(td);
      tbody.append(tr);
    }
    for (const k of s.keys) {
      const tr = el("tr");
      const iconTd = el("td");
      if (k.icon) {
        const img = el("img", "ph-key-icon");
        img.src = k.icon;
        img.alt = "";
        iconTd.append(img);
      } else {
        iconTd.append(el("span", "ph-key-icon", (k.name || "?").slice(0, 1)));
      }
      tr.append(iconTd);

      const nameTd = el("td");
      const nameBtn = el("button", "ph-key-name", k.name || "未命名");
      nameBtn.type = "button";
      nameBtn.addEventListener("click", async () => {
        if (requests.status().locked) { toast("请先确认上一次请求的状态"); return; }
        const name = await inputDialog("重命名客户端", k.name || "", "客户端名称");
        if (name == null) return;
        const trimmed = name.trim();
        if (!trimmed || trimmed === k.name) return;
        submitAction("key-rename", { id: k.id, name: trimmed });
      });
      nameTd.append(nameBtn);
      if (k.lastUsed) nameTd.append(el("div", "ph-hint", "最近使用 " + agoText(k.lastUsed)));
      tr.append(nameTd);

      const maskTd = el("td");
      maskTd.append(el("span", "ph-mono", k.masked || "****"));
      tr.append(maskTd);
      tr.append(el("td", "num", String(k.callCount || 0)));

      const actTd = el("td");
      const acts = el("div", "ph-actions");
      acts.append(
        actionButton("重新生成", "", "key-regenerate", { id: k.id }, {
          title: "重新生成密钥？",
          body: "旧密钥将立即失效，正在使用它的客户端需要更新配置。",
          okLabel: "重新生成",
          danger: true,
        }),
        actionButton("删除", "danger", "key-delete", { id: k.id }, {
          title: "删除密钥？",
          body: "「" + (k.name || k.id) + "」将立即失效，此操作不可撤销。",
          okLabel: "删除",
          danger: true,
        })
      );
      actTd.append(acts);
      tr.append(actTd);
      tbody.append(tr);
    }
    table.append(tbody);
    wrap.append(table);
    tableCard.append(wrap);
    append(panel, tableCard);
  }

  // ---------- 模型 ----------

  function ensureModelDraft(s) {
    const allowed = s.config.allowedModels || [];
    const enforce = s.config.enforceWhitelist !== false;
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
    const locked = requests.status().locked;

    const toolbarCard = el("div", "ph-card compact");
    const toolbar = el("div", "ph-toolbar");
    const setAll = (fn) => {
      for (const m of models) fn(m, draft);
      state.modelsDraftDirty = true;
      render();
    };
    toolbar.append(
      btn("全选", "small", () => setAll((m, d) => d.allowed.add(m.id))),
      btn("全不选", "small", () => setAll((m, d) => d.allowed.delete(m.id))),
      btn("只选免费", "small", () => setAll((m, d) => { if (m.free) d.allowed.add(m.id); else d.allowed.delete(m.id); })),
      btn(state.filterOnlySelected ? "显示全部" : "仅所选", "small", () => { state.filterOnlySelected = !state.filterOnlySelected; render(); }),
      actionButton("刷新模型", "small", "models-refresh", {})
    );
    const enforceLabel = el("label", "ph-check-label");
    const enforceBox = el("input");
    enforceBox.type = "checkbox";
    enforceBox.checked = !!draft.enforce;
    enforceBox.disabled = locked;
    enforceBox.addEventListener("change", () => {
      draft.enforce = !!enforceBox.checked;
      state.modelsDraftDirty = true;
      render();
    });
    enforceLabel.append(enforceBox, "强制白名单");
    toolbar.append(enforceLabel, el("span", "ph-spacer"));
    if (state.modelsDraftDirty) toolbar.append(tag("有未保存改动", "warn"));
    toolbar.append(actionButton("保存", "primary", "whitelist", () => ({
      allowed: Array.from(draft.allowed),
      enforceWhitelist: !!draft.enforce,
    })));
    toolbarCard.append(toolbar);
    const countHint = "已选 " + draft.allowed.size + " / " + models.length + " 个模型" +
      (s.models && s.models.scanning ? " · 正在刷新模型列表…" : "") +
      (s.models && s.models.at ? " · 更新于 " + agoText(s.models.at) : "");
    toolbarCard.append(el("p", "ph-hint", countHint));
    append(panel, toolbarCard);

    const listCard = el("div", "ph-card");
    const filtered = models.filter((m) => {
      if (state.filterOnlySelected && !draft.allowed.has(m.id)) return false;
      return true;
    });
    if (!models.length) {
      listCard.append(el("div", "ph-empty", s.models && s.models.scanning ? "正在读取模型列表…" : "暂无可用模型（请确认 Magpie 网关与供应商已启用）。"));
    } else if (!filtered.length) {
      listCard.append(el("div", "ph-empty", "没有匹配的模型。"));
    } else {
      const grid = el("div", "ph-models");
      for (const m of filtered) {
        const on = draft.allowed.has(m.id);
        const card = el("label", "ph-model" + (on ? " on" : ""));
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
        const body = el("div", "ph-model-body");
        body.append(el("div", "ph-model-id", m.id));
        if (m.name && m.name !== m.id) body.append(el("div", "ph-model-name", m.name));
        if (Array.isArray(m.badges) && m.badges.length) {
          const badges = el("div", "ph-badges");
          for (const b of m.badges) {
            const cls = b === "免费" ? "free" : "";
            badges.append(el("span", "ph-badge" + (cls ? " " + cls : ""), b));
          }
          body.append(badges);
        }
        const copyBtn = btn("复制 ID", "small ghost", (e) => {
          if (e) { e.preventDefault(); e.stopPropagation(); }
          copyText(m.id, "已复制模型 ID");
        });
        copyBtn.style.marginTop = "6px";
        body.append(copyBtn);
        card.append(cb, body);
        grid.append(card);
      }
      listCard.append(grid);
    }
    append(panel, listCard);
  }

  // ---------- 日志 ----------

  function statusClass(status) {
    if (status >= 400) return "urgent";
    if (status >= 300) return "warn";
    return "ok";
  }

  function renderLogList(parent, rows) {
    const list = el("div", "ph-log-list");
    if (!rows || !rows.length) {
      list.append(el("div", "ph-log-empty", "暂无请求记录"));
    } else {
      for (const r of rows) {
        const row = el("div", "ph-log-row");
        const main = el("div", "ph-log-main");
        main.append(
          el("span", "ph-mono", fmtTime(r.t)),
          tag(String(r.status || 0), statusClass(Number(r.status) || 0)),
          el("span", null, r.keyName || "未命名密钥"),
          el("span", "ph-mono", r.model || "—"),
          el("span", "ph-muted", String(r.ms || 0) + " ms")
        );
        const meta = el("div", "ph-log-meta",
          (r.ip || "—") + " · " + (r.path || "—") + (r.ua ? " · " + r.ua : ""));
        row.append(main, meta);
        list.append(row);
      }
    }
    parent.append(list);
  }

  function renderLogs(panel, s) {
    const card = el("div", "ph-card");
    const stats = el("div", "ph-stats");
    const mkStat = (value, label) => {
      const d = el("div", "ph-stat");
      d.append(el("b", null, value), el("span", null, label));
      return d;
    };
    stats.append(
      mkStat(String(s.stats.recent || 0), "最近请求"),
      mkStat(String(s.stats.rejected || 0), "被拒绝"),
      mkStat((s.stats.avgMs || 0) + " ms", "平均耗时")
    );
    const head = el("div", "ph-card-head");
    head.append(el("h2", "ph-card-title", "最近请求"));
    head.append(actionButton("清空日志", "danger", "logs-clear", {}, {
      title: "清空调用日志？",
      body: "仅清空 Portal Hub 的请求记录（最近 100 条历史），不影响 Magpie 自身的用量日志。",
      okLabel: "清空",
      danger: true,
    }));
    card.append(stats, head);
    card.append(el("p", "ph-hint", "最多显示最近 100 条请求；窗口内可滚动。"));
    renderLogList(card, s.requests || []);
    append(panel, card);
  }

  // ---------- 局域网 ----------

  function renderLan(panel, s) {
    const lan = s.lan || {};
    const card = el("div", "ph-card");
    const head = el("div", "ph-card-head");
    head.append(el("h2", "ph-card-title", "局域网共享"));
    head.append(tag(lan.lanOn ? "已开启" : "已关闭", lan.lanOn ? "ok" : ""));
    card.append(head);

    const row = el("div", "ph-row");
    row.style.marginBottom = "10px";
    row.append(
      actionButton("开启", lan.lanOn ? "" : "primary", "lan-enable", { on: true }),
      actionButton("关闭", lan.lanOn ? "primary" : "", "lan-enable", { on: false }),
      el("span", "ph-hint", "开关与密钥写入 Magpie 配置；若局域网仍连不上，请重启 Magpie 使监听地址生效。")
    );
    card.append(row);

    const urlRow = el("div", "ph-row");
    urlRow.style.marginBottom = "8px";
    urlRow.append(
      el("span", "ph-url-box", lan.lanUrl || "—"),
      btn("复制地址", "small", () => copyText(lan.lanUrl || "", "已复制 LAN 地址"))
    );
    const joinRow = el("div", "ph-row");
    joinRow.style.marginBottom = "8px";
    joinRow.append(
      el("span", "ph-url-box", lan.joinUrl || "—"),
      btn("复制加入链接", "small", () => copyText(lan.joinUrl || "", "已复制加入链接"))
    );
    card.append(urlRow, joinRow);

    const keyRow = el("div", "ph-row");
    keyRow.style.marginBottom = "8px";
    keyRow.append(
      el("span", "ph-url-box", lan.lanKeyMasked || "未设置网关密钥"),
      actionButton("显示一次", "", "lan-key-reveal", {}),
      actionButton("重置密钥", "danger", "lan-key-reset", {}, {
        title: "重置 LAN 网关密钥？",
        body: "将生成新的随机网关密钥并显示一次；旧密钥立即失效。",
        okLabel: "重置",
        danger: true,
      })
    );
    card.append(keyRow);

    card.append(kvList([
      ["加入密码", lan.joinPasswordSet ? "已设置" + (lan.joinPasswordSetAt ? "（" + fmtTime(lan.joinPasswordSetAt) + "）" : "") : "未设置（建议在 Magpie 主设置中配置）"],
      ["端口", String(lan.port || 3425)],
      ["允许地址 (CIDR)", (lan.allowedAddresses && lan.allowedAddresses.length ? lan.allowedAddresses.join(", ") : "—") + "（" + (lan.allowedAddressesNote || "需在 Magpie 主设置维护") + "）"],
    ]));
    card.append(el("p", "ph-hint", "复制现有网关明文密钥可点击「显示一次」，或打开独立面板使用只读输入框与复制按钮。"));
    append(panel, card);
  }

  // ---------- 静态事件绑定与启动 ----------

  function closeTopModal() {
    if (!$("ph-secret-modal").hidden) { closeSecretModal(); return true; }
    if (!$("ph-input-modal").hidden) { finishInput(null); return true; }
    if (!$("ph-confirm-modal").hidden) { finishConfirm(false); return true; }
    return false;
  }

  function bindStaticHandlers() {
    for (const b of document.querySelectorAll(".ph-tab")) {
      b.addEventListener("click", () => setTab(b.dataset.tab));
    }
    $("ph-refresh").addEventListener("click", async () => {
      await loadSnapshot();
      toast("已刷新快照");
    });
    $("ph-open-panel").addEventListener("click", async () => {
      if (requests.status().locked) { toast("请先确认上一次请求的状态"); return; }
      await submitAction("open-panel", {});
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
      if (e.key === "Enter") { e.preventDefault(); finishInput($("ph-input-value").value); }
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
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && closeTopModal()) e.preventDefault();
    });

    requests.subscribe(() => {
      renderPending();
      if (!isTypingInMain()) render();
      else state.renderNeeded = true;
      schedulePoll();
    });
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
      const note = el("div", "ph-notice", "Portal Hub 页面初始化失败：" + String((e && e.message) || e));
      app.prepend(note);
    }
  });
})();
