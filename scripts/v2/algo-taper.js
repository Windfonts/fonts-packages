'use strict';

const {
  loadFreqTable,
  readFontCmap,
  sliceIntoBuckets,
  buildLeanBaseSlice,
  partitionColdTailByScript,
} = require('./freq-subsets');

/**
 * Adaptive gradient tapered sharding (v2_taper):
 * - Base slice: lean ASCII + core web CJK punctuation (~13-15 KB)
 * - Core hot tier (Top ~500): ~18-22 KB per chunk
 * - Common mid tier (Rank ~501-2900): ~35-50 KB per chunk
 * - Script-segregated rare cold tail: ~90-140 KB per chunk
 * Targets <= 140 chunks and result.css.br <= 13 KB on large CJK fonts.
 */
function buildTaperSubsets(fontBuffer, options = {}) {
  const freqTable = loadFreqTable(options.freqTablePath);
  const cmapMap = readFontCmap(fontBuffer);
  const allCps = Array.from(cmapMap.keys()).filter((cp) => cp > 0).sort((a, b) => a - b);
  const cpSet = new Set(allCps);
  const used = new Set();
  const subsets = [];
  const bucketMeta = [];

  const b0 = buildLeanBaseSlice(cpSet, used, subsets, bucketMeta);

  const scTop300Hits = freqTable.simplifiedCodepoints.slice(0, 300).filter((cp) => cpSet.has(cp)).length;
  const tcTop300Hits = freqTable.traditionalCodepoints.slice(0, 300).filter((cp) => cpSet.has(cp)).length;
  const isTraditionalPrimary = scTop300Hits < 180 && tcTop300Hits > scTop300Hits;
  const isCompactFont = allCps.length < 15000;
  const isMegaCjk = allCps.length > 34000;

  const scLimit = isMegaCjk ? 2700 : 2900;
  const tcLimit = isTraditionalPrimary ? 0 : (isMegaCjk ? 280 : 420);

  const primaryPool = isTraditionalPrimary
    ? [...freqTable.traditionalCodepoints, ...freqTable.simplifiedCodepoints.slice(0, scLimit)]
    : freqTable.simplifiedCodepoints.slice(0, scLimit);
  const secondaryPool = isTraditionalPrimary
    ? []
    : freqTable.traditionalCodepoints.slice(0, tcLimit);

  const primaryHits = [];
  for (const cp of primaryPool) {
    if (cpSet.has(cp) && !used.has(cp)) {
      used.add(cp);
      primaryHits.push(cp);
    }
  }
  const secondaryHits = [];
  for (const cp of secondaryPool) {
    if (cpSet.has(cp) && !used.has(cp)) {
      used.add(cp);
      secondaryHits.push(cp);
    }
  }

  const hotCount = isCompactFont ? 420 : 500;
  const hotStep = isCompactFont ? 70 : 100;
  const midStep = isCompactFont ? 125 : 205;

  const hotTier = primaryHits.slice(0, hotCount);
  const midTier = primaryHits.slice(hotCount);

  sliceIntoBuckets(hotTier, hotStep, 'taper-hot', bucketMeta, subsets, true);
  sliceIntoBuckets(midTier, midStep, 'taper-mid', bucketMeta, subsets, true);
  if (secondaryHits.length > 0) {
    sliceIntoBuckets(secondaryHits, midStep, 'taper-trad', bucketMeta, subsets, true);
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
    throw new Error(`v2_taper coverage mismatch: assigned ${totalAssigned} vs source cmap ${allCps.length}`);
  }

  return {
    algorithm: 'v2_taper',
    useExplicitFontFeature: false,
    enableSmartRangeBridge: true,
    preserveInputOrder: true,
    subsets,
    bucketMeta,
    sourceCodepoints: cpSet,
    cmapMap,
    freqRankMap: freqTable.freqRankMap,
    stats: {
      algorithm: 'v2_taper',
      sourceCharCount: allCps.length,
      totalBuckets: subsets.length,
      asciiPunctCount: b0.length,
      highFreqCount: primaryHits.length + secondaryHits.length,
      tailCount: remaining.length,
      isTraditionalPrimary,
      isMegaCjk,
    },
  };
}

module.exports = {
  buildTaperSubsets,
};
