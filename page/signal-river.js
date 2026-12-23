// Portal Hub · 鹊枢 — 最近请求信号河流（SignalRiver）Canvas 2D 引擎
//
// 视觉参考：大量请求流线自左向右汇成束、经闸门筛选后仅少数束以主题主色高亮并汇入右侧文档图标；
// 悬停流线 / 束 / 图标弹出双行 Tooltip 并高亮对应路径；
// 底部四阶段时间轴悬停 / 聚焦时平滑压暗其余四分之一画布区域；
// 右侧「最近请求」随通过束粒子到达节流轮播并带 fade-up 过渡。
//
// 完全离线零依赖（适配 Magpie 无网络沙箱），主题配色通过页面 CSS 变量动态解析并跟随浅 / 深主题切换。

(function () {
  "use strict";

  const REVEAL_MS = 900;
  const ROTATE_THROTTLE_MS = 2800;
  const MAX_STREAKS = 80;
  const MAX_FEATURED = 30;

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

  function statusLabel(kind) {
    if (kind === "canceled") return "取消";
    if (kind === "error") return "被拒";
    return "成功";
  }

  function reqKey(r) {
    if (!r) return "";
    return [r.t, r.model, r.keyName, r.path, r.status].join("|");
  }

  // ---------- 数据聚类模型 ----------

  function makeBundle(list, label, refinedBy) {
    let ok = 0, canceled = 0, rejected = 0;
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
      errors: rejected,
      avgMs: latCount ? Math.round(latSum / latCount) : 0,
      tokens,
      latestAt,
      kept: false,
      slot: 0,
    };
  }

  function clusterRequests(requests, variant) {
    const targetMax = variant === "board" ? 7 : 9;
    if (!requests.length) return [];

    // 严格按「模型」分束：每个模型一束、独立配色，不重复拆分同一模型
    const map = new Map();
    for (const r of requests) {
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

    // 为每个模型分配稳定且互不重复的颜色编号（合并的「其他模型」使用中性色 -1）
    const distinctModels = bundles
      .filter((b) => !b.multi && b.model)
      .map((b) => b.model)
      .filter((m, i, arr) => arr.indexOf(m) === i)
      .sort((a, b) => a.localeCompare(b));
    const colorMap = new Map(distinctModels.map((m, i) => [m, i]));
    bundles.forEach((b) => {
      b.colorIndex = (!b.multi && b.model && colorMap.has(b.model)) ? colorMap.get(b.model) : -1;
    });

    // 选择通过闸门的束（优先含 2xx 成功且请求量靠前的束）
    const keptCount = bundles.length <= 1
      ? bundles.length
      : Math.min(bundles.length - 1, 2);
    const ranked = bundles.slice().sort((a, b) => {
      const aOk = a.ok > 0 ? 1 : 0;
      const bOk = b.ok > 0 ? 1 : 0;
      return (bOk - aOk) || (b.ok - a.ok) || (b.count - a.count) || (b.latestAt - a.latestAt);
    });
    const keptSet = new Set();
    for (let i = 0; i < keptCount; i++) keptSet.add(ranked[i]);

    // 将过闸束分散到纵向槽位，保持参考图的对称汇聚节奏
    const o = bundles.length;
    const keptList = bundles.filter((b) => keptSet.has(b));
    const nonKeptList = bundles.filter((b) => !keptSet.has(b));
    const slotOrder = new Array(o);
    const usedSlots = new Set();
    for (let i = 0; i < keptList.length; i++) {
      const rawSlot = o <= 1 ? 0 : Math.round(((i + 0.5) * o) / keptList.length - 0.5);
      let slot = clamp(rawSlot, 0, o - 1);
      while (usedSlots.has(slot) && slot < o - 1) slot++;
      while (usedSlots.has(slot) && slot > 0) slot--;
      usedSlots.add(slot);
      slotOrder[slot] = keptList[i];
    }
    let nkIdx = 0;
    for (let s = 0; s < o; s++) {
      if (!slotOrder[s] && nkIdx < nonKeptList.length) slotOrder[s] = nonKeptList[nkIdx++];
    }
    for (let s = 0; s < o; s++) {
      if (!slotOrder[s]) slotOrder[s] = nonKeptList[nkIdx++] || keptList[0];
    }
    const ordered = slotOrder.filter(Boolean);
    ordered.forEach((b, idx) => {
      b.slot = idx;
      b.id = "b" + idx;
      b.kept = keptSet.has(b);
    });
    return ordered;
  }

  function buildRiverModel(snapshot, variant) {
    const s = snapshot && typeof snapshot === "object" ? snapshot : {};
    const variantName = variant === "board" ? "board" : "logs";
    const requests = Array.isArray(s.requests)
      ? s.requests.filter((r) => r && typeof r === "object")
      : [];
    const stats = s.stats && typeof s.stats === "object" ? s.stats : {};
    const agg = stats.aggregate && typeof stats.aggregate === "object" ? stats.aggregate : {};

    let okCount = 0, rejectedCount = 0, canceledCount = 0;
    let recentLatSum = 0, recentLatCount = 0;
    let recentIn = 0, recentOut = 0;
    const recentLat = [];
    for (const r of requests) {
      const kind = statusKind(r.status);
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
    }
    const recent = requests.length;
    const total24h = Number.isFinite(Number(agg.total)) ? Math.max(0, Number(agg.total)) : recent;
    const windowHours = Number.isFinite(Number(agg.windowHours)) ? Number(agg.windowHours) : 24;
    const noise = Math.max(0, Number(stats.noise) || 0);
    const hasAgg = agg && agg.total != null;

    const rejected = requests.length
      ? rejectedCount
      : Math.max(0, Number(stats.rejected) || 0);
    const canceled = requests.length
      ? canceledCount
      : Math.max(0, Number(stats.canceled) || 0);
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
      ? Math.max(0, Number(agg.inTokens))
      : recentIn;
    const outTokens = hasAgg && Number.isFinite(Number(agg.outTokens))
      ? Math.max(0, Number(agg.outTokens))
      : recentOut;
    const totalTokens = inTokens + outTokens;
    const errorRate = hasAgg && Number.isFinite(Number(agg.errorRate))
      ? Number(agg.errorRate)
      : (success + rejected > 0 ? Math.round((rejected / (success + rejected)) * 1000) / 10 : 0);

    const bundles = clusterRequests(requests, variantName);

    // 右侧轮播候选：优先 2xx 成功请求（保持最近顺序），无成功时退化为全部请求
    const okReqs = requests.filter((r) => statusKind(r.status) === "ok");
    const featured = (okReqs.length ? okReqs : requests).slice(0, MAX_FEATURED);

    // 所有客户端与 Top 模型
    const allKeys = [];
    for (const r of requests) {
      const k = r.keyName || r.keyId || "未命名";
      if (!allKeys.includes(k)) allKeys.push(k);
    }
    const keyCount = Array.isArray(agg.byKey) && agg.byKey.length
      ? Math.max(allKeys.length, agg.byKey.length)
      : allKeys.length;
    let topModel = "";
    if (Array.isArray(agg.byModel) && agg.byModel.length) {
      topModel = agg.byModel[0].model || "";
    } else if (bundles.length) {
      topModel = bundles[0].model || bundles[0].label || "";
    }

    // 四阶段时间轴
    const stages = [
      {
        no: "01",
        title: "接入",
        value: fmtInt(recent),
        unit: "条请求",
        desc: "进入反代网关的最近请求，健康探测与噪声已自动折叠。",
        foot: windowHours + "h 共 " + fmtCompact(total24h) + " 次 · 噪声 " + fmtInt(noise),
      },
      {
        no: "02",
        title: "归并",
        value: fmtInt(bundles.length),
        unit: "个模型",
        desc: "按模型汇成流束，每个模型独立配色、互不重复。",
        foot: keyCount + " 个客户端 · Top " + (topModel || "—"),
      },
      {
        no: "03",
        title: "筛选",
        value: fmtInt(success),
        unit: "条通过",
        desc: "经过密钥鉴权、白名单校验与上游转发，2xx 过闸，被拒 / 取消止步。",
        foot: "被拒 " + fmtInt(rejected) + " · 取消 " + fmtInt(canceled) + " · 平均 " + fmtMs(avgMs),
      },
      {
        no: "04",
        title: "精选",
        value: totalTokens > 0 ? fmtCompact(totalTokens) : fmtInt(success),
        unit: totalTokens > 0 ? "Token" : "条精选",
        desc: "成功请求汇入右侧请求卡片，轮播展示最近代表请求。",
        foot: "P95 " + fmtMs(p95) + " · 入 " + fmtCompact(inTokens) + " / 出 " + fmtCompact(outTokens),
      },
    ];

    return {
      variant: variantName,
      bundles,
      featured,
      stages,
      stats: {
        recent,
        total24h,
        windowHours,
        success,
        rejected,
        canceled,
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
      },
      summary: {
        text: "最近 " + recent + " 条 · 成功 " + success + " · 平均 " + fmtMs(avgMs),
        paperTitle: "鹊枢请求日志",
        paperSub: "最近 " + fmtInt(recent) + " 条 · 成功 " + fmtInt(success) + " · 平均 " + fmtMs(avgMs),
      },
    };
  }

  // ---------- 几何布局 ----------

  function computePreY(x, srcY, yTrack, phase, waveFreq, waveAmp, W) {
    const t = clamp(x / Math.max(1, 0.25 * W), 0, 1);
    const wave = Math.sin(t * Math.PI * waveFreq + phase) * waveAmp * (1 - t);
    const pull = Math.pow(t, 1.8);
    return srcY + (yTrack - srcY) * (pull * 0.55) + wave;
  }

  function layoutRiver(w, h, model, opts) {
    const variant = (opts && opts.variant) || (model && model.variant) || "logs";
    const W = Math.max(240, Math.round(Number(w) || 600));
    const H = Math.max(140, Math.round(Number(h) || 260));
    const gateX = W * 0.625;
    const outX = W * 0.80;
    const outY = H * 0.42;
    const iconX = W * 0.875;
    const iconY = H * 0.42;
    const iconW = clamp(Math.round(W * 0.042), 26, 46);
    const iconH = Math.round(iconW * 1.32);
    const iconRect = { x: iconX, y: iconY - iconH / 2, w: iconW, h: iconH };
    const dropLen = W * 0.045;

    const bundlesIn = Array.isArray(model && model.bundles) ? model.bundles : [];

    if (!bundlesIn.length) {
      return {
        w: W, h: H, variant, gateX, outX, outY, iconX, iconY, iconRect, dropLen,
        empty: true,
        bundles: [],
        strands: [],
        keptStrands: [],
        nonKeptStrands: [],
        totalStrands: 0,
        stride: 3,
        T: 1,
        o: 0,
        keptTop: H * 0.14,
        keptBottom: H * 0.86,
        seed: 20260928,
      };
    }

    const o = bundlesIn.length;
    const totalStrands = clamp(
      Math.round(W / (variant === "board" ? 9 : 7.5)),
      variant === "board" ? 28 : 40,
      variant === "board" ? 100 : 160
    );

    const totalReqs = bundlesIn.reduce((a, b) => a + (Number(b.count) || 0), 0);
    const rng = mulberry32(20260928 + o * 131 + totalReqs * 17);
    const weights = bundlesIn.map((b) => {
      const base = b.kept ? 1.45 : 1.0;
      const jitter = 0.55 + rng() * 0.9;
      return base * jitter * Math.max(0.6, Math.sqrt(Number(b.count) || 1));
    });
    const wSum = weights.reduce((a, v) => a + v, 0) || 1;
    const counts = weights.map((wt) => Math.max(2, Math.round((wt / wSum) * totalStrands)));
    let sumC = counts.reduce((a, v) => a + v, 0);
    let guard = 0;
    while (sumC !== totalStrands && guard < totalStrands * 2) {
      guard++;
      if (sumC > totalStrands) {
        let idx = -1, maxV = 1;
        for (let i = 0; i < counts.length; i++) {
          if (counts[i] > maxV) { maxV = counts[i]; idx = i; }
        }
        if (idx < 0) break;
        counts[idx]--;
        sumC--;
      } else {
        let idx = 0;
        for (let i = 1; i < counts.length; i++) {
          if (counts[i] > counts[idx]) idx = i;
        }
        counts[idx]++;
        sumC++;
      }
    }

    const maxCount = Math.max(...counts, 1);
    const T = clamp((0.075 * H) / maxCount, 0.8, 1.6);
    const slotY = (slot) => o === 1 ? H * 0.50 : H * (0.14 + (slot / (o - 1)) * 0.72);

    const stride = 3;
    const preCount = Math.max(2, Math.floor(gateX / stride) + 1);
    const postKeptCount = Math.max(2, Math.floor((outX - gateX) / stride) + 1);
    const postDropCount = Math.max(2, Math.floor(dropLen / stride) + 1);

    const bundlesOut = [];
    const strands = [];
    const keptStrands = [];
    const nonKeptStrands = [];
    let strandId = 0;

    bundlesIn.forEach((b, bi) => {
      const n = counts[bi];
      const yBase = slotY(b.slot != null ? b.slot : bi);
      const bundleSpan = Math.max(1, (n - 1) * T);
      const halfSpan = bundleSpan * 0.5;
      const bundleStrands = [];
      const spreadBand = clamp(H * 0.18, 26, 90);

      for (let k = 0; k < n; k++) {
        const id = strandId++;
        const offset = (k - (n - 1) / 2) * T;
        const yTrack = yBase + offset;
        const h1 = fracHash(id * 7 + 1);
        const h2 = fracHash(id * 13 + 5);
        const srcY = clamp(
          yBase + (h1 - 0.5) * 2 * spreadBand + offset * 0.6,
          H * 0.06,
          H * 0.94
        );
        const phase = h2 * Math.PI * 2;
        const waveFreq = 1.6 + h1 * 2.4;
        const waveAmp = clamp(H * (0.015 + h2 * 0.025), 3, 14);

        const pts = new Float32Array(preCount * 2);
        const srcEnd = 0.25 * W;
        const convEnd = 0.50 * W;
        const yAtQuarter = computePreY(srcEnd, srcY, yTrack, phase, waveFreq, waveAmp, W);
        for (let pi = 0; pi < preCount; pi++) {
          const x = Math.min(gateX, pi * stride);
          let y;
          if (x < srcEnd) {
            y = computePreY(x, srcY, yTrack, phase, waveFreq, waveAmp, W);
          } else if (x < convEnd) {
            const u = (x - srcEnd) / Math.max(1, convEnd - srcEnd);
            const s = u * u * (3 - 2 * u);
            y = yAtQuarter + (yTrack - yAtQuarter) * s;
          } else {
            y = yTrack;
          }
          pts[pi * 2] = x;
          pts[pi * 2 + 1] = clamp(y, 1, H - 1);
        }

        const postEndX = b.kept ? outX : gateX + dropLen;
        const postCount = b.kept ? postKeptCount : postDropCount;
        const postPts = new Float32Array(postCount * 2);
        const targetY = outY + offset * 0.18;
        for (let pi = 0; pi < postCount; pi++) {
          const u = pi / Math.max(1, postCount - 1);
          const x = gateX + (postEndX - gateX) * u;
          let y;
          if (b.kept) {
            const s = u * u * (3 - 2 * u);
            y = yTrack + (targetY - yTrack) * s;
          } else {
            y = yTrack;
          }
          postPts[pi * 2] = x;
          postPts[pi * 2 + 1] = clamp(y, 1, H - 1);
        }

        const reqs = Array.isArray(b.requests) ? b.requests : [];
        const req = reqs.length ? reqs[id % reqs.length] : null;

        const strand = {
          id,
          bundleIndex: bi,
          bundle: b,
          request: req,
          kept: !!b.kept,
          localIndex: k,
          offset,
          yTrack,
          yBase,
          pts,
          preCount,
          postPts,
          postCount,
          postStartX: gateX,
          postEndX,
          postStep: (postEndX - gateX) / Math.max(1, postCount - 1),
        };
        strands.push(strand);
        bundleStrands.push(strand);
        if (b.kept) keptStrands.push(strand);
        else nonKeptStrands.push(strand);
      }

      bundlesOut.push(Object.assign({}, b, {
        slotY: yBase,
        halfSpan,
        strands: bundleStrands,
        thickness: bundleSpan,
      }));
    });

    const keptBundles = bundlesOut.filter((b) => b.kept);
    let keptTop = H * 0.14;
    let keptBottom = H * 0.86;
    if (keptBundles.length) {
      keptTop = Math.min(...keptBundles.map((b) => b.slotY - Math.max(6, b.halfSpan) - 7));
      keptBottom = Math.max(...keptBundles.map((b) => b.slotY + Math.max(6, b.halfSpan) + 7));
    }

    return {
      w: W, h: H, variant, gateX, outX, outY, iconX, iconY, iconRect, dropLen,
      empty: false,
      bundles: bundlesOut,
      strands,
      keptStrands,
      nonKeptStrands,
      totalStrands: strands.length,
      stride,
      T,
      o,
      keptTop: clamp(keptTop, 4, H - 4),
      keptBottom: clamp(keptBottom, 4, H - 4),
      seed: 20260928,
    };
  }

  function samplePreY(strand, x, stride) {
    const step = stride || 3;
    const f = clamp(x / step, 0, strand.preCount - 1);
    const i = Math.floor(f);
    const u = f - i;
    const i2 = Math.min(strand.preCount - 1, i + 1);
    return strand.pts[i * 2 + 1] * (1 - u) + strand.pts[i2 * 2 + 1] * u;
  }

  function samplePostY(strand, x) {
    const f = clamp((x - strand.postStartX) / Math.max(1, strand.postStep), 0, strand.postCount - 1);
    const i = Math.floor(f);
    const u = f - i;
    const i2 = Math.min(strand.postCount - 1, i + 1);
    return strand.postPts[i * 2 + 1] * (1 - u) + strand.postPts[i2 * 2 + 1] * u;
  }

  // ---------- 悬停命中与 Tooltip ----------

  function hitTestRiver(layout, px, py, model) {
    if (!layout || layout.empty) return null;
    const { w, h, iconRect, gateX, outX, outY, iconX } = layout;
    const x = Number(px);
    const y = Number(py);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;

    // 1. 文档 / 日志图标优先命中（含 ±8px 容差）
    const pad = 8;
    if (
      x >= iconRect.x - pad && x <= iconRect.x + iconRect.w + pad &&
      y >= iconRect.y - pad && y <= iconRect.y + iconRect.h + pad
    ) {
      const summary = (model && model.summary) || {};
      return {
        kind: "paper",
        region: "paper",
        title: summary.paperTitle || "鹊枢请求日志",
        subtitle: summary.paperSub || "实时归档最近请求",
      };
    }

    // 2. 连接线区域（outX -> iconX）附近命中最近过闸束
    if (x >= outX && x <= iconX + pad && Math.abs(y - outY) <= 9) {
      const keptBundles = layout.bundles.filter((b) => b.kept);
      const b = keptBundles[0] || layout.bundles[0];
      if (b) {
        return {
          kind: "bundle",
          bundleIndex: layout.bundles.indexOf(b),
          bundle: b,
          region: "kept",
          title: "已通过 · " + b.label,
          subtitle: b.ok + " 次成功 · 平均 " + fmtMs(b.avgMs) + " · " + fmtCompact(b.tokens) + " Token",
        };
      }
    }

    const tol = 7.5;
    let best = null;
    let bestDist = Infinity;

    // 3. 前闸区域（x < gateX）：找纵向最近的流线
    if (x >= 0 && x < gateX) {
      let candidateStrands = layout.strands;
      if (x >= outX) candidateStrands = layout.keptStrands;
      for (const s of candidateStrands) {
        const sy = samplePreY(s, x, layout.stride);
        const d = Math.abs(sy - y);
        if (d < bestDist) {
          bestDist = d;
          best = s;
        }
      }
    } else if (x >= gateX && x <= outX) {
      // 闸门后区域：先检查过闸束
      if (y > layout.keptTop - tol && y < layout.keptBottom + tol) {
        for (const s of layout.keptStrands) {
          const sy = samplePostY(s, x);
          const d = Math.abs(sy - y);
          if (d < bestDist) {
            bestDist = d;
            best = s;
          }
        }
      }
      // 再检查未过闸束的短淡出段
      if (!best || bestDist > tol) {
        for (const s of layout.nonKeptStrands) {
          if (x <= s.postEndX) {
            const d = Math.abs(s.yTrack - y);
            if (d < bestDist) {
              bestDist = d;
              best = s;
            }
          }
        }
      }
    }

    if (!best || bestDist > tol) return null;

    const b = best.bundle;
    const region = x < 0.50 * w ? "source" : x < gateX ? "converged" : best.kept ? "kept" : "dropped";

    if (region === "source") {
      const r = best.request;
      if (r) {
        const modelText = r.model || b.model || b.label || "未指定模型";
        const pathText = r.path ? " · " + r.path : "";
        return {
          kind: "strand",
          bundleIndex: best.bundleIndex,
          bundle: b,
          strand: best,
          request: r,
          region,
          title: modelText + pathText,
          subtitle: "客户端 " + (r.keyName || "未命名密钥") + " · " + (r.status || 0) + " · " + fmtMs(r.ms),
        };
      }
    }

    if (region === "converged") {
      return {
        kind: "bundle",
        bundleIndex: best.bundleIndex,
        bundle: b,
        strand: best,
        region,
        title: b.label,
        subtitle: b.count + " 条请求合成一束 · 成功 " + b.ok + " / 被拒 " + b.rejected,
      };
    }

    if (region === "kept") {
      return {
        kind: "bundle",
        bundleIndex: best.bundleIndex,
        bundle: b,
        strand: best,
        region,
        title: "已通过 · " + b.label,
        subtitle: b.ok + " 次成功 · 平均 " + fmtMs(b.avgMs) + " · " + fmtCompact(b.tokens) + " Token",
      };
    }

    // dropped
    const detail = b.rejected || b.canceled
      ? "被拒 " + b.rejected + " · 取消 " + b.canceled + " · 共 " + b.count + " 条"
      : "共 " + b.count + " 条请求 · 平均 " + fmtMs(b.avgMs) + " · 未入选精选";
    return {
      kind: "bundle",
      bundleIndex: best.bundleIndex,
      bundle: b,
      strand: best,
      region,
      title: "未入选 · " + b.label,
      subtitle: detail,
    };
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

  // 每个模型独立颜色（浅 / 深主题各一套 12 色，超过 12 个模型按黄金角延展，保证不重复）
  const MODEL_PALETTE_LIGHT = [
    "#2563eb", "#16a34a", "#9333ea", "#e11d48", "#0891b2", "#ca8a04",
    "#db2777", "#4f46e5", "#0d9488", "#65a30d", "#c026d3", "#b45309",
  ];
  const MODEL_PALETTE_DARK = [
    "#60a5fa", "#34d399", "#c084fc", "#fb7185", "#22d3ee", "#facc15",
    "#f472b6", "#818cf8", "#2dd4bf", "#a3e635", "#e879f9", "#fdba74",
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
      // 合并的「其他模型」使用中性石板灰，且不与彩色模型重复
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
    let container = rootEl;
    try {
      if (rootEl && typeof getComputedStyle === "function") {
        let c = getComputedStyle(rootEl);
        if (c && c.getPropertyValue("--bg-soft")) container = rootEl;
      }
    } catch {}

    const bgSoft = resolveToken(probe, "--bg-soft", null)
      || resolveToken(probe, "--bg", null)
      || { r: 236, g: 238, b: 241, a: 1 };
    const fg = resolveToken(probe, "--fg", { r: 20, g: 22, b: 27, a: 1 });
    const card = resolveToken(probe, "--card-solid", { r: 255, g: 255, b: 255, a: 1 });
    const orange = resolveToken(probe, "--orange", { r: 255, g: 105, b: 0, a: 1 });
    const red = resolveToken(probe, "--red", { r: 233, g: 59, b: 48, a: 1 });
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
      accentStrong: rgba(orange, 0.95),
      accentGlow: rgba(orange, 0.55),
      accentZero: rgba(orange, 0),
      gate: rgba(lineRaw, dark ? 0.30 : 0.24),
      iconBg: rgba(card, 1),
      iconBorder: rgba(lineRaw, dark ? 0.38 : 0.30),
      iconInk: rgba(fg, dark ? 0.38 : 0.30),
      iconAccent: rgba(orange, 1),
      streakTail: rgba(fg, 0),
      streakHead: rgba(fg, dark ? 0.86 : 0.72),
      streakAccentTail: rgba(orange, 0),
      streakAccentHead: rgba(orange, 1),
      streakDropZero: rgba(fg, 0),
      error: rgba(red, 0.85),
      _bgRgb: { r: bgSoft.r, g: bgSoft.g, b: bgSoft.b },
      _accentRgb: { r: orange.r, g: orange.g, b: orange.b },
      _modelCache: new Map(),
    };
    pal.modelRgb = (idx) => {
      const key = idx == null || idx < 0 ? -1 : (Number(idx) || 0);
      if (pal._modelCache.has(key)) return pal._modelCache.get(key);
      const rgb = modelColorAt(key, dark);
      pal._modelCache.set(key, rgb);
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
    const { x, y, w, h } = iconRect;
    const glowRgb = pulseRgb || palette._accentRgb;
    roundRectPath(ctx, x, y, w, h, 5);
    ctx.fillStyle = palette.iconBg;
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = pulse > 0.02 ? rgba(glowRgb, 0.96) : palette.iconBorder;
    if (pulse > 0.02) {
      ctx.save();
      ctx.shadowColor = rgba(glowRgb, 0.58);
      ctx.shadowBlur = 16 * clamp(pulse, 0, 1);
    }
    ctx.stroke();
    if (pulse > 0.02) ctx.restore();

    const padX = w * 0.18;
    const innerW = w - padX * 2;
    const topY = y + h * 0.16;

    // 顶部主色短条 + 标题条
    ctx.fillStyle = palette.iconAccent;
    roundRectPath(ctx, x + padX, topY, innerW * 0.32, 2, 1);
    ctx.fill();
    ctx.fillStyle = palette.iconInk;
    roundRectPath(ctx, x + padX, topY + 6, innerW * 0.72, 2, 1);
    ctx.fill();

    // 4 行双列条目线
    const rowStartY = topY + 15;
    const rowEnd = y + h - 7;
    const rowGap = Math.max(5, (rowEnd - rowStartY) / 4);
    const colGap = innerW * 0.12;
    const colW = (innerW - colGap) / 2;
    for (let row = 0; row < 4; row++) {
      const yy = rowStartY + row * rowGap;
      if (yy + 2 > rowEnd + 1) break;
      ctx.fillStyle = row === 0 ? palette.iconAccent : palette.iconInk;
      roundRectPath(ctx, x + padX, yy, colW, 1.8, 0.9);
      ctx.fill();
      ctx.fillStyle = palette.iconInk;
      roundRectPath(ctx, x + padX + colW + colGap, yy, colW, 1.8, 0.9);
      ctx.fill();
    }
  }

  function drawBase(ctx, layout, palette) {
    const { w, h, gateX, outX, outY, iconX, iconRect, keptTop, keptBottom } = layout;
    if (layout.empty) return;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";

    const preAlpha = palette.dark ? 0.44 : 0.36;
    const postAlpha = palette.dark ? 0.92 : 0.86;

    // 1. 全部流线前闸段按模型独立配色绘制
    ctx.lineWidth = 1;
    for (const s of layout.strands) {
      const rgb = palette.modelRgb(s.bundle && s.bundle.colorIndex);
      ctx.strokeStyle = rgba(rgb, preAlpha);
      strokePolyline(ctx, s.pts, s.preCount);
    }

    // 2. 未过闸流线（过闸后 4.5%W 沿模型色渐隐终止）
    for (const s of layout.nonKeptStrands) {
      const rgb = palette.modelRgb(s.bundle && s.bundle.colorIndex);
      const g = ctx.createLinearGradient(gateX, s.yTrack, s.postEndX, s.yTrack);
      g.addColorStop(0, rgba(rgb, preAlpha));
      g.addColorStop(1, rgba(rgb, 0));
      ctx.strokeStyle = g;
      ctx.beginPath();
      ctx.moveTo(gateX, s.yTrack);
      ctx.lineTo(s.postEndX, s.yTrack);
      ctx.stroke();
    }

    // 3. 过闸流线（后闸保持对应模型色并加亮 / 加粗 + 柔光）
    ctx.lineWidth = 2.8;
    for (const s of layout.keptStrands) {
      const rgb = palette.modelRgb(s.bundle && s.bundle.colorIndex);
      ctx.strokeStyle = rgba(rgb, palette.dark ? 0.16 : 0.11);
      strokePolyline(ctx, s.postPts, s.postCount);
    }
    ctx.lineWidth = 1.2;
    for (const s of layout.keptStrands) {
      const rgb = palette.modelRgb(s.bundle && s.bundle.colorIndex);
      ctx.strokeStyle = rgba(rgb, postAlpha);
      strokePolyline(ctx, s.postPts, s.postCount);
    }

    // 5. 闸门括线（贯穿过闸束范围 ±7px + 端帽 + 过闸束边缘刻度）
    ctx.strokeStyle = palette.gate;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(gateX, keptTop);
    ctx.lineTo(gateX, keptBottom);
    ctx.moveTo(gateX - 4, keptTop);
    ctx.lineTo(gateX + 4, keptTop);
    ctx.moveTo(gateX - 4, keptBottom);
    ctx.lineTo(gateX + 4, keptBottom);
    ctx.stroke();

    for (const b of layout.bundles) {
      if (!b.kept) continue;
      const top = clamp(b.slotY - Math.max(6, b.halfSpan), 1, h - 1);
      const bot = clamp(b.slotY + Math.max(6, b.halfSpan), 1, h - 1);
      ctx.beginPath();
      ctx.moveTo(gateX - 2, top);
      ctx.lineTo(gateX + 2, top);
      ctx.moveTo(gateX - 2, bot);
      ctx.lineTo(gateX + 2, bot);
      ctx.stroke();
    }

    // 6. 汇聚连接线（outX -> 图标）+ 柔光
    ctx.save();
    ctx.lineCap = "round";
    ctx.strokeStyle = palette.accentGlow;
    ctx.globalAlpha = 0.28;
    ctx.lineWidth = 5;
    ctx.beginPath();
    ctx.moveTo(outX, outY);
    ctx.lineTo(iconX, outY);
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.strokeStyle = palette.accentStrong;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(outX, outY);
    ctx.lineTo(iconX, outY);
    ctx.stroke();
    ctx.restore();

    // 7. 右侧文档 / 日志图标
    fillIcon(ctx, iconRect, palette, 0);

    // 8. 左缘 6% 渐显（destination-out 擦除边）
    const fadeW = Math.max(16, w * 0.06);
    ctx.save();
    ctx.globalCompositeOperation = "destination-out";
    const lg = ctx.createLinearGradient(0, 0, fadeW, 0);
    lg.addColorStop(0, "rgba(0,0,0,0.85)");
    lg.addColorStop(0.55, "rgba(0,0,0,0.25)");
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
    let list = [];
    let single = false;
    if (hover.kind === "strand" && hover.strand) {
      list = [hover.strand];
      single = true;
    } else if (hover.kind === "bundle" && typeof hover.bundleIndex === "number") {
      list = layout.strands.filter((s) => s.bundleIndex === hover.bundleIndex);
      single = false;
    }
    if (!list.length) return;

    ctx.save();
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.lineWidth = single ? 1.7 : 1.25;
    for (const s of list) {
      const rgb = palette.modelRgb(s.bundle && s.bundle.colorIndex);
      ctx.strokeStyle = rgba(rgb, 1);
      strokePolyline(ctx, s.pts, s.preCount);
    }
    for (const s of list) {
      const rgb = palette.modelRgb(s.bundle && s.bundle.colorIndex);
      if (s.kept) {
        ctx.lineWidth = single ? 2.0 : 1.5;
        ctx.strokeStyle = rgba(rgb, 0.98);
        strokePolyline(ctx, s.postPts, s.postCount);
      } else if (hover.region === "dropped") {
        ctx.lineWidth = single ? 1.5 : 1.1;
        const g = ctx.createLinearGradient(s.postStartX, s.yTrack, s.postEndX, s.yTrack);
        g.addColorStop(0, rgba(rgb, 0.95));
        g.addColorStop(1, rgba(rgb, 0));
        ctx.strokeStyle = g;
        ctx.beginPath();
        ctx.moveTo(s.postStartX, s.yTrack);
        ctx.lineTo(s.postEndX, s.yTrack);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  function drawStreak(ctx, layout, palette, st) {
    const s = layout.strands[st.strandIdx];
    if (!s) return;
    const x1 = st.x;
    const x0 = Math.max(-30, x1 - st.len);
    const bright = s.kept && x1 >= layout.gateX;
    const rgb = palette.modelRgb(s.bundle && s.bundle.colorIndex);

    const yFn = (x) => {
      if (s.kept && x >= layout.outX) return layout.outY;
      if (x <= layout.gateX) return samplePreY(s, x, layout.stride);
      return samplePostY(s, x);
    };
    const y0 = yFn(x0);
    const y1 = yFn(x1);

    const grad = ctx.createLinearGradient(x0, y0, x1, y1);
    grad.addColorStop(0, rgba(rgb, 0));
    grad.addColorStop(1, rgba(rgb, bright ? 1 : (palette.dark ? 0.92 : 0.84)));

    ctx.save();
    ctx.strokeStyle = grad;
    ctx.lineWidth = 1.8;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.globalAlpha = !s.kept && x1 > layout.gateX
      ? Math.max(0, 1 - (x1 - layout.gateX) / Math.max(1, s.postEndX - layout.gateX))
      : 1;
    ctx.beginPath();
    const segs = 5;
    for (let i = 0; i <= segs; i++) {
      const xx = x0 + ((x1 - x0) * i) / segs;
      const yy = yFn(xx);
      if (i === 0) ctx.moveTo(xx, yy);
      else ctx.lineTo(xx, yy);
    }
    ctx.stroke();
    ctx.restore();
  }

  // ---------- 组件实例 ----------

  function create(opts) {
    const o = opts && typeof opts === "object" ? opts : {};
    const variant = o.variant === "board" ? "board" : "logs";

    let model = buildRiverModel({ requests: [], stats: {} }, variant);
    let palette = resolvePalette(null);
    let layout = layoutRiver(720, variant === "board" ? 236 : 320, model, { variant });
    let cachedW = layout.w;
    let cachedH = layout.h;
    let currentSig = "";
    let destroyed = false;
    let hover = null;
    let hoverPx = 0;
    let hoverPy = 0;
    let focusStage = null;
    let hoverStage = null;
    let bandAlphas = [0, 0, 0, 0];
    let particles = [];
    let spawnAcc = 0;
    let revealStart = 0;
    let revealed = false;
    let iconPulse = 0;
    let iconPulseRgb = null;
    let spotIdx = 0;
    let lastSpotKey = "";
    let lastRotateAt = 0;
    let isInView = true;
    let rafId = 0;
    let lastFrameTs = 0;
    let syncTimer = 0;

    let mediaReduced = null;
    let mediaDark = null;

    function prefersReducedMotion() {
      if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
      try { return window.matchMedia("(prefers-reduced-motion: reduce)").matches; } catch { return false; }
    }

    // ---------- DOM 构建 ----------
    const root = document.createElement("div");
    root.className = "river-shell river-shell-" + variant;

    const plate = document.createElement("div");
    plate.className = "river-plate river-plate-" + variant;
    plate.setAttribute("role", "img");
    plate.setAttribute("aria-label", "最近请求信号河流：流线按模型与密钥汇聚经闸门筛选后汇入右侧请求日志");

    const canvas = document.createElement("canvas");
    canvas.className = "river-canvas";
    canvas.setAttribute("aria-hidden", "true");
    plate.append(canvas);

    const emptyMsg = document.createElement("div");
    emptyMsg.className = "river-empty";
    emptyMsg.hidden = true;
    emptyMsg.textContent = "暂无请求记录";
    plate.append(emptyMsg);

    function buildSpot(extraClass) {
      const spot = document.createElement("div");
      spot.className = "river-spot" + (extraClass ? " " + extraClass : "");
      if (!extraClass) {
        spot.setAttribute("role", "region");
        spot.setAttribute("aria-label", "最近请求轮播");
      }
      const item = document.createElement("div");
      item.className = "river-spot-item";
      const eyebrow = document.createElement("div");
      eyebrow.className = "river-spot-eyebrow";
      eyebrow.textContent = "最近请求";
      const titleBtn = document.createElement("button");
      titleBtn.type = "button";
      titleBtn.className = "river-spot-title";
      titleBtn.textContent = "等待请求…";
      titleBtn.addEventListener("click", () => {
        const req = currentSpotReq();
        if (req && typeof o.onSelectRequest === "function") {
          try { o.onSelectRequest(req, spotIdx); } catch {}
        }
      });
      const meta = document.createElement("div");
      meta.className = "river-spot-meta";
      meta.textContent = "暂无记录";
      item.append(eyebrow, titleBtn, meta);
      spot.append(item);
      return { spot, item, eyebrow, titleBtn, meta };
    }

    const spotDesk = buildSpot("");
    plate.append(spotDesk.spot);

    const tooltip = document.createElement("div");
    tooltip.className = "river-tooltip";
    tooltip.hidden = true;
    const tipTitle = document.createElement("div");
    tipTitle.className = "river-tip-title";
    const tipDot = document.createElement("i");
    tipDot.className = "river-tip-dot";
    tipDot.hidden = true;
    const tipText = document.createElement("span");
    tipText.className = "river-tip-text";
    tipTitle.append(tipDot, tipText);
    const tipSub = document.createElement("div");
    tipSub.className = "river-tip-sub";
    tooltip.append(tipTitle, tipSub);
    plate.append(tooltip);

    const spotMobile = buildSpot("river-spot-mobile");

    const stagesEl = document.createElement("ol");
    stagesEl.className = "river-stages";
    stagesEl.setAttribute("aria-label", "请求流转阶段");
    const stageEls = [];
    for (let i = 0; i < 4; i++) {
      const li = document.createElement("li");
      li.className = "river-stage";
      li.tabIndex = 0;
      li.dataset.stage = String(i);
      const head = document.createElement("div");
      head.className = "river-stage-head";
      const no = document.createElement("span");
      no.className = "river-stage-no";
      const h3 = document.createElement("h3");
      h3.className = "river-stage-title";
      head.append(no, h3);
      const fig = document.createElement("div");
      fig.className = "river-stage-fig";
      const val = document.createElement("b");
      val.className = "river-stage-value";
      const unit = document.createElement("span");
      unit.className = "river-stage-unit";
      fig.append(val, unit);
      const desc = document.createElement("p");
      desc.className = "river-stage-desc";
      const foot = document.createElement("p");
      foot.className = "river-stage-foot";
      li.append(head, fig, desc, foot);

      li.addEventListener("pointerenter", () => {
        hoverStage = i;
        syncStageClasses();
        scheduleDraw();
      });
      li.addEventListener("pointerleave", () => {
        if (hoverStage === i) hoverStage = null;
        syncStageClasses();
        scheduleDraw();
      });
      li.addEventListener("focus", () => {
        focusStage = i;
        syncStageClasses();
        scheduleDraw();
      });
      li.addEventListener("blur", () => {
        if (focusStage === i) focusStage = null;
        syncStageClasses();
        scheduleDraw();
      });

      stagesEl.append(li);
      stageEls.push({ li, no, h3, val, unit, desc, foot });
    }

    root.append(plate, spotMobile.spot, stagesEl);

    function activeStageIndex() {
      return hoverStage != null ? hoverStage : focusStage;
    }

    function syncStageClasses() {
      const active = activeStageIndex();
      for (let i = 0; i < stageEls.length; i++) {
        stageEls[i].li.classList.toggle("active", active === i);
      }
    }

    // ---------- 尺寸与离屏底图 ----------

    function getDpr() {
      try {
        return clamp(window.devicePixelRatio || 1, 1, 2);
      } catch {
        return 1;
      }
    }

    function measure() {
      const r = plate.getBoundingClientRect ? plate.getBoundingClientRect() : null;
      if (r && r.width >= 120 && r.height >= 80) {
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
      if (!baseCanvas && document.createElement) {
        baseCanvas = document.createElement("canvas");
      }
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
      drawBase(baseCtx, layout, palette);
      baseCtx.restore();
    }

    function layoutSignature(m, w, h) {
      const bs = (m.bundles || []).map((b) => [b.id, b.label, b.model || "", b.colorIndex, b.count, b.ok, b.rejected, b.canceled, b.kept ? 1 : 0, b.slot].join(":")).join(";");
      return [variant, w, h, ((m.featured || []).length), bs].join("|");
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

    // ---------- 阶段与轮播同步 ----------

    function syncStages(m) {
      const stages = Array.isArray(m.stages) ? m.stages : [];
      for (let i = 0; i < stageEls.length; i++) {
        const s = stages[i] || {};
        const refs = stageEls[i];
        refs.no.textContent = s.no || ("0" + (i + 1));
        refs.h3.textContent = s.title || "";
        refs.val.textContent = s.value != null ? String(s.value) : "—";
        refs.unit.textContent = s.unit || "";
        refs.desc.textContent = s.desc || "";
        refs.foot.textContent = s.foot || "";
      }
    }

    function currentSpotReq() {
      const list = model.featured || [];
      if (!list.length) return null;
      return list[clamp(spotIdx, 0, list.length - 1)] || null;
    }

    function renderSpot(replayAnim) {
      const req = currentSpotReq();
      const key = req ? reqKey(req) : "__empty__";
      const changed = key !== lastSpotKey;
      lastSpotKey = key;

      let titleText = "等待请求…";
      let metaText = "暂无记录";
      if (req) {
        const modelText = req.model || "未指定模型";
        const pathText = req.path ? " · " + req.path : "";
        titleText = modelText + pathText;
        const age = formatAgo(req.t);
        metaText = (req.keyName || "客户端") + " · " + (req.status || 0) + " · " + fmtMs(req.ms) + (age ? " · " + age : "");
      }

      const targets = [spotDesk, spotMobile];
      for (const sp of targets) {
        sp.eyebrow.textContent = "最近请求";
        sp.titleBtn.textContent = titleText;
        sp.meta.textContent = metaText;
        if (changed && replayAnim) {
          sp.item.classList.remove("enter");
          try { void sp.item.offsetWidth; } catch {}
          sp.item.classList.add("enter");
        }
      }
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

    // ---------- 粒子与主循环 ----------

    function spawnStreak() {
      if (!layout.strands.length) return;
      const total = layout.strands.length;
      const rng = Math.random;
      let idx;
      if (layout.keptStrands.length && (rng() < 0.16 || rng() < 0.38)) {
        idx = layout.keptStrands[Math.floor(rng() * layout.keptStrands.length)].id;
      } else {
        idx = Math.floor(rng() * total);
      }
      const speedFactor = 0.12 + rng() * 0.06;
      const lenRatio = 0.032 + rng() * 0.022;
      particles.push({
        strandIdx: idx,
        x: -rng() * 30,
        speed: layout.w * speedFactor * (variant === "board" ? 0.88 : 1),
        len: clamp(layout.w * lenRatio, 20, 56),
        arrived: false,
      });
    }

    function triggerIconPulse() {
      iconPulse = 1;
    }

    function onKeptDropArrive(strand) {
      iconPulseRgb = palette.modelRgb(strand && strand.bundle && strand.bundle.colorIndex);
      triggerIconPulse();
      const now = typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
      const list = model.featured || [];
      if (list.length > 1 && now - lastRotateAt >= ROTATE_THROTTLE_MS) {
        lastRotateAt = now;
        spotIdx = (spotIdx + 1) % list.length;
        renderSpot(true);
      }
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

      // 阶段遮罩状态更新
      const activeStage = activeStageIndex();
      const reduced = prefersReducedMotion();
      for (let i = 0; i < 4; i++) {
        const target = activeStage == null ? 0 : (activeStage === i ? 0 : 1);
        if (reduced) {
          bandAlphas[i] = target;
        } else {
          const k = 1 - Math.exp(-dt * 10);
          bandAlphas[i] += (target - bandAlphas[i]) * k;
        }
      }

      // 入场擦除进度
      if (!revealed) {
        if (reduced) {
          revealed = true;
        } else {
          if (!revealStart) revealStart = now;
          const p = clamp((now - revealStart) / REVEAL_MS, 0, 1);
          if (p >= 1) revealed = true;
          // 画底图并遮盖未显露区域，带 80px 渐变擦除边
          if (baseCanvas) mainCtx.drawImage(baseCanvas, 0, 0, w, h);
          const cutX = p * w;
          if (cutX < w) {
            mainCtx.fillStyle = palette.plateBg;
            mainCtx.fillRect(cutX, 0, w - cutX, h);
            const edge = 80;
            const g = mainCtx.createLinearGradient(cutX - edge, 0, cutX, 0);
            const bg = palette._bgRgb;
            g.addColorStop(0, rgba(bg, 0));
            g.addColorStop(1, rgba(bg, 1));
            mainCtx.fillStyle = g;
            mainCtx.fillRect(Math.max(0, cutX - edge), 0, Math.min(w, edge), h);
          }
        }
      }

      if (revealed) {
        if (baseCanvas) mainCtx.drawImage(baseCanvas, 0, 0, w, h);
      }

      // 悬停高亮层
      drawHoverHighlight(mainCtx, layout, palette, hover);

      // 持续粒子流
      if (revealed && !reduced && layout.strands.length) {
        const spawnRate = (w >= 900 ? 7 : 4.5) * (variant === "board" ? 0.78 : 1);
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
          if (s.kept && st.x >= layout.iconX) {
            onKeptDropArrive(s);
            continue;
          }
          if (!s.kept && st.x >= s.postEndX) continue;
          drawStreak(mainCtx, layout, palette, st);
          survivors.push(st);
        }
        particles = survivors;
      }

      // 图标到达脉冲
      if (iconPulse > 0.01) {
        fillIcon(mainCtx, layout.iconRect, palette, iconPulse, iconPulseRgb);
        iconPulse = Math.max(0, iconPulse - dt * 2.2);
      }

      // 四分之一区带遮罩（悬停/聚焦某阶段时压暗其余区带）
      for (let i = 0; i < 4; i++) {
        const a = bandAlphas[i];
        if (a > 0.008) {
          const bg = palette._bgRgb;
          mainCtx.fillStyle = rgba(bg, clamp(a, 0, 1) * 0.62);
          mainCtx.fillRect(i * 0.25 * w, 0, 0.25 * w, h);
        }
      }

      mainCtx.restore();
    }

    function shouldAnimate() {
      return !destroyed && !prefersReducedMotion() && isInView && !(typeof document !== "undefined" && document.hidden);
    }

    function stopLoop() {
      if (rafId) {
        try { cancelAnimationFrame(rafId); } catch {}
        rafId = 0;
      }
    }

    function startLoop() {
      if (destroyed || prefersReducedMotion()) return;
      if (rafId) return;
      if (!shouldAnimate()) return;
      const tick = (ts) => {
        rafId = 0;
        if (destroyed) return;
        drawFrame(ts);
        if (shouldAnimate()) {
          rafId = requestAnimationFrame(tick);
        }
      };
      try { rafId = requestAnimationFrame(tick); } catch {}
    }

    function scheduleDraw() {
      if (destroyed) return;
      if (prefersReducedMotion()) {
        drawFrame();
        return;
      }
      if (!rafId && shouldAnimate()) startLoop();
    }

    // ---------- 指针悬停交互 ----------

    function updateHoverFromEvent(e) {
      if (layout.empty) {
        clearHover();
        return;
      }
      if (e && e.target && e.target.closest) {
        try {
          if (e.target.closest(".river-spot")) { clearHover(); return; }
        } catch {}
      }
      const rect = plate.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      const cssX = e.clientX - rect.left;
      const cssY = e.clientY - rect.top;
      const logicalX = (cssX / rect.width) * layout.w;
      const logicalY = (cssY / rect.height) * layout.h;
      hoverPx = cssX;
      hoverPy = cssY;

      const hit = hitTestRiver(layout, logicalX, logicalY, model);
      hover = hit;
      if (hit) {
        tipText.textContent = hit.title || "";
        tipSub.textContent = hit.subtitle || "";
        let bucket = null;
        if (hit.kind !== "paper") {
          if (typeof hit.bundleIndex === "number" && layout.bundles[hit.bundleIndex]) {
            bucket = layout.bundles[hit.bundleIndex];
          } else if (hit.strand && hit.strand.bundle) {
            bucket = hit.strand.bundle;
          }
        }
        if (bucket) {
          tipDot.hidden = false;
          tipDot.style.background = rgba(palette.modelRgb(bucket.colorIndex), 1);
        } else {
          tipDot.hidden = true;
        }
        tooltip.hidden = false;
        const tipW = tooltip.offsetWidth || 210;
        const tipH = tooltip.offsetHeight || 48;
        const tx = clamp(cssX + 14, 8, Math.max(8, rect.width - tipW - 8));
        const ty = clamp(cssY + 16, 8, Math.max(8, rect.height - tipH - 8));
        tooltip.style.left = tx.toFixed(1) + "px";
        tooltip.style.top = ty.toFixed(1) + "px";
      } else {
        tooltip.hidden = true;
      }
      scheduleDraw();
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

    // ---------- 主题与尺寸监听 ----------

    let themeObs = null;
    let resizeObs = null;
    let interObs = null;

    function refreshTheme() {
      if (destroyed) return;
      palette = resolvePalette(root);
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
            if (prefersReducedMotion()) {
              stopLoop();
              drawFrame();
            } else {
              startLoop();
            }
          });
        }
      } catch {}
    }

    if (typeof ResizeObserver !== "undefined") {
      try {
        resizeObs = new ResizeObserver(() => {
          if (destroyed) return;
          const r = plate.getBoundingClientRect ? plate.getBoundingClientRect() : null;
          if (!r || r.width < 120 || r.height < 80) return;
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
          if (isInView) scheduleDraw();
          else stopLoop();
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

    function update(nextModel) {
      if (destroyed) return;
      const prevKey = lastSpotKey;
      model = nextModel && typeof nextModel === "object" ? nextModel : buildRiverModel({ requests: [], stats: {} }, variant);
      syncStages(model);
      const featured = Array.isArray(model.featured) ? model.featured : [];
      const nextKeySet = new Set(featured.map((r) => reqKey(r)));
      if (prevKey && prevKey !== "__empty__" && nextKeySet.has(prevKey)) {
        spotIdx = featured.findIndex((r) => reqKey(r) === prevKey);
      } else if (spotIdx >= featured.length) {
        spotIdx = 0;
      }
      lastSpotKey = "";
      renderSpot(false);

      // 若节点暂未接入布局（宽/高为 0），先用缓存尺寸同步并在重挂后复测
      const measured = measure();
      syncSizeAndLayout(measured);
      if (!measured) {
        if (syncTimer) clearTimeout(syncTimer);
        syncTimer = setTimeout(() => {
          syncTimer = 0;
          if (destroyed) return;
          const changed = measure();
          if (changed) {
            syncSizeAndLayout(false);
            scheduleDraw();
          }
        }, 0);
      }
      scheduleDraw();
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      stopLoop();
      if (syncTimer) { clearTimeout(syncTimer); syncTimer = 0; }
      if (themeObs) { try { themeObs.disconnect(); } catch {} themeObs = null; }
      if (resizeObs) { try { resizeObs.disconnect(); } catch {} resizeObs = null; }
      if (interObs) { try { interObs.disconnect(); } catch {} interObs = null; }
      if (typeof document !== "undefined") {
        try { document.removeEventListener("visibilitychange", onVisibilityChange); } catch {}
      }
      if (mediaDark && mediaDark.removeEventListener) {
        try { mediaDark.removeEventListener("change", refreshTheme); } catch {}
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
    MODEL_PALETTE_LIGHT,
    MODEL_PALETTE_DARK,
    clusterRequests,
    formatMs: fmtMs,
    formatInt: fmtInt,
    formatCompact: fmtCompact,
    statusKind,
    reqKey,
  };
})();
