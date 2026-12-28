// Portal Hub · 鹊枢 — 最近请求路由流（RouteFlow / SignalRiver）引擎
//
// 视觉与语义（贴合当前 Magpie 网关路由链路）：
//   ① 客户端入口（0%W）：按入口模型 / 路由组分束独立配色
//   ② Hub 准入闸（20%W）：仅被 Hub 本地鉴权 / 白名单 / 限流拦截的请求在此以警示色渐隐终止
//   ③ Magpie 路由层（43%W）：区分路由组（auto/…、group/…、免费路由）与直连模型，显式节点锚点
//   ④ 上游模型响应（67%W → 终点图标）：从入口色渐变到真实供应商色，汇聚到「上游模型」芯片星芒图标
//   右侧为独立轮播信息栏（DOM，不压在流线上），展示「入口模型 → 实际 provider/model」、协议转换与徽标。
//
// 未采集到路由台账（旧日志 / 网关不可达）时诚实降级为「仅入口视角」，绝不伪造上游。
// 完全离线零依赖（适配 Magpie 无网络沙箱），主题配色通过页面 CSS 变量动态解析并跟随浅 / 深主题切换。

(function () {
  "use strict";

  const ROTATE_THROTTLE_MS = 2800;
  const MAX_STREAKS = 64;
  const MAX_FEATURED = 30;
  const SURFACE_INSET_Y = 26;

  // ---------- 基础工具 ----------

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function mulberry32(seed) {
    let t = seed >>> 0;
    return function () {
      t += 0x6d2b79f5;
      let r = Math.imul(t ^ (t >>> 15), 1 | t);
      r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
      return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
    };
  }

  function fracHash(n) {
    const x = Math.sin(n * 12.9898 + 78.233) * 43758.5453;
    return x - Math.floor(x);
  }

  function fmtInt(n) {
    const v = Math.round(Number(n) || 0);
    try { return v.toLocaleString("zh-CN"); } catch { return String(v); }
  }

  function fmtCompact(n) {
    const v = Number(n) || 0;
    const abs = Math.abs(v);
    if (abs >= 1e8) return (v / 1e8).toFixed(2) + " 亿";
    if (abs >= 1e4) return (v / 1e4).toFixed(abs >= 1e6 ? 0 : 1) + " 万";
    return fmtInt(v);
  }

  function fmtMs(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n < 0) return "—";
    if (n >= 1000) return (n / 1000).toFixed(n >= 10000 ? 0 : 2) + "s";
    return Math.round(n) + "ms";
  }

  function statusKind(status) {
    const n = Number(status) || 0;
    if (n === 499) return "canceled";
    if (n >= 400) return "error";
    return "ok";
  }

  function reqKey(r) {
    if (!r) return "";
    return [r.t, r.model, r.keyName, r.path, r.status].join("|");
  }

  function isDeniedReq(r) {
    if (!r) return false;
    if (r.forwarded === false || r.fwd === 0) return true;
    const rt = r.route;
    if (rt && rt.enrichStatus === "not_forwarded") return true;
    const st = Number(r.status) || 0;
    if (!rt || !rt.provider) {
      if (st === 401 || st === 403 || st === 413) return true;
    }
    return false;
  }

  function denyReasonText(r) {
    if (!r) return "Hub 策略拒绝";
    const rt = r.route;
    const reason = String((rt && rt.reason) || r.error || "").trim();
    if (reason === "model_not_allowed") return "模型未在白名单放行";
    if (reason === "invalid_api_key" || reason === "invalid") return "密钥无效或已停用";
    if (reason === "rate_limit_exceeded" || reason === "rate_limited") return "密钥达到频率 / 调用上限";
    if (reason === "key_disabled" || reason === "disabled") return "密钥已停用";
    if (reason === "key_expired" || reason === "expired") return "密钥已过期";
    if (reason === "host_not_allowed") return "密钥不允许当前入口域名";
    if (reason === "path_not_allowed") return "密钥不允许当前请求路径";
    if (reason === "ip_not_allowed") return "来源 IP 不在允许列表";
    const st = Number(r.status) || 0;
    if (st === 401) return "密钥无效或已停用";
    if (st === 403) return "策略 / 白名单 / 来源未放行";
    if (st === 413) return "请求体超过 5 MB 上限";
    if (st === 499) return "客户端上传阶段取消";
    return "被 Portal Hub 拦截";
  }

  // ---------- 分束与模型构建 ----------

  function makeBundle(list, label, refinedBy) {
    let ok = 0, canceled = 0, rejected = 0, denied = 0;
    let latSum = 0, latCount = 0, tokens = 0, latestAt = 0;
    const keys = [];
    const paths = [];
    const models = [];
    for (const r of list) {
      const k = r.keyName || "未命名";
      if (!keys.includes(k)) keys.push(k);
      const p = r.path || "";
      if (p && !paths.includes(p)) paths.push(p);
      const m = r.model || "";
      if (m && !models.includes(m)) models.push(m);
      const kind = statusKind(r.status);
      if (isDeniedReq(r)) denied++;
      if (kind === "canceled") {
        canceled++;
      } else {
        const ms = Math.max(0, Number(r.ms) || 0);
        latSum += ms;
        latCount++;
        if (kind === "error") rejected++;
        else ok++;
      }
      tokens += (Number(r.in) || 0) + (Number(r.out) || 0);
      const t = Date.parse(r.t || "");
      if (Number.isFinite(t) && t > latestAt) latestAt = t;
    }
    return {
      id: "",
      label: label || models[0] || keys[0] || "未指定模型",
      model: models[0] || "",
      models,
      multi: models.length > 1,
      keys,
      paths,
      refinedBy: refinedBy || "model",
      requests: list,
      count: list.length,
      ok,
      rejected,
      canceled,
      denied,
      errors: rejected,
      avgMs: latCount ? Math.round(latSum / latCount) : 0,
      tokens,
      latestAt,
      kept: list.some((r) => !isDeniedReq(r)),
      slot: 0,
      colorIndex: -1,
    };
  }

  function clusterRequests(requests, variant) {
    const targetMax = variant === "board" ? 7 : 9;
    if (!Array.isArray(requests) || !requests.length) return [];

    const map = new Map();
    for (const r of requests) {
      if (!r || typeof r !== "object") continue;
      const name = (r.model && String(r.model).trim()) ||
        (r.keyName && String(r.keyName).trim()) ||
        (r.path && String(r.path).trim()) ||
        "未指定模型";
      let arr = map.get(name);
      if (!arr) { arr = []; map.set(name, arr); }
      arr.push(r);
    }
    let bundles = [];
    for (const [name, list] of map.entries()) {
      bundles.push(makeBundle(list, name, "model"));
    }
    bundles.sort((a, b) => (b.count - a.count) || (b.latestAt - a.latestAt));
    if (bundles.length > targetMax) {
      const keep = bundles.slice(0, targetMax - 1);
      const rest = [];
      for (const b of bundles.slice(targetMax - 1)) rest.push(...b.requests);
      const other = makeBundle(rest, "其他模型", "merged");
      other.multi = true;
      keep.push(other);
      bundles = keep;
    }

    const distinctModels = bundles
      .filter((b) => !b.multi && b.model)
      .map((b) => b.model)
      .filter((m, i, arr) => arr.indexOf(m) === i)
      .sort((a, b) => a.localeCompare(b));
    const colorMap = new Map(distinctModels.map((m, i) => [m, i]));
    bundles.forEach((b, idx) => {
      b.slot = idx;
      b.id = "b" + idx;
      b.colorIndex = (!b.multi && b.model && colorMap.has(b.model)) ? colorMap.get(b.model) : -1;
    });
    return bundles;
  }

  function routeNodeKey(r, denied) {
    if (denied) return "__denied__";
    const rt = r && r.route;
    if (!rt || !rt.provider) return "unknown:" + (r && r.model ? r.model : "未指定模型");
    if (rt.kind === "group") return "group:" + String(rt.group && rt.group.ref || rt.asked || r.model || "group");
    return "model:" + String(rt.targetModel || r.model || "");
  }

  function buildRiverModel(snapshot, variant) {
    const s = snapshot && typeof snapshot === "object" ? snapshot : {};
    const variantName = variant === "board" ? "board" : "logs";
    const requests = Array.isArray(s.requests)
      ? s.requests.filter((r) => r && typeof r === "object")
      : [];
    const stats = s.stats && typeof s.stats === "object" ? s.stats : {};
    const agg = stats.aggregate && typeof stats.aggregate === "object" ? stats.aggregate : {};

    let okCount = 0, rejectedCount = 0, canceledCount = 0, deniedCount = 0;
    let groupHits = 0, directHits = 0, retryTotal = 0, enrichedCount = 0;
    let recentLatSum = 0, recentLatCount = 0;
    let recentIn = 0, recentOut = 0;
    const recentLat = [];
    for (const r of requests) {
      const kind = statusKind(r.status);
      const denied = isDeniedReq(r);
      if (denied) deniedCount++;
      if (kind === "canceled") {
        canceledCount++;
      } else {
        const ms = Math.max(0, Number(r.ms) || 0);
        recentLat.push(ms);
        recentLatSum += ms;
        recentLatCount++;
        if (kind === "error") rejectedCount++;
        else okCount++;
      }
      recentIn += Number(r.in) || 0;
      recentOut += Number(r.out) || 0;
      const rt = r.route;
      if (rt && rt.provider) {
        enrichedCount++;
        if (rt.kind === "group") groupHits++;
        else directHits++;
        const ret = Math.max(0, Number(rt.retries) || 0);
        retryTotal += ret;
      }
    }

    const recent = requests.length;
    const total24h = Number.isFinite(Number(agg.total)) ? Math.max(0, Number(agg.total)) : recent;
    const windowHours = Number.isFinite(Number(agg.windowHours)) ? Number(agg.windowHours) : 24;
    const noise = Math.max(0, Number(stats.noise) || 0);
    const hasAgg = agg && agg.total != null;

    const rejected = requests.length ? rejectedCount : Math.max(0, Number(stats.rejected) || 0);
    const canceled = requests.length ? canceledCount : Math.max(0, Number(stats.canceled) || 0);
    const success = Math.max(0, recent - rejected - canceled);

    const avgMs = recentLatCount
      ? Math.round(recentLatSum / recentLatCount)
      : Math.max(0, Number(stats.avgMs) || Number(agg.avgMs) || 0);

    const sortedLat = recentLat.slice().sort((a, b) => a - b);
    const pct = (p) => sortedLat.length
      ? sortedLat[Math.min(sortedLat.length - 1, Math.max(0, Math.ceil(p * sortedLat.length) - 1))]
      : 0;
    const p50 = hasAgg && Number.isFinite(Number(agg.p50)) ? Number(agg.p50) : pct(0.5);
    const p95 = hasAgg && Number.isFinite(Number(agg.p95)) ? Number(agg.p95) : pct(0.95);
    const p99 = hasAgg && Number.isFinite(Number(agg.p99)) ? Number(agg.p99) : pct(0.99);

    const inTokens = hasAgg && Number.isFinite(Number(agg.inTokens))
      ? Math.max(0, Number(agg.inTokens)) : recentIn;
    const outTokens = hasAgg && Number.isFinite(Number(agg.outTokens))
      ? Math.max(0, Number(agg.outTokens)) : recentOut;
    const totalTokens = inTokens + outTokens;
    const errorRate = hasAgg && Number.isFinite(Number(agg.errorRate))
      ? Number(agg.errorRate)
      : (success + rejected > 0 ? Math.round((rejected / (success + rejected)) * 1000) / 10 : 0);

    const bundles = clusterRequests(requests, variantName);

    // 路由层节点：按真实路由目标（路由组 ref / 直连模型 / 未解析）聚合
    const nodeMap = new Map();
    for (const r of requests) {
      const denied = isDeniedReq(r);
      if (denied) continue;
      const key = routeNodeKey(r, false);
      const rt = r.route;
      let node = nodeMap.get(key);
      if (!node) {
        let kind = "unknown";
        let label = (r.model || "未指定模型") + " · 未解析";
        let routing = "";
        let membersCount = 0;
        if (rt && rt.provider) {
          if (rt.kind === "group") {
            kind = "group";
            label = String(rt.group && rt.group.ref || rt.asked || r.model || "路由组");
            routing = String(rt.group && rt.group.routing || "");
            membersCount = Number(rt.group && rt.group.membersCount) || 0;
          } else {
            kind = "model";
            label = String(rt.targetModel || r.model || "模型");
          }
        }
        node = {
          id: "rn" + nodeMap.size,
          key,
          kind,
          label,
          routing,
          membersCount,
          count: 0,
          ok: 0,
          error: 0,
          retries: 0,
          requests: [],
          providerSet: new Set(),
          slot: 0,
        };
        nodeMap.set(key, node);
      }
      node.count++;
      if (r.status >= 400) node.error++;
      else node.ok++;
      node.retries += Math.max(0, Number(rt && rt.retries) || 0);
      if (rt && rt.provider) node.providerSet.add(rt.provider);
      node.requests.push(r);
    }
    let routeNodes = Array.from(nodeMap.values()).sort((a, b) => (b.count - a.count) || a.label.localeCompare(b.label));
    const maxRouteNodes = 6;
    if (routeNodes.length > maxRouteNodes) {
      const keep = routeNodes.slice(0, maxRouteNodes - 1);
      const rest = routeNodes.slice(maxRouteNodes - 1);
      const merged = {
        id: "rn" + keep.length,
        key: "__other_routes__",
        kind: "merged",
        label: "其他路由目标",
        routing: "",
        membersCount: 0,
        count: 0,
        ok: 0,
        error: 0,
        retries: 0,
        requests: [],
        providerSet: new Set(),
        slot: keep.length,
        mergedKeys: new Set(),
      };
      for (const m of rest) {
        merged.mergedKeys.add(m.key);
        merged.count += m.count;
        merged.ok += m.ok;
        merged.error += m.error;
        merged.retries += m.retries;
        for (const p of m.providerSet) merged.providerSet.add(p);
        for (const q of m.requests) merged.requests.push(q);
      }
      keep.push(merged);
      routeNodes = keep;
    }
    routeNodes.forEach((n, i) => { n.slot = i; });
    const nodeByKey = new Map(routeNodes.map((n) => [n.key, n]));
    for (const n of routeNodes) {
      if (n.mergedKeys) {
        for (const r of n.requests) {
          const rk = routeNodeKey(r, false);
          if (n.mergedKeys.has(rk)) n.mergedKeys.add("__req__" + reqKey(r));
        }
      }
    }
    function findRouteNode(r) {
      const key = routeNodeKey(r, false);
      const direct = nodeByKey.get(key);
      if (direct) return direct;
      for (const n of routeNodes) {
        if (n.mergedKeys && n.mergedKeys.has(key)) return n;
      }
      return routeNodes[0] || null;
    }

    // 上游供应商聚合（按 provider；未解析请求进 __direct_to_log__）
    const provMap = new Map();
    for (const r of requests) {
      if (isDeniedReq(r)) continue;
      const rt = r.route;
      const known = !!(rt && rt.provider);
      const pk = known ? String(rt.provider) : "__direct_to_log__";
      let p = provMap.get(pk);
      if (!p) {
        p = {
          key: pk,
          provider: known ? String(rt.provider) : "",
          label: known ? String(rt.providerName || rt.provider) : "未解析上游",
          count: 0,
          ok: 0,
          error: 0,
          latSum: 0,
          latCount: 0,
          models: [],
          requests: [],
          colorIndex: -1,
          slot: 0,
          merged: false,
        };
        provMap.set(pk, p);
      }
      p.count++;
      if (r.status >= 400) p.error++;
      else p.ok++;
      if (Number(r.status) !== 499) {
        p.latSum += Math.max(0, Number(r.ms) || 0);
        p.latCount++;
      }
      if (known && rt.targetModel && !p.models.includes(rt.targetModel)) {
        if (p.models.length < 6) p.models.push(rt.targetModel);
      }
      p.requests.push(r);
    }
    let providers = Array.from(provMap.values()).sort((a, b) => {
      if (a.key === "__direct_to_log__" && b.key !== "__direct_to_log__") return 1;
      if (b.key === "__direct_to_log__" && a.key !== "__direct_to_log__") return -1;
      return (b.count - a.count) || a.label.localeCompare(b.label);
    });
    const maxProviders = 6;
    if (providers.length > maxProviders) {
      const known = providers.filter((p) => p.key !== "__direct_to_log__");
      const unknown = providers.find((p) => p.key === "__direct_to_log__");
      const keep = known.slice(0, unknown ? maxProviders - 2 : maxProviders - 1);
      const rest = known.slice(keep.length);
      const merged = {
        key: "__other_providers__",
        provider: "",
        label: "其他上游",
        count: 0, ok: 0, error: 0, latSum: 0, latCount: 0,
        models: [], requests: [], colorIndex: -1, slot: keep.length, merged: true,
      };
      for (const p of rest) {
        merged.count += p.count;
        merged.ok += p.ok;
        merged.error += p.error;
        merged.latSum += p.latSum;
        merged.latCount += p.latCount;
        for (const m of p.models) if (merged.models.length < 6 && !merged.models.includes(m)) merged.models.push(m);
        for (const q of p.requests) merged.requests.push(q);
      }
      keep.push(merged);
      if (unknown) keep.push(unknown);
      providers = keep;
    }
    const knownProviders = providers.filter((p) => p.key !== "__direct_to_log__" && !p.merged);
    const distinctProvIds = knownProviders.map((p) => p.provider || p.key).sort((a, b) => a.localeCompare(b));
    const provColorMap = new Map(distinctProvIds.map((id, i) => [id, i]));
    providers.forEach((p, i) => {
      p.slot = i;
      p.avgMs = p.latCount ? Math.round(p.latSum / p.latCount) : 0;
      if (p.merged) p.colorIndex = -1;
      else if (p.key === "__direct_to_log__") p.colorIndex = -1;
      else p.colorIndex = provColorMap.has(p.provider || p.key) ? provColorMap.get(p.provider || p.key) : -1;
    });
    const provByReq = new Map();
    for (const p of providers) {
      for (const r of p.requests) provByReq.set(r, p);
    }

    const okReqs = requests.filter((r) => statusKind(r.status) === "ok" && !isDeniedReq(r));
    const featured = (okReqs.length ? okReqs : requests).slice(0, MAX_FEATURED);

    // 为每个路由节点附上 provider 分布
    for (const n of routeNodes) {
      const dist = {};
      for (const r of n.requests) {
        const rt = r.route;
        if (rt && rt.provider) dist[rt.provider] = (dist[rt.provider] || 0) + 1;
      }
      n.providerDist = Object.keys(dist)
        .map((k) => ({ provider: k, count: dist[k] }))
        .sort((a, b) => b.count - a.count);
    }

    return {
      variant: variantName,
      bundles,
      routeNodes,
      providers,
      provByReq,
      findRouteNode,
      featured,
      hasKnownProv: knownProviders.length > 0,
      stats: {
        recent,
        total24h,
        windowHours,
        success,
        rejected,
        canceled,
        denied: deniedCount,
        errors: rejected,
        avgMs,
        p50,
        p95,
        p99,
        errorRate,
        inTokens,
        outTokens,
        totalTokens,
        noise,
        groupHits,
        directHits,
        retries: retryTotal,
        enriched: enrichedCount,
      },
      summary: {
        text: "最近 " + recent + " 条 · 成功 " + success + " · 平均 " + fmtMs(avgMs),
        paperTitle: "上游模型响应",
        paperSub: enrichedCount
          ? "已通过 Hub 准入并到达上游模型 · 已关联路由 " + enrichedCount + " / " + recent + " 条"
          : "已通过 Hub 准入 · 路由详情未采集（仅入口视角）",
      },
    };
  }

  // ---------- 几何布局 ----------

  function computePreY(x, srcY, yTrack, phase, waveFreq, waveAmp, W) {
    const t = clamp(x / Math.max(1, 0.25 * W), 0, 1);
    const wave = Math.sin(t * Math.PI * waveFreq + phase) * waveAmp * (1 - t);
    const pull = Math.pow(t, 1.7);
    return srcY + (yTrack - srcY) * (pull * 0.55) + wave;
  }

  function smooth01(u) {
    const t = clamp(u, 0, 1);
    return t * t * (3 - 2 * t);
  }

  function buildPrePoints(x0, x1, srcY, yEnd, phase, waveFreq, waveAmp, stride, W, H) {
    const span = Math.max(1, x1 - x0);
    const count = Math.max(2, Math.floor(span / stride) + 1);
    const pts = new Float32Array(count * 2);
    const waveEndX = Math.min(x1, W * 0.22);
    const yWaveEnd = computePreY(waveEndX, srcY, yEnd, phase, waveFreq, waveAmp, W);
    for (let i = 0; i < count; i++) {
      const x = i === count - 1 ? x1 : Math.min(x1, x0 + i * stride);
      let y;
      if (x <= waveEndX && waveEndX > x0 + 1) {
        y = computePreY(x, srcY, yEnd, phase, waveFreq, waveAmp, W);
      } else {
        const u = (x - waveEndX) / Math.max(1, x1 - waveEndX);
        y = yWaveEnd + (yEnd - yWaveEnd) * smooth01(u);
      }
      pts[i * 2] = x;
      pts[i * 2 + 1] = clamp(y, 6, H - SURFACE_INSET_Y);
    }
    return { pts, count, step: (x1 - x0) / Math.max(1, count - 1) };
  }

  function buildPostPoints(x0, xMid, x1, y0, yMid, y1, stride, H) {
    const span = Math.max(1, x1 - x0);
    const count = Math.max(2, Math.floor(span / stride) + 1);
    const pts = new Float32Array(count * 2);
    for (let i = 0; i < count; i++) {
      const x = i === count - 1 ? x1 : Math.min(x1, x0 + i * stride);
      let y;
      if (x <= xMid) {
        const u = (x - x0) / Math.max(1, xMid - x0);
        y = y0 + (yMid - y0) * smooth01(u);
      } else {
        const u = (x - xMid) / Math.max(1, x1 - xMid);
        y = yMid + (y1 - yMid) * smooth01(u);
      }
      pts[i * 2] = x;
      pts[i * 2 + 1] = clamp(y, 6, H - SURFACE_INSET_Y);
    }
    return { pts, count, step: (x1 - x0) / Math.max(1, count - 1) };
  }

  function layoutRiver(w, h, model, opts) {
    const variant = (opts && opts.variant) || (model && model.variant) || "logs";
    const W = Math.max(240, Math.round(Number(w) || 600));
    const H = Math.max(160, Math.round(Number(h) || 260));
    const compact = H <= 252;

    const gateX = W * 0.20;
    const dropEndX = W * 0.255;
    const routeX = W * 0.43;
    const provX = W * 0.67;
    const outX = W * 0.72;
    const iconX = W * 0.755;
    const iconY = H * 0.42;
    const outY = iconY;
    const iconW = clamp(Math.round(W * 0.036), 26, 38);
    const iconH = Math.round(iconW * 1.32);
    const iconRect = { x: iconX, y: iconY - iconH / 2, w: iconW, h: iconH };

    const bundlesIn = Array.isArray(model && model.bundles) ? model.bundles : [];
    const routeNodesIn = Array.isArray(model && model.routeNodes) ? model.routeNodes : [];
    const providersIn = Array.isArray(model && model.providers) ? model.providers : [];

    if (!bundlesIn.length && !routeNodesIn.length) {
      return {
        w: W, h: H, variant, compact, gateX, dropEndX, routeX, provX, outX, iconX, iconY, outY, iconRect,
        empty: true,
        bundles: [],
        routeNodes: [],
        providers: [],
        strands: [],
        keptStrands: [],
        nonKeptStrands: [],
        totalStrands: 0,
        stride: 3,
        T: 1,
        o: 0,
        keptTop: H * 0.14,
        keptBottom: H * 0.86,
        hasKnownProv: false,
        seed: 20260928,
      };
    }

    // 槽位垂直分布
    const routeNodes = routeNodesIn.map((n, i) => Object.assign({}, n));
    const rN = Math.max(1, routeNodes.length);
    const rTop = H * 0.17;
    const rBot = H * (compact ? 0.68 : 0.71);
    routeNodes.forEach((n, i) => {
      n.slotY = rN === 1 ? H * 0.44 : rTop + (rBot - rTop) * (i / (rN - 1));
      n.halfSpan = rN === 1 ? 14 : clamp(((rBot - rTop) / rN) * 0.34, 8, 22);
    });
    const routeNodeByKey = new Map();
    routeNodes.forEach((n, i) => {
      routeNodeByKey.set(n.key, n);
      n.slot = i;
    });
    function resolveLayoutNode(bundle, req) {
      if (req && model && typeof model.findRouteNode === "function") {
        const orig = model.findRouteNode(req);
        if (orig) {
          const direct = routeNodeByKey.get(orig.key);
          if (direct) return direct;
          for (const n of routeNodes) {
            if (n.mergedKeys && (n.mergedKeys.has(orig.key) || n.key === orig.key)) return n;
          }
        }
      }
      // 回退：根据 bundle 的请求集合选
      const list = bundle.requests || [];
      for (const r of list) {
        const k = routeNodeKey(r, isDeniedReq(r));
        const hit = routeNodeByKey.get(k);
        if (hit) return hit;
      }
      return routeNodes[0] || null;
    }

    const providers = providersIn.map((p, i) => Object.assign({}, p));
    const pN = Math.max(1, providers.length);
    const pTop = H * 0.19;
    const pBot = H * (compact ? 0.66 : 0.68);
    providers.forEach((p, i) => {
      p.slotY = pN === 1 ? iconY : pTop + (pBot - pTop) * (i / (pN - 1));
      p.halfSpan = pN === 1 ? 10 : clamp(((pBot - pTop) / pN) * 0.30, 7, 18);
    });
    const provByReq = model && model.provByReq ? model.provByReq : new Map();
    function resolveLayoutProv(req) {
      const orig = req ? provByReq.get(req) : null;
      if (!orig) return null;
      const byKey = providers.find((p) => p.key === orig.key);
      if (byKey) return byKey;
      if (orig.provider) {
        const byProv = providers.find((p) => p.provider === orig.provider);
        if (byProv) return byProv;
      }
      return providers.find((p) => p.key === "__other_providers__") || null;
    }

    const o = bundlesIn.length;
    const totalStrands = clamp(
      Math.round(W / (variant === "board" ? 8.5 : 7.5)),
      variant === "board" ? 30 : 40,
      variant === "board" ? 96 : 136
    );

    const totalReqs = bundlesIn.reduce((a, b) => a + (Number(b.count) || 0), 0);
    const rng = mulberry32(20260928 + o * 131 + totalReqs * 17);
    const weights = bundlesIn.map((b) => {
      const jitter = 0.62 + rng() * 0.8;
      return jitter * Math.max(0.6, Math.sqrt(Number(b.count) || 1));
    });
    const wSum = weights.reduce((a, v) => a + v, 0) || 1;
    const counts = weights.map((wt) => Math.max(2, Math.round((wt / wSum) * totalStrands)));
    let sumC = counts.reduce((a, v) => a + v, 0);
    let guard = 0;
    while (sumC !== totalStrands && guard < totalStrands * 3) {
      guard++;
      if (sumC > totalStrands) {
        let idx = -1, maxV = 2;
        for (let i = 0; i < counts.length; i++) {
          if (counts[i] > maxV) { maxV = counts[i]; idx = i; }
        }
        if (idx < 0) break;
        counts[idx]--; sumC--;
      } else {
        let idx = 0;
        for (let i = 1; i < counts.length; i++) {
          if (counts[i] < counts[idx]) idx = i;
        }
        counts[idx]++; sumC++;
      }
    }

    const maxCount = Math.max(...counts, 1);
    const T = clamp((0.076 * H) / maxCount, 0.8, 1.7);
    const entrySlotY = (slot) => o === 1 ? H * 0.44 : H * (0.16 + (slot / (o - 1)) * 0.58);
    const spreadBand = clamp(H * 0.16, 22, 64);
    const stride = 3;

    const bundlesOut = [];
    const strands = [];
    let strandId = 0;

    bundlesIn.forEach((b, bi) => {
      const n = counts[bi];
      const yBase = entrySlotY(b.slot != null ? b.slot : bi);
      const reqs = Array.isArray(b.requests) ? b.requests : [];
      const deniedReqs = reqs.filter(isDeniedReq);
      const allowedReqs = reqs.filter((r) => !isDeniedReq(r));
      const bundleStrands = [];

      // 每个请求被选中的分配表：若同时存在拒绝与放行，至少保障拒绝侧有代表流线
      const pickReq = (k) => {
        if (!reqs.length) return null;
        if (deniedReqs.length && allowedReqs.length) {
          const deniedSlots = Math.min(n - 1, Math.max(1, Math.round((n * deniedReqs.length) / reqs.length)));
          if (k < deniedSlots) return deniedReqs[k % deniedReqs.length];
          return allowedReqs[(k - deniedSlots) % allowedReqs.length];
        }
        return reqs[k % reqs.length];
      };

      for (let k = 0; k < n; k++) {
        const id = strandId++;
        const r = pickReq(k);
        const denied = r ? isDeniedReq(r) : false;
        const frac = (k + 0.5) / n - 0.5;
        const offset = (k - (n - 1) / 2) * T;
        const h1 = fracHash(id * 7 + 1);
        const h2 = fracHash(id * 13 + 5);
        const srcY = clamp(yBase + (h1 - 0.5) * 2 * spreadBand + offset * 0.45, 8, H - SURFACE_INSET_Y);
        const phase = h2 * Math.PI * 2;
        const waveFreq = 1.6 + h1 * 2.2;
        const waveAmp = clamp(H * (0.012 + h2 * 0.020), 2.5, 11);

        if (denied) {
          const yGate = clamp(yBase + offset * 0.55, 10, H - SURFACE_INSET_Y);
          const pre = buildPrePoints(0, gateX, srcY, yGate, phase, waveFreq, waveAmp, stride, W, H);
          const post = buildPrePoints(gateX, dropEndX, yGate, yGate, 0, 0, 0, stride, W, H);
          const strand = {
            id,
            bundleIndex: bi,
            bundle: b,
            request: r,
            kept: false,
            admitted: false,
            denied: true,
            failed: false,
            localIndex: k,
            offset,
            yTrack: yGate,
            yBase,
            yEnd: yGate,
            targetY: yGate,
            pts: pre.pts,
            preCount: pre.count,
            preStep: pre.step,
            postPts: post.pts,
            postCount: post.count,
            postStartX: gateX,
            postEndX: dropEndX,
            postStep: post.step,
            routeNode: null,
            providerNode: null,
            provider: "",
            retries: 0,
          };
          strands.push(strand);
          bundleStrands.push(strand);
          continue;
        }

        // 通过 Hub 准入
        const rNode = resolveLayoutNode(b, r);
        const yNode = rNode
          ? clamp(rNode.slotY + frac * rNode.halfSpan * 1.55, 10, H - SURFACE_INSET_Y)
          : clamp(yBase + offset * 0.4, 10, H - SURFACE_INSET_Y);
        const pre = buildPrePoints(0, routeX, srcY, yNode, phase, waveFreq, waveAmp, stride, W, H);
        const pNode = resolveLayoutProv(r);
        const knownProv = !!(pNode && pNode.provider);
        const yProv = pNode
          ? clamp(pNode.slotY + frac * pNode.halfSpan * 1.7, 10, H - SURFACE_INSET_Y)
          : clamp(iconY + offset * 0.45, 10, H - SURFACE_INSET_Y);
        const endDelta = pNode ? (yProv - pNode.slotY) * 0.12 : offset * 0.32;
        const yOut = clamp(iconY + endDelta, 10, H - SURFACE_INSET_Y);
        const post = buildPostPoints(routeX, provX, outX, yNode, yProv, knownProv || pNode ? yOut : clamp(iconY + offset * 0.35, 10, H - SURFACE_INSET_Y), stride, H);
        const stKind = statusKind(r && r.status);
        const failed = stKind === "error";

        const strand = {
          id,
          bundleIndex: bi,
          bundle: b,
          request: r,
          kept: true,
          admitted: true,
          denied: false,
          failed,
          canceled: stKind === "canceled",
          localIndex: k,
          offset,
          yTrack: yNode,
          yBase,
          yEnd: yNode,
          targetY: yOut,
          pts: pre.pts,
          preCount: pre.count,
          preStep: pre.step,
          postPts: post.pts,
          postCount: post.count,
          postStartX: routeX,
          postEndX: outX,
          postStep: post.step,
          routeNode: rNode,
          providerNode: pNode,
          provider: knownProv ? pNode.provider : "",
          retries: Math.max(0, Number(r && r.route && r.route.retries) || 0),
        };
        strands.push(strand);
        bundleStrands.push(strand);
      }

      bundlesOut.push(Object.assign({}, b, {
        slotY: yBase,
        halfSpan: (n * T) * 0.5,
        strands: bundleStrands,
        thickness: n * T,
      }));
    });

    const keptStrands = strands.filter((s) => s.admitted);
    const nonKeptStrands = strands.filter((s) => !s.admitted);

    let keptTop = H * 0.14;
    let keptBottom = H * 0.82;
    if (keptStrands.length) {
      let minY = H, maxY = 0;
      for (const s of keptStrands) {
        if (s.yEnd < minY) minY = s.yEnd;
        if (s.yEnd > maxY) maxY = s.yEnd;
      }
      keptTop = clamp(minY - 8, 4, H - 4);
      keptBottom = clamp(maxY + 8, 4, H - 4);
    }

    return {
      w: W, h: H, variant, compact,
      gateX, dropEndX, routeX, provX, outX, iconX, iconY, outY, iconRect,
      empty: false,
      bundles: bundlesOut,
      routeNodes,
      providers,
      strands,
      keptStrands,
      nonKeptStrands,
      totalStrands: strands.length,
      stride,
      T,
      o,
      keptTop,
      keptBottom,
      hasKnownProv: !!(model && model.hasKnownProv),
      seed: 20260928,
    };
  }

  function sampleStrandY(pts, count, x0, x1, x) {
    if (!pts || count < 1) return 0;
    if (count === 1 || x1 <= x0) return pts[1] || 0;
    const gx = clamp(((x - x0) / (x1 - x0)) * (count - 1), 0, count - 1);
    const i = Math.floor(gx);
    const u = gx - i;
    const i2 = Math.min(count - 1, i + 1);
    return pts[i * 2 + 1] * (1 - u) + pts[i2 * 2 + 1] * u;
  }

  function samplePreY(strand, x, stride) {
    if (!strand || !strand.pts) return 0;
    const x1 = strand.postStartX != null ? strand.postStartX : 0;
    // 注意：对 pre 段，x 从 0 到 strand.postStartX（denied 为 gateX，admitted 为 routeX）
    // 原调用签名传 stride；这里直接按 pts 线性插值（pts 已按 stride 采样）
    const pts = strand.pts;
    const n = strand.preCount || (pts.length / 2);
    if (n < 2) return pts[1] || 0;
    const endX = pts[(n - 1) * 2];
    const safeEnd = endX > 1 ? endX : x1;
    const step = (strand.preStep && strand.preStep > 0) ? strand.preStep : (stride || 3);
    // 找到包含 x 的区间（pts 按 x 均匀采样，但最后一格可能略短）
    let lo = 0, hi = n - 1;
    while (lo < hi - 1) {
      const mid = (lo + hi) >> 1;
      if (pts[mid * 2] <= x) lo = mid; else hi = mid;
    }
    const xA = pts[lo * 2], xB = pts[hi * 2];
    if (x >= xB) return pts[hi * 2 + 1];
    if (x <= xA) return pts[lo * 2 + 1];
    const u = (x - xA) / Math.max(1e-6, xB - xA);
    return pts[lo * 2 + 1] * (1 - u) + pts[hi * 2 + 1] * u;
  }

  function samplePostY(strand, x) {
    if (!strand || !strand.postPts) return 0;
    const pts = strand.postPts;
    const n = strand.postCount || (pts.length / 2);
    const x0 = strand.postStartX != null ? strand.postStartX : pts[0];
    const x1 = strand.postEndX != null ? strand.postEndX : pts[(n - 1) * 2];
    if (n === 1 || x1 <= x0) return pts[1] || 0;
    // pts 可能均匀采样；用二分定位更精确
    let lo = 0, hi = n - 1;
    while (lo < hi - 1) {
      const mid = (lo + hi) >> 1;
      if (pts[mid * 2] <= x) lo = mid; else hi = mid;
    }
    const xA = pts[lo * 2], xB = pts[hi * 2];
    if (x >= xB) return pts[hi * 2 + 1];
    if (x <= xA) return pts[lo * 2 + 1];
    const u = (x - xA) / Math.max(1e-6, xB - xA);
    return pts[lo * 2 + 1] * (1 - u) + pts[hi * 2 + 1] * u;
  }

  // ---------- 悬停命中与 Tooltip ----------

  function hitTestRiver(layout, px, py, model) {
    if (!layout || layout.empty) return null;
    const { w, h, iconRect, gateX, dropEndX, routeX, outX } = layout;
    const x = Number(px);
    const y = Number(py);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;

    // 1. 上游模型图标命中（±8px）
    const pad = 8;
    if (
      x >= iconRect.x - pad && x <= iconRect.x + iconRect.w + pad &&
      y >= iconRect.y - pad && y <= iconRect.y + iconRect.h + pad
    ) {
      const summary = (model && model.summary) || {};
      return {
        kind: "paper",
        region: "paper",
        title: summary.paperTitle || "上游模型响应",
        subtitle: summary.paperSub || "已通过 Hub 准入的请求汇入上游模型",
      };
    }

    // 2. 路由层节点命中
    if (layout.routeNodes && layout.routeNodes.length) {
      if (Math.abs(x - routeX) <= 11) {
        for (let i = 0; i < layout.routeNodes.length; i++) {
          const n = layout.routeNodes[i];
          if (Math.abs(y - n.slotY) <= Math.max(12, n.halfSpan + 6)) {
            const provText = (n.providerDist || [])
              .slice(0, 3)
              .map((p) => p.provider + " " + p.count)
              .join("、");
            const kindLabel = n.kind === "group" ? "路由组" : (n.kind === "unknown" ? "未解析路由" : (n.kind === "merged" ? "其他路由" : "直连模型"));
            return {
              kind: "route-node",
              region: "route-node",
              routeNodeIndex: i,
              routeNode: n,
              bundleIndex: n.requests && n.requests[0] ? layout.bundles.findIndex((b) => b.requests.includes(n.requests[0])) : 0,
              title: kindLabel + " · " + n.label,
              subtitle: n.count + " 次请求" +
                (n.routing === "free" ? " · 免费路由" : "") +
                (n.kind === "group" && n.membersCount ? " · " + n.membersCount + " 个成员" : "") +
                (provText ? " · 分发至 " + provText : ""),
              bundle: null,
            };
          }
        }
      }
    }

    // 3. 前闸流线（x < routeX）
    const tol = 8;
    let best = null;
    let bestDist = Infinity;

    if (x >= 0 && x < routeX) {
      for (const s of layout.strands) {
        if (!s.admitted) {
          // 被拒绝流线：pre 段只到 gateX，post 段是 gateX..dropEndX
          if (x < gateX) {
            const sy = samplePreY(s, x, layout.stride);
            const d = Math.abs(sy - y);
            if (d < bestDist) { bestDist = d; best = s; }
          } else if (x <= dropEndX) {
            const sy = samplePostY(s, x);
            const d = Math.abs(sy - y);
            if (d < bestDist) { bestDist = d; best = s; }
          }
        } else {
          if (x <= routeX) {
            const sy = samplePreY(s, x, layout.stride);
            const d = Math.abs(sy - y);
            if (d < bestDist) { bestDist = d; best = s; }
          }
        }
      }
      if (best && bestDist <= tol) {
        if (!best.admitted) {
          if (x >= gateX) {
            return {
              kind: "strand",
              region: "dropped",
              bundleIndex: best.bundleIndex,
              bundle: best.bundle,
              strand: best,
              request: best.request,
              title: "未过 Hub 准入 · " + ((best.request && best.request.keyName) || "客户端"),
              subtitle: "HTTP " + (best.request ? best.request.status || 0 : 0) + " · " + denyReasonText(best.request) + "（未进入网关路由）",
            };
          }
          const r = best.request;
          return {
            kind: "strand",
            region: "source",
            bundleIndex: best.bundleIndex,
            bundle: best.bundle,
            strand: best,
            request: r,
            title: ((r && r.model) || best.bundle.label || "未指定模型") + (r && r.path ? " · " + r.path : ""),
            subtitle: "客户端 " + ((r && r.keyName) || "未命名密钥") + " · " + ((r && r.status) || 0) + " · " + fmtMs(r && r.ms),
          };
        }
        if (x < gateX) {
          const r = best.request;
          const modelText = (r && r.model) || best.bundle.model || best.bundle.label || "未指定模型";
          const pathText = r && r.path ? " · " + r.path : "";
          return {
            kind: "strand",
            region: "source",
            bundleIndex: best.bundleIndex,
            bundle: best.bundle,
            strand: best,
            request: r,
            title: modelText + pathText,
            subtitle: "客户端 " + ((r && r.keyName) || "未命名密钥") + " · " + ((r && r.status) || 0) + " · " + fmtMs(r && r.ms),
          };
        }
        // gateX..routeX：汇聚向路由节点
        const b = best.bundle;
        const rn = best.routeNode;
        return {
          kind: "bundle",
          region: "converged",
          bundleIndex: best.bundleIndex,
          bundle: b,
          strand: best,
          request: best.request,
          routeNode: rn,
          title: rn ? rn.label : b.label,
          subtitle: b.count + " 条请求汇入路由层" + (b.denied ? " · 其中 " + b.denied + " 条未过准入" : "") + " · 成功 " + b.ok,
        };
      }
    }

    // 4. 后闸流线（routeX..outX）
    if (x >= routeX && x <= outX) {
      for (const s of layout.keptStrands) {
        if (x < s.postStartX || x > s.postEndX) continue;
        const sy = samplePostY(s, x);
        const d = Math.abs(sy - y);
        if (d < bestDist) { bestDist = d; best = s; }
      }
      if (best && bestDist <= tol + 1) {
        const r = best.request;
        const rt = r && r.route;
        const failed = best.failed;
        if (rt && rt.provider) {
          return {
            kind: "bundle",
            region: "provider",
            bundleIndex: best.bundleIndex,
            bundle: best.bundle,
            strand: best,
            request: r,
            routeNode: best.routeNode,
            providerNode: best.providerNode,
            title: failed ? "上游请求失败 · HTTP " + (r.status || 0) : "已落地 · " + (rt.targetModel || rt.provider),
            subtitle: "客户端 " + ((r && r.keyName) || "未命名密钥") + " · 状态 " + ((r && r.status) || 0) + " · " + fmtMs(r && r.ms) +
              (rt.ep ? " · " + rt.ep : "") +
              (best.retries > 0 ? " · 尝试 " + (best.retries + 1) + " 次" : ""),
          };
        }
        return {
          kind: "bundle",
          region: "kept",
          bundleIndex: best.bundleIndex,
          bundle: best.bundle,
          strand: best,
          request: r,
          routeNode: best.routeNode,
          title: "已过准入 · " + ((r && r.model) || best.bundle.label) + "（上游未解析）",
          subtitle: "客户端 " + ((r && r.keyName) || "未命名密钥") + " · 状态 " + ((r && r.status) || 0) + " · " + fmtMs(r && r.ms) + " · 路由详情未采集",
        };
      }
    }

    // 5. 连接线 outX..iconX 命中最近路由节点 / 上游摘要
    if (x >= outX && x <= iconRect.x + pad && Math.abs(y - layout.iconY) <= 10) {
      const summary = (model && model.summary) || {};
      return {
        kind: "paper",
        region: "paper",
        title: summary.paperTitle || "上游模型响应",
        subtitle: summary.paperSub || "已通过 Hub 准入的请求汇入上游模型",
      };
    }

    return null;
  }

  // ---------- 颜色与主题解析 ----------

  function parseCssColor(str) {
    if (!str) return null;
    const s = String(str).trim();
    const rgbMatch = s.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+%?))?\s*\)$/i);
    if (rgbMatch) {
      let a = rgbMatch[4] != null ? (rgbMatch[4].endsWith("%") ? parseFloat(rgbMatch[4]) / 100 : parseFloat(rgbMatch[4])) : 1;
      return {
        r: Math.round(clamp(parseFloat(rgbMatch[1]), 0, 255)),
        g: Math.round(clamp(parseFloat(rgbMatch[2]), 0, 255)),
        b: Math.round(clamp(parseFloat(rgbMatch[3]), 0, 255)),
        a: clamp(a, 0, 1),
      };
    }
    const srgbMatch = s.match(/^color\(\s*srgb\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)(?:\s*\/\s*([-\d.]+%?))?\s*\)$/i);
    if (srgbMatch) {
      let a = srgbMatch[4] != null ? (srgbMatch[4].endsWith("%") ? parseFloat(srgbMatch[4]) / 100 : parseFloat(srgbMatch[4])) : 1;
      return {
        r: Math.round(clamp(parseFloat(srgbMatch[1]) * 255, 0, 255)),
        g: Math.round(clamp(parseFloat(srgbMatch[2]) * 255, 0, 255)),
        b: Math.round(clamp(parseFloat(srgbMatch[3]) * 255, 0, 255)),
        a: clamp(a, 0, 1),
      };
    }
    const hex = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (hex) {
      const h = hex[1];
      if (h.length === 3) {
        return {
          r: parseInt(h[0] + h[0], 16),
          g: parseInt(h[1] + h[1], 16),
          b: parseInt(h[2] + h[2], 16),
          a: 1,
        };
      }
      return {
        r: parseInt(h.slice(0, 2), 16),
        g: parseInt(h.slice(2, 4), 16),
        b: parseInt(h.slice(4, 6), 16),
        a: 1,
      };
    }
    return null;
  }

  function rgba(c, alpha) {
    const a = alpha == null ? (c && c.a != null ? c.a : 1) : alpha;
    return "rgba(" + Math.round(c.r) + ", " + Math.round(c.g) + ", " + Math.round(c.b) + ", " + clamp(a, 0, 1).toFixed(3) + ")";
  }

  const MODEL_PALETTE_LIGHT = [
    "#2563eb", "#16a34a", "#9333ea", "#e11d48", "#0891b2", "#ca8a04",
    "#db2777", "#4f46e5", "#0d9488", "#65a30d", "#c026d3", "#b45309",
  ];
  const MODEL_PALETTE_DARK = [
    "#60a5fa", "#34d399", "#c084fc", "#fb7185", "#22d3ee", "#facc15",
    "#f472b6", "#818cf8", "#2dd4bf", "#a3e635", "#e879f9", "#fdba74",
  ];

  const PROVIDER_PALETTE_LIGHT = [
    "#0f9d76", "#1d6fd8", "#7c3aed", "#0e8f9e", "#c26d0a", "#4f46e5",
    "#15803d", "#0e7490", "#6d28d9", "#b45309", "#2563eb", "#0f766e",
  ];
  const PROVIDER_PALETTE_DARK = [
    "#34d399", "#60a5fa", "#c084fc", "#22d3ee", "#fbbf24", "#818cf8",
    "#4ade80", "#38bdf8", "#a78bfa", "#fdba74", "#93c5fd", "#2dd4bf",
  ];

  function hslToRgb(h, s, l) {
    const hue = ((((h % 360) + 360) % 360) / 360);
    const sat = clamp(s, 0, 1);
    const lig = clamp(l, 0, 1);
    if (sat === 0) {
      const v = Math.round(lig * 255);
      return { r: v, g: v, b: v, a: 1 };
    }
    const q = lig < 0.5 ? lig * (1 + sat) : lig + sat - lig * sat;
    const p = 2 * lig - q;
    const hk = (t) => {
      let x = t;
      if (x < 0) x += 1;
      if (x > 1) x -= 1;
      if (x < 1 / 6) return p + (q - p) * 6 * x;
      if (x < 1 / 2) return q;
      if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
      return p;
    };
    return {
      r: Math.round(hk(hue + 1 / 3) * 255),
      g: Math.round(hk(hue) * 255),
      b: Math.round(hk(hue - 1 / 3) * 255),
      a: 1,
    };
  }

  function modelColorAt(index, dark) {
    if (index == null || index < 0) {
      return dark ? { r: 148, g: 163, b: 184, a: 1 } : { r: 100, g: 116, b: 139, a: 1 };
    }
    const list = dark ? MODEL_PALETTE_DARK : MODEL_PALETTE_LIGHT;
    if (index < list.length) {
      return parseCssColor(list[index]) || { r: 37, g: 99, b: 235, a: 1 };
    }
    const k = index - list.length;
    const hue = (73 + k * 137.508) % 360;
    return hslToRgb(hue, dark ? 0.78 : 0.70, dark ? 0.66 : 0.44);
  }

  function providerColorAt(index, dark) {
    if (index == null || index < 0) {
      return dark ? { r: 148, g: 163, b: 184, a: 1 } : { r: 100, g: 116, b: 139, a: 1 };
    }
    const list = dark ? PROVIDER_PALETTE_DARK : PROVIDER_PALETTE_LIGHT;
    if (index < list.length) {
      return parseCssColor(list[index]) || { r: 52, g: 211, b: 153, a: 1 };
    }
    const k = index - list.length;
    const hue = (52 + k * 137.508) % 360;
    return hslToRgb(hue, dark ? 0.76 : 0.66, dark ? 0.64 : 0.42);
  }

  let probeEl = null;
  let sampleCanvas = null;
  let sampleCtx = null;

  function ensureProbe() {
    if (probeEl || typeof document === "undefined" || !document.body) return probeEl;
    probeEl = document.createElement("span");
    probeEl.style.cssText = "position:fixed;left:-9999px;top:-9999px;width:0;height:0;pointer-events:none;visibility:hidden;";
    document.body.append(probeEl);
    return probeEl;
  }

  function sampleColorWithCanvas(cssColor) {
    try {
      if (typeof document === "undefined") return null;
      if (!sampleCanvas) {
        sampleCanvas = document.createElement("canvas");
        sampleCanvas.width = 1;
        sampleCanvas.height = 1;
        sampleCtx = sampleCanvas.getContext("2d");
      }
      if (!sampleCtx || !sampleCtx.getImageData) return null;
      sampleCtx.clearRect(0, 0, 1, 1);
      sampleCtx.fillStyle = "#000000";
      sampleCtx.fillStyle = cssColor;
      sampleCtx.fillRect(0, 0, 1, 1);
      const d = sampleCtx.getImageData(0, 0, 1, 1).data;
      return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
    } catch {
      return null;
    }
  }

  function resolveToken(probe, cssVar, fallbackRgb) {
    let raw = "";
    try {
      if (probe && typeof getComputedStyle === "function") {
        probe.style.color = "var(" + cssVar + ")";
        raw = getComputedStyle(probe).color || "";
      }
    } catch {}
    let parsed = parseCssColor(raw);
    if (!parsed) parsed = sampleColorWithCanvas(raw);
    if (!parsed) return fallbackRgb || null;
    return parsed;
  }

  function resolvePalette(rootEl) {
    const docEl = typeof document !== "undefined" ? document.documentElement : null;
    const probe = ensureProbe();

    const bgSoft = resolveToken(probe, "--bg-soft", null)
      || resolveToken(probe, "--bg", null)
      || { r: 236, g: 238, b: 241, a: 1 };
    const fg = resolveToken(probe, "--fg", { r: 20, g: 22, b: 27, a: 1 });
    const card = resolveToken(probe, "--card-solid", { r: 255, g: 255, b: 255, a: 1 });
    const orange = resolveToken(probe, "--orange", { r: 255, g: 105, b: 0, a: 1 });
    const red = resolveToken(probe, "--red", { r: 233, g: 59, b: 48, a: 1 });
    const green = resolveToken(probe, "--green", { r: 0, g: 168, b: 112, a: 1 });
    const lineRaw = resolveToken(probe, "--line-strong", { r: 20, g: 22, b: 27, a: 0.16 });

    const lum = (bgSoft.r * 0.299 + bgSoft.g * 0.587 + bgSoft.b * 0.114) / 255;
    const themeAttr = docEl ? (docEl.getAttribute("data-theme") || "") : "";
    const dark = themeAttr === "dark" || (themeAttr !== "light" && lum < 0.38);

    const pal = {
      dark,
      plateBg: rgba(bgSoft, 1),
      scrim: rgba(bgSoft, 0.62),
      ink: rgba(fg, dark ? 0.20 : 0.13),
      inkZero: rgba(fg, 0),
      inkStrong: rgba(fg, dark ? 0.92 : 0.84),
      accent: rgba(orange, 1),
      accentPost: rgba(orange, dark ? 0.62 : 0.56),
      accentStrong: rgba(orange, 0.92),
      accentGlow: rgba(orange, 0.50),
      accentZero: rgba(orange, 0),
      gate: rgba(lineRaw, dark ? 0.30 : 0.24),
      iconBg: rgba(card, 1),
      iconBorder: rgba(orange, dark ? 0.72 : 0.66),
      iconInk: rgba(fg, dark ? 0.38 : 0.30),
      iconAccent: rgba(orange, 1),
      streakTail: rgba(fg, 0),
      streakHead: rgba(fg, dark ? 0.86 : 0.72),
      streakAccentTail: rgba(orange, 0),
      streakAccentHead: rgba(orange, 1),
      streakDropZero: rgba(fg, 0),
      error: rgba(red, 0.86),
      green: rgba(green, 0.86),
      zero: rgba(fg, 0),
      _bgRgb: { r: bgSoft.r, g: bgSoft.g, b: bgSoft.b },
      _accentRgb: { r: orange.r, g: orange.g, b: orange.b },
      _redRgb: { r: red.r, g: red.g, b: red.b },
      _greenRgb: { r: green.r, g: green.g, b: green.b },
      _fvRgb: { r: fg.r, g: fg.g, b: fg.b },
      _cardRgb: { r: card.r, g: card.g, b: card.b },
      _lineRgb: { r: lineRaw.r, g: lineRaw.g, b: lineRaw.b },
      _modelCache: new Map(),
      _provCache: new Map(),
    };
    pal.modelRgb = (idx) => {
      const key = idx == null || idx < 0 ? -1 : (Number(idx) || 0);
      if (pal._modelCache.has(key)) return pal._modelCache.get(key);
      const rgb = modelColorAt(key, dark);
      pal._modelCache.set(key, rgb);
      return rgb;
    };
    pal.providerRgb = (nodeOrIdx) => {
      const idx = typeof nodeOrIdx === "object" && nodeOrIdx ? nodeOrIdx.colorIndex : nodeOrIdx;
      const key = idx == null || idx < 0 ? -1 : (Number(idx) || 0);
      if (pal._provCache.has(key)) return pal._provCache.get(key);
      const rgb = providerColorAt(key, dark);
      pal._provCache.set(key, rgb);
      return rgb;
    };
    return pal;
  }

  // ---------- Canvas 绘制 ----------

  function roundRectPath(ctx, x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.lineTo(x + w - rad, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
    ctx.lineTo(x + w, y + h - rad);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
    ctx.lineTo(x + rad, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
    ctx.lineTo(x, y + rad);
    ctx.quadraticCurveTo(x, y, x + rad, y);
    ctx.closePath();
  }

  function strokePolyline(ctx, pts, count) {
    const n = count || (pts.length / 2);
    if (n < 2) return;
    ctx.beginPath();
    ctx.moveTo(pts[0], pts[1]);
    for (let i = 1; i < n; i++) {
      ctx.lineTo(pts[i * 2], pts[i * 2 + 1]);
    }
    ctx.stroke();
  }

  function fillIcon(ctx, iconRect, palette, pulse, pulseRgb) {
    // 上游模型 / 推理核心图标：圆角芯片底座 + 四角星芒（Spark）+ 四向引脚 + 右上汇聚光点
    const { x, y, w, h } = iconRect;
    const glowRgb = pulseRgb || palette._accentRgb;
    roundRectPath(ctx, x, y, w, h, Math.max(7, w * 0.24));
    ctx.fillStyle = palette.iconBg;
    ctx.fill();
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = pulse > 0.02 ? rgba(glowRgb, 0.96) : palette.iconBorder;
    if (pulse > 0.02) {
      ctx.save();
      ctx.shadowColor = rgba(glowRgb, 0.58);
      ctx.shadowBlur = 16 * clamp(pulse, 0, 1);
    }
    ctx.stroke();
    if (pulse > 0.02) ctx.restore();

    const cx = x + w / 2;
    const cy = y + h / 2;
    // 四向引脚
    ctx.save();
    ctx.strokeStyle = pulse > 0.15 ? rgba(glowRgb, 0.95) : palette.iconBorder;
    ctx.lineWidth = 1.4;
    ctx.lineCap = "round";
    const pinL = Math.max(3.5, w * 0.12);
    for (const sgn of [-1, 1]) {
      ctx.beginPath();
      ctx.moveTo(cx + sgn * (w * 0.30), cy);
      ctx.lineTo(cx + sgn * (w * 0.30 + pinL), cy);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cx, cy + sgn * (h * 0.30));
      ctx.lineTo(cx, cy + sgn * (h * 0.30 + pinL));
      ctx.stroke();
    }
    ctx.restore();

    // 四角星芒
    const R = Math.min(w, h) * 0.26;
    const r = R * 0.36;
    ctx.beginPath();
    ctx.moveTo(cx, cy - R);
    ctx.quadraticCurveTo(cx + r * 0.5, cy - r * 0.5, cx + R, cy);
    ctx.quadraticCurveTo(cx + r * 0.5, cy + r * 0.5, cx, cy + R);
    ctx.quadraticCurveTo(cx - r * 0.5, cy + r * 0.5, cx - R, cy);
    ctx.quadraticCurveTo(cx - r * 0.5, cy - r * 0.5, cx, cy - R);
    ctx.closePath();
    ctx.fillStyle = pulse > 0.02 ? rgba(glowRgb, 1) : palette.iconAccent;
    ctx.fill();

    // 右上角小光点（多供应商汇聚指示）
    ctx.beginPath();
    ctx.arc(x + w - 7, y + 7, 2.2, 0, Math.PI * 2);
    ctx.fillStyle = rgba(glowRgb, 0.88);
    ctx.fill();
  }

  function providerNodeRgb(palette, s) {
    if (s && s.providerNode && s.providerNode.provider) {
      return palette.providerRgb(s.providerNode);
    }
    return palette.modelRgb(s && s.bundle ? s.bundle.colorIndex : -1);
  }

  function drawBase(ctx, layout, palette) {
    const { w, h, gateX, dropEndX, routeX, provX, outX, iconX, iconY, iconRect, strands, keptStrands, nonKeptStrands } = layout;
    if (layout.empty) return;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";

    // 极轻的分区视觉带
    ctx.fillStyle = palette.dark ? "rgba(255,255,255,0.016)" : "rgba(20,30,60,0.018)";
    ctx.fillRect(gateX, 0, routeX - gateX, h);
    ctx.fillStyle = palette.dark ? "rgba(255,255,255,0.028)" : "rgba(20,30,60,0.026)";
    ctx.fillRect(routeX, 0, outX - routeX, h);

    // 1. 左半段流线（入口 -> 路由节点 / 准入闸）
    const preAlpha = palette.dark ? 0.38 : 0.34;
    ctx.lineWidth = 1;
    for (const s of strands) {
      const rgb = palette.modelRgb(s.bundle && s.bundle.colorIndex);
      ctx.strokeStyle = rgba(rgb, s.admitted ? preAlpha : Math.min(0.72, preAlpha + 0.24));
      strokePolyline(ctx, s.pts, s.preCount);
    }

    // 2. 未过闸（真实拒绝）尾段：警示色渐隐 + 末端圆点
    for (const s of nonKeptStrands) {
      const rgb = s.request && s.request.status === 499 ? palette._fvRgb : palette._redRgb;
      const yEnd = samplePostY(s, dropEndX);
      const g = ctx.createLinearGradient(gateX, yEnd, dropEndX, yEnd);
      g.addColorStop(0, rgba(rgb, 0.78));
      g.addColorStop(1, rgba(rgb, 0));
      ctx.strokeStyle = g;
      ctx.lineWidth = 1.25;
      strokePolyline(ctx, s.postPts, s.postCount);
      ctx.fillStyle = rgba(rgb, 0.68);
      ctx.beginPath();
      ctx.arc(dropEndX - 3, yEnd, 1.6, 0, Math.PI * 2);
      ctx.fill();
    }

    // 3. 右半段分流：从路由节点入口色渐变到目标供应商色（连续至 outX）
    const known = layout.hasKnownProv;
    const postAlpha = known ? (palette.dark ? 0.84 : 0.78) : 0.42;
    const provFrac = clamp((provX - routeX) / Math.max(1, outX - routeX), 0.08, 0.98);
    for (const s of keptStrands) {
      const fromRgb = palette.modelRgb(s.bundle && s.bundle.colorIndex);
      let toRgb = providerNodeRgb(palette, s);
      if (s.failed) toRgb = palette._redRgb;
      const alpha = s.failed ? 0.80 : (s.canceled ? 0.38 : postAlpha);
      const g = ctx.createLinearGradient(routeX, s.yEnd, outX, layout.iconY);
      g.addColorStop(0, rgba(fromRgb, alpha));
      g.addColorStop(provFrac, rgba(toRgb, alpha));
      g.addColorStop(1, rgba(toRgb, alpha * 0.62));
      ctx.strokeStyle = g;
      ctx.lineWidth = known ? 1.35 : 1.05;
      strokePolyline(ctx, s.postPts, s.postCount);
    }

    // 4. 路由层节点锚点（圆角竖胶囊 + 可选短标签）
    ctx.font = "600 10px " + (palette.font || "sans-serif");
    for (const n of layout.routeNodes) {
      const isFree = n.routing === "free";
      const col = isFree ? palette._greenRgb : (n.kind === "unknown" ? palette._fvRgb : palette._accentRgb);
      const top = clamp(n.slotY - Math.max(8, n.halfSpan + 1), 6, h - 30);
      const bot = clamp(n.slotY + Math.max(8, n.halfSpan + 1), 12, h - 24);
      roundRectPath(ctx, routeX - 5, top, 10, Math.max(16, bot - top), 4.5);
      ctx.fillStyle = rgba(palette._bgRgb, 0.86);
      ctx.fill();
      ctx.lineWidth = 1.25;
      ctx.strokeStyle = n.kind === "group" ? rgba(col, 0.72) : rgba(palette._fvRgb, palette.dark ? 0.34 : 0.28);
      ctx.stroke();
      if (isFree) {
        ctx.beginPath();
        ctx.arc(routeX, top + 4.5, 1.8, 0, Math.PI * 2);
        ctx.fillStyle = rgba(palette._greenRgb, 0.95);
        ctx.fill();
      }
      // 节点短标签（节点较少且高度允许时显示）
      if (layout.routeNodes.length <= 5 && h >= 220 && n.label) {
        ctx.textAlign = "center";
        ctx.fillStyle = rgba(palette._fvRgb, palette.dark ? 0.34 : 0.32);
        const short = n.label.length > 18 ? n.label.slice(0, 17) + "…" : n.label;
        ctx.fillText(short, routeX, Math.max(11, top - 6));
      }
    }

    // 5. Hub 准入闸（真实策略闸，x = 0.20W）
    ctx.strokeStyle = palette.gate;
    ctx.lineWidth = 1;
    const gTop = clamp(layout.keptTop, 10, h - 28);
    const gBot = clamp(layout.keptBottom, 20, h - 26);
    ctx.beginPath();
    ctx.moveTo(gateX, gTop);
    ctx.lineTo(gateX, gBot);
    ctx.moveTo(gateX - 3.5, gTop);
    ctx.lineTo(gateX + 3.5, gTop);
    ctx.moveTo(gateX - 3.5, gBot);
    ctx.lineTo(gateX + 3.5, gBot);
    ctx.stroke();

    // 6. 汇聚终点连线 + 上游模型图标
    ctx.save();
    ctx.lineCap = "round";
    ctx.strokeStyle = palette.accentGlow;
    ctx.globalAlpha = 0.26;
    ctx.lineWidth = 4.6;
    ctx.beginPath();
    ctx.moveTo(outX, iconY);
    ctx.lineTo(iconRect.x, iconY);
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.strokeStyle = palette.accentStrong;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(outX, iconY);
    ctx.lineTo(iconRect.x, iconY);
    ctx.stroke();
    ctx.restore();

    fillIcon(ctx, iconRect, palette, 0);
    ctx.font = "600 10px " + (palette.font || "sans-serif");
    ctx.textAlign = "center";
    ctx.fillStyle = rgba(palette._fvRgb, palette.dark ? 0.40 : 0.38);
    ctx.fillText("上游模型", iconRect.x + iconRect.w / 2, iconRect.y + iconRect.h + 13);

    // 7. 底部四阶段刻度
    ctx.font = "600 10px " + (palette.font || "sans-serif");
    ctx.textAlign = "center";
    ctx.fillStyle = rgba(palette._fvRgb, palette.dark ? 0.38 : 0.36);
    const stageY = h - 9;
    ctx.fillText("① 客户端入口", w * 0.085, stageY);
    ctx.fillText("② Hub 准入校验", w * 0.25, stageY);
    ctx.fillText("③ Magpie 路由分发", w * 0.46, stageY);
    ctx.fillText("④ 上游模型响应", w * 0.68, stageY);

    // 8. 左缘渐显（destination-out）
    const fadeW = Math.max(14, w * 0.045);
    ctx.save();
    ctx.globalCompositeOperation = "destination-out";
    const lg = ctx.createLinearGradient(0, 0, fadeW, 0);
    lg.addColorStop(0, "rgba(0,0,0,0.88)");
    lg.addColorStop(0.6, "rgba(0,0,0,0.24)");
    lg.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = lg;
    ctx.fillRect(0, 0, fadeW, h);
    ctx.restore();
  }

  function drawHoverHighlight(ctx, layout, palette, hover) {
    if (!hover || layout.empty) return;
    if (hover.kind === "paper") {
      fillIcon(ctx, layout.iconRect, palette, 0.9);
      return;
    }
    if (hover.region === "route-node" && hover.routeNode) {
      const n = hover.routeNode;
      const top = clamp(n.slotY - Math.max(9, n.halfSpan + 2), 5, layout.h - 30);
      const bot = clamp(n.slotY + Math.max(9, n.halfSpan + 2), 12, layout.h - 24);
      roundRectPath(ctx, layout.routeX - 6, top, 12, Math.max(18, bot - top), 5);
      ctx.save();
      ctx.strokeStyle = palette.accentStrong;
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.restore();
      return;
    }
    if (hover.kind === "strand" && hover.strand) {
      const s = hover.strand;
      const rgb = palette.modelRgb(s.bundle && s.bundle.colorIndex);
      ctx.save();
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.strokeStyle = rgba(rgb, 1);
      ctx.lineWidth = 1.9;
      strokePolyline(ctx, s.pts, s.preCount);
      if (s.admitted) {
        const toRgb = s.failed ? palette._redRgb : providerNodeRgb(palette, s);
        const g = ctx.createLinearGradient(s.postStartX, s.yEnd, s.postEndX, s.targetY);
        g.addColorStop(0, rgba(rgb, 1));
        g.addColorStop(1, rgba(toRgb, 1));
        ctx.strokeStyle = g;
        ctx.lineWidth = 2.1;
        strokePolyline(ctx, s.postPts, s.postCount);
      } else {
        ctx.strokeStyle = rgba(s.request && s.request.status === 499 ? palette._fvRgb : palette._redRgb, 1);
        ctx.lineWidth = 1.8;
        strokePolyline(ctx, s.postPts, s.postCount);
      }
      ctx.restore();
      return;
    }
    if (hover.kind === "bundle" && hover.strand) {
      const targetProv = hover.strand.providerNode;
      ctx.save();
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      for (const s of layout.strands) {
        if (s.providerNode !== targetProv || !targetProv) continue;
        const rgb = providerNodeRgb(palette, s);
        ctx.strokeStyle = rgba(rgb, 0.95);
        ctx.lineWidth = 1.7;
        strokePolyline(ctx, s.postPts, s.postCount);
      }
      ctx.restore();
    }
  }

  function drawStreak(ctx, layout, palette, st) {
    const s = layout.strands[st.strandIdx];
    if (!s) return;
    const x1 = st.x;
    const x0 = Math.max(-24, x1 - st.len);
    const clampedX1 = Math.min(x1, s.postEndX);
    const clampedX0 = Math.max(0, x0);
    if (clampedX1 <= 0 || clampedX1 <= clampedX0) return;

    let rgb;
    if (!s.admitted) {
      rgb = s.request && s.request.status === 499 ? palette._fvRgb : palette._redRgb;
    } else if (clampedX1 > layout.routeX && s.providerNode && s.providerNode.provider) {
      rgb = providerNodeRgb(palette, s);
    } else {
      rgb = palette.modelRgb(s.bundle && s.bundle.colorIndex);
    }

    const predY0 = clampedX0 <= s.postStartX
      ? samplePreY(s, Math.min(clampedX0, s.postStartX), layout.stride)
      : samplePostY(s, clampedX0);
    const predY1 = clampedX1 <= s.postStartX
      ? samplePreY(s, clampedX1, layout.stride)
      : samplePostY(s, clampedX1);

    ctx.save();
    ctx.lineWidth = 1.8;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.globalAlpha = !s.admitted && x1 > layout.gateX
      ? Math.max(0, 1 - (x1 - layout.gateX) / Math.max(1, layout.dropEndX - layout.gateX))
      : 1;
    const grad = ctx.createLinearGradient(clampedX0, predY0, clampedX1, predY1);
    grad.addColorStop(0, rgba(rgb, 0));
    grad.addColorStop(1, rgba(rgb, s.failed ? 0.92 : (s.admitted ? 0.95 : 0.82)));
    ctx.strokeStyle = grad;
    ctx.beginPath();
    ctx.moveTo(clampedX0, predY0);
    ctx.lineTo(clampedX1, predY1);
    ctx.stroke();
    ctx.restore();
  }

  // ---------- 组件实例 ----------

  function makeEl(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = String(text);
    return node;
  }

  function formatAgo(t) {
    if (!t) return "";
    const n = Date.parse(t);
    if (!Number.isFinite(n)) return "";
    const s = Math.max(0, Math.round((Date.now() - n) / 1000));
    if (s < 60) return s + " 秒前";
    if (s < 3600) return Math.round(s / 60) + " 分钟前";
    if (s < 86400) return Math.round(s / 3600) + " 小时前";
    return Math.round(s / 86400) + " 天前";
  }

  function create(opts) {
    const o = opts && typeof opts === "object" ? opts : {};
    const variant = o.variant === "board" ? "board" : "logs";

    let model = buildRiverModel({ requests: [], stats: {} }, variant);
    let palette = resolvePalette(null);
    let layout = layoutRiver(720, variant === "board" ? 248 : 288, model, { variant });
    let cachedW = layout.w;
    let cachedH = layout.h;
    let currentSig = "";
    let destroyed = false;
    let hover = null;
    let particles = [];
    let spawnAcc = 0;
    let iconPulse = 0;
    let iconPulseRgb = null;
    let spotIdx = 0;
    let lastSpotKey = "";
    let lastRotateAt = 0;
    let isInView = true;
    let rafId = 0;
    let lastFrameTs = 0;
    let syncTimer = 0;
    let rotateTimer = 0;

    let mediaReduced = null;
    let mediaDark = null;

    function prefersReducedMotion() {
      if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
      try { return window.matchMedia("(prefers-reduced-motion: reduce)").matches; } catch { return false; }
    }

    // ---------- DOM 构建 ----------
    const root = makeEl("div", "river-shell river-shell-" + variant);
    const layoutEl = makeEl("div", "river-layout");

    const plate = makeEl("div", "river-plate river-plate-" + variant);
    plate.setAttribute("role", "img");
    plate.setAttribute("aria-label", "最近请求路由流：按入口模型汇聚经 Hub 准入闸进入 Magpie 路由层并流向实际上游模型");

    const canvas = document.createElement("canvas");
    canvas.className = "river-canvas";
    canvas.setAttribute("aria-hidden", "true");
    plate.append(canvas);

    const emptyMsg = makeEl("div", "river-empty", "暂无请求记录");
    emptyMsg.hidden = true;
    plate.append(emptyMsg);

    const tooltip = makeEl("div", "river-tooltip");
    tooltip.hidden = true;
    const tipTitle = makeEl("div", "river-tip-title");
    const tipDot = makeEl("i", "river-tip-dot");
    tipDot.hidden = true;
    const tipText = makeEl("span", "river-tip-text");
    tipTitle.append(tipDot, tipText);
    const tipSub = makeEl("div", "river-tip-sub");
    tooltip.append(tipTitle, tipSub);
    plate.append(tooltip);

    // 右侧独立轮播信息栏（绝不压在流线上）
    const spot = makeEl("div", "river-spot river-spot-panel");
    spot.setAttribute("role", "region");
    spot.setAttribute("aria-label", "最近请求路由轮播");
    const spotTop = makeEl("div", "river-spot-top");
    const spotEyebrow = makeEl("span", "river-spot-eyebrow", "最近请求");
    const spotLive = makeEl("span", "river-spot-live", "实时");
    const spotLiveDot = makeEl("i");
    spotLive.prepend(spotLiveDot);
    spotTop.append(spotEyebrow, spotLive);

    const spotBody = makeEl("div", "river-spot-body");
    const spotItem = makeEl("div", "river-spot-item");
    const spotAsked = makeEl("div", "river-spot-asked", "等待请求…");
    const spotArrow = makeEl("div", "river-spot-arrow", "Magpie 路由命中");
    const spotTarget = makeEl("div", "river-spot-target", "—");
    const spotBadges = makeEl("div", "river-spot-badges");
    spotItem.append(spotAsked, spotArrow, spotTarget, spotBadges);
    spotBody.append(spotItem);

    const spotMeta = makeEl("div", "river-spot-meta");
    const spotMeta1 = makeEl("div", "river-spot-meta1", "暂无记录");
    const spotMeta2 = makeEl("div", "river-spot-meta2 mono", "—");
    spotMeta.append(spotMeta1, spotMeta2);

    spot.append(spotTop, spotBody, spotMeta);
    spot.addEventListener("click", () => {
      const req = currentSpotReq();
      if (req && typeof o.onSelectRequest === "function") {
        try { o.onSelectRequest(req, spotIdx); } catch {}
      }
    });

    layoutEl.append(plate, spot);
    root.append(layoutEl);

    // ---------- 尺寸与离屏底图 ----------

    function getDpr() {
      try { return clamp(window.devicePixelRatio || 1, 1, 2); } catch { return 1; }
    }

    function measure() {
      const r = plate.getBoundingClientRect ? plate.getBoundingClientRect() : null;
      if (r && r.width >= 120 && r.height >= 100) {
        const nw = Math.round(r.width);
        const nh = Math.round(r.height);
        if (nw !== cachedW || nh !== cachedH) {
          cachedW = nw;
          cachedH = nh;
          return true;
        }
      }
      return false;
    }

    let baseCanvas = null;
    let baseCtx = null;
    let mainCtx = null;

    function setupCanvasSize() {
      const dpr = getDpr();
      const pw = Math.round(cachedW * dpr);
      const ph = Math.round(cachedH * dpr);
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw;
        canvas.height = ph;
      }
      if (!mainCtx) {
        try { mainCtx = canvas.getContext ? canvas.getContext("2d") : null; } catch { mainCtx = null; }
      }
      if (!baseCanvas && document.createElement) baseCanvas = document.createElement("canvas");
      if (baseCanvas && (baseCanvas.width !== pw || baseCanvas.height !== ph)) {
        baseCanvas.width = pw;
        baseCanvas.height = ph;
      }
      if (baseCanvas && !baseCtx && baseCanvas.getContext) {
        try { baseCtx = baseCanvas.getContext("2d"); } catch { baseCtx = null; }
      }
      if (mainCtx && mainCtx.setTransform) mainCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function rebuildBase() {
      if (!baseCtx) return;
      baseCtx.save();
      if (baseCtx.setTransform) {
        const dpr = getDpr();
        baseCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
      baseCtx.clearRect(0, 0, layout.w, layout.h);
      if (palette.font == null) {
        try {
          const cs = getComputedStyle(document.body);
          palette.font = (cs && cs.fontFamily) || "sans-serif";
        } catch { palette.font = "sans-serif"; }
      }
      drawBase(baseCtx, layout, palette);
      baseCtx.restore();
    }

    function layoutSignature(m, w, h) {
      const bs = (m.bundles || []).map((b) => [b.id, b.label, b.colorIndex, b.count, b.ok, b.denied ? 1 : 0, b.slot].join(":")).join(";");
      const rs = (m.routeNodes || []).map((n) => [n.key, n.kind, n.routing, n.count, n.ok, n.error].join(":")).join(";");
      const ps = (m.providers || []).map((p) => [p.key, p.colorIndex, p.count, p.ok, p.error, p.slot].join(":")).join(";");
      const reqSig = (m.featured || []).map((r) => reqKey(r) + (r.route && r.route.provider ? ">" + r.route.provider + ":" + (r.route.retries || 0) : "")).join(",");
      return [variant, w, h, bs, rs, ps, reqSig].join("|");
    }

    function syncSizeAndLayout(forceModelRebuild) {
      const sizeChanged = measure();
      const sig = layoutSignature(model, cachedW, cachedH);
      if (forceModelRebuild || sizeChanged || sig !== currentSig) {
        layout = layoutRiver(cachedW, cachedH, model, { variant });
        currentSig = sig;
        emptyMsg.hidden = !layout.empty;
        particles = particles.filter((st) => st.strandIdx < layout.strands.length);
        setupCanvasSize();
        rebuildBase();
      } else if (!mainCtx || !baseCtx) {
        setupCanvasSize();
        rebuildBase();
      }
    }

    // ---------- 右侧轮播同步 ----------

    function currentSpotReq() {
      const list = model.featured || [];
      if (!list.length) return null;
      return list[clamp(spotIdx, 0, list.length - 1)] || null;
    }

    function addBadge(parent, text, cls) {
      const b = makeEl("span", "river-badge " + (cls || ""), text);
      parent.append(b);
    }

    function renderSpot(replayAnim) {
      const req = currentSpotReq();
      const key = req ? reqKey(req) : "__empty__";
      const changed = key !== lastSpotKey;
      lastSpotKey = key;

      spotBadges.innerHTML = "";
      if (!req) {
        spotEyebrow.textContent = "最近请求";
        spotAsked.textContent = "等待请求…";
        spotArrow.hidden = true;
        spotTarget.className = "river-spot-target is-unresolved";
        spotTarget.textContent = "暂无记录";
        spotMeta1.textContent = "暂无记录";
        spotMeta2.textContent = "—";
        return;
      }

      const rt = req.route;
      const denied = isDeniedReq(req);
      const hasRoute = !!(rt && rt.provider);
      const retries = Math.max(0, Number(rt && rt.retries) || 0);

      let eyebrow = "最近请求";
      if (denied) eyebrow = "最近请求 · 准入拦截";
      else if (retries > 0) eyebrow = "最近请求 · 重试后命中";
      else if (hasRoute && rt.kind === "group") eyebrow = "最近请求 · 路由组命中";
      else if (hasRoute) eyebrow = "最近请求 · 直连模型";
      spotEyebrow.textContent = eyebrow;

      const askedText = (req.model || "未指定模型") + (req.requestedModel ? "（别名 " + req.requestedModel + "）" : "");
      spotAsked.textContent = askedText;
      spotAsked.title = askedText;

      if (hasRoute) {
        spotArrow.hidden = false;
        spotArrow.textContent = rt.kind === "group" ? "Magpie 路由命中" : "转发上游";
        spotTarget.className = "river-spot-target";
        spotTarget.textContent = rt.targetModel || rt.provider;
        spotTarget.title = spotTarget.textContent;
        addBadge(spotBadges, rt.kind === "group" ? "路由组" : "直连", rt.kind === "group" ? "purple" : "blue");
        if (rt.group && rt.group.routing === "free") addBadge(spotBadges, "免费", "green");
        if (retries > 0) addBadge(spotBadges, "尝试 " + (retries + 1) + " 次", "orange");
        else if (rt.affinity && rt.affinity.kept) addBadge(spotBadges, "粘性", "gray");
        if (rt.swapped) addBadge(spotBadges, "模型替换", "orange");
      } else if (denied) {
        spotArrow.hidden = true;
        spotTarget.className = "river-spot-target is-unresolved";
        spotTarget.textContent = "✕ 被 Portal Hub 拦截，未进网关";
        addBadge(spotBadges, "准入被拒 " + (req.status || 0), "red");
      } else {
        spotArrow.hidden = true;
        spotTarget.className = "river-spot-target is-unresolved";
        spotTarget.textContent = "上游路由详情未采集（仅入口视角）";
        addBadge(spotBadges, "路由未解析", "gray");
      }

      const age = formatAgo(req.t);
      spotMeta1.textContent = (req.keyName || "客户端") + " · " + (req.status || 0) + " · " + fmtMs(req.ms) + (age ? " · " + age : "");
      const ep = (rt && rt.ep) ? rt.ep : (req.path || "—");
      const ttft = (rt && rt.ttftMs) ? " · TTFT " + fmtMs(rt.ttftMs) : "";
      const meta2 = ep + ttft;
      spotMeta2.textContent = meta2;
      spotMeta2.title = meta2;

      if (changed && replayAnim) {
        spotItem.classList.remove("enter");
        try { void spotItem.offsetWidth; } catch {}
        spotItem.classList.add("enter");
      }
    }

    // ---------- 粒子与主循环 ----------

    function spawnStreak() {
      if (!layout.strands.length) return;
      const total = layout.strands.length;
      const rng = Math.random;
      let idx;
      if (layout.keptStrands.length && rng() < 0.62) {
        idx = layout.keptStrands[Math.floor(rng() * layout.keptStrands.length)].id;
      } else {
        idx = Math.floor(rng() * total);
      }
      const speedFactor = 0.11 + rng() * 0.06;
      const lenRatio = 0.028 + rng() * 0.02;
      particles.push({
        strandIdx: idx,
        x: -rng() * 26,
        speed: layout.w * speedFactor * (variant === "board" ? 0.90 : 1),
        len: clamp(layout.w * lenRatio, 18, 52),
      });
    }

    function rotateSpot(now) {
      const list = model.featured || [];
      if (list.length <= 1) return;
      if (now - lastRotateAt < ROTATE_THROTTLE_MS) return;
      lastRotateAt = now;
      spotIdx = (spotIdx + 1) % list.length;
      renderSpot(true);
    }

    function onKeptDropArrive(strand) {
      iconPulseRgb = strand && strand.providerNode && strand.providerNode.provider
        ? palette.providerRgb(strand.providerNode)
        : palette.modelRgb(strand && strand.bundle ? strand.bundle.colorIndex : -1);
      iconPulse = 1;
      const now = typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
      rotateSpot(now);
      if (typeof o.onArrive === "function") {
        try { o.onArrive(strand && strand.request, strand); } catch {}
      }
    }

    function drawFrame(ts) {
      if (destroyed || !mainCtx) return;
      const now = typeof ts === "number" ? ts : (typeof performance !== "undefined" ? performance.now() : Date.now());
      const dt = lastFrameTs ? Math.min(0.05, Math.max(0.001, (now - lastFrameTs) / 1000)) : 0.016;
      lastFrameTs = now;

      const w = layout.w;
      const h = layout.h;
      const dpr = getDpr();
      mainCtx.save();
      if (mainCtx.setTransform) mainCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      mainCtx.clearRect(0, 0, w, h);

      if (layout.empty) {
        mainCtx.restore();
        return;
      }

      if (baseCanvas) mainCtx.drawImage(baseCanvas, 0, 0, w, h);

      drawHoverHighlight(mainCtx, layout, palette, hover);

      const reduced = prefersReducedMotion();
      if (!reduced && layout.strands.length) {
        const spawnRate = (w >= 900 ? 6.5 : 4.2) * (variant === "board" ? 0.82 : 1);
        spawnAcc += dt * spawnRate;
        while (spawnAcc >= 1 && particles.length < MAX_STREAKS) {
          spawnAcc -= 1;
          spawnStreak();
        }
        if (particles.length >= MAX_STREAKS) spawnAcc = Math.min(spawnAcc, 1);

        const survivors = [];
        for (const st of particles) {
          st.x += st.speed * dt;
          const s = layout.strands[st.strandIdx];
          if (!s) continue;
          const endX = s.admitted ? layout.iconRect.x : layout.dropEndX;
          if (st.x >= endX) {
            if (s.admitted) onKeptDropArrive(s);
            continue;
          }
          drawStreak(mainCtx, layout, palette, st);
          survivors.push(st);
        }
        particles = survivors;
      }

      if (iconPulse > 0.01) {
        fillIcon(mainCtx, layout.iconRect, palette, iconPulse, iconPulseRgb);
        iconPulse = Math.max(0, iconPulse - dt * 2.2);
      }

      mainCtx.restore();
    }

    function shouldAnimate() {
      return !destroyed && !prefersReducedMotion() && isInView && !(typeof document !== "undefined" && document.hidden);
    }

    function stopLoop() {
      if (rafId) { try { cancelAnimationFrame(rafId); } catch {} rafId = 0; }
    }

    function startLoop() {
      if (destroyed || prefersReducedMotion()) return;
      if (rafId) return;
      if (!shouldAnimate()) return;
      const tick = (ts) => {
        rafId = 0;
        if (destroyed) return;
        drawFrame(ts);
        if (shouldAnimate()) rafId = requestAnimationFrame(tick);
      };
      try { rafId = requestAnimationFrame(tick); } catch {}
    }

    function scheduleDraw() {
      if (destroyed) return;
      if (prefersReducedMotion()) { drawFrame(); return; }
      if (!rafId && shouldAnimate()) startLoop();
    }

    // ---------- 指针悬停交互 ----------

    function updateHoverFromEvent(e) {
      if (layout.empty) { clearHover(); return; }
      if (e && e.target && e.target.closest) {
        try { if (e.target.closest(".river-spot")) { clearHover(); return; } } catch {}
      }
      const rect = plate.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      const cssX = e.clientX - rect.left;
      const cssY = e.clientY - rect.top;
      const logicalX = (cssX / rect.width) * layout.w;
      const logicalY = (cssY / rect.height) * layout.h;

      const hit = hitTestRiver(layout, logicalX, logicalY, model);
      hover = hit;
      if (hit) {
        tipText.textContent = hit.title || "";
        tipSub.textContent = hit.subtitle || "";
        let rgb = null;
        if (hit.kind === "paper") {
          rgb = palette._accentRgb;
        } else if (hit.providerNode && hit.providerNode.provider) {
          rgb = palette.providerRgb(hit.providerNode);
        } else if (hit.strand && hit.strand.failed) {
          rgb = palette._redRgb;
        } else if (hit.strand && hit.strand.denied) {
          rgb = palette._redRgb;
        } else if (hit.routeNode && hit.routeNode.routing === "free") {
          rgb = palette._greenRgb;
        } else if (hit.routeNode) {
          const n = hit.routeNode;
          if (n.kind === "unknown") rgb = palette._fvRgb;
          else {
            const first = (n.requests && n.requests[0]) || null;
            const provId = first && first.route && first.route.provider;
            const pNode = provId ? (model.providers || []).find((p) => p.provider === provId) : null;
            rgb = pNode ? palette.providerRgb(pNode) : palette._accentRgb;
          }
        } else if (hit.bundle) {
          rgb = palette.modelRgb(hit.bundle.colorIndex);
        }
        if (rgb) { tipDot.hidden = false; tipDot.style.background = rgba(rgb, 1); }
        else tipDot.hidden = true;
        tooltip.hidden = false;
        const tipW = tooltip.offsetWidth || 220;
        const tipH = tooltip.offsetHeight || 48;
        const tx = clamp(cssX + 14, 8, Math.max(8, rect.width - tipW - 8));
        const ty = clamp(cssY + 14, 8, Math.max(8, rect.height - tipH - 8));
        tooltip.style.left = tx.toFixed(1) + "px";
        tooltip.style.top = ty.toFixed(1) + "px";
      } else {
        tooltip.hidden = true;
      }
      scheduleDraw();
    }

    function paletteProviderIndex(m, provider) {
      const p = (m.providers || []).find((x) => x.provider === provider);
      return p ? p.colorIndex : -1;
    }

    function clearHover() {
      if (hover != null || !tooltip.hidden) {
        hover = null;
        tooltip.hidden = true;
        scheduleDraw();
      }
    }

    plate.addEventListener("pointermove", updateHoverFromEvent);
    plate.addEventListener("pointerdown", updateHoverFromEvent);
    plate.addEventListener("pointerleave", clearHover);
    plate.addEventListener("click", () => {
      if (hover && hover.request && typeof o.onSelectRequest === "function") {
        try { o.onSelectRequest(hover.request); } catch {}
      } else if (hover && hover.routeNode && hover.routeNode.requests && hover.routeNode.requests[0] && typeof o.onSelectRequest === "function") {
        try { o.onSelectRequest(hover.routeNode.requests[0]); } catch {}
      }
    });

    // ---------- 主题与尺寸监听 ----------

    let themeObs = null;
    let resizeObs = null;
    let interObs = null;

    function refreshTheme() {
      if (destroyed) return;
      palette = resolvePalette(root);
      palette.font = null;
      rebuildBase();
      scheduleDraw();
    }

    if (typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
      try {
        themeObs = new MutationObserver(() => refreshTheme());
        themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class", "style"] });
      } catch {}
    }
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      try {
        mediaDark = window.matchMedia("(prefers-color-scheme: dark)");
        if (mediaDark.addEventListener) mediaDark.addEventListener("change", refreshTheme);
        mediaReduced = window.matchMedia("(prefers-reduced-motion: reduce)");
        if (mediaReduced.addEventListener) {
          mediaReduced.addEventListener("change", () => {
            if (prefersReducedMotion()) { stopLoop(); drawFrame(); }
            else startLoop();
          });
        }
      } catch {}
    }

    if (typeof ResizeObserver !== "undefined") {
      try {
        resizeObs = new ResizeObserver(() => {
          if (destroyed) return;
          const r = plate.getBoundingClientRect ? plate.getBoundingClientRect() : null;
          if (!r || r.width < 120 || r.height < 100) return;
          const nw = Math.round(r.width);
          const nh = Math.round(r.height);
          if (nw !== cachedW || nh !== cachedH) {
            cachedW = nw;
            cachedH = nh;
            syncSizeAndLayout(false);
            scheduleDraw();
          }
        });
        resizeObs.observe(plate);
      } catch {}
    }

    if (typeof IntersectionObserver !== "undefined") {
      try {
        interObs = new IntersectionObserver((entries) => {
          const entry = entries && entries[entries.length - 1];
          if (!entry) return;
          isInView = !!entry.isIntersecting;
          if (isInView) scheduleDraw(); else stopLoop();
        }, { threshold: 0.01 });
        interObs.observe(root);
      } catch {}
    }

    function onVisibilityChange() {
      if (destroyed) return;
      if (typeof document !== "undefined" && document.hidden) stopLoop();
      else scheduleDraw();
    }
    if (typeof document !== "undefined") {
      try { document.addEventListener("visibilitychange", onVisibilityChange); } catch {}
    }

    // 低频轮播定时兜底（减少动效 / 无粒子到达时也有节奏）
    rotateTimer = setInterval(() => {
      if (destroyed || document.hidden || !isInView) return;
      if (hover) return;
      rotateSpot(Date.now());
    }, 3800);

    function update(nextModel) {
      if (destroyed) return;
      const prevKey = lastSpotKey;
      model = nextModel && typeof nextModel === "object" ? nextModel : buildRiverModel({ requests: [], stats: {} }, variant);
      const featured = Array.isArray(model.featured) ? model.featured : [];
      const nextKeySet = new Set(featured.map((r) => reqKey(r)));
      if (prevKey && prevKey !== "__empty__" && nextKeySet.has(prevKey)) {
        spotIdx = Math.max(0, featured.findIndex((r) => reqKey(r) === prevKey));
      } else if (spotIdx >= featured.length) {
        spotIdx = 0;
      }
      lastSpotKey = "";
      renderSpot(false);

      const measured = measure();
      syncSizeAndLayout(measured);
      if (!measured) {
        if (syncTimer) clearTimeout(syncTimer);
        syncTimer = setTimeout(() => {
          syncTimer = 0;
          if (destroyed) return;
          const changed = measure();
          if (changed) { syncSizeAndLayout(false); scheduleDraw(); }
        }, 0);
      }
      scheduleDraw();
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      stopLoop();
      if (syncTimer) { clearTimeout(syncTimer); syncTimer = 0; }
      if (rotateTimer) { clearInterval(rotateTimer); rotateTimer = 0; }
      if (themeObs) { try { themeObs.disconnect(); } catch {} themeObs = null; }
      if (resizeObs) { try { resizeObs.disconnect(); } catch {} resizeObs = null; }
      if (interObs) { try { interObs.disconnect(); } catch {} interObs = null; }
      if (typeof document !== "undefined") {
        try { document.removeEventListener("visibilitychange", onVisibilityChange); } catch {}
      }
      if (mediaDark && mediaDark.removeEventListener) {
        try { mediaDark.removeEventListener("change", refreshTheme); } catch {}
      }
      if (mediaReduced && mediaReduced.removeEventListener) {
        try { mediaReduced.removeEventListener("change", refreshTheme); } catch {}
      }
      plate.removeEventListener("pointermove", updateHoverFromEvent);
      plate.removeEventListener("pointerdown", updateHoverFromEvent);
      plate.removeEventListener("pointerleave", clearHover);
      particles = [];
      if (root.parentNode) {
        try { root.parentNode.removeChild(root); } catch {}
      }
    }

    return {
      root,
      update,
      destroy,
      refreshTheme,
      getLayout: () => layout,
      getModel: () => model,
      getPalette: () => palette,
      setHoverForTest: (hit) => { hover = hit; scheduleDraw(); },
      getSpotIndex: () => spotIdx,
    };
  }

  globalThis.PHSignalRiver = {
    create,
    buildRiverModel,
    layoutRiver,
    hitTestRiver,
    samplePreY,
    samplePostY,
    resolvePalette,
    parseCssColor,
    modelColorAt,
    providerColorAt,
    MODEL_PALETTE_LIGHT,
    MODEL_PALETTE_DARK,
    PROVIDER_PALETTE_LIGHT,
    PROVIDER_PALETTE_DARK,
    clusterRequests,
    formatMs: fmtMs,
    formatInt: fmtInt,
    formatCompact: fmtCompact,
    statusKind,
    reqKey,
    isDeniedReq,
    denyReasonText,
  };
})();
