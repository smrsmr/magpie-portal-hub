// magpie-portal-hub — 服务商适配器注册表

import { createCloudflareApi } from "./cloudflare.mjs";
import { createCloudDnsApi } from "./clouddns.mjs";
import { createDnspodApi } from "./dnspod.mjs";
import { createAliyunDnsApi } from "./aliyun.mjs";
import { createDigitalOceanApi } from "./digitalocean.mjs";

export const PROVIDER_META = {
  cloudflare: {
    id: "cloudflare",
    label: "Cloudflare",
    kind: "cloudflare",
    authLabel: "OAuth 2.0 · PKCE（首选）/ API Token",
    capabilities: { dns: true, tunnel: true, saas: true, zoneNs: false },
    minTtl: 60,
  },
  clouddns: {
    id: "clouddns",
    label: "ClouDNS",
    kind: "dns",
    authLabel: "API 凭据（主账号 / 子账号）",
    capabilities: { dns: true, tunnel: false, saas: false, zoneNs: true },
    minTtl: 60,
  },
  dnspod: {
    id: "dnspod",
    label: "DNSPod",
    kind: "dns",
    authLabel: "API Token（ID,Token）",
    capabilities: { dns: true, tunnel: false, saas: false, zoneNs: false },
    minTtl: 600,
  },
  aliyun: {
    id: "aliyun",
    label: "阿里云 DNS",
    kind: "dns",
    authLabel: "AccessKey ID / Secret",
    capabilities: { dns: true, tunnel: false, saas: false, zoneNs: false },
    minTtl: 600,
  },
  digitalocean: {
    id: "digitalocean",
    label: "DigitalOcean",
    kind: "dns",
    authLabel: "Personal Access Token",
    capabilities: { dns: true, tunnel: false, saas: false, zoneNs: false },
    minTtl: 30,
  },
};

export function getProviderMeta(provider) {
  return PROVIDER_META[provider] || { id: String(provider || ""), label: String(provider || "未知"), kind: "dns", capabilities: {}, minTtl: 60 };
}

export function createProviderApi(provider, credentials, opts = {}) {
  if (provider === "cloudflare") return createCloudflareApi(credentials, opts);
  if (provider === "clouddns") return createCloudDnsApi(credentials, opts);
  if (provider === "dnspod") return createDnspodApi(credentials, opts);
  if (provider === "aliyun") return createAliyunDnsApi(credentials, opts);
  if (provider === "digitalocean") return createDigitalOceanApi(credentials, opts);
  throw new Error(`不支持的账号服务商: ${provider}`);
}

export function listProviderMeta() {
  return Object.values(PROVIDER_META);
}
