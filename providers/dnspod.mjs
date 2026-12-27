// magpie-portal-hub — DNSPod 适配器（DNS zone / 记录读写）
//
// 使用 DNSPod Token API（login_token = authId,authToken），凭据只由调用方传入，不落盘、不打日志。
// 统一适配器接口：verify / listZones / listRecords / addRecord / deleteRecord / modifyRecord。
// 免费版最低 TTL 600 秒，写入时自动钳制。

import { relativeHost, recordFqdn } from "./clouddns.mjs";

const DEFAULT_BASE = "https://dnsapi.cn";
const MIN_TTL = 600;

export function dnspodApiBase(opts = {}) {
  return String(opts.baseUrl || process.env.PORTAL_HUB_DNSPOD_API_BASE || DEFAULT_BASE).replace(/\/+$/, "");
}

export function buildDnspodLoginToken(creds = {}) {
  if (creds.token) {
    const t = String(creds.token).trim();
    if (t) return t;
  }
  if (creds.loginToken) return String(creds.loginToken).trim();
  const id = String(creds.authId ?? creds.id ?? "").trim();
  const token = String(creds.authToken ?? creds.token2 ?? "").trim();
  if (id && token) return `${id},${token}`;
  return "";
}

function normalizeDnspodError(status) {
  const code = String(status?.code ?? "");
  const message = String(status?.message || "");
  const authFail = ["-1", "-2", "-3", "6", "7", "8"].includes(code) || /登录|token|认证|鉴权|权限不足|不合法/i.test(message);
  return {
    code,
    status: authFail ? 401 : 400,
    error: authFail
      ? `DNSPod Token 无效或权限不足：${message || "请检查 ID,Token"}`
      : (message || "DNSPod API 请求失败"),
    advice: authFail ? "请到 DNSPod 控制台 → API 密钥 创建 Token（格式 ID,Token），并确认已开启对应域名管理权限。" : "",
  };
}

async function postForm(base, path, params, fetchImpl, timeoutMs) {
  const f = typeof fetchImpl === "function" ? fetchImpl : globalThis.fetch;
  if (typeof f !== "function") return { ok: false, status: 0, error: "当前环境不支持 fetch" };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 15000);
  try {
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null) body.append(k, String(v));
    }
    const res = await f(`${base}${path}`, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": "magpie-portal-hub/3.3 (dns)",
      },
      body: body.toString(),
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    return { ok: res.ok, status: res.status, json, text };
  } catch (e) {
    return { ok: false, status: 0, error: String(e?.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

export function createDnspodApi(creds = {}, opts = {}) {
  const fetchImpl = opts.fetchImpl || null;
  const base = dnspodApiBase(opts);
  const loginToken = buildDnspodLoginToken(creds);
  const zoneCache = new Map(); // lower name -> { id, name }
  const idCache = new Map(); // id -> name

  async function call(path, params = {}) {
    if (!loginToken) return { ok: false, status: 401, error: "缺少 DNSPod Token 凭据" };
    const r = await postForm(base, path, {
      login_token: loginToken,
      format: "json",
      lang: "cn",
      error_on_empty: "no",
      ...params,
    }, fetchImpl, opts.timeoutMs);
    if (r.error) return { ok: false, status: 0, error: r.error };
    if (!r.ok) {
      const statusInfo = r.json?.status || {};
      if (r.status === 401 || r.status === 403) {
        return { ok: false, status: r.status, error: `DNSPod 认证失败（HTTP ${r.status}）` };
      }
      if (r.status === 429) return { ok: false, status: 429, error: "DNSPod API 限流，请稍后重试" };
      const info = normalizeDnspodError({ code: statusInfo.code || "", message: statusInfo.message || r.text });
      return { ok: false, status: r.status >= 500 ? r.status : info.status, code: info.code, error: info.error, advice: info.advice, raw: r.json };
    }
    const j = r.json || {};
    const code = String(j.status?.code ?? "");
    if (code && code !== "1") {
      const info = normalizeDnspodError(j.status);
      return { ok: false, status: info.status, code: info.code, error: info.error, advice: info.advice, raw: j };
    }
    return { ok: true, status: r.status, result: j };
  }

  async function loadZones() {
    const r = await call("/Domain.List", { type: "all", offset: "0", length: "100" });
    if (!r.ok) return r;
    const domains = Array.isArray(r.result?.domains) ? r.result.domains : [];
    const out = [];
    for (const d of domains) {
      const id = String(d.id ?? d.domain_id ?? "").trim();
      const name = String(d.name || d.domain || "").trim().toLowerCase().replace(/\.$/, "");
      if (!id || !name) continue;
      const z = { id, name };
      zoneCache.set(name, z);
      idCache.set(id, name);
      out.push(z);
    }
    return { ok: true, result: out };
  }

  async function resolveZone(zone) {
    const raw = String(zone || "").trim().toLowerCase().replace(/\.$/, "");
    if (!raw) return { ok: false, status: 400, error: "缺少 DNSPod 域名 zone" };
    if (!zoneCache.size) {
      const lr = await loadZones();
      if (!lr.ok) return lr;
    }
    if (zoneCache.has(raw)) return { ok: true, result: zoneCache.get(raw) };
    if (idCache.has(raw)) return { ok: true, result: { id: raw, name: idCache.get(raw) } };
    if (/^\d+$/.test(raw)) {
      // 允许直接传数字 domain_id；补充一次列表以获取域名名
      await loadZones();
      const name = idCache.get(raw) || raw;
      return { ok: true, result: { id: raw, name } };
    }
    return { ok: false, status: 404, error: `未在 DNSPod 账号中找到域名：${raw}` };
  }

  return {
    provider: "dnspod",
    authType: "api",
    minTtl: MIN_TTL,
    verify: async () => {
      const r = await call("/User.Detail", {});
      if (!r.ok) return r;
      return { ok: true, status: r.status, result: r.result?.user || r.result || null };
    },
    listZones: async () => {
      const r = await loadZones();
      if (!r.ok) return r;
      return { ok: true, result: r.result.map((z) => ({ id: z.id, name: z.name })) };
    },
    listRecords: async (zone) => {
      const zr = await resolveZone(zone);
      if (!zr.ok) return zr;
      const z = zr.result;
      const r = await call("/Record.List", { domain_id: z.id, offset: "0", length: "500" });
      if (!r.ok) return r;
      const records = Array.isArray(r.result?.records) ? r.result.records : [];
      const out = records.map((rec) => {
        const sub = String(rec.name ?? rec.sub_domain ?? "").trim();
        const type = String(rec.type || "").toUpperCase();
        const value = String(rec.value ?? "");
        const ttl = Number(rec.ttl) || MIN_TTL;
        return {
          id: String(rec.id || ""),
          zoneName: z.name,
          zoneId: z.id,
          name: recordFqdn(sub || "@", z.name),
          host: sub || "@",
          type,
          content: value,
          ttl,
          line: rec.line || "",
          raw: rec,
        };
      });
      return { ok: true, result: out };
    },
    addRecord: async (zone, rec) => {
      const zr = await resolveZone(zone);
      if (!zr.ok) return zr;
      const z = zr.result;
      const sub = relativeHost(rec.host || rec.name || "@", z.name);
      const type = String(rec.type || "A").toUpperCase();
      const value = String(rec.value ?? rec.content ?? "");
      const ttl = Math.max(MIN_TTL, Number(rec.ttl) || MIN_TTL);
      const r = await call("/Record.Create", {
        domain_id: z.id,
        sub_domain: sub,
        record_type: type,
        record_line: "默认",
        value,
        ttl: String(ttl),
      });
      if (!r.ok) return r;
      const id = String(r.result?.record?.id || r.result?.id || "");
      return {
        ok: true,
        result: {
          id,
          zoneName: z.name,
          zoneId: z.id,
          name: recordFqdn(sub, z.name),
          type,
          content: value,
          ttl,
        },
      };
    },
    deleteRecord: async (zone, recordId) => {
      const zr = await resolveZone(zone);
      if (!zr.ok) return zr;
      return call("/Record.Remove", { domain_id: zr.result.id, record_id: String(recordId) });
    },
    modifyRecord: async (zone, rec = {}) => {
      const zr = await resolveZone(zone);
      if (!zr.ok) return zr;
      const z = zr.result;
      const sub = relativeHost(rec.host || rec.name || "@", z.name);
      const type = String(rec.type || "A").toUpperCase();
      const value = String(rec.value ?? rec.content ?? "");
      const ttl = Math.max(MIN_TTL, Number(rec.ttl) || MIN_TTL);
      const r = await call("/Record.Modify", {
        domain_id: z.id,
        record_id: String(rec.id || ""),
        sub_domain: sub,
        record_type: type,
        record_line: "默认",
        value,
        ttl: String(ttl),
      });
      if (!r.ok) return r;
      return { ok: true, result: { id: String(rec.id || ""), zoneName: z.name, zoneId: z.id, name: recordFqdn(sub, z.name), type, content: value, ttl } };
    },
  };
}
