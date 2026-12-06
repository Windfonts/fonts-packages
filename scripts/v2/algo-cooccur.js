'use strict';

const {
  loadFreqTable,
  readFontCmap,
  buildLeanBaseSlice,
  partitionColdTailByScript,
} = require('./freq-subsets');
const { dotVec, loadCooccurModel, greedyCooccurCluster } = require('./cooccur-model');

function clusterLowerMidMicroSpans(lowerMidCps, targetSliceChars, model) {
  if (lowerMidCps.length === 0) return [];
  const sorted = lowerMidCps.slice().sort((a, b) => a - b);
  const spans = [];
  for (let i = 0; i < sorted.length; i += 22) {
    const cps = sorted.slice(i, i + 22);
    const vec = new Float64Array(model.numDomains);
    for (const cp of cps) {
      const v = model.domainVecs.get(cp);
      if (v) for (let d = 0; d < model.numDomains; d++) vec[d] += v[d];
    }
    let nSq = 0;
    for (let d = 0; d < model.numDomains; d++) nSq += vec[d] * vec[d];
    if (nSq > 0) {
      const inv = 1 / Math.sqrt(nSq);
      for (let d = 0; d < model.numDomains; d++) vec[d] *= inv;
    }
    spans.push({ cps, vec });
  }

  const numBuckets = Math.max(1, Math.round(sorted.length / targetSliceChars));
  const usedSpan = new Uint8Array(spans.length);
  const result = [];

  for (let b = 0; b < numBuckets; b++) {
    let seedIdx = -1;
    for (let i = 0; i < spans.length; i++) if (!usedSpan[i]) { seedIdx = i; break; }
    if (seedIdx < 0) break;
    usedSpan[seedIdx] = 1;
    const acc = [...spans[seedIdx].cps];
    const cent = Float64Array.from(spans[seedIdx].vec);
    const isLast = b === numBuckets - 1;

    while ((isLast || acc.length < targetSliceChars) && usedSpan.some((u) => u === 0)) {
      let bestIdx = -1;
      let bestScore = -Infinity;
      for (let i = 0; i < spans.length; i++) {
        if (usedSpan[i]) continue;
        const sim = dotVec(cent, spans[i].vec) - 0.15 * (Math.abs(i - seedIdx) / spans.length);
        if (sim > bestScore) { bestScore = sim; bestIdx = i; }
      }
      if (bestIdx < 0) break;
      usedSpan[bestIdx] = 1;
      acc.push(...spans[bestIdx].cps);
      for (let d = 0; d < model.numDomains; d++) cent[d] += spans[bestIdx].vec[d];
    }
    acc.sort((x, y) => x - y);
    result.push(acc);
  }
  return result;
}

function buildCooccurSubsets(fontBuffer, options = {}) {
  const freqTable = loadFreqTable(options.freqTablePath);
  const model = loadCooccurModel(freqTable, options.cooccurCorpusPath);
  const cmapMap = readFontCmap(fontBuffer);
  const allCps = Array.from(cmapMap.keys()).filter((cp) => cp > 0).sort((a, b) => a - b);
  const cpSet = new Set(allCps);
  const used = new Set();
  const subsets = [];
  const bucketMeta = [];

  const b0 = buildLeanBaseSlice(cpSet, used, subsets, bucketMeta);

  const scTop300 = freqTable.simplifiedCodepoints.slice(0, 300).filter((cp) => cpSet.has(cp)).length;
  const tcTop300 = freqTable.traditionalCodepoints.slice(0, 300).filter((cp) => cpSet.has(cp)).length;
  const isTraditionalPrimary = scTop300 < 180 && tcTop300 > scTop300;
  const isCompactFont = allCps.length < 15000;
  const isMegaCjk = allCps.length > 34000;

  const orderedRank6500 = isTraditionalPrimary
    ? [...freqTable.traditionalCodepoints, ...model.rankedList]
    : model.rankedList;

  const active6500 = [];
  for (const cp of orderedRank6500) {
    if (cpSet.has(cp) && !used.has(cp)) {
      used.add(cp);
      active6500.push(cp);
      if (active6500.length >= 6500) break;
    }
  }

  const coreHotCap = Math.min(active6500.length, isCompactFont ? 420 : 480);
  const corePool = active6500.slice(0, coreHotCap).map((cp, idx) => ({
    cp,
    score: (1 / (idx + 15)) * (0.72 + 0.28 * (model.domainEntropy.get(cp) || 0.5)),
  }));
  corePool.sort((a, b) => b.score - a.score);
  const coreSizes = isCompactFont ? [64, 68, 70, 72, 73, 73] : [70, 76, 80, 84, 85, 85];
  let cursor = 0;
  for (const sz of coreSizes) {
    const slice = corePool.slice(cursor, cursor + sz).map((x) => x.cp).sort((a, b) => a - b);
    cursor += sz;
    if (slice.length > 0) {
      subsets.push(slice);
      bucketMeta.push({ tier: 'cooccur-hot', count: slice.length, minCp: slice[0], maxCp: slice[slice.length - 1] });
    }
  }

  const upperMidEnd = isCompactFont ? 2200 : (isMegaCjk ? 3100 : 3300);
  const band2A1 = active6500.slice(coreHotCap, Math.min(active6500.length, isCompactFont ? 1250 : 1560));
  const band2A2 = active6500.slice(Math.min(active6500.length, isCompactFont ? 1250 : 1560), Math.min(active6500.length, upperMidEnd));
  const band2B = active6500.slice(Math.min(active6500.length, upperMidEnd));

  for (const cl of greedyCooccurCluster(band2A1, isCompactFont ? 95 : 135, model, { rankPenalty: 0.35 })) {
    subsets.push(cl);
    bucketMeta.push({ tier: 'cooccur-mid-a1', count: cl.length, minCp: cl[0], maxCp: cl[cl.length - 1] });
  }
  for (const cl of greedyCooccurCluster(band2A2, isCompactFont ? 125 : 175, model, { rankPenalty: 0.35 })) {
    subsets.push(cl);
    bucketMeta.push({ tier: 'cooccur-mid-a2', count: cl.length, minCp: cl[0], maxCp: cl[cl.length - 1] });
  }
  for (const cl of clusterLowerMidMicroSpans(band2B, isCompactFont ? 210 : 360, model)) {
    subsets.push(cl);
    bucketMeta.push({ tier: 'cooccur-mid-b', count: cl.length, minCp: cl[0], maxCp: cl[cl.length - 1] });
  }

  const remaining = allCps.filter((cp) => !used.has(cp));
  partitionColdTailByScript(remaining, bucketMeta, subsets, {
    symSize: isCompactFont ? 220 : 380,
    cjkTailSize: isCompactFont ? 240 : 640,
    hangulSize: 840,
    smpSize: 660,
  });

  let totalAssigned = 0;
  for (const sub of subsets) totalAssigned += sub.length;
  if (totalAssigned !== allCps.length) {
    throw new Error(`v3_cooccur coverage mismatch: assigned ${totalAssigned} vs source cmap ${allCps.length}`);
  }

  return {
    algorithm: 'v3_cooccur',
    useExplicitFontFeature: false,
    enableSmartRangeBridge: true,
    preserveInputOrder: true,
    subsets,
    bucketMeta,
    sourceCodepoints: cpSet,
    cmapMap,
    freqRankMap: model.extendedRankMap,
    stats: {
      algorithm: 'v3_cooccur',
      sourceCharCount: allCps.length,
      totalBuckets: subsets.length,
      asciiPunctCount: b0.length,
      highFreqCount: active6500.length,
      cooccurBandCount: band2A1.length + band2A2.length + band2B.length,
      tailCount: remaining.length,
      isTraditionalPrimary,
      isMegaCjk,
    },
  };
}

module.exports = {
  loadCooccurModel,
  buildCooccurSubsets,
};
