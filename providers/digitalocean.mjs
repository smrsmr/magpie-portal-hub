// magpie-portal-hub — DigitalOcean DNS 适配器（DNS zone / 记录读写，P2 扩展服务商）
//
// 使用 DigitalOcean REST API v2 + Personal Access Token（Bearer）。
// 统一适配器接口：verify / listZones / listRecords / addRecord / deleteRecord / modifyRecord。
// 凭据只由调用方传入，不落盘、不打日志。

import { relativeHost, recordFqdn } from "./clouddns.mjs";

const DEFAULT_BASE = "https://api.digitalocean.com";
const MIN_TTL = 30;

export function digitalOceanApiBase(opts = {}) {
  return String(opts.baseUrl || process.env.PORTAL_HUB_DIGITALOCEAN_API_BASE || DEFAULT_BASE).replace(/\/+$/, "");
}

function normalizeDoError(status, json, fallback) {
  const msg = String(json?.message || json?.id || fallback || "").trim();
  if (status === 401 || status === 403) {
    return {
      status: 401,
      error: `DigitalOcean Token 无效或权限不足：${msg || `HTTP ${status}`}`,
      advice: "请到 DigitalOcean 控制台 → API → Tokens 创建具有 read/write 权限的 Personal Access Token。",
    };
  }
  if (status === 429) return { status: 429, error: "DigitalOcean API 限流，请稍后重试" };
  return { status: status >= 500 ? status : 400, error: msg || "DigitalOcean API 请求失败" };
}

export function createDigitalOceanApi(creds = {}, opts = {}) {
  const fetchImpl = typeof opts.fetchImpl === "function" ? opts.fetchImpl : globalThis.fetch;
  const base = digitalOceanApiBase(opts);
  const token = String(creds.token || creds.accessToken || creds.apiToken || "").trim();
  const timeoutMs = Number(opts.timeoutMs) || 15000;
  const zoneCache = new Map();

  async function request(method, path, body) {
    if (!token) return { ok: false, status: 401, error: "缺少 DigitalOcean Personal Access Token" };
    if (typeof fetchImpl !== "function") return { ok: false, status: 0, error: "当前环境不支持 fetch" };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const headers = {
        accept: "application/json",
        authorization: `Bearer ${token}`,
        "user-agent": "magpie-portal-hub/3.3 (dns)",
      };
      if (body !== undefined) headers["content-type"] = "application/json";
      const res = await fetchImpl(`${base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch {}
      if (!res.ok) {
        const info = normalizeDoError(res.status, json, text);
        return { ok: false, ...info, raw: json };
      }
      return { ok: true, status: res.status, result: json };
    } catch (e) {
      return { ok: false, status: 0, error: String(e?.message || e) };
    } finally {
      clearTimeout(timer);
    }
  }

  async function loadZones() {
    const r = await request("GET", "/v2/domains?per_page=200");
    if (!r.ok) return r;
    const domains = Array.isArray(r.result?.domains) ? r.result.domains : [];
    const out = [];
    for (const d of domains) {
      const name = String(d.name || "").trim().toLowerCase().replace(/\.$/, "");
      if (!name) continue;
      const z = { id: name, name, status: "active" };
      zoneCache.set(name, z);
      out.push(z);
    }
    return { ok: true, result: out };
  }

  async function resolveZone(zone) {
    const raw = String(zone || "").trim().toLowerCase().replace(/\.$/, "");
    if (!raw) return { ok: false, status: 400, error: "缺少 DigitalOcean 域名 zone" };
    if (!zoneCache.size) {
      const lr = await loadZones();
      if (!lr.ok) return lr;
    }
    if (zoneCache.has(raw)) return { ok: true, result: zoneCache.get(raw) };
    return { ok: false, status: 404, error: `未在 DigitalOcean 账号中找到域名：${raw}` };
  }

  return {
    provider: "digitalocean",
    authType: "api",
    minTtl: MIN_TTL,
    verify: async () => {
      const r = await loadZones();
      if (!r.ok) return r;
      return { ok: true, status: r.status, result: { zones: r.result.length } };
    },
    listZones: async () => {
      const r = await loadZones();
      if (!r.ok) return r;
      return { ok: true, result: r.result };
    },
    listRecords: async (zone) => {
      const zr = await resolveZone(zone);
      if (!zr.ok) return zr;
      const z = zr.result;
      const r = await request("GET", `/v2/domains/${encodeURIComponent(z.name)}/records?per_page=500`);
      if (!r.ok) return r;
      const records = Array.isArray(r.result?.domain_records) ? r.result.domain_records : [];
      const out = records.map((rec) => {
        const sub = String(rec.name ?? "").trim();
        const type = String(rec.type || "").toUpperCase();
        const content = String(rec.data ?? "");
        const ttl = Number(rec.ttl) || 1800;
        const fqdn = !sub || sub === "@" ? z.name : (sub.endsWith(".") ? sub.slice(0, -1) : `${sub}.${z.name}`);
        return {
          id: String(rec.id ?? ""),
          zoneName: z.name,
          zoneId: z.name,
          name: fqdn,
          host: sub || "@",
          type,
          content,
          ttl,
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
      const r = await request("POST", `/v2/domains/${encodeURIComponent(z.name)}/records`, {
        type,
        name: sub,
        data: value,
        ttl,
      });
      if (!r.ok) return r;
      const created = r.result?.domain_record || {};
      return {
        ok: true,
        result: {
          id: String(created.id ?? ""),
          zoneName: z.name,
          zoneId: z.name,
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
      return request("DELETE", `/v2/domains/${encodeURIComponent(zr.result.name)}/records/${encodeURIComponent(String(recordId))}`);
    },
    modifyRecord: async (zone, rec = {}) => {
      const zr = await resolveZone(zone);
      if (!zr.ok) return zr;
      const z = zr.result;
      const sub = relativeHost(rec.host || rec.name || "@", z.name);
      const type = String(rec.type || "A").toUpperCase();
      const value = String(rec.value ?? rec.content ?? "");
      const ttl = Math.max(MIN_TTL, Number(rec.ttl) || MIN_TTL);
      const r = await request("PUT", `/v2/domains/${encodeURIComponent(z.name)}/records/${encodeURIComponent(String(rec.id || ""))}`, {
        type,
        name: sub,
        data: value,
        ttl,
      });
      if (!r.ok) return r;
      return {
        ok: true,
        result: { id: String(rec.id || ""), zoneName: z.name, zoneId: z.name, name: recordFqdn(sub, z.name), type, content: value, ttl },
      };
    },
  };
}
