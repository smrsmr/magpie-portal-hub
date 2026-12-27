// magpie-portal-hub — Cloudflare API 适配器（DNS / Tunnel / Cloudflare for SaaS）
//
// 凭据只由调用方传入（来自本机 accounts 文件），不落盘、不打日志。
// 支持 OAuth 2.0 Bearer Token 与最小权限 API Token。

const DEFAULT_BASE = "https://api.cloudflare.com/client/v4";

export function cfApiBase(opts = {}) {
  return String(opts.baseUrl || process.env.PORTAL_HUB_CF_API_BASE || DEFAULT_BASE).replace(/\/+$/, "");
}

export function interpretCfError(code, message = "") {
  const c = Number(code) || 0;
  if (c === 1456 || c === 1404) {
    return {
      code: c,
      message: "当前 Cloudflare zone 尚未启用 Cloudflare for SaaS（自定义主机名）。",
      advice: "请到 Cloudflare Dashboard → 对应域名 zone → SSL/TLS → Custom Hostnames 点击「Enable Cloudflare for SaaS」（免费版 100 个主机名，无需绑卡），启用后重试。",
    };
  }
  if (c === 10000 || c === 9109 || c === 1000) {
    return {
      code: c,
      message: "Cloudflare API Token 权限不足或无效（缺失所需权限之一：Zone:Read、DNS:Edit、Cloudflare Tunnel:Edit、SSL and Certificates:Edit）。",
      advice: "需要权限：Zone:Read、DNS:Edit、Cloudflare Tunnel:Edit，启用优选入口时还需要 SSL and Certificates:Edit，且关闭 Client IP Filtering。",
    };
  }
  if (c === 1406 || /does not CNAME to the fallback origin/i.test(String(message || ""))) {
    return {
      code: c,
      message: "自定义主机名尚未正确指向 Fallback Origin。",
      advice: "请确认验证 TXT / 临时 CNAME 已写入 DNS，并等待 Cloudflare 完成证书签发。",
    };
  }
  return {
    code: c,
    message: String(message || "Cloudflare API 请求失败").slice(0, 240),
    advice: "",
  };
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
      body: opts.body !== undefined
        ? (typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body))
        : undefined,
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

export function buildCloudflareAuthHeaders(creds = {}) {
  const token = creds.accessToken || creds.token || "";
  return token ? { authorization: `Bearer ${token}` } : {};
}

export function createCloudflareApi(creds = {}, opts = {}) {
  const fetchImpl = opts.fetchImpl || null;
  const base = cfApiBase(opts);
  const authType = creds.authType || (creds.accessToken ? "oauth" : "token");
  const headers = () => ({ ...buildCloudflareAuthHeaders(creds), ...(opts.headers || {}) });

  async function req(method, path, body) {
    const r = await apiJson(`${base}${path}`, { method, headers: headers(), body, timeoutMs: opts.timeoutMs }, fetchImpl);
    if (r.error) return { ok: false, status: 0, code: 0, error: r.error, advice: "" };
    const j = r.json || {};
    if (!r.ok || j.success === false) {
      const err = Array.isArray(j.errors) && j.errors[0] ? j.errors[0] : null;
      const info = interpretCfError(err?.code || r.status, err?.message || r.text || "");
      return { ok: false, status: r.status, code: info.code, error: info.message, advice: info.advice, raw: j };
    }
    return { ok: true, status: r.status, result: j.result, resultInfo: j.result_info || null };
  }

  async function listPaged(path, maxPages = 5) {
    const sep = path.includes("?") ? "&" : "?";
    const out = [];
    for (let page = 1; page <= maxPages; page++) {
      const r = await req("GET", `${path}${sep}page=${page}&per_page=100`);
      if (!r.ok) return r;
      const items = Array.isArray(r.result) ? r.result : [];
      out.push(...items);
      const totalPages = Number(r.resultInfo?.total_pages || 1);
      if (page >= totalPages || !items.length) break;
    }
    return { ok: true, result: out };
  }

  return {
    provider: "cloudflare",
    authType,
    verifyToken: async () => {
      if (authType === "oauth") {
        // OAuth token 不走 /user/tokens/verify；用 /zones 探测有效性并返回可用性
        const r = await req("GET", "/zones?per_page=1");
        return { ...r, label: r.ok ? "Cloudflare 账号" : undefined };
      }
      const r = await req("GET", "/user/tokens/verify");
      if (r.ok) {
        const status = r.result?.status;
        return { ok: status ? status === "active" : true, status: r.status, result: r.result, error: status && status !== "active" ? `Token 状态：${status}` : undefined };
      }
      return r;
    },
    listZones: async () => {
      const r = await listPaged("/zones");
      if (!r.ok) return r;
      return { ok: true, result: r.result.map((z) => ({ id: z.id, name: z.name, status: z.status || "" })) };
    },
    listAccounts: async () => {
      const r = await req("GET", "/accounts?per_page=50");
      if (!r.ok) return r;
      return { ok: true, result: (r.result || []).map((a) => ({ id: a.id, name: a.name || a.id })) };
    },
    listTunnels: async (accountId) => {
      if (!accountId) return { ok: false, error: "缺少 Cloudflare Account ID" };
      const r = await req("GET", `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel?is_deleted=false&per_page=50`);
      if (!r.ok) return r;
      return {
        ok: true,
        result: (r.result || []).map((t) => ({
          id: t.id,
          accountId,
          name: t.name || t.id,
          status: t.status || "",
          deleted: !!t.deleted_at,
          connections: Array.isArray(t.connections) ? t.connections.length : 0,
        })),
      };
    },
    ensureTunnel: async (accountId, name) => {
      if (!accountId) return { ok: false, error: "缺少 Cloudflare Account ID" };
      return req("POST", `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel`, {
        name: String(name || "portal-hub"),
        config_src: "cloudflare",
      });
    },
    listDnsRecords: async (zoneId) => {
      if (!zoneId) return { ok: false, error: "缺少 Cloudflare Zone ID" };
      const r = await listPaged(`/zones/${encodeURIComponent(zoneId)}/dns_records`);
      if (!r.ok) return r;
      return {
        ok: true,
        result: r.result.map((rec) => ({
          id: String(rec.id || ""),
          zoneId,
          name: String(rec.name || "").toLowerCase(),
          type: String(rec.type || "").toUpperCase(),
          content: String(rec.content || ""),
          proxied: rec.proxied === true,
          ttl: Number(rec.ttl) || 1,
          comment: rec.comment || "",
          raw: rec,
        })),
      };
    },
    createDnsRecord: async (zoneId, rec) => {
      if (!zoneId) return { ok: false, error: "缺少 Cloudflare Zone ID" };
      const body = {
        type: String(rec.type || "A").toUpperCase(),
        name: String(rec.name || "").toLowerCase(),
        content: String(rec.content || ""),
        ttl: Number(rec.ttl) || 1,
      };
      if (rec.proxied !== undefined) body.proxied = !!rec.proxied;
      if (rec.comment) body.comment = String(rec.comment).slice(0, 100);
      const r = await req("POST", `/zones/${encodeURIComponent(zoneId)}/dns_records`, body);
      if (!r.ok) return r;
      return { ok: true, result: { id: String(r.result?.id || ""), ...body, raw: r.result } };
    },
    updateDnsRecord: async (zoneId, recordId, rec) => {
      if (!zoneId || !recordId) return { ok: false, error: "缺少 zoneId 或 recordId" };
      const body = {
        type: String(rec.type || "A").toUpperCase(),
        name: String(rec.name || "").toLowerCase(),
        content: String(rec.content || ""),
        ttl: Number(rec.ttl) || 1,
      };
      if (rec.proxied !== undefined) body.proxied = !!rec.proxied;
      const r = await req("PUT", `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`, body);
      if (!r.ok) return r;
      return { ok: true, result: { id: String(r.result?.id || recordId), ...body, raw: r.result } };
    },
    deleteDnsRecord: async (zoneId, recordId) => {
      if (!zoneId || !recordId) return { ok: false, error: "缺少 zoneId 或 recordId" };
      return req("DELETE", `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`);
    },
    getFallbackOrigin: async (zoneId) => {
      if (!zoneId) return { ok: false, error: "缺少 Cloudflare Zone ID" };
      return req("GET", `/zones/${encodeURIComponent(zoneId)}/custom_hostnames/fallback_origin`);
    },
    setFallbackOrigin: async (zoneId, origin) => {
      if (!zoneId) return { ok: false, error: "缺少 Cloudflare Zone ID" };
      return req("PUT", `/zones/${encodeURIComponent(zoneId)}/custom_hostnames/fallback_origin`, { origin: String(origin || "") });
    },
    listCustomHostnames: async (zoneId) => {
      if (!zoneId) return { ok: false, error: "缺少 Cloudflare Zone ID" };
      const r = await req("GET", `/zones/${encodeURIComponent(zoneId)}/custom_hostnames?per_page=50`);
      if (!r.ok) return r;
      return { ok: true, result: Array.isArray(r.result) ? r.result : [] };
    },
    createCustomHostname: async (zoneId, hostname) => {
      if (!zoneId) return { ok: false, error: "缺少 Cloudflare Zone ID" };
      return req("POST", `/zones/${encodeURIComponent(zoneId)}/custom_hostnames`, {
        hostname: String(hostname || "").toLowerCase(),
        ssl: { method: "txt", type: "dv" },
      });
    },
    getCustomHostname: async (zoneId, id) => {
      if (!zoneId || !id) return { ok: false, error: "缺少 zoneId 或 custom hostname id" };
      return req("GET", `/zones/${encodeURIComponent(zoneId)}/custom_hostnames/${encodeURIComponent(id)}`);
    },
    deleteCustomHostname: async (zoneId, id) => {
      if (!zoneId || !id) return { ok: false, error: "缺少 zoneId 或 custom hostname id" };
      return req("DELETE", `/zones/${encodeURIComponent(zoneId)}/custom_hostnames/${encodeURIComponent(id)}`);
    },
  };
}
