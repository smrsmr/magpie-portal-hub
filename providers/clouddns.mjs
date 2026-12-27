// magpie-portal-hub — ClouDNS API 适配器（DNS zone / NS / 记录增删改查）
//
// 凭据只由调用方传入（来自本机 accounts 文件），不落盘、不打日志。

const DEFAULT_BASE = "https://api.clouddns.net";

export function cloudDnsApiBase(opts = {}) {
  return String(opts.baseUrl || process.env.PORTAL_HUB_CLOUDNS_API_BASE || DEFAULT_BASE).replace(/\/+$/, "");
}

export function recordFqdn(host, zone) {
  const h = String(host || "").trim().toLowerCase().replace(/\.$/, "");
  const z = String(zone || "").trim().toLowerCase().replace(/\.$/, "");
  if (!h || h === "@") return z;
  if (!z) return h;
  if (h === z || h.endsWith(`.${z}`)) return h;
  return `${h}.${z}`;
}

export function relativeHost(fqdn, zone) {
  const f = String(fqdn || "").trim().toLowerCase().replace(/\.$/, "");
  const z = String(zone || "").trim().toLowerCase().replace(/\.$/, "");
  if (!z) return f || "@";
  if (f === z) return "@";
  if (f.endsWith(`.${z}`)) return f.slice(0, -(z.length + 1)) || "@";
  return f;
}

async function apiJson(urlStr, opts = {}, fetchImpl = null) {
  const f = typeof fetchImpl === "function" ? fetchImpl : globalThis.fetch;
  if (typeof f !== "function") return { ok: false, status: 0, error: "当前环境不支持 fetch" };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || 15000);
  try {
    const res = await f(urlStr, {
      method: opts.method || "GET",
      headers: { accept: "application/json", ...(opts.headers || {}) },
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

function normalizeZoneList(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "object") return Object.entries(raw).map(([k, v]) => ({ id: k, ...(v && typeof v === "object" ? v : { name: String(v || k) }) }));
  return [];
}

export function normalizeCloudDnsRecords(raw, zone) {
  let arr = [];
  if (Array.isArray(raw)) arr = raw;
  else if (raw && typeof raw === "object") {
    arr = Object.entries(raw).map(([id, rec]) => ({ id: rec?.id || id, ...(rec && typeof rec === "object" ? rec : {}) }));
  }
  return arr
    .filter((r) => r && (r.type || r["record-type"]))
    .map((r) => {
      const host = String(r.host ?? "").trim();
      const nameRaw = String(r.name ?? r.fqdn ?? "").trim().toLowerCase();
      const name = nameRaw || recordFqdn(host, zone);
      const type = String(r.type || r["record-type"] || "").toUpperCase();
      const content = String(r.value ?? r["record-value"] ?? r.record ?? "").trim();
      return {
        id: String(r.id || ""),
        zoneName: zone,
        name,
        host: host || relativeHost(name, zone),
        type,
        content,
        ttl: Number(r.ttl) || 300,
        raw: r,
      };
    });
}

export function createCloudDnsApi(creds = {}, opts = {}) {
  const fetchImpl = opts.fetchImpl || null;
  const base = cloudDnsApiBase(opts);
  const auth = creds.subAuthId && creds.subAuthPassword
    ? { "sub-auth-id": String(creds.subAuthId), "sub-auth-password": String(creds.subAuthPassword) }
    : { "auth-id": String(creds.authId || ""), "auth-password": String(creds.authPassword || "") };

  async function call(path, params = {}) {
    const qs = new URLSearchParams({ ...auth, ...params });
    const sep = path.includes("?") ? "&" : "?";
    const r = await apiJson(`${base}${path}${sep}${qs.toString()}`, { method: "GET", timeoutMs: opts.timeoutMs }, fetchImpl);
    if (r.error) return { ok: false, status: 0, error: r.error };
    const j = r.json;
    if (!r.ok || (j && typeof j === "object" && String(j.status || "").toLowerCase() === "failed")) {
      return {
        ok: false,
        status: r.status,
        error: String(j?.statusDescription || j?.message || r.text || "ClouDNS API 请求失败").slice(0, 240),
        raw: j,
      };
    }
    return { ok: true, status: r.status, result: j };
  }

  return {
    provider: "clouddns",
    authType: "api",
    verify: async () => {
      const r = await call("/dns/list-zones.json", { page: "1", rows_per_page: "1" });
      if (!r.ok) return r;
      return { ok: true, status: r.status, result: normalizeZoneList(r.result) };
    },
    listZones: async () => {
      const r = await call("/dns/list-zones.json", { page: "1", rows_per_page: "100" });
      if (!r.ok) return r;
      return {
        ok: true,
        result: normalizeZoneList(r.result).map((z) => ({
          id: String(z.name || z.id || ""),
          name: String(z.name || z.id || "").toLowerCase(),
          type: String(z.type || ""),
        })).filter((z) => z.name),
      };
    },
    getZoneNs: async (zone) => {
      const r = await call("/dns/records.json", { domain_name: zone, host: "", type: "NS" });
      if (!r.ok) return r;
      const recs = normalizeCloudDnsRecords(r.result, zone).filter((x) => x.type === "NS");
      return { ok: true, result: recs.map((x) => x.content) };
    },
    listRecords: async (zone) => {
      const r = await call("/dns/records.json", { domain_name: zone });
      if (!r.ok) return r;
      return { ok: true, result: normalizeCloudDnsRecords(r.result, zone) };
    },
    addRecord: async (zone, rec) => {
      const r = await call("/dns/add-record.json", {
        domain_name: zone,
        "record-type": String(rec.type || "A").toUpperCase(),
        host: rec.host || relativeHost(rec.name, zone),
        "record-value": String(rec.value ?? rec.content ?? ""),
        ttl: String(Number(rec.ttl) || 60),
      });
      if (!r.ok) return r;
      const id = String(r.result?.id || r.result?.data?.id || "");
      return { ok: true, result: { id, zoneName: zone, name: recordFqdn(rec.host || rec.name, zone), type: String(rec.type || "A").toUpperCase(), content: String(rec.value ?? rec.content ?? ""), ttl: Number(rec.ttl) || 60 } };
    },
    deleteRecord: async (zone, recordId) => {
      return call("/dns/delete-record.json", { "domain-name": zone, "record-id": String(recordId) });
    },
    modifyRecord: async (zone, rec) => {
      return call("/dns/mod-record.json", {
        domain_name: zone,
        "record-id": String(rec.id || ""),
        host: rec.host || relativeHost(rec.name, zone),
        "record-type": String(rec.type || "A").toUpperCase(),
        "record-value": String(rec.value ?? rec.content ?? ""),
        ttl: String(Number(rec.ttl) || 60),
      });
    },
  };
}
