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

function loadCooccurModel(freqTable, corpusPath = DEFAULT_COOCCUR_PATH) {
  if (cachedCooccurModel && corpusPath === DEFAULT_COOCCUR_PATH) {
    return cachedCooccurModel;
  }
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
    const paragraphs = raw.domains[dName] || [];
    for (const para of paragraphs) {
      const cps = Array.from(para, (ch) => ch.codePointAt(0)).filter(isCjkIdeograph);
      for (const cp of cps) {
        let vec = domainCounts.get(cp);
        if (!vec) {
          vec = new Float64Array(numDomains);
          domainCounts.set(cp, vec);
        }
        vec[dIdx] += 1;
        domainTotals[dIdx] += 1;
      }

      const step = 14;
      const winSize = 28;
      for (let start = 0; start < cps.length; start += step) {
        const uniq = Array.from(new Set(cps.slice(start, start + winSize)));
        if (uniq.length < 2) continue;
        totalWindows++;
        for (let i = 0; i < uniq.length; i++) {
          const u = uniq[i];
          winCount.set(u, (winCount.get(u) || 0) + 1);
          for (let j = i + 1; j < uniq.length; j++) {
            const v = uniq[j];
            const lo = u < v ? u : v;
            const hi = u < v ? v : u;
            const key = lo * 0x100000 + hi;
            pairCount.set(key, (pairCount.get(key) || 0) + 1);
          }
        }
        if (start + winSize >= cps.length) break;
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
      const val = tf * idfBoost;
      normVec[d] = val;
      normSq += val * val;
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

  const model = { rankedList, extendedRankMap, numDomains, domainVecs, domainEntropy, adj };
  if (corpusPath === DEFAULT_COOCCUR_PATH) cachedCooccurModel = model;
  return model;
}

function greedyCooccurCluster(candidates, targetSize, model, opts = {}) {
  if (candidates.length === 0) return [];
  if (candidates.length <= targetSize) {
    return [candidates.slice().sort((a, b) => a - b)];
  }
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
    const desiredSize = remainingSlots === 1
      ? unassigned.size
      : Math.min(maxCap, Math.ceil(unassigned.size / remainingSlots));

    let seed = null;
    for (const cp of candidates) {
      if (unassigned.has(cp)) {
        seed = cp;
        break;
      }
    }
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
        if (candSet.has(cp) && unassigned.has(cp)) {
          graphScore.set(cp, (graphScore.get(cp) || 0) + w);
        }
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
        if (val > bestVal) {
          bestVal = val;
          bestCp = cand;
        }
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
  dotVec,
  loadCooccurModel,
  greedyCooccurCluster,
};
