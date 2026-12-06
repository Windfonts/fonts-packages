'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_COOCCUR_PATH = path.resolve(__dirname, '../../config/zh-cooccur-corpus.json');

let cachedCooccurModel = null;

function isCjkIdeograph(cp) {
  return (cp >= 0x3400 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff);
}

function dotVec(a, b) {
  if (!a || !b) return 0;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function normalizeCodepointToken(token) {
  if (typeof token === 'number' && Number.isInteger(token) && token > 0) return token;
  if (typeof token !== 'string') return -1;
  const t = token.trim();
  if (!t) return -1;
  if (/^U\+[0-9A-Fa-f]+$/i.test(t)) return parseInt(t.slice(2), 16);
  if (/^0x[0-9A-Fa-f]+$/i.test(t)) return parseInt(t.slice(2), 16);
  if (/^\d+$/.test(t)) return parseInt(t, 10);
  const chars = Array.from(t);
  return chars.length === 1 ? chars[0].codePointAt(0) : -1;
}

function normalizeCpList(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const raw = item && typeof item === 'object' ? (item.cp ?? item.codepoint) : item;
    const cp = normalizeCodepointToken(raw);
    if (cp > 0 && !seen.has(cp)) {
      seen.add(cp);
      out.push(cp);
    }
  }
  return out;
}

function loadCooccurOverride(overrideInput) {
  if (!overrideInput) return null;
  const raw = typeof overrideInput === 'string'
    ? JSON.parse(fs.readFileSync(path.resolve(process.cwd(), overrideInput), 'utf8'))
    : overrideInput;
  if (!raw || typeof raw !== 'object') throw new Error('Invalid co-occurrence override payload');

  const blendAlpha = Number.isFinite(Number(raw.blendAlpha)) && Number(raw.blendAlpha) > 0 ? Number(raw.blendAlpha) : 1.0;
  const maxPromotions = Number.isInteger(raw.maxPromotions) && raw.maxPromotions > 0 ? raw.maxPromotions : 180;
  const pairBoosts = [];
  for (const entry of raw.pairBoosts || []) {
    const u = normalizeCodepointToken(Array.isArray(entry) ? entry[0] : entry.u);
    const v = normalizeCodepointToken(Array.isArray(entry) ? entry[1] : entry.v);
    const w = Number(Array.isArray(entry) ? entry[2] : (entry.w ?? entry.weight));
    if (u > 0 && v > 0 && u !== v && Number.isFinite(w) && w > 0) pairBoosts.push({ u, v, w });
  }

  return {
    schemaVersion: raw.schemaVersion || '1.0.0',
    fontSlug: raw.fontSlug || null,
    sessionCount: Number(raw.sessionCount || 0),
    blendAlpha,
    maxPromotions,
    pairBoosts,
    promotedCodepoints: normalizeCpList(raw.promotedCodepoints),
    midActiveCodepoints: normalizeCpList(raw.midActiveCodepoints),
    demotedCodepoints: normalizeCpList(raw.demotedCodepoints),
    hotPromotions: normalizeCpList(raw.hotPromotions),
    hotDemotions: normalizeCpList(raw.hotDemotions),
  };
}

function applyCooccurOverride(baseModel, override) {
  const adj = new Map();
  for (const [cp, edges] of baseModel.adj.entries()) {
    adj.set(cp, edges.map((e) => ({ cp: e.cp, w: e.w })));
  }
  const upsert = (src, dst, delta) => {
    let list = adj.get(src);
    if (!list) { list = []; adj.set(src, list); }
    for (let i = 0; i < list.length; i++) {
      if (list[i].cp === dst) { list[i].w += delta; return; }
    }
    list.push({ cp: dst, w: delta });
  };
  for (const { u, v, w } of override.pairBoosts) {
    const delta = w * override.blendAlpha;
    upsert(u, v, delta);
    upsert(v, u, delta);
  }

  const demotedSet = new Set([...override.demotedCodepoints, ...override.hotDemotions]);
  const rankedList = [];
  const extendedRankMap = new Map();
  const pushUnique = (cp) => {
    if (cp > 0 && !extendedRankMap.has(cp) && rankedList.length < 6500) {
      extendedRankMap.set(cp, rankedList.length);
      rankedList.push(cp);
    }
  };
  for (const cp of override.hotPromotions) pushUnique(cp);
  for (const cp of baseModel.rankedList) if (!demotedSet.has(cp)) pushUnique(cp);
  for (const cp of override.promotedCodepoints) pushUnique(cp);
  for (const cp of baseModel.rankedList) pushUnique(cp);

  return { ...baseModel, rankedList, extendedRankMap, adj, override };
}

function loadCooccurModel(freqTable, corpusPath = DEFAULT_COOCCUR_PATH, overrideInput = null) {
  let baseModel = (cachedCooccurModel && corpusPath === DEFAULT_COOCCUR_PATH) ? cachedCooccurModel : null;
  if (!baseModel) {
    const raw = JSON.parse(fs.readFileSync(corpusPath, 'utf8'));
    const domainNames = Object.keys(raw.domains || {});
    const numDomains = domainNames.length;
    const gbSuppStr = Array.isArray(raw.gb2312Supplement) ? raw.gb2312Supplement.join('') : '';
    const gbSuppCps = Array.from(gbSuppStr, (ch) => ch.codePointAt(0));

    const rankedList = [];
    const extendedRankMap = new Map();
    for (const cp of [...freqTable.simplifiedCodepoints, ...freqTable.traditionalCodepoints, ...gbSuppCps]) {
      if (!extendedRankMap.has(cp) && rankedList.length < 6500) {
        extendedRankMap.set(cp, rankedList.length);
        rankedList.push(cp);
      }
    }

    const winCount = new Map();
    const pairCount = new Map();
    const domainCounts = new Map();
    const domainTotals = new Float64Array(numDomains);
    let totalWindows = 0;

    domainNames.forEach((dName, dIdx) => {
      for (const para of (raw.domains[dName] || [])) {
        const cps = Array.from(para, (ch) => ch.codePointAt(0)).filter(isCjkIdeograph);
        for (const cp of cps) {
          let vec = domainCounts.get(cp);
          if (!vec) { vec = new Float64Array(numDomains); domainCounts.set(cp, vec); }
          vec[dIdx] += 1;
          domainTotals[dIdx] += 1;
        }
        for (let start = 0; start < cps.length; start += 14) {
          const uniq = Array.from(new Set(cps.slice(start, start + 28)));
          if (uniq.length >= 2) {
            totalWindows++;
            for (let i = 0; i < uniq.length; i++) {
              const u = uniq[i];
              winCount.set(u, (winCount.get(u) || 0) + 1);
              for (let j = i + 1; j < uniq.length; j++) {
                const v = uniq[j];
                const key = (u < v ? u : v) * 0x100000 + (u < v ? v : u);
                pairCount.set(key, (pairCount.get(key) || 0) + 1);
              }
            }
          }
          if (start + 28 >= cps.length) break;
        }
      }
    });

    const domainVecs = new Map();
    const domainEntropy = new Map();
    for (const [cp, rawVec] of domainCounts.entries()) {
      let dfDomains = 0;
      for (let d = 0; d < numDomains; d++) if (rawVec[d] > 0) dfDomains++;
      const idfBoost = 1 + Math.log((numDomains + 1) / (dfDomains + 0.5));
      const normVec = new Float64Array(numDomains);
      let normSq = 0;
      let probSum = 0;
      for (let d = 0; d < numDomains; d++) {
        const tf = domainTotals[d] > 0 ? rawVec[d] / domainTotals[d] : 0;
        probSum += tf;
        normVec[d] = tf * idfBoost;
        normSq += normVec[d] * normVec[d];
      }
      const invNorm = normSq > 0 ? 1 / Math.sqrt(normSq) : 0;
      for (let d = 0; d < numDomains; d++) normVec[d] *= invNorm;
      domainVecs.set(cp, normVec);

      let ent = 0;
      if (probSum > 0 && numDomains > 1) {
        for (let d = 0; d < numDomains; d++) {
          const p = (domainTotals[d] > 0 ? rawVec[d] / domainTotals[d] : 0) / probSum;
          if (p > 1e-9) ent -= p * Math.log(p);
        }
        ent /= Math.log(numDomains);
      }
      domainEntropy.set(cp, ent);
    }

    const adj = new Map();
    const smooth = 1.5;
    for (const [key, cuv] of pairCount.entries()) {
      const u = Math.floor(key / 0x100000);
      const v = key - u * 0x100000;
      const cu = winCount.get(u) || 1;
      const cv = winCount.get(v) || 1;
      const pmi = Math.max(0, Math.log((cuv * (totalWindows + smooth)) / ((cu + smooth) * (cv + smooth))));
      const jaccard = cuv / (cu + cv - cuv);
      const weight = 0.65 * pmi + 3.8 * jaccard;
      if (weight <= 0.05) continue;
      if (!adj.has(u)) adj.set(u, []);
      if (!adj.has(v)) adj.set(v, []);
      adj.get(u).push({ cp: v, w: weight });
      adj.get(v).push({ cp: u, w: weight });
    }
    baseModel = { rankedList, extendedRankMap, gbSuppCps, winCount, numDomains, domainVecs, domainEntropy, adj };
    if (corpusPath === DEFAULT_COOCCUR_PATH) cachedCooccurModel = baseModel;
  }

  const parsedOverride = loadCooccurOverride(overrideInput);
  return parsedOverride ? applyCooccurOverride(baseModel, parsedOverride) : baseModel;
}

function greedyCooccurCluster(candidates, targetSize, model, opts = {}) {
  if (candidates.length === 0) return [];
  if (candidates.length <= targetSize) return [candidates.slice().sort((a, b) => a - b)];
  const domainWeight = opts.domainWeight !== undefined ? opts.domainWeight : 1.45;
  const rankPenalty = opts.rankPenalty !== undefined ? opts.rankPenalty : 0.45;
  const numClusters = Math.max(1, Math.round(candidates.length / targetSize));
  const maxCap = Math.ceil(candidates.length / numClusters);
  const candSet = new Set(candidates);
  const unassigned = new Set(candidates);
  const rankIdx = new Map();
  candidates.forEach((cp, idx) => rankIdx.set(cp, idx));

  const clusters = [];
  for (let cIdx = 0; cIdx < numClusters && unassigned.size > 0; cIdx++) {
    const remainingSlots = numClusters - cIdx;
    const desiredSize = remainingSlots === 1 ? unassigned.size : Math.min(maxCap, Math.ceil(unassigned.size / remainingSlots));
    let seed = null;
    for (const cp of candidates) if (unassigned.has(cp)) { seed = cp; break; }
    unassigned.delete(seed);
    const cluster = [seed];
    const centroid = new Float64Array(model.numDomains);
    const sVec = model.domainVecs.get(seed);
    if (sVec) for (let d = 0; d < model.numDomains; d++) centroid[d] = sVec[d];

    const graphScore = new Map();
    const addEdges = (srcCp) => {
      const edges = model.adj.get(srcCp);
      if (!edges) return;
      for (const { cp, w } of edges) {
        if (candSet.has(cp) && unassigned.has(cp)) graphScore.set(cp, (graphScore.get(cp) || 0) + w);
      }
    };
    addEdges(seed);
    const seedPos = rankIdx.get(seed) || 0;

    while (cluster.length < desiredSize && unassigned.size > 0) {
      let bestCp = -1;
      let bestVal = -Infinity;
      let centroidNormSq = 0;
      for (let d = 0; d < model.numDomains; d++) centroidNormSq += centroid[d] * centroid[d];
      const invCentNorm = centroidNormSq > 0 ? 1 / Math.sqrt(centroidNormSq) : 0;

      for (const cand of unassigned) {
        const gAff = (graphScore.get(cand) || 0) / Math.sqrt(cluster.length);
        const cVec = model.domainVecs.get(cand);
        let domSim = 0;
        if (cVec && invCentNorm > 0) {
          for (let d = 0; d < model.numDomains; d++) domSim += centroid[d] * invCentNorm * cVec[d];
        }
        const dist = Math.abs((rankIdx.get(cand) || 0) - seedPos) / candidates.length;
        const val = gAff + domainWeight * domSim - rankPenalty * dist;
        if (val > bestVal) { bestVal = val; bestCp = cand; }
      }
      unassigned.delete(bestCp);
      cluster.push(bestCp);
      graphScore.delete(bestCp);
      const bVec = model.domainVecs.get(bestCp);
      if (bVec) for (let d = 0; d < model.numDomains; d++) centroid[d] += bVec[d];
      addEdges(bestCp);
    }
    cluster.sort((a, b) => a - b);
    clusters.push(cluster);
  }
  return clusters;
}

module.exports = {
  DEFAULT_COOCCUR_PATH,
  isCjkIdeograph,
  dotVec,
  normalizeCodepointToken,
  loadCooccurOverride,
  loadCooccurModel,
  greedyCooccurCluster,
};
