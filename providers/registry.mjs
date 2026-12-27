// magpie-portal-hub — 服务商适配器注册表

import { createCloudflareApi } from "./cloudflare.mjs";
import { createCloudDnsApi } from "./clouddns.mjs";

export const PROVIDER_META = {
  cloudflare: {
    id: "cloudflare",
    label: "Cloudflare",
    kind: "cloudflare",
    authLabel: "OAuth 2.0 · PKCE（首选）/ API Token",
    capabilities: { dns: true, tunnel: true, saas: true, zoneNs: false },
  },
  clouddns: {
    id: "clouddns",
    label: "ClouDNS",
    kind: "dns",
    authLabel: "API 凭据（主账号 / 子账号）",
    capabilities: { dns: true, tunnel: false, saas: false, zoneNs: true },
  },
};

export function getProviderMeta(provider) {
  return PROVIDER_META[provider] || { id: String(provider || ""), label: String(provider || "未知"), kind: "dns", capabilities: {} };
}

export function createProviderApi(provider, credentials, opts = {}) {
  if (provider === "cloudflare") return createCloudflareApi(credentials, opts);
  if (provider === "clouddns") return createCloudDnsApi(credentials, opts);
  throw new Error(`不支持的账号服务商: ${provider}`);
}

export function listProviderMeta() {
  return Object.values(PROVIDER_META);
}
