// Portal Hub — Magpie 页面请求桥接辅助
//
// 页面处于无网络沙箱，只能通过宿主注入的 magpie.options.get/set 与插件通信：
// 写入 plugins.json 的 options.request 会让 Magpie 重载插件并交给 PortalHubPlugin。
(function () {
  "use strict";

  globalThis.PHRequests = function (opts) {
    const options = (opts && opts.options) || {};
    const maxAge = Number(opts && opts.maxAge) || 10 * 60_000;
    const timeout = Number(opts && opts.timeout) || 10_000;
    const listeners = new Set();
    const receipts = new Map();
    let pending = null;
    let sending = false;

    function emit() {
      const s = status();
      for (const fn of listeners) {
        try { fn(s); } catch (e) {}
      }
    }

    function status() {
      const expired = !!pending && Date.now() >= pending.at + maxAge;
      return {
        pending: pending ? { id: pending.id, action: pending.action, at: pending.at, expired } : null,
        sending,
        locked: !!pending && !expired,
      };
    }

    function within(promise, ms, label) {
      return new Promise((resolve, reject) => {
        let timer = setTimeout(() => reject(new Error(label || "Magpie 没有响应")), ms);
        Promise.resolve(promise).then(
          (v) => { clearTimeout(timer); resolve(v); },
          (e) => { clearTimeout(timer); reject(e); }
        );
      });
    }

    function randomId() {
      try {
        const a = new Uint8Array(16);
        crypto.getRandomValues(a);
        return Array.from(a, (n) => n.toString(16).padStart(2, "0")).join("");
      } catch (e) {
        return "r" + Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
      }
    }

    function rememberReceipts(snap) {
      if (!snap || typeof snap !== "object") return;
      const list = Array.isArray(snap.receipts) ? snap.receipts : [];
      if (snap.receipt && typeof snap.receipt === "object") list.push(snap.receipt);
      for (const r of list) {
        if (r && typeof r.id === "string" && r.id) receipts.set(r.id, r);
      }
    }

    function observeSnapshot(snap) {
      rememberReceipts(snap);
      if (!pending) return null;
      let r = receipts.get(pending.id);
      if (!r) {
        // 兜底：若历史版本或异常载荷导致回执 id 与请求 id 不一致，
        // 用 action + requestAt 唯一匹配，避免 pending 永久锁死页面。
        for (const candidate of receipts.values()) {
          if (candidate && candidate.action === pending.action
              && Number(candidate.requestAt) === Number(pending.at)) {
            r = candidate;
            break;
          }
        }
      }
      if (!r) return null;
      pending = null;
      emit();
      return r;
    }

    async function restore() {
      try {
        const saved = await within(options.get(), timeout, "读取 Magpie 设置超时");
        const req = saved && saved.request;
        if (!req || typeof req !== "object" || typeof req.id !== "string" || typeof req.action !== "string") return null;
        if (receipts.has(req.id) || pending) return null;
        const at = Number(req.at);
        const age = Date.now() - at;
        if (Number.isFinite(at) && age >= 0 && age <= maxAge) {
          pending = { id: req.id, at, action: req.action };
          emit();
          return req;
        }
        return req;
      } catch (e) {
        return null;
      }
    }

    async function send(action, payload, sendOpts) {
      if (sending) throw new Error("正在提交，请稍候");
      if (pending && Date.now() < pending.at + maxAge) throw new Error("请先确认上一次请求的状态");
      const callTimeout = Math.min(60_000, Math.max(1000, Number(sendOpts && sendOpts.timeoutMs) || timeout));
      const id = randomId();
      const extra = payload && typeof payload === "object" ? Object.assign({}, payload) : {};
      // 保留字段不能被业务载荷覆盖：例如密钥操作的 keyId 不能覆盖请求 id，
      // 否则回执 id 会与请求 id 不一致，页面 pending 永远等不到结果而锁死。
      delete extra.id;
      delete extra.action;
      delete extra.at;
      const request = Object.assign(extra, { id, action, at: Date.now() });
      sending = true;
      pending = { id, at: request.at, action };
      emit();
      try {
        let saved;
        try {
          saved = await within(options.get(), callTimeout, "读取 Magpie 设置超时");
        } catch (e) {
          pending = null;
          throw new Error("没有读到 Magpie 设置，本次未写入请求");
        }
        const next = Object.assign({}, saved && typeof saved === "object" ? saved : {}, { request });
        try {
          await within(options.set(next), callTimeout, "写入 Magpie 设置超时");
        } catch (e) {
          // 写入结果不确定：保留 pending，避免重复提交；10 分钟后可解除锁定
          throw new Error("未能确认写入结果，请在状态确认后刷新");
        }
        return request;
      } finally {
        sending = false;
        emit();
      }
    }

    function clearPending() {
      if (!pending) return false;
      pending = null;
      emit();
      return true;
    }

    function dismissExpired() {
      if (pending && Date.now() >= pending.at + maxAge) {
        pending = null;
        emit();
        return true;
      }
      return false;
    }

    function subscribe(fn) {
      listeners.add(fn);
      return function () { listeners.delete(fn); };
    }

    function hasReceipt(id) { return receipts.has(String(id)); }

    return { send, restore, observeSnapshot, status, subscribe, dismissExpired, clearPending, hasReceipt };
  };
})();
