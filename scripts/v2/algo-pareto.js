'use strict';

const {
  loadFreqTable,
  readFontCmap,
  buildLeanBaseSlice,
  partitionColdTailByScript,
} = require('./freq-subsets');
const { loadCooccurModel, greedyCooccurCluster } = require('./cooccur-model');

function takeUnassigned(sourceList, cpSet, used, limit) {
  const out = [];
  for (const cp of sourceList) {
    if (cpSet.has(cp) && !used.has(cp)) {
      used.add(cp);
      out.push(cp);
      if (out.length >= limit) break;
    }
  }
  return out;
}

/**
 * Inverted-U Multi-Tier Co-Occurrence + Script-Segregated Contiguous Tail (v3_pareto):
 * - Band 0 (Lean Base): ASCII + core web CJK punctuation & currency/math symbols (~12-14 KiB).
 * - Band 1 (Ultra-Hot Core, Top ~1,020): 4 dense slices (~220-295 chars / ~44-60 KiB each),
 *   minimizing HTTP requests & SFNT header duplication on universal everyday Chinese glyphs.
 * - Band 2 (Mid-Frequency Everyday & Domain Band, Rank ~1,021-2,520 + Core Trad):
 *   fine ~70-95 char (~14-20 KiB) PMI/Jaccard co-occurrence clusters with ascending Unicode sort,
 *   preventing single rare hits from pulling mega-chunks while keeping CSS compact.
 * - Band 3 (Script-Segregated Contiguous Tail):
 *   remaining BMP CJK (U+4E00..9FFF, incl. GB2312 Level-2) in medium-fine ~138-char contiguous
 *   blocks (zero extra CSS holes, <= ~31 KiB per rare hit); CJK Ext-A/Compat, Hangul & SMP in
 *   large 800-1250 char contiguous blocks to keep total slices <= 192 and result.css.br <= 13.5 KiB.
 */
function buildParetoSubsets(fontBuffer, options = {}) {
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

  const primaryList = isTraditionalPrimary
    ? [...freqTable.traditionalCodepoints, ...freqTable.simplifiedCodepoints]
    : freqTable.simplifiedCodepoints;
  const secondaryList = isTraditionalPrimary ? [] : freqTable.traditionalCodepoints;

  const hotSizes = isCompactFont
    ? [265, 240, 220, 195]
    : [295, 265, 240, 220];
  const hotTarget = hotSizes.reduce((a, b) => a + b, 0);
  const mid1Target = isCompactFont ? 760 : 840;
  const mid2Target = isCompactFont ? 600 : 660;
  const tradTarget = isTraditionalPrimary ? 0 : (isCompactFont ? 360 : 560);

  // Band 1: Ultra-Hot Core (4 dense slices)
  const hotPool = takeUnassigned(primaryList, cpSet, used, hotTarget);
  let cursor = 0;
  for (const sz of hotSizes) {
    const chunk = hotPool.slice(cursor, cursor + sz).sort((a, b) => a - b);
    cursor += sz;
    if (chunk.length > 0) {
      subsets.push(chunk);
      bucketMeta.push({ tier: 'pareto-hot', count: chunk.length, minCp: chunk[0], maxCp: chunk[chunk.length - 1] });
    }
  }
  if (cursor < hotPool.length) {
    const extra = hotPool.slice(cursor).sort((a, b) => a - b);
    subsets.push(extra);
    bucketMeta.push({ tier: 'pareto-hot', count: extra.length, minCp: extra[0], maxCp: extra[extra.length - 1] });
  }

  // Band 2A & 2B & 2T: Fine Co-occurrence Mid-Frequency Clusters
  const mid1Pool = takeUnassigned(primaryList, cpSet, used, mid1Target);
  const mid2Pool = takeUnassigned(primaryList, cpSet, used, mid2Target);
  const tradPool = takeUnassigned(secondaryList, cpSet, used, tradTarget);

  for (const cl of greedyCooccurCluster(mid1Pool, isCompactFont ? 64 : 70, model, { domainWeight: 1.5, rankPenalty: 0.5 })) {
    subsets.push(cl);
    bucketMeta.push({ tier: 'pareto-mid-a', count: cl.length, minCp: cl[0], maxCp: cl[cl.length - 1] });
  }
  for (const cl of greedyCooccurCluster(mid2Pool, isCompactFont ? 72 : 74, model, { domainWeight: 1.5, rankPenalty: 0.4 })) {
    subsets.push(cl);
    bucketMeta.push({ tier: 'pareto-mid-b', count: cl.length, minCp: cl[0], maxCp: cl[cl.length - 1] });
  }
  if (tradPool.length > 0) {
    for (const cl of greedyCooccurCluster(tradPool, isCompactFont ? 90 : 95, model, { domainWeight: 1.5, rankPenalty: 0.3 })) {
      subsets.push(cl);
      bucketMeta.push({ tier: 'pareto-trad', count: cl.length, minCp: cl[0], maxCp: cl[cl.length - 1] });
    }
  }

  // Band 3: Script-Segregated Contiguous Tail (BMP CJK medium-fine vs Ext-A/Hangul/SMP mega-blocks)
  const remaining = allCps.filter((cp) => !used.has(cp));
  partitionColdTailByScript(remaining, bucketMeta, subsets, {
    symSize: isCompactFont ? 240 : 400,
    cjkBmpSize: isCompactFont ? 130 : 138,
    cjkExtASize: isCompactFont ? 360 : 830,
    hangulSize: 1250,
    smpSize: 800,
  });

  let totalAssigned = 0;
  for (const sub of subsets) totalAssigned += sub.length;
  if (totalAssigned !== allCps.length) {
    throw new Error(`v3_pareto coverage mismatch: assigned ${totalAssigned} vs source cmap ${allCps.length}`);
  }

  return {
    algorithm: 'v3_pareto',
    useExplicitFontFeature: false,
    enableSmartRangeBridge: true,
    preserveInputOrder: true,
    subsets,
    bucketMeta,
    sourceCodepoints: cpSet,
    cmapMap,
    freqRankMap: model.extendedRankMap,
    stats: {
      algorithm: 'v3_pareto',
      sourceCharCount: allCps.length,
      totalBuckets: subsets.length,
      asciiPunctCount: b0.length,
      hotCoreCount: hotPool.length,
      midCooccurCount: mid1Pool.length + mid2Pool.length + tradPool.length,
      highFreqCount: hotPool.length + mid1Pool.length + mid2Pool.length + tradPool.length,
      tailCount: remaining.length,
      isTraditionalPrimary,
      isCompactFont,
      isMegaCjk,
    },
  };
}

module.exports = {
  buildParetoSubsets,
};
