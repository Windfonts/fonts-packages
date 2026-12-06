#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const yargs = require('yargs/yargs');
const { hideBin } = require('yargs/helpers');

const { loadFreqTable } = require('./freq-subsets');
const { isCjkIdeograph, dotVec, loadCooccurModel } = require('./cooccur-model');
const { parseUnicodeRange, parseFontFaceBlocks } = require('./css-optimizer');
const {
  parseNginxTimestamp,
  anonymizeClientToken,
  extractFontRequestInfo,
  parseEdgeLogLine,
  aggregateEdgeSessions,
} = require('./edge-log-parser');

function normalizeTierLabel(rawTier, index, cps) {
  if (rawTier) {
    const t = String(rawTier).toLowerCase();
    if (t.includes('base') || t.includes('ascii')) return 'band0-base';
    if (t.includes('pareto-hot') || t.includes('cooccur-hot') || t === 'band1-hot') return 'band1-hot';
    if (t.includes('pareto-mid') || t.includes('pareto-trad') || t.includes('cooccur-mid') || t === 'band2-mid') return 'band2-mid';
    return 'band3-tail';
  }
  let asciiCount = 0;
  for (const cp of cps) if (cp >= 0x20 && cp <= 0x7e) asciiCount++;
  if (index === 0 || asciiCount >= 10) return 'band0-base';
  if (index <= 5 && cps.length >= 180) return 'band1-hot';
  const span = cps.length > 0 ? (cps[cps.length - 1] - cps[0]) : 0;
  if (cps.length <= 105 && span > cps.length * 8) return 'band2-mid';
  return 'band3-tail';
}

function loadManifestChunkMap(manifestPath) {
  const absPath = path.resolve(process.cwd(), manifestPath);
  const raw = JSON.parse(fs.readFileSync(absPath, 'utf8'));
  const pkgDir = path.dirname(absPath);
  const fontSlug = String((raw.font && raw.font.slug) || path.basename(pkgDir)).toLowerCase();
  const chunks = [];

  if (Array.isArray(raw.chunks) && raw.chunks.length > 0 && (raw.chunks[0].codepoints || raw.chunks[0].unicodeRange)) {
    raw.chunks.forEach((c, idx) => {
      const cps = Array.isArray(c.codepoints) ? c.codepoints.slice().sort((a, b) => a - b) : parseUnicodeRange(c.unicodeRange);
      const tier = normalizeTierLabel(c.tier, c.index ?? idx, cps);
      chunks.push({ index: c.index ?? idx, file: String(c.file).toLowerCase(), bytes: Number(c.bytes || 16384), charCount: cps.length, tier, codepoints: cps });
    });
  } else {
    const cssPath = path.join(pkgDir, 'result.css');
    if (!fs.existsSync(cssPath)) throw new Error(`Manifest has no inline chunk ranges and sibling result.css is missing: ${absPath}`);
    parseFontFaceBlocks(fs.readFileSync(cssPath, 'utf8')).forEach((b, idx) => {
      const wPath = path.join(pkgDir, b.originalFile);
      const bytes = fs.existsSync(wPath) ? fs.statSync(wPath).size : 16384;
      const tier = normalizeTierLabel(null, idx, b.codepoints);
      chunks.push({ index: idx, file: b.originalFile.toLowerCase(), bytes, charCount: b.codepoints.length, tier, codepoints: b.codepoints });
    });
  }
  return { fontSlug, manifest: raw, chunks, byFile: new Map(chunks.map((c) => [c.file, c])) };
}

function mineEdgeCooccurrence(options = {}) {
  const { manifestPath, logPaths = [], logLines = null, windowSec = 10, topN = 10, maxPromotions = 180 } = options;
  const loaded = loadManifestChunkMap(manifestPath);
  const fontSlug = (options.fontSlug || loaded.fontSlug).toLowerCase().replace(/^wenfeng-/, '');
  const freqTable = loadFreqTable(options.freqTablePath);
  const baseModel = loadCooccurModel(freqTable, options.cooccurCorpusPath);

  const allLines = Array.isArray(logLines)
    ? logLines
    : logPaths.flatMap((p) => fs.readFileSync(path.resolve(process.cwd(), p), 'utf8').split(/\r?\n/));

  const agg = aggregateEdgeSessions(allLines, { windowSec, fontSlug, salt: options.salt });
  const sessions = agg.sessions;
  const N = Math.max(1, sessions.length);
  const numChunks = loaded.chunks.length;
  const hitCount = new Uint32Array(numChunks);
  const pairMat = new Uint32Array(numChunks * numChunks);
  const directCharCount = new Map();

  for (const s of sessions) {
    for (const cp of s.textCps) directCharCount.set(cp, (directCharCount.get(cp) || 0) + 1);
    const idxs = [];
    for (const fn of s.chunks) {
      const ch = loaded.byFile.get(fn);
      if (ch) idxs.push(ch.index);
    }
    idxs.sort((a, b) => a - b);
    for (let a = 0; a < idxs.length; a++) {
      const i = idxs[a];
      hitCount[i]++;
      for (let b = a + 1; b < idxs.length; b++) {
        const j = idxs[b];
        pairMat[i * numChunks + j]++;
        pairMat[j * numChunks + i]++;
      }
    }
  }

  const chunkDomainVecs = loaded.chunks.map((ch) => {
    const v = new Float64Array(baseModel.numDomains);
    for (const cp of ch.codepoints) {
      const dv = baseModel.domainVecs.get(cp);
      if (dv) for (let d = 0; d < baseModel.numDomains; d++) v[d] += dv[d];
    }
    const nrm = Math.sqrt(dotVec(v, v));
    if (nrm > 0) for (let d = 0; d < baseModel.numDomains; d++) v[d] /= nrm;
    return v;
  });

  const chunkPosteriors = loaded.chunks.map((ch, i) => {
    const ctxVec = new Float64Array(baseModel.numDomains);
    if (hitCount[i] > 0) {
      for (let j = 0; j < numChunks; j++) {
        if (i === j || loaded.chunks[j].tier === 'band0-base') continue;
        const cij = pairMat[i * numChunks + j];
        if (cij > 0) {
          const cond = cij / hitCount[i];
          for (let d = 0; d < baseModel.numDomains; d++) ctxVec[d] += cond * chunkDomainVecs[j][d];
        }
      }
      const cn = Math.sqrt(dotVec(ctxVec, ctxVec));
      if (cn > 0) for (let d = 0; d < baseModel.numDomains; d++) ctxVec[d] /= cn;
    }

    let priorNoHit = 1.0;
    let qSum = 0;
    const weights = [];
    for (const cp of ch.codepoints) {
      const rank = baseModel.extendedRankMap.get(cp);
      const qPrior = rank !== undefined ? 0.42 / Math.pow(rank + 12, 0.88) : (isCjkIdeograph(cp) ? 0.00001 : 0.0001);
      priorNoHit *= (1 - Math.min(0.85, qPrior));
      qSum += qPrior;
      const dv = baseModel.domainVecs.get(cp);
      const domBoost = dv ? 1 + 1.5 * Math.max(0, dotVec(dv, ctxVec)) : 1.0;
      const obsBoost = 1 + 3.0 * ((directCharCount.get(cp) || 0) / N);
      weights.push({ cp, ranked: rank !== undefined, qPrior, w: qPrior * domBoost * obsBoost });
    }
    weights.sort((a, b) => b.w - a.w);
    const wSum = weights.reduce((s, x) => s + x.w, 0) || 1;
    weights.forEach((x) => { x.share = x.w / wSum; });
    const expectedZipfHitRate = Math.max(0.002, 1 - priorNoHit);
    const hhi = weights.reduce((s, x) => s + x.share * x.share, 0);
    const expectedActiveChars = Math.max(1, Math.min(ch.charCount, (qSum / expectedZipfHitRate) * (1 - 0.55 * hhi)));
    return { weights, expectedZipfHitRate, expectedActiveChars };
  });

  const wasteCandidates = [];
  for (const ch of loaded.chunks) {
    const hc = hitCount[ch.index];
    if (hc === 0 || ch.tier === 'band0-base' || ch.tier === 'band1-hot') continue;
    const post = chunkPosteriors[ch.index];
    const empiricalHitRate = hc / N;
    const wasteRatio = Math.max(0, 1 - post.expectedActiveChars / Math.max(1, ch.charCount));
    const singleCharPullScore = Number(Math.min(1, (post.weights[0]?.share || 0) + 0.5 * (post.weights[1]?.share || 0)).toFixed(4));
    const tierWeight = ch.tier === 'band3-tail' ? 1.35 : 1.0;
    const estimatedWasteBytes = Math.round(hc * ch.bytes * wasteRatio);
    wasteCandidates.push({
      file: ch.file,
      tier: ch.tier,
      charCount: ch.charCount,
      bytes: ch.bytes,
      hitSessions: hc,
      empiricalHitRate: Number(empiricalHitRate.toFixed(4)),
      expectedZipfHitRate: Number(post.expectedZipfHitRate.toFixed(4)),
      hitSurplusRatio: Number((empiricalHitRate / post.expectedZipfHitRate).toFixed(2)),
      expectedActiveChars: Number(post.expectedActiveChars.toFixed(2)),
      wasteRatio: Number(wasteRatio.toFixed(4)),
      singleCharPullScore,
      estimatedWasteBytes,
      _rankScore: estimatedWasteBytes * tierWeight,
      likelyTriggerChars: post.weights.filter((x) => isCjkIdeograph(x.cp)).slice(0, 5).map((x) => ({
        cp: x.cp, hex: `U+${x.cp.toString(16).toUpperCase()}`, char: String.fromCodePoint(x.cp), share: Number(x.share.toFixed(4)),
      })),
    });
  }
  wasteCandidates.sort((a, b) => b._rankScore - a._rankScore);

  const pairCandidates = [];
  const minPairHits = Math.max(2, Math.ceil(sessions.length * 0.03));
  for (let i = 0; i < numChunks; i++) {
    if (loaded.chunks[i].tier === 'band0-base' || hitCount[i] < minPairHits) continue;
    for (let j = i + 1; j < numChunks; j++) {
      if (loaded.chunks[j].tier === 'band0-base' || hitCount[j] < minPairHits) continue;
      const cij = pairMat[i * numChunks + j];
      if (cij < minPairHits) continue;
      const minCondProb = Math.min(cij / hitCount[i], cij / hitCount[j]);
      const jaccard = cij / (hitCount[i] + hitCount[j] - cij);
      const pmi = Math.log(((cij + 0.5) * (N + 1)) / ((hitCount[i] + 0.5) * (hitCount[j] + 0.5)));
      const nonHotBonus = (loaded.chunks[i].tier !== 'band1-hot' && loaded.chunks[j].tier !== 'band1-hot') ? 1.3 : 0.65;
      const couplingScore = nonHotBonus * (0.55 * jaccard + 0.45 * minCondProb + 0.15 * Math.max(0, pmi));
      pairCandidates.push({
        chunkA: loaded.chunks[i].file, chunkB: loaded.chunks[j].file, idxA: i, idxB: j,
        tierPair: `${loaded.chunks[i].tier}+${loaded.chunks[j].tier}`,
        coDownloadSessions: cij, combinedBytes: loaded.chunks[i].bytes + loaded.chunks[j].bytes,
        minCondProb: Number(minCondProb.toFixed(4)), jaccard: Number(jaccard.toFixed(4)),
        pmi: Number(pmi.toFixed(4)), couplingScore: Number(couplingScore.toFixed(4)),
      });
    }
  }
  pairCandidates.sort((a, b) => (b.couplingScore * Math.log1p(b.coDownloadSessions)) - (a.couplingScore * Math.log1p(a.coDownloadSessions)));

  // Evacuate ranked/GB2312 CJK triggers from hottest Band-3 waste blocks so those blocks stop firing
  const promotedCodepoints = [];
  const promoSeen = new Set();
  for (const wc of wasteCandidates) {
    if (wc.tier !== 'band3-tail' || wc.hitSessions < minPairHits) continue;
    const ch = loaded.byFile.get(wc.file);
    const cjkWeights = chunkPosteriors[ch.index].weights.filter((x) => isCjkIdeograph(x.cp));
    const rankedInBlock = cjkWeights.filter((x) => x.ranked || directCharCount.has(x.cp));
    const blockTargets = rankedInBlock.length > 0 ? rankedInBlock : cjkWeights.slice(0, 12);
    if (promotedCodepoints.length > 0 && promotedCodepoints.length + blockTargets.length > maxPromotions) continue;
    for (const item of blockTargets) {
      if (!promoSeen.has(item.cp) && promotedCodepoints.length < maxPromotions) {
        promoSeen.add(item.cp);
        promotedCodepoints.push(item.cp);
      }
    }
  }

  // Stratify Band-2 chunks into active vs cold
  const midChunksByHit = loaded.chunks.filter((c) => c.tier === 'band2-mid').sort((a, b) => hitCount[b.index] - hitCount[a.index]);
  const midActiveCodepoints = [...promotedCodepoints];
  const demotedCodepoints = [];
  for (const c of midChunksByHit) {
    const hr = hitCount[c.index] / N;
    const cjk = chunkPosteriors[c.index].weights.filter((x) => isCjkIdeograph(x.cp));
    if (hr >= 0.12) {
      for (const x of cjk) midActiveCodepoints.push(x.cp);
    } else if (hr <= 0.04) {
      for (const x of cjk.slice().reverse()) demotedCodepoints.push(x.cp);
    }
  }

  const hotPromotions = [];
  const hotDemotions = [];
  for (const c of loaded.chunks) {
    if (c.tier === 'band2-mid' && sessions.length >= 5 && hitCount[c.index] / N >= 0.78) {
      for (const x of chunkPosteriors[c.index].weights.slice(0, 20)) if (isCjkIdeograph(x.cp)) hotPromotions.push(x.cp);
    } else if (c.tier === 'band1-hot' && sessions.length >= 5 && hitCount[c.index] / N <= 0.22) {
      for (const x of chunkPosteriors[c.index].weights.slice(-24)) if (isCjkIdeograph(x.cp)) hotDemotions.push(x.cp);
    }
  }

  const boostAcc = new Map();
  const addBoost = (u, v, val) => {
    if (u === v || val < 0.08) return;
    const key = u < v ? `${u}:${v}` : `${v}:${u}`;
    boostAcc.set(key, (boostAcc.get(key) || 0) + val);
  };
  for (const wc of wasteCandidates) {
    if (wc.hitSessions < minPairHits) continue;
    const ch = loaded.byFile.get(wc.file);
    const intra = chunkPosteriors[ch.index].weights.filter((x) => isCjkIdeograph(x.cp) && (x.ranked || promoSeen.has(x.cp))).slice(0, 18);
    const intraW = 2.4 * wc.empiricalHitRate;
    for (let a = 0; a < intra.length; a++) {
      for (let b = a + 1; b < intra.length; b++) addBoost(intra[a].cp, intra[b].cp, intraW);
    }
  }
  for (const p of pairCandidates.slice(0, 160)) {
    if (p.jaccard < 0.15 && p.pmi < 0.15) continue;
    const topA = chunkPosteriors[p.idxA].weights.filter((x) => isCjkIdeograph(x.cp) && (x.ranked || promoSeen.has(x.cp))).slice(0, 14);
    const topB = chunkPosteriors[p.idxB].weights.filter((x) => isCjkIdeograph(x.cp) && (x.ranked || promoSeen.has(x.cp))).slice(0, 14);
    const pairStrength = 1.8 * p.jaccard + 0.8 * Math.max(0, p.pmi);
    for (const a of topA) for (const b of topB) addBoost(a.cp, b.cp, pairStrength * Math.sqrt(a.share * b.share) * 12.0);
  }
  const pairBoosts = Array.from(boostAcc.entries())
    .map(([k, w]) => { const [u, v] = k.split(':').map(Number); return [u, v, Number(w.toFixed(4))]; })
    .sort((a, b) => b[2] - a[2])
    .slice(0, 4000);

  const override = {
    schemaVersion: '1.0.0', kind: 'windfonts.cooccur-override', fontSlug,
    generatedAt: new Date().toISOString(), windowSec, sessionCount: sessions.length,
    blendAlpha: 1.0, maxPromotions,
    promotedCodepoints, midActiveCodepoints,
    demotedCodepoints: demotedCodepoints.slice(0, maxPromotions * 2),
    hotPromotions: hotPromotions.slice(0, 96), hotDemotions: hotDemotions.slice(0, 96),
    pairBoosts,
  };

  return {
    summary: {
      fontSlug, windowSec, totalLines: agg.totalLines, parsedEvents: agg.parsedEvents,
      skippedBotLines: agg.skippedBotLines, skippedStatusLines: agg.skippedStatusLines,
      sessionCount: sessions.length, promotedCount: override.promotedCodepoints.length,
      demotedCount: override.demotedCodepoints.length, pairBoostCount: override.pairBoosts.length,
    },
    diagnostics: {
      topHighWasteChunks: wasteCandidates.slice(0, topN).map(({ _rankScore, ...r }) => r),
      topPairedChunks: pairCandidates.slice(0, topN).map(({ idxA, idxB, ...r }) => r),
    },
    override,
  };
}

if (require.main === module) {
  const argv = yargs(hideBin(process.argv))
    .usage('Usage: node scripts/v2/mine-edge-cooccur.js --log <LogFile...> --manifest <manifest-v2.json> --out <override.json>')
    .option('log', { alias: 'l', type: 'array', demandOption: true, describe: 'OpenResty/Nginx access log path(s)' })
    .option('manifest', { alias: 'm', type: 'string', demandOption: true, describe: 'Path to manifest-v2.json' })
    .option('font', { alias: 'n', type: 'string', describe: 'Target font slug override' })
    .option('window-sec', { type: 'number', default: 10, describe: 'Session aggregation window in seconds' })
    .option('top-n', { type: 'number', default: 10, describe: 'Top-N waste and coupled pairs to diagnose' })
    .option('max-promotions', { type: 'number', default: 180, describe: 'Max Band-3 trigger codepoints to promote' })
    .option('out', { alias: 'o', type: 'string', describe: 'Output path for co-occurrence override JSON' })
    .option('report-json', { type: 'string', describe: 'Optional output path for full diagnostics JSON' })
    .strict()
    .help()
    .parseSync();

  const res = mineEdgeCooccurrence({
    logPaths: argv.log.map(String), manifestPath: argv.manifest, fontSlug: argv.font,
    windowSec: argv.windowSec, topN: argv.topN, maxPromotions: argv.maxPromotions,
  });
  if (argv.out) fs.writeFileSync(path.resolve(process.cwd(), argv.out), JSON.stringify(res.override, null, 2) + '\n', 'utf8');
  if (argv.reportJson) fs.writeFileSync(path.resolve(process.cwd(), argv.reportJson), JSON.stringify(res, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify({ summary: res.summary, diagnostics: res.diagnostics }, null, 2));
}

module.exports = {
  parseNginxTimestamp, anonymizeClientToken, extractFontRequestInfo,
  parseEdgeLogLine, aggregateEdgeSessions, loadManifestChunkMap, mineEdgeCooccurrence,
};
