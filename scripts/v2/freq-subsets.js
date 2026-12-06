'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_FREQ_TABLE_PATH = path.resolve(__dirname, '../../config/zh-freq-table.json');

const CORE_WEB_PUNCT_CPS = [
  0x00a0, 0x00a3, 0x00a5, 0x00a9, 0x00ae, 0x00b0, 0x00b1, 0x00b7, 0x00d7, 0x00f7,
  0x2013, 0x2014, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2026, 0x2030, 0x2032, 0x2033, 0x203b, 0x20ac,
  0x2190, 0x2191, 0x2192, 0x2193, 0x2260, 0x2264, 0x2265,
  0x3000, 0x3001, 0x3002, 0x3008, 0x3009, 0x300a, 0x300b, 0x300c, 0x300d, 0x300e, 0x300f,
  0x3010, 0x3011, 0x3014, 0x3015, 0x3016, 0x3017,
  0xff01, 0xff08, 0xff09, 0xff0c, 0xff0e, 0xff1a, 0xff1b, 0xff1f, 0xff3b, 0xff3d, 0xff5b, 0xff5c, 0xff5d, 0xff5e, 0xffe5,
];

let cachedFreqTable = null;

function loadFreqTable(customPath = DEFAULT_FREQ_TABLE_PATH) {
  if (cachedFreqTable && customPath === DEFAULT_FREQ_TABLE_PATH) {
    return cachedFreqTable;
  }
  const raw = JSON.parse(fs.readFileSync(customPath, 'utf8'));
  const simplifiedStr = Array.isArray(raw.simplified) ? raw.simplified.join('') : String(raw.simplified || '');
  const traditionalStr = Array.isArray(raw.traditionalSupplement)
    ? raw.traditionalSupplement.join('')
    : String(raw.traditionalSupplement || '');

  const simplifiedCodepoints = Array.from(simplifiedStr, (ch) => ch.codePointAt(0));
  const traditionalCodepoints = Array.from(traditionalStr, (ch) => ch.codePointAt(0));
  const freqRankMap = new Map();
  let rank = 0;
  for (const cp of simplifiedCodepoints) {
    if (!freqRankMap.has(cp)) freqRankMap.set(cp, rank++);
  }
  for (const cp of traditionalCodepoints) {
    if (!freqRankMap.has(cp)) freqRankMap.set(cp, rank++);
  }

  const parsed = {
    version: raw.version || '2.0.0',
    asciiAndPunctRanges: raw.asciiAndPunctRanges || [
      [0x20, 0x7e],
      [0xa0, 0xbf],
      [0x2010, 0x2027],
      [0x2030, 0x203b],
      [0x3000, 0x301f],
      [0xff01, 0xff5e],
    ],
    verticalFontSlugs: new Set((raw.verticalFontSlugs || []).map((s) => String(s).toLowerCase())),
    simplifiedCodepoints,
    traditionalCodepoints,
    freqRankMap,
  };
  if (customPath === DEFAULT_FREQ_TABLE_PATH) cachedFreqTable = parsed;
  return parsed;
}

function findSfntTable(buf, targetTag) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  const numTables = buf.readUInt16BE(4);
  if (buf.length < 12 + numTables * 16) return null;
  for (let i = 0; i < numTables; i++) {
    const recOff = 12 + i * 16;
    const tag = buf.toString('ascii', recOff, recOff + 4);
    if (tag === targetTag) {
      const offset = buf.readUInt32BE(recOff + 8);
      const length = buf.readUInt32BE(recOff + 12);
      if (offset + length <= buf.length) return { offset, length };
    }
  }
  return null;
}

function parseCmapSlice(cmapBuf) {
  const map = new Map();
  if (!cmapBuf || cmapBuf.length < 4) return map;
  const numSubtables = cmapBuf.readUInt16BE(2);
  let bestOff = -1;
  let bestFmt = -1;
  let bestScore = -1;

  for (let i = 0; i < numSubtables; i++) {
    const rec = 4 + i * 8;
    if (rec + 8 > cmapBuf.length) break;
    const pid = cmapBuf.readUInt16BE(rec);
    const eid = cmapBuf.readUInt16BE(rec + 2);
    const subOff = cmapBuf.readUInt32BE(rec + 4);
    if (subOff + 4 > cmapBuf.length) continue;
    const fmt = cmapBuf.readUInt16BE(subOff);

    let score = -1;
    if (fmt === 12) {
      if (pid === 3 && eid === 10) score = 100;
      else if (pid === 0) score = 95;
      else score = 85;
    } else if (fmt === 4) {
      if (pid === 3 && eid === 1) score = 70;
      else if (pid === 0) score = 65;
      else score = 50;
    }
    if (score > bestScore) {
      bestScore = score;
      bestOff = subOff;
      bestFmt = fmt;
    }
  }

  if (bestFmt === 12 && bestOff >= 0 && bestOff + 16 <= cmapBuf.length) {
    const nGroups = cmapBuf.readUInt32BE(bestOff + 12);
    for (let i = 0; i < nGroups; i++) {
      const g = bestOff + 16 + i * 12;
      if (g + 12 > cmapBuf.length) break;
      const start = cmapBuf.readUInt32BE(g);
      const end = cmapBuf.readUInt32BE(g + 4);
      const startGid = cmapBuf.readUInt32BE(g + 8);
      for (let cp = start; cp <= end; cp++) {
        const gid = startGid + (cp - start);
        if (cp > 0 && gid > 0) map.set(cp, gid);
      }
    }
  } else if (bestFmt === 4 && bestOff >= 0 && bestOff + 14 <= cmapBuf.length) {
    const segCount = cmapBuf.readUInt16BE(bestOff + 6) >> 1;
    const endOff = bestOff + 14;
    const startOff = endOff + segCount * 2 + 2;
    const deltaOff = startOff + segCount * 2;
    const rangeOff = deltaOff + segCount * 2;
    if (rangeOff + segCount * 2 > cmapBuf.length) return map;

    for (let i = 0; i < segCount; i++) {
      const end = cmapBuf.readUInt16BE(endOff + i * 2);
      const start = cmapBuf.readUInt16BE(startOff + i * 2);
      if (start === 0xffff && end === 0xffff) continue;
      const delta = cmapBuf.readInt16BE(deltaOff + i * 2);
      const ro = cmapBuf.readUInt16BE(rangeOff + i * 2);
      for (let cp = start; cp <= end; cp++) {
        let gid = 0;
        if (ro === 0) {
          gid = (cp + delta) & 0xffff;
        } else {
          const gAddr = rangeOff + i * 2 + ro + (cp - start) * 2;
          if (gAddr + 2 <= cmapBuf.length) {
            const rawGid = cmapBuf.readUInt16BE(gAddr);
            if (rawGid !== 0) gid = (rawGid + delta) & 0xffff;
          }
        }
        if (cp > 0 && gid > 0) map.set(cp, gid);
      }
    }
  }
  return map;
}

function readFontCmap(fontBuffer) {
  const entry = findSfntTable(fontBuffer, 'cmap');
  if (!entry) throw new Error('Font buffer is missing required SFNT cmap table');
  return parseCmapSlice(fontBuffer.subarray(entry.offset, entry.offset + entry.length));
}

function sliceIntoBuckets(codepoints, bucketSize, tierLabel, bucketMeta, subsets, sortWithin = true) {
  for (let i = 0; i < codepoints.length; i += bucketSize) {
    const chunk = codepoints.slice(i, i + bucketSize);
    if (sortWithin) chunk.sort((a, b) => a - b);
    subsets.push(chunk);
    bucketMeta.push({ tier: tierLabel, count: chunk.length, minCp: chunk[0], maxCp: chunk[chunk.length - 1] });
  }
}

function buildLeanBaseSlice(cpSet, used, subsets, bucketMeta) {
  const b0 = [];
  for (let cp = 0x20; cp <= 0x7e; cp++) {
    if (cpSet.has(cp) && !used.has(cp)) {
      used.add(cp);
      b0.push(cp);
    }
  }
  for (const cp of CORE_WEB_PUNCT_CPS) {
    if (cpSet.has(cp) && !used.has(cp)) {
      used.add(cp);
      b0.push(cp);
    }
  }
  if (b0.length > 0) {
    b0.sort((a, b) => a - b);
    subsets.push(b0);
    bucketMeta.push({ tier: 'lean-ascii-punct', count: b0.length, minCp: b0[0], maxCp: b0[b0.length - 1] });
  }
  return b0;
}

function partitionColdTailByScript(remainingCps, bucketMeta, subsets, opts = {}) {
  const symSize = opts.symSize || 380;
  const cjkTailSize = opts.cjkTailSize || 620;
  const cjkBmpSize = opts.cjkBmpSize || cjkTailSize;
  const cjkExtASize = opts.cjkExtASize || cjkTailSize;
  const separateExtA = Boolean(opts.cjkBmpSize || opts.cjkExtASize);
  const hangulSize = opts.hangulSize || 820;
  const smpSize = opts.smpSize || 640;

  const symbolsAndLatin = [];
  const cjkBmp = [];
  const cjkExtACompat = [];
  const hangul = [];
  const smpExt = [];

  for (const cp of remainingCps) {
    if (cp >= 0xac00 && cp <= 0xd7af) hangul.push(cp);
    else if (cp >= 0x20000) smpExt.push(cp);
    else if (cp >= 0x4e00 && cp <= 0x9fff) cjkBmp.push(cp);
    else if ((cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0xf900 && cp <= 0xfaff)) {
      (separateExtA ? cjkExtACompat : cjkBmp).push(cp);
    } else symbolsAndLatin.push(cp);
  }

  sliceIntoBuckets(symbolsAndLatin, symSize, 'tail-sym', bucketMeta, subsets, false);
  sliceIntoBuckets(cjkBmp, cjkBmpSize, 'tail-cjk', bucketMeta, subsets, false);
  if (cjkExtACompat.length > 0) {
    sliceIntoBuckets(cjkExtACompat, cjkExtASize, 'tail-cjk-exta', bucketMeta, subsets, false);
  }
  sliceIntoBuckets(hangul, hangulSize, 'tail-hangul', bucketMeta, subsets, false);
  sliceIntoBuckets(smpExt, smpSize, 'tail-smp', bucketMeta, subsets, false);
}

function buildFreqSubsets(fontBuffer, options = {}) {
  const freqTable = loadFreqTable(options.freqTablePath);
  const cmapMap = readFontCmap(fontBuffer);
  const allCps = Array.from(cmapMap.keys()).filter((cp) => cp > 0).sort((a, b) => a - b);
  const cpSet = new Set(allCps);
  const used = new Set();
  const subsets = [];
  const bucketMeta = [];

  const b0 = [];
  for (const [start, end] of freqTable.asciiAndPunctRanges) {
    for (let cp = start; cp <= end; cp++) {
      if (cpSet.has(cp) && !used.has(cp)) {
        used.add(cp);
        b0.push(cp);
      }
    }
  }
  if (b0.length > 0) {
    b0.sort((a, b) => a - b);
    subsets.push(b0);
    bucketMeta.push({ tier: 'ascii-punct', count: b0.length, minCp: b0[0], maxCp: b0[b0.length - 1] });
  }

  const scTop300Hits = freqTable.simplifiedCodepoints.slice(0, 300).filter((cp) => cpSet.has(cp)).length;
  const tcTop300Hits = freqTable.traditionalCodepoints.slice(0, 300).filter((cp) => cpSet.has(cp)).length;
  const isTraditionalPrimary = scTop300Hits < 180 && tcTop300Hits > scTop300Hits;

  const isMegaCjk = allCps.length > 34000;
  const scLimit = isMegaCjk ? 2500 : 3500;
  const tcLimit = isMegaCjk ? 150 : 600;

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

  const tier1 = primaryHits.slice(0, 300);
  const tier2 = primaryHits.slice(300, 1000);
  const tier3 = primaryHits.slice(1000, 2500);
  const tier4 = [...primaryHits.slice(2500), ...secondaryHits].sort((a, b) => a - b);

  sliceIntoBuckets(tier1, 75, 'freq-t1', bucketMeta, subsets, true);
  sliceIntoBuckets(tier2, 60, 'freq-t2', bucketMeta, subsets, true);
  sliceIntoBuckets(tier3, 65, 'freq-t3', bucketMeta, subsets, true);
  sliceIntoBuckets(tier4, 80, 'freq-t4', bucketMeta, subsets, true);

  const remaining = allCps.filter((cp) => !used.has(cp));
  const tailSize = options.tailBucketSize || (isMegaCjk ? 85 : allCps.length > 15000 ? 80 : 65);
  sliceIntoBuckets(remaining, tailSize, 'tail', bucketMeta, subsets, false);

  let totalAssigned = 0;
  for (const sub of subsets) totalAssigned += sub.length;
  if (totalAssigned !== allCps.length) {
    throw new Error(`Subset coverage mismatch: assigned ${totalAssigned} vs source cmap ${allCps.length}`);
  }

  return {
    algorithm: 'v2_freq_flat',
    useExplicitFontFeature: true,
    enableSmartRangeBridge: false,
    preserveInputOrder: false,
    subsets,
    bucketMeta,
    sourceCodepoints: cpSet,
    cmapMap,
    freqRankMap: freqTable.freqRankMap,
    stats: {
      algorithm: 'v2_freq_flat',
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
  loadFreqTable,
  findSfntTable,
  parseCmapSlice,
  readFontCmap,
  sliceIntoBuckets,
  buildLeanBaseSlice,
  partitionColdTailByScript,
  buildFreqSubsets,
};
