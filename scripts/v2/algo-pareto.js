#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const yargs = require('yargs/yargs');
const { hideBin } = require('yargs/helpers');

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

function applyParetoRankOverride(primaryList, cpSet, used, hotTarget, midTarget, override, isCompactFont) {
  const avail = [];
  const seen = new Set();
  for (const cp of primaryList) {
    if (cpSet.has(cp) && !used.has(cp) && !seen.has(cp)) {
      seen.add(cp);
      avail.push(cp);
    }
  }

  let hotBand = avail.slice(0, hotTarget);
  let midBand = avail.slice(hotTarget, hotTarget + midTarget);
  const restPrimary = avail.slice(hotTarget + midTarget);

  const hotSet = new Set(hotBand);
  const hotDemoteLookup = new Set(override.hotDemotions);
  const hotPromoteCands = override.hotPromotions.filter((cp) => cpSet.has(cp) && !used.has(cp) && !hotSet.has(cp));
  const hotDemoteCands = hotBand.filter((cp) => hotDemoteLookup.has(cp));
  const hotSwapCount = Math.min(hotDemoteCands.length, hotPromoteCands.length, Math.floor(hotTarget * 0.25));

  if (hotSwapCount > 0) {
    const demotedFromHot = new Set(hotDemoteCands.slice(-hotSwapCount));
    const promotedToHot = hotPromoteCands.slice(0, hotSwapCount);
    const promotedToHotSet = new Set(promotedToHot);
    hotBand = [...promotedToHot, ...hotBand.filter((cp) => !demotedFromHot.has(cp))];
    midBand = [...midBand.filter((cp) => !promotedToHotSet.has(cp)), ...Array.from(demotedFromHot)];
  }

  const frontSet = new Set([...hotBand, ...midBand]);
  const capPromo = Math.min(override.maxPromotions || 180, isCompactFont ? 140 : 210);
  const rescueList = override.promotedCodepoints
    .filter((cp) => cpSet.has(cp) && !used.has(cp) && !frontSet.has(cp))
    .slice(0, capPromo);

  const demotedOut = [];
  if (rescueList.length > 0 && midBand.length > 0) {
    const explicitDemoteSet = new Set(override.demotedCodepoints);
    const demoteOrder = [
      ...midBand.filter((cp) => explicitDemoteSet.has(cp)),
      ...midBand.filter((cp) => !explicitDemoteSet.has(cp)).reverse(),
    ];
    const swapCount = Math.min(rescueList.length, demoteOrder.length);
    const evictedSet = new Set(demoteOrder.slice(0, swapCount));
    for (const cp of evictedSet) demotedOut.push(cp);
    midBand = [...rescueList.slice(0, swapCount), ...midBand.filter((cp) => !evictedSet.has(cp))];
  }

  // Stratify Band-2 into empirically active front vs cold rear so cold glyphs never pollute active slices
  if (override.midActiveCodepoints && override.midActiveCodepoints.length > 0) {
    const activeOrder = new Map();
    override.midActiveCodepoints.forEach((cp, idx) => activeOrder.set(cp, idx));
    const rescueSet = new Set(rescueList);
    const activePart = [];
    const coldPart = [];
    for (const cp of midBand) {
      if (rescueSet.has(cp) || activeOrder.has(cp)) activePart.push(cp);
      else coldPart.push(cp);
    }
    activePart.sort((a, b) => (activeOrder.get(a) ?? 99999) - (activeOrder.get(b) ?? 99999));
    midBand = [...activePart, ...coldPart];
  }

  const tailSet = new Set([...hotBand, ...midBand]);
  const mergedRest = [];
  for (const cp of [...demotedOut, ...restPrimary]) {
    if (!tailSet.has(cp)) {
      tailSet.add(cp);
      mergedRest.push(cp);
    }
  }
  return [...hotBand, ...midBand, ...mergedRest];
}

function buildParetoSubsets(fontBuffer, options = {}) {
  const freqTable = loadFreqTable(options.freqTablePath);
  const overrideSource = options.cooccurOverride || options.cooccurOverridePath || null;
  const model = loadCooccurModel(freqTable, options.cooccurCorpusPath, overrideSource);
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

  const basePrimaryList = isTraditionalPrimary
    ? [...freqTable.traditionalCodepoints, ...freqTable.simplifiedCodepoints]
    : freqTable.simplifiedCodepoints;
  const secondaryList = isTraditionalPrimary ? [] : freqTable.traditionalCodepoints;

  const hotSizes = isCompactFont ? [265, 240, 220, 195] : [295, 265, 240, 220];
  const hotTarget = hotSizes.reduce((a, b) => a + b, 0);
  const mid1Target = isCompactFont ? 760 : 840;
  const mid2Target = isCompactFont ? 600 : 660;
  const tradTarget = isTraditionalPrimary ? 0 : (isCompactFont ? 360 : 560);

  const primaryList = model.override
    ? applyParetoRankOverride(basePrimaryList, cpSet, used, hotTarget, mid1Target + mid2Target, model.override, isCompactFont)
    : basePrimaryList;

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

  const mid1Pool = takeUnassigned(primaryList, cpSet, used, mid1Target);
  const mid2Pool = takeUnassigned(primaryList, cpSet, used, mid2Target);
  const tradPool = takeUnassigned(secondaryList, cpSet, used, tradTarget);
  const rankPenScale = model.override ? 0.35 : 1.0;

  for (const cl of greedyCooccurCluster(mid1Pool, isCompactFont ? 64 : 70, model, { domainWeight: 1.5, rankPenalty: 0.5 * rankPenScale })) {
    subsets.push(cl);
    bucketMeta.push({ tier: 'pareto-mid-a', count: cl.length, minCp: cl[0], maxCp: cl[cl.length - 1] });
  }
  for (const cl of greedyCooccurCluster(mid2Pool, isCompactFont ? 72 : 74, model, { domainWeight: 1.5, rankPenalty: 0.4 * rankPenScale })) {
    subsets.push(cl);
    bucketMeta.push({ tier: 'pareto-mid-b', count: cl.length, minCp: cl[0], maxCp: cl[cl.length - 1] });
  }
  if (tradPool.length > 0) {
    for (const cl of greedyCooccurCluster(tradPool, isCompactFont ? 90 : 95, model, { domainWeight: 1.5, rankPenalty: 0.3 * rankPenScale })) {
      subsets.push(cl);
      bucketMeta.push({ tier: 'pareto-trad', count: cl.length, minCp: cl[0], maxCp: cl[cl.length - 1] });
    }
  }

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

  const stats = {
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
    ...(model.override ? { cooccurOverrideApplied: true, cooccurPairBoostCount: model.override.pairBoosts.length } : {}),
  };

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
    stats,
  };
}

if (require.main === module) {
  const argv = yargs(hideBin(process.argv))
    .option('input', { alias: 'i', type: 'string', demandOption: true, describe: 'Input TTF/OTF path' })
    .option('cooccur-override', { type: 'string', describe: 'Path to co-occurrence override JSON' })
    .option('json', { type: 'boolean', default: false, describe: 'Emit JSON summary' })
    .strict()
    .help()
    .parseSync();
  const buf = fs.readFileSync(path.resolve(process.cwd(), argv.input));
  const plan = buildParetoSubsets(buf, { cooccurOverride: argv.cooccurOverride });
  console.log(argv.json ? JSON.stringify(plan.stats, null, 2) : `[OK] v3_pareto buckets=${plan.stats.totalBuckets} chars=${plan.stats.sourceCharCount} override=${Boolean(plan.stats.cooccurOverrideApplied)}`);
}

module.exports = { buildParetoSubsets };
