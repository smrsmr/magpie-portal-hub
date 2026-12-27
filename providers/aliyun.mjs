// magpie-portal-hub — 阿里云 DNS（Alidns RPC 2015-01-09）适配器
//
// 使用 AccessKey ID / AccessKey Secret + HMAC-SHA1 RPC 签名；纯 node:crypto，无第三方依赖。
// 凭据只由调用方传入，不落盘、不打日志。
// 阿里云 DNS 最低 TTL 600 秒，写入时自动钳制。

import { createHmac, randomUUID } from "node:crypto";
import { relativeHost } from "./clouddns.mjs";

const DEFAULT_BASE = "https://alidns.aliyuncs.com";
const API_VERSION = "2015-01-09";
const MIN_TTL = 600;

export function aliyunApiBase(opts = {}) {
  return String(opts.baseUrl || process.env.PORTAL_HUB_ALIYUN_DNS_API_BASE || process.env.PORTAL_HUB_ALIYUN_API_BASE || DEFAULT_BASE).replace(/\/+$/, "");
}

export function percentEncode(value) {
  return encodeURIComponent(String(value == null ? "" : value))
    .replace(/!/g, "%21")
    .replace(/'/g, "%27")
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29")
    .replace(/\*/g, "%2A");
}

export function signAliyunRpc({ method = "GET", params = {}, accessKeySecret = "" } = {}) {
  const sortedKeys = Object.keys(params || {})
    .filter((k) => k !== "Signature" && params[k] !== undefined && params[k] !== null)
    .sort();
  const canonicalizedQueryString = sortedKeys
    .map((k) => `${percentEncode(k)}=${percentEncode(params[k])}`)
    .join("&");
  const stringToSign = `${String(method).toUpperCase()}&${percentEncode("/")}&${percentEncode(canonicalizedQueryString)}`;
  const signature = createHmac("sha1", `${String(accessKeySecret || "")}&`).update(stringToSign).digest("base64");
  return { canonicalizedQueryString, stringToSign, signature };
}

function formatUtcTimestamp(date) {
  const d = date instanceof Date ? date : new Date(date || Date.now());
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function interpretAliyunError(code, message = "") {
  const c = String(code || "");
  const msg = String(message || "");
  if (/InvalidAccessKeyId|SignatureDoesNotMatch|InvalidAccessKeySecret|Forbidden|NoPermission|Unauthorized/i.test(c) || /AccessKey|Signature|权限|认证|未授权/i.test(msg)) {
    return {
      code: c,
      status: 401,
      error: `阿里云 DNS 凭据无效或权限不足：${msg || c}`,
      advice: "请检查 AccessKey ID / Secret，并确认 RAM 权限包含云解析 DNS 的 DescribeDomains / DescribeDomainRecords / AddDomainRecord / UpdateDomainRecord / DeleteDomainRecord 或 AliyunDNSFullAccess。",
    };
  }
  if (/Throttling|LimitExceeded/i.test(c) || /限流|频繁/i.test(msg)) {
    return { code: c, status: 429, error: `阿里云 DNS 请求被限流：${msg || c}`, advice: "请稍后重试或提高巡检间隔。" };
  }
  return { code: c, status: 400, error: msg ? `阿里云 DNS 错误：${msg}` : (c || "阿里云 DNS 请求失败"), advice: "" };
}

function normalizeDomainList(json) {
  const list = json?.Domains?.Domain;
  if (Array.isArray(list)) return list;
  if (list && typeof list === "object") return [list];
  return [];
}

function normalizeRecordList(json) {
  const list = json?.DomainRecords?.Record;
  if (Array.isArray(list)) return list;
  if (list && typeof list === "object") return [list];
  return [];
}

export function createAliyunDnsApi(creds = {}, opts = {}) {
  const fetchImpl = opts.fetchImpl || null;
  const base = aliyunApiBase(opts);
  const accessKeyId = String(creds.accessKeyId || creds.accessKeyID || creds.accessId || "").trim();
  const accessKeySecret = String(creds.accessKeySecret || creds.accessSecret || creds.secret || "").trim();
  const zoneCache = new Map(); // lower name -> { id, name }
  const idCache = new Map(); // id -> name

  async function request(action, actionParams = {}) {
    if (!accessKeyId || !accessKeySecret) {
      return { ok: false, status: 401, error: "缺少阿里云 AccessKey ID / Secret 凭据" };
    }
    const f = typeof fetchImpl === "function" ? fetchImpl : globalThis.fetch;
    if (typeof f !== "function") return { ok: false, status: 0, error: "当前环境不支持 fetch" };
    const nonce = typeof opts.nonce === "function" ? String(opts.nonce()) : (opts.nonce ? String(opts.nonce) : randomUUID());
    const nowVal = typeof opts.now === "function" ? opts.now() : opts.now;
    const params = {
      Action: action,
      Format: "JSON",
      Version: API_VERSION,
      AccessKeyId: accessKeyId,
      SignatureMethod: "HMAC-SHA1",
      SignatureVersion: "1.0",
      SignatureNonce: nonce,
      Timestamp: formatUtcTimestamp(nowVal),
      ...actionParams,
    };
    const { signature } = signAliyunRpc({ method: "GET", params, accessKeySecret });
    const query = new URLSearchParams();
    for (const k of Object.keys(params).sort()) {
      if (params[k] !== undefined && params[k] !== null) query.append(k, String(params[k]));
    }
    query.append("Signature", signature);

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || 15000);
    try {
      const res = await f(`${base}/?${query.toString()}`, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: ctrl.signal,
      });
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch {}
      if (!res.ok || (json && typeof json.Code === "string" && json.Code)) {
        if (res.status === 429) return { ok: false, status: 429, error: "阿里云 DNS 请求被限流，请稍后重试", raw: json };
        if (res.status === 401 || res.status === 403) {
          return { ok: false, status: res.status, code: String(json?.Code || res.status), error: `阿里云 DNS 认证失败（HTTP ${res.status}）`, raw: json };
        }
        const info = interpretAliyunError(json?.Code || res.status, json?.Message || text);
        if (res.status >= 500) return { ok: false, status: res.status, code: info.code, error: info.error || `阿里云 DNS HTTP ${res.status}`, raw: json };
        return { ok: false, status: info.status, code: info.code, error: info.error, advice: info.advice, raw: json };
      }
      return { ok: true, status: res.status, result: json || {} };
    } catch (e) {
      return { ok: false, status: 0, error: String(e?.message || e) };
    } finally {
      clearTimeout(timer);
    }
  }

  async function loadZones() {
    const out = [];
    for (let page = 1; page <= 5; page++) {
      const r = await request("DescribeDomains", { PageNumber: String(page), PageSize: "100" });
      if (!r.ok) return r;
      const domains = normalizeDomainList(r.result);
      for (const d of domains) {
        const name = String(d.DomainName || d.domainName || "").trim().toLowerCase().replace(/\.$/, "");
        const id = String(d.DomainId || d.domainId || name).trim();
        if (!name) continue;
        const z = { id, name };
        if (!zoneCache.has(name)) {
          zoneCache.set(name, z);
          idCache.set(id, name);
          out.push(z);
        }
      }
      const total = Number(r.result?.TotalCount) || 0;
      if (!domains.length || page * 100 >= total) break;
    }
    return { ok: true, result: out };
  }

  async function resolveZone(zone) {
    const raw = String(zone || "").trim().toLowerCase().replace(/\.$/, "");
    if (!raw) return { ok: false, status: 400, error: "缺少阿里云 DNS 域名 zone" };
    if (!zoneCache.has(raw)) {
      const lr = await loadZones();
      if (!lr.ok) return lr;
    }
    if (zoneCache.has(raw)) return { ok: true, result: zoneCache.get(raw) };
    return { ok: false, status: 404, error: `未在阿里云 DNS 账号中找到域名：${raw}` };
  }

  return {
    provider: "aliyun",
    authType: "api",
    minTtl: MIN_TTL,
    verify: async () => {
      const r = await request("DescribeDomains", { PageNumber: "1", PageSize: "1" });
      if (!r.ok) return r;
      return { ok: true, status: r.status, result: { total: Number(r.result?.TotalCount) || 0 } };
    },
    listZones: async () => {
      zoneCache.clear();
      idCache.clear();
      const r = await loadZones();
      if (!r.ok) return r;
      return { ok: true, result: r.result.map((z) => ({ id: z.id, name: z.name })) };
    },
    listRecords: async (zone) => {
      const zr = await resolveZone(zone);
      if (!zr.ok) return zr;
      const z = zr.result;
      const out = [];
      for (let page = 1; page <= 5; page++) {
        const r = await request("DescribeDomainRecords", { DomainName: z.name, PageNumber: String(page), PageSize: "500" });
        if (!r.ok) return r;
        const recs = normalizeRecordList(r.result);
        for (const rec of recs) {
          const rr = String(rec.RR ?? rec.Rr ?? "").trim();
          const name = !rr || rr === "@" ? z.name : `${rr.toLowerCase()}.${z.name}`;
          out.push({
            id: String(rec.RecordId || rec.RecordID || ""),
            zoneName: z.name,
            zoneId: z.id,
            name,
            host: rr || "@",
            type: String(rec.Type || "").toUpperCase(),
            content: String(rec.Value ?? ""),
            ttl: Number(rec.TTL) || MIN_TTL,
            line: rec.Line || "",
            raw: rec,
          });
        }
        const total = Number(r.result?.TotalCount) || 0;
        if (!recs.length || page * 500 >= total) break;
      }
      return { ok: true, result: out };
    },
    addRecord: async (zone, rec) => {
      const zr = await resolveZone(zone);
      if (!zr.ok) return zr;
      const z = zr.result;
      const rr = relativeHost(rec.host || rec.name || "@", z.name);
      const type = String(rec.type || "A").toUpperCase();
      const value = String(rec.value ?? rec.content ?? "");
      const ttl = Math.max(MIN_TTL, Number(rec.ttl) || MIN_TTL);
      const r = await request("AddDomainRecord", {
        DomainName: z.name,
        RR: rr,
        Type: type,
        Value: value,
        TTL: String(ttl),
        Line: "default",
      });
      if (!r.ok) return r;
      const id = String(r.result?.RecordId || "");
      return { ok: true, result: { id, zoneName: z.name, zoneId: z.id, name: rr === "@" ? z.name : `${rr}.${z.name}`, type, content: value, ttl } };
    },
    deleteRecord: async (_zone, recordId) => {
      if (!recordId) return { ok: false, status: 400, error: "缺少阿里云 DNS RecordId" };
      return request("DeleteDomainRecord", { RecordId: String(recordId) });
    },
    modifyRecord: async (zone, rec = {}) => {
      const zr = await resolveZone(zone);
      if (!zr.ok) return zr;
      const z = zr.result;
      const rr = relativeHost(rec.host || rec.name || "@", z.name);
      const type = String(rec.type || "A").toUpperCase();
      const value = String(rec.value ?? rec.content ?? "");
      const ttl = Math.max(MIN_TTL, Number(rec.ttl) || MIN_TTL);
      const r = await request("UpdateDomainRecord", {
        RecordId: String(rec.id || ""),
        RR: rr,
        Type: type,
        Value: value,
        TTL: String(ttl),
        Line: "default",
      });
      if (!r.ok) return r;
      return { ok: true, result: { id: String(rec.id || ""), zoneName: z.name, zoneId: z.id, name: rr === "@" ? z.name : `${rr}.${z.name}`, type, content: value, ttl } };
    },
  };
}
