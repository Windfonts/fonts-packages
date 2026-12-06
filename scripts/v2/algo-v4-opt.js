#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const yargs = require('yargs/yargs');
const { hideBin } = require('yargs/helpers');

const { loadFreqTable, buildLeanBaseSlice, partitionColdTailByScript } = require('./freq-subsets');
const { loadCooccurModel, greedyCooccurCluster } = require('./cooccur-model');
const { extractGlyphWeights } = require('./glyph-weights');
const { buildDomainTrainPages, swapRefineClusters } = require('./v4-sa-refiner');

const DEFAULT_COOCCUR_PATH = path.resolve(__dirname, '../../config/zh-cooccur-corpus.json');
const DEFAULT_V4_EXT_PATH = path.resolve(__dirname, '../../config/zh-v4-gb2312-ext.json');
let cachedV4Context = null;

function loadV4Context(freqTable, coocPath = DEFAULT_COOCCUR_PATH, extPath = DEFAULT_V4_EXT_PATH) {
  const isDefault = coocPath === DEFAULT_COOCCUR_PATH && extPath === DEFAULT_V4_EXT_PATH;
  if (isDefault && cachedV4Context) return cachedV4Context;

  const coocRaw = JSON.parse(fs.readFileSync(coocPath, 'utf8'));
  const extRaw = JSON.parse(fs.readFileSync(extPath, 'utf8'));
  const toCps = (arr) => Array.from((arr || []).join(''), (c) => c.codePointAt(0));
  const gb1Extra = toCps(extRaw.gb2312Level1Extra);
  const gb2Extra = toCps(extRaw.gb2312Level2Extra);
  const tradDistinct = toCps(extRaw.traditionalDistinctOrdered);
  const { mergedDomains } = buildDomainTrainPages(coocRaw.domains, extRaw.v4Domains);

  const tmpMerged = {
    domains: mergedDomains,
    gb2312Supplement: [...(extRaw.gb2312Level1Extra || []), ...(extRaw.gb2312Level2Extra || [])],
  };
  const tmpPath = path.join('/tmp', `wf-v4-cooc-${process.pid}.json`);
  fs.writeFileSync(tmpPath, JSON.stringify(tmpMerged));
  let baseModel;
  try {
    baseModel = loadCooccurModel(freqTable, tmpPath, null);
  } finally {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
  }

  const ctx = { gb1Extra, gb2Extra, tradDistinct, baseModel };
  if (isDefault) cachedV4Context = ctx;
  return ctx;
}

function takeUnassigned(list, cpSet, used, limit) {
  const out = [];
  for (const cp of list) {
    if (cpSet.has(cp) && !used.has(cp)) {
      used.add(cp);
      out.push(cp);
      if (out.length >= limit) break;
    }
  }
  return out;
}

function applyOverridePriority(rawList, cpSet, used, override) {
  const avail = [];
  const seen = new Set();
  for (const cp of rawList) {
    if (cpSet.has(cp) && !used.has(cp) && !seen.has(cp)) {
      seen.add(cp);
      avail.push(cp);
    }
  }
  if (!override) return avail;
  const hotPromo = new Set(override.hotPromotions || []);
  const promo = new Set(override.promotedCodepoints || []);
  const demote = new Set(override.demotedCodepoints || []);
  return avail
    .map((cp, r) => {
      let adj = r;
      if (hotPromo.has(cp)) adj -= 800;
      else if (promo.has(cp)) adj -= 450;
      else if (demote.has(cp)) adj += 600;
      return { cp, adj, r };
    })
    .sort((a, b) => a.adj - b.adj || a.r - b.r)
    .map((x) => x.cp);
}

function buildV4OptSubsets(fontBuffer, options = {}) {
  const freqTable = loadFreqTable(options.freqTablePath);
  const coocPath = options.cooccurCorpusPath || DEFAULT_COOCCUR_PATH;
  const ctx = loadV4Context(freqTable, coocPath, options.v4ExtPath || DEFAULT_V4_EXT_PATH);
  const overrideSource = options.cooccurOverride || options.cooccurOverridePath || null;
  const model = overrideSource ? loadCooccurModel(freqTable, coocPath, overrideSource) : ctx.baseModel;
  const gw = extractGlyphWeights(fontBuffer);

  const allCps = Array.from(gw.cmapMap.keys()).filter((c) => c > 0).sort((a, b) => a - b);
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
  const fullMeanW = Math.max(120, gw.stats.meanCjkBytes || 280);
  const lambdaReq = options.lambdaReq !== undefined ? Number(options.lambdaReq) : 2400;

  const gbAll = [...freqTable.simplifiedCodepoints, ...ctx.gb1Extra, ...ctx.gb2Extra];
  const gb1HotSet = new Set([
    ...freqTable.simplifiedCodepoints,
    ...ctx.gb1Extra,
    ...ctx.tradDistinct.slice(0, 1200),
  ]);
  const gb2WarmSet = new Set([...ctx.gb2Extra, ...ctx.tradDistinct.slice(1200)]);
  const tradSet = new Set(ctx.tradDistinct);

  const rawPrimary = isTraditionalPrimary ? [...ctx.tradDistinct, ...gbAll] : gbAll;
  const primaryList = applyOverridePriority(rawPrimary, cpSet, used, model.override);
  const primaryRankMap = new Map();
  primaryList.forEach((cp, idx) => { if (!primaryRankMap.has(cp)) primaryRankMap.set(cp, idx); });
  const tradRankMap = new Map();
  ctx.tradDistinct.forEach((cp, idx) => { if (!tradRankMap.has(cp)) tradRankMap.set(cp, idx); });

  // Band 1: Lean 2-slice Ultra-Hot Core (cuts 2 HTTP requests & 2 SFNT headers on every page)
  const hotSizes = isCompactFont ? [460, 380] : [560, 460];
  let hotCount = 0;
  for (const sz of hotSizes) {
    const ch = takeUnassigned(primaryList, cpSet, used, sz).sort((a, b) => a - b);
    if (ch.length > 0) {
      hotCount += ch.length;
      subsets.push(ch);
      bucketMeta.push({ tier: 'v4-hot-core', count: ch.length, minCp: ch[0], maxCp: ch[ch.length - 1] });
    }
  }

  // Band 2: PMI/TF-IDF Co-occurrence + Analytical Zipf & Outline-Byte SA Refinement
  let saAccepted = 0;
  const m1Pool = takeUnassigned(primaryList, cpSet, used, isCompactFont ? 680 : 820);
  const m2Pool = takeUnassigned(primaryList, cpSet, used, isCompactFont ? 520 : 640);

  const m1Init = greedyCooccurCluster(m1Pool, isCompactFont ? 52 : 56, model, { domainWeight: 1.5, rankPenalty: 0.45 });
  const m1Ref = swapRefineClusters(m1Init, gw, model, primaryRankMap, {
    lambdaReq, steps: 25000, seed: 0x5401, domBonus: 0.30,
  });
  saAccepted += m1Ref.accepted;
  for (const cl of m1Ref.clusters) {
    subsets.push(cl);
    bucketMeta.push({ tier: 'v4-mid-a', count: cl.length, minCp: cl[0], maxCp: cl[cl.length - 1] });
  }

  const m2Init = greedyCooccurCluster(m2Pool, isCompactFont ? 56 : 60, model, { domainWeight: 1.5, rankPenalty: 0.35 });
  const m2Ref = swapRefineClusters(m2Init, gw, model, primaryRankMap, {
    lambdaReq, steps: 25000, seed: 0x5402, domBonus: 0.30,
  });
  saAccepted += m2Ref.accepted;
  for (const cl of m2Ref.clusters) {
    subsets.push(cl);
    bucketMeta.push({ tier: 'v4-mid-b', count: cl.length, minCp: cl[0], maxCp: cl[cl.length - 1] });
  }

  let tradCount = 0;
  if (!isTraditionalPrimary && !isCompactFont) {
    const tPool = takeUnassigned(ctx.tradDistinct, cpSet, used, 560);
    tradCount = tPool.length;
    if (tPool.length > 0) {
      const tInit = greedyCooccurCluster(tPool, 88, model, { domainWeight: 1.5, rankPenalty: 0.30 });
      const tRef = swapRefineClusters(tInit, gw, model, tradRankMap, {
        lambdaReq, steps: 12000, seed: 0x5403, domBonus: 0.30, rankOffset: 800,
      });
      saAccepted += tRef.accepted;
      for (const cl of tRef.clusters) {
        subsets.push(cl);
        bucketMeta.push({ tier: 'v4-trad-cooccur', count: cl.length, minCp: cl[0], maxCp: cl[cl.length - 1] });
      }
    }
  }

  // Band 3: Density-Adaptive Outline-Byte-Budgeted Contiguous BMP Tail + Script-Segregated Cold Tail
  const remBmp = [];
  const remOther = [];
  for (const cp of allCps) {
    if (used.has(cp)) continue;
    if (cp >= 0x4e00 && cp <= 0x9fff) remBmp.push(cp);
    else remOther.push(cp);
  }

  let idx = 0;
  while (idx < remBmp.length) {
    let actHot = 0;
    let actWarm = 0;
    const winEnd = Math.min(remBmp.length, idx + 80);
    for (let k = idx; k < winEnd; k++) {
      if (gb1HotSet.has(remBmp[k])) actHot++;
      else if (gb2WarmSet.has(remBmp[k])) actWarm++;
    }
    const stepMult = actHot >= 8
      ? (isCompactFont ? 92 : 108)
      : (actHot >= 2 || actWarm >= 12 ? (isCompactFont ? 132 : 160) : 230);
    const stepBudget = stepMult * fullMeanW;
    const chunk = [];
    let wSum = 0;
    while (idx < remBmp.length && (wSum + (gw.codepointWeights.get(remBmp[idx]) || fullMeanW) <= stepBudget || chunk.length < 40)) {
      const cp = remBmp[idx++];
      chunk.push(cp);
      wSum += gw.codepointWeights.get(cp) || fullMeanW;
    }
    subsets.push(chunk);
    bucketMeta.push({
      tier: actHot >= 8 ? 'v4-gb2-adaptive' : 'v4-cold-unihan',
      count: chunk.length,
      minCp: chunk[0],
      maxCp: chunk[chunk.length - 1],
    });
  }

  partitionColdTailByScript(remOther, bucketMeta, subsets, {
    symSize: isCompactFont ? 240 : 480,
    cjkExtASize: isCompactFont ? 380 : 1200,
    hangulSize: 1500,
    smpSize: 1200,
  });

  // Strict partition invariant check: zero lost codepoints and zero duplicate codepoints
  const verifySet = new Set();
  let assigned = 0;
  for (const s of subsets) {
    for (const cp of s) {
      assigned++;
      verifySet.add(cp);
    }
  }
  if (assigned !== allCps.length || verifySet.size !== allCps.length) {
    throw new Error(`v4_opt partition invariant violated: assigned=${assigned}, unique=${verifySet.size}, cmap=${allCps.length}`);
  }

  return {
    algorithm: 'v4_opt',
    useExplicitFontFeature: false,
    minChunkSizeKb: 420,
    enableSmartRangeBridge: true,
    rangeBridgeMode: 'v4_cmap_holes',
    unsafeUnmappedSet: isCompactFont ? tradSet : null,
    preserveInputOrder: true,
    subsets,
    bucketMeta,
    sourceCodepoints: cpSet,
    cmapMap: gw.cmapMap,
    freqRankMap: model.extendedRankMap,
    stats: {
      algorithm: 'v4_opt',
      outlineFormat: gw.outlineFormat,
      meanCjkOutlineBytes: gw.stats.meanCjkBytes,
      sourceCharCount: allCps.length,
      totalBuckets: subsets.length,
      asciiPunctCount: b0.length,
      hotCoreCount: hotCount,
      midCooccurCount: m1Pool.length + m2Pool.length + tradCount,
      saAcceptedMoves: saAccepted,
      tailCount: remBmp.length + remOther.length,
      isTraditionalPrimary,
      isCompactFont,
      isMegaCjk,
      ...(model.override ? { cooccurOverrideApplied: true } : {}),
    },
  };
}

if (require.main === module) {
  const argv = yargs(hideBin(process.argv))
    .option('input', { alias: 'i', type: 'string', demandOption: true, describe: 'Input TTF/OTF path' })
    .option('cooccur-override', { type: 'string', describe: 'Path to co-occurrence override JSON' })
    .option('json', { type: 'boolean', default: false, describe: 'Emit JSON summary' })
    .strict().help().parseSync();
  const plan = buildV4OptSubsets(fs.readFileSync(path.resolve(process.cwd(), argv.input)), { cooccurOverride: argv.cooccurOverride });
  console.log(argv.json ? JSON.stringify(plan.stats, null, 2) : `[OK] v4_opt buckets=${plan.stats.totalBuckets} chars=${plan.stats.sourceCharCount} saMoves=${plan.stats.saAcceptedMoves}`);
}

module.exports = { buildV4OptSubsets };
