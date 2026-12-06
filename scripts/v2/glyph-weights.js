#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const yargs = require('yargs/yargs');
const { hideBin } = require('yargs/helpers');
const { findSfntTable, readFontCmap } = require('./freq-subsets');

const SHARED_TAGS = ['head', 'hhea', 'maxp', 'OS/2', 'name', 'post', 'GDEF', 'GSUB', 'GPOS', 'cvt ', 'fpgm', 'prep'];

function readCffOffset(buf, pos, offSize) {
  if (offSize === 1) return buf[pos];
  if (offSize === 2) return buf.readUInt16BE(pos);
  if (offSize === 3) return (buf[pos] << 16) | (buf[pos + 1] << 8) | buf[pos + 2];
  return buf.readUInt32BE(pos);
}

function readCffIndex(buf, pos, limit = buf.length) {
  if (pos + 2 > limit) return { count: 0, offsets: [], dataStart: pos, nextPos: pos };
  const count = buf.readUInt16BE(pos);
  if (count === 0) return { count: 0, offsets: [], dataStart: pos + 2, nextPos: pos + 2 };
  const offSize = buf[pos + 2];
  if (offSize < 1 || offSize > 4) throw new Error(`Invalid CFF INDEX offSize: ${offSize}`);
  const offArrayStart = pos + 3;
  const dataStart = offArrayStart + (count + 1) * offSize;
  if (dataStart > limit) throw new Error('Truncated CFF INDEX offset array');
  const offsets = new Uint32Array(count + 1);
  for (let i = 0; i <= count; i++) offsets[i] = readCffOffset(buf, offArrayStart + i * offSize, offSize);
  return { count, offsets, dataStart, nextPos: dataStart + offsets[count] - 1 };
}

function getCffIndexSlice(buf, idx, i) {
  if (!idx || i < 0 || i >= idx.count) return null;
  const start = idx.dataStart + idx.offsets[i] - 1;
  const end = idx.dataStart + idx.offsets[i + 1] - 1;
  return (start < 0 || end < start || end > buf.length) ? null : buf.subarray(start, end);
}

function parseCffDict(slice) {
  const ops = new Map();
  if (!slice) return ops;
  let args = [];
  let p = 0;
  while (p < slice.length) {
    const b0 = slice[p++];
    if (b0 === 28 && p + 2 <= slice.length) { args.push(slice.readInt16BE(p)); p += 2; }
    else if (b0 === 29 && p + 4 <= slice.length) { args.push(slice.readInt32BE(p)); p += 4; }
    else if (b0 === 30) {
      while (p < slice.length) { const nib = slice[p++]; if ((nib & 0xf0) === 0xf0 || (nib & 0x0f) === 0x0f) break; }
      args.push(0);
    } else if (b0 >= 32 && b0 <= 246) args.push(b0 - 139);
    else if (b0 >= 247 && b0 <= 250 && p < slice.length) args.push((b0 - 247) * 256 + slice[p++] + 108);
    else if (b0 >= 251 && b0 <= 254 && p < slice.length) args.push(-(b0 - 251) * 256 - slice[p++] - 108);
    else if (b0 === 12 && p < slice.length) { ops.set(1200 + slice[p++], args); args = []; }
    else { ops.set(b0, args); args = []; }
  }
  return ops;
}

function cffSubrBias(count) {
  return count < 1240 ? 107 : (count < 33900 ? 1131 : 32768);
}

function parseFdSelect(buf, pos, numGlyphs) {
  const fdMap = new Uint16Array(numGlyphs);
  if (pos >= buf.length) return fdMap;
  const fmt = buf[pos];
  if (fmt === 0) {
    for (let g = 0; g < numGlyphs && pos + 1 + g < buf.length; g++) fdMap[g] = buf[pos + 1 + g];
  } else if (fmt === 3 && pos + 3 <= buf.length) {
    const nRanges = buf.readUInt16BE(pos + 1);
    const rPos = pos + 3;
    const sentinelPos = rPos + nRanges * 3;
    if (sentinelPos + 2 <= buf.length) {
      for (let r = 0; r < nRanges; r++) {
        const first = buf.readUInt16BE(rPos + r * 3);
        const fd = buf[rPos + r * 3 + 2];
        const nextFirst = r + 1 < nRanges ? buf.readUInt16BE(rPos + (r + 1) * 3) : buf.readUInt16BE(sentinelPos);
        for (let g = first; g < Math.min(numGlyphs, nextFirst); g++) fdMap[g] = fd;
      }
    }
  }
  return fdMap;
}

function loadLocalSubrIndex(buf, cffOff, dictOps) {
  const priv = dictOps.get(18);
  if (!priv || priv.length < 2) return null;
  const [privSize, privOffRel] = priv;
  const privAbs = cffOff + privOffRel;
  if (privSize <= 0 || privAbs + privSize > buf.length) return null;
  const subrsRel = parseCffDict(buf.subarray(privAbs, privAbs + privSize)).get(19);
  return (subrsRel && subrsRel.length >= 1) ? readCffIndex(buf, privAbs + subrsRel[0], buf.length) : null;
}

function extractCffGlyphBytes(fontBuffer, cffEntry) {
  const cffOff = cffEntry.offset;
  const cffEnd = cffEntry.offset + cffEntry.length;
  const nameIdx = readCffIndex(fontBuffer, cffOff + fontBuffer[cffOff + 2], cffEnd);
  const topDictIdx = readCffIndex(fontBuffer, nameIdx.nextPos, cffEnd);
  const stringIdx = readCffIndex(fontBuffer, topDictIdx.nextPos, cffEnd);
  const globalSubrIdx = readCffIndex(fontBuffer, stringIdx.nextPos, cffEnd);
  const globalBias = cffSubrBias(globalSubrIdx.count);

  const topDict = parseCffDict(getCffIndexSlice(fontBuffer, topDictIdx, 0));
  const csRel = topDict.get(17);
  if (!csRel || csRel.length < 1) throw new Error('CFF Top DICT is missing CharStrings offset');
  const charStringsIdx = readCffIndex(fontBuffer, cffOff + csRel[0], cffEnd);
  const numGlyphs = charStringsIdx.count;

  let fdMap = null;
  let localSubrsByFd = [loadLocalSubrIndex(fontBuffer, cffOff, topDict)];
  const fdArrayRel = topDict.get(1236);
  const fdSelectRel = topDict.get(1237);
  if (fdArrayRel && fdSelectRel) {
    const fdArrayIdx = readCffIndex(fontBuffer, cffOff + fdArrayRel[0], cffEnd);
    localSubrsByFd = [];
    for (let f = 0; f < fdArrayIdx.count; f++) {
      localSubrsByFd.push(loadLocalSubrIndex(fontBuffer, cffOff, parseCffDict(getCffIndexSlice(fontBuffer, fdArrayIdx, f))));
    }
    fdMap = parseFdSelect(fontBuffer, cffOff + fdSelectRel[0], numGlyphs);
  }
  const localBiases = localSubrsByFd.map((idx) => (idx ? cffSubrBias(idx.count) : 107));
  const rawBytes = new Uint32Array(numGlyphs);
  const expandedBytes = new Uint32Array(numGlyphs);

  function walkType2(slice, localIdx, localBias, state, depth) {
    if (!slice || depth > 10) return 0;
    let total = slice.length;
    let p = 0;
    while (p < slice.length) {
      const b0 = slice[p++];
      if (b0 === 28 && p + 2 <= slice.length) { state.stack.push(slice.readInt16BE(p)); p += 2; }
      else if (b0 === 255 && p + 4 <= slice.length) { state.stack.push(slice.readInt32BE(p) / 65536); p += 4; }
      else if (b0 >= 32 && b0 <= 246) state.stack.push(b0 - 139);
      else if (b0 >= 247 && b0 <= 250 && p < slice.length) state.stack.push((b0 - 247) * 256 + slice[p++] + 108);
      else if (b0 >= 251 && b0 <= 254 && p < slice.length) state.stack.push(-(b0 - 251) * 256 - slice[p++] - 108);
      else if (b0 === 10) {
        const subSlice = getCffIndexSlice(fontBuffer, localIdx, (state.stack.pop() | 0) + localBias);
        if (subSlice) total += Math.max(0, walkType2(subSlice, localIdx, localBias, state, depth + 1) - 1);
      } else if (b0 === 29) {
        const subSlice = getCffIndexSlice(fontBuffer, globalSubrIdx, (state.stack.pop() | 0) + globalBias);
        if (subSlice) total += Math.max(0, walkType2(subSlice, localIdx, localBias, state, depth + 1) - 1);
      } else if (b0 === 11 || b0 === 14) {
        if (b0 === 14) state.stack.length = 0;
        break;
      } else if (b0 === 1 || b0 === 3 || b0 === 18 || b0 === 23) {
        state.stems += state.stack.length >> 1;
        state.stack.length = 0;
      } else if (b0 === 19 || b0 === 20) {
        state.stems += state.stack.length >> 1;
        state.stack.length = 0;
        p += (state.stems + 7) >> 3;
      } else {
        if (b0 === 12 && p < slice.length) p++;
        state.stack.length = 0;
      }
    }
    return total;
  }

  for (let g = 0; g < numGlyphs; g++) {
    const csSlice = getCffIndexSlice(fontBuffer, charStringsIdx, g);
    if (!csSlice) continue;
    rawBytes[g] = csSlice.length;
    const fd = fdMap ? fdMap[g] : 0;
    expandedBytes[g] = walkType2(csSlice, localSubrsByFd[fd], localBiases[fd], { stack: [], stems: 0 }, 0);
  }
  return { outlineFormat: 'cff', numGlyphs, rawBytes, expandedBytes };
}

function extractGlyfGlyphBytes(fontBuffer, headEntry, maxpEntry, locaEntry, glyfEntry) {
  const indexToLocFormat = fontBuffer.readInt16BE(headEntry.offset + 50);
  const numGlyphs = fontBuffer.readUInt16BE(maxpEntry.offset + 4);
  const loca = fontBuffer.subarray(locaEntry.offset, locaEntry.offset + locaEntry.length);
  const glyf = fontBuffer.subarray(glyfEntry.offset, glyfEntry.offset + glyfEntry.length);

  const offsets = new Uint32Array(numGlyphs + 1);
  for (let g = 0; g <= numGlyphs; g++) {
    offsets[g] = indexToLocFormat === 0
      ? (g * 2 + 2 <= loca.length ? loca.readUInt16BE(g * 2) * 2 : glyf.length)
      : (g * 4 + 4 <= loca.length ? loca.readUInt32BE(g * 4) : glyf.length);
  }

  const rawBytes = new Uint32Array(numGlyphs);
  for (let g = 0; g < numGlyphs; g++) rawBytes[g] = offsets[g + 1] > offsets[g] ? offsets[g + 1] - offsets[g] : 0;

  const expandedBytes = new Uint32Array(numGlyphs);
  function resolveGlyfWeight(gid, depth) {
    if (gid < 0 || gid >= numGlyphs || depth > 6) return 0;
    if (expandedBytes[gid] > 0) return expandedBytes[gid];
    const start = offsets[gid];
    const len = rawBytes[gid];
    if (len < 10 || start + len > glyf.length || glyf.readInt16BE(start) >= 0) {
      expandedBytes[gid] = len;
      return len;
    }
    let total = len;
    let p = start + 10;
    while (p + 4 <= start + len) {
      const flags = glyf.readUInt16BE(p);
      const compGid = glyf.readUInt16BE(p + 2);
      p += 4 + ((flags & 0x0001) ? 4 : 2) + ((flags & 0x0008) ? 2 : (flags & 0x0040) ? 4 : (flags & 0x0080) ? 8 : 0);
      total += Math.round(0.72 * resolveGlyfWeight(compGid, depth + 1));
      if (!(flags & 0x0020)) break;
    }
    expandedBytes[gid] = total;
    return total;
  }
  for (let g = 0; g < numGlyphs; g++) expandedBytes[g] = resolveGlyfWeight(g, 0);
  return { outlineFormat: 'glyf', numGlyphs, rawBytes, expandedBytes };
}

function measureFixedChunkOverhead(fontBuffer, outlineFormat) {
  const chunks = [];
  for (const tag of SHARED_TAGS) {
    const e = findSfntTable(fontBuffer, tag);
    if (e && e.length > 0 && e.length <= 262144) chunks.push(fontBuffer.subarray(e.offset, e.offset + Math.min(e.length, 32768)));
  }
  if (chunks.length === 0) return outlineFormat === 'cff' ? 2800 : 1400;
  const comp = zlib.brotliCompressSync(Buffer.concat(chunks), { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } });
  return Math.max(1050, Math.min(9500, Math.round(comp.length * 0.65) + 420));
}

function extractGlyphWeights(fontBuffer) {
  const cmapMap = readFontCmap(fontBuffer);
  const glyfEntry = findSfntTable(fontBuffer, 'glyf');
  const locaEntry = findSfntTable(fontBuffer, 'loca');
  const headEntry = findSfntTable(fontBuffer, 'head');
  const maxpEntry = findSfntTable(fontBuffer, 'maxp');
  const cffEntry = findSfntTable(fontBuffer, 'CFF ');

  let parsed;
  if (glyfEntry && locaEntry && headEntry && maxpEntry) {
    parsed = extractGlyfGlyphBytes(fontBuffer, headEntry, maxpEntry, locaEntry, glyfEntry);
  } else if (cffEntry) {
    parsed = extractCffGlyphBytes(fontBuffer, cffEntry);
  } else {
    throw new Error('Font buffer has neither TrueType (glyf/loca) nor OpenType (CFF ) outline tables');
  }

  const codepointWeights = new Map();
  const rawCodepointBytes = new Map();
  const cjkSamples = [];
  for (const [cp, gid] of cmapMap.entries()) {
    if (cp <= 0) continue;
    const raw = gid < parsed.numGlyphs ? parsed.rawBytes[gid] : 0;
    const exp = Math.max(8, gid < parsed.numGlyphs ? parsed.expandedBytes[gid] : 0);
    rawCodepointBytes.set(cp, raw);
    codepointWeights.set(cp, exp);
    if (cp >= 0x4e00 && cp <= 0x9fff) cjkSamples.push(exp);
  }

  cjkSamples.sort((a, b) => a - b);
  const pct = (q) => (cjkSamples.length ? cjkSamples[Math.floor((cjkSamples.length - 1) * q)] : 0);
  const p05 = pct(0.05) || 1;
  const p50 = pct(0.50);
  const p95 = pct(0.95);
  const cjkSum = cjkSamples.reduce((a, b) => a + b, 0);

  const woff2Model = {
    fixedChunkOverheadBytes: measureFixedChunkOverhead(fontBuffer, parsed.outlineFormat),
    bytesPerWeightUnit: parsed.outlineFormat === 'cff' ? 0.77 : 0.58,
    perGlyphTableBytes: 5.5,
  };

  function estimateChunkWoff2Bytes(codepoints) {
    if (!codepoints || codepoints.length === 0) return 0;
    let sumOutline = 0;
    for (let i = 0; i < codepoints.length; i++) sumOutline += codepointWeights.get(codepoints[i]) || p50 || 180;
    return Math.round(
      woff2Model.fixedChunkOverheadBytes +
      woff2Model.bytesPerWeightUnit * sumOutline +
      woff2Model.perGlyphTableBytes * codepoints.length
    );
  }

  return {
    outlineFormat: parsed.outlineFormat,
    numGlyphs: parsed.numGlyphs,
    cmapMap,
    codepointWeights,
    rawCodepointBytes,
    woff2Model,
    estimateChunkWoff2Bytes,
    stats: {
      outlineFormat: parsed.outlineFormat,
      mappedCodepoints: codepointWeights.size,
      cjkSampleCount: cjkSamples.length,
      minCjkBytes: cjkSamples[0] || 0,
      p05CjkBytes: p05,
      medianCjkBytes: p50,
      meanCjkBytes: cjkSamples.length > 0 ? Math.round(cjkSum / cjkSamples.length) : 0,
      p95CjkBytes: p95,
      maxCjkBytes: cjkSamples[cjkSamples.length - 1] || 0,
      complexityRatioMaxToMin: cjkSamples.length > 0 ? Number((cjkSamples[cjkSamples.length - 1] / Math.max(1, cjkSamples[0])).toFixed(2)) : 1,
      complexityRatioP95ToP05: Number((p95 / Math.max(1, p05)).toFixed(2)),
    },
  };
}

if (require.main === module) {
  const argv = yargs(hideBin(process.argv))
    .option('input', { alias: 'i', type: 'string', demandOption: true, describe: 'Input TTF/OTF path' })
    .option('json', { type: 'boolean', default: false, describe: 'Emit JSON summary' })
    .strict().help().parseSync();
  const res = extractGlyphWeights(fs.readFileSync(path.resolve(process.cwd(), argv.input)));
  const demo = {};
  for (const ch of ['一', '人', '十', '的', '国', '数', '警', '囊', '鬱', '爨']) {
    const cp = ch.codePointAt(0);
    if (res.codepointWeights.has(cp)) demo[ch] = res.codepointWeights.get(cp);
  }
  console.log(argv.json ? JSON.stringify({ stats: res.stats, woff2Model: res.woff2Model, sampleGlyphs: demo }, null, 2) : `[OK] format=${res.outlineFormat} cjkMean=${res.stats.meanCjkBytes}B max/min=${res.stats.complexityRatioMaxToMin}x samples=${JSON.stringify(demo)}`);
}

module.exports = { extractGlyphWeights };
