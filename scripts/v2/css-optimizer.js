'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

function parseUnicodeRange(rangeStr) {
  const cps = [];
  if (!rangeStr) return cps;
  for (const rawPart of String(rangeStr).split(',')) {
    const token = rawPart.trim();
    if (!token) continue;
    const wildcard = /^U\+([0-9A-Fa-f?]+)$/i.exec(token);
    if (wildcard && token.includes('?')) {
      const hexLo = wildcard[1].replace(/\?/g, '0');
      const hexHi = wildcard[1].replace(/\?/g, 'F');
      const start = parseInt(hexLo, 16);
      const end = parseInt(hexHi, 16);
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
        for (let cp = start; cp <= end; cp++) cps.push(cp);
      }
      continue;
    }
    const match = /^U\+([0-9A-Fa-f]+)(?:-([0-9A-Fa-f]+))?$/i.exec(token);
    if (!match) continue;
    const start = parseInt(match[1], 16);
    const end = match[2] ? parseInt(match[2], 16) : start;
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
    for (let cp = start; cp <= end; cp++) cps.push(cp);
  }
  return Array.from(new Set(cps)).sort((a, b) => a - b);
}

function isSafeCjkBridgeable(cp) {
  return (
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x20000 && cp <= 0x323af)
  );
}

function getV4SafeBridgeMaxGap(cp, isCompactCmap) {
  if (cp >= 0x20000 && cp <= 0x323af) return 65536;
  if (cp >= 0x3400 && cp <= 0x4dbf) return isCompactCmap ? 32 : 2048;
  if (cp >= 0x4e00 && cp <= 0x9fff) return isCompactCmap ? 8 : 2048;
  if (cp >= 0xf900 && cp <= 0xfaff) return 1024;
  if (cp >= 0xa000 && cp <= 0xd7af) return 4096;
  if ((cp >= 0x2e80 && cp <= 0x2fdf) || (cp >= 0x3040 && cp <= 0x33ff)) return 1024;
  if ((cp >= 0xfe10 && cp <= 0xfe6f) || (cp >= 0xff01 && cp <= 0xffef)) return 128;
  return 0;
}

function formatSingleRangeToken(start, end, hex, useWildcards) {
  if (start === end) return `U+${hex(start)}`;
  if (useWildcards) {
    if ((start & 0xfff) === 0 && end === start + 0xfff) return `U+${(start >>> 12).toString(16)}???`;
    if ((start & 0xff) === 0 && end === start + 0xff) return `U+${(start >>> 8).toString(16)}??`;
    if ((start & 0xf) === 0 && end === start + 0xf) return `U+${(start >>> 4).toString(16)}?`;
  }
  return `U+${hex(start)}-${hex(end)}`;
}

function formatUnicodeRange(codepoints, options = {}) {
  const sorted = Array.from(new Set(codepoints)).sort((a, b) => a - b);
  if (sorted.length === 0) return '';
  const { smartBridge = false, rangeBridgeMode = null, sourceCodepoints = null, unsafeUnmappedSet = null } = options;
  const isV4Bridge = rangeBridgeMode === 'v4_cmap_holes';
  const useLowerHex = smartBridge || isV4Bridge;
  const hex = (n) => (useLowerHex ? n.toString(16) : n.toString(16).toUpperCase());
  const isCompactCmap = Boolean(sourceCodepoints && sourceCodepoints.size < 18000);

  const parts = [];
  let start = sorted[0];
  let end = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const cp = sorted[i];
    if (cp === end + 1) {
      end = cp;
      continue;
    }
    let canBridge = false;
    if (isV4Bridge && sourceCodepoints) {
      const capA = getV4SafeBridgeMaxGap(end, isCompactCmap);
      const capB = getV4SafeBridgeMaxGap(cp, isCompactCmap);
      const maxGap = Math.min(capA, capB);
      if (maxGap > 0 && cp - end <= maxGap) {
        canBridge = true;
        for (let g = end + 1; g < cp; g++) {
          if (sourceCodepoints.has(g) || getV4SafeBridgeMaxGap(g, isCompactCmap) === 0 || (unsafeUnmappedSet && unsafeUnmappedSet.has(g))) {
            canBridge = false;
            break;
          }
        }
      }
    } else if (smartBridge && sourceCodepoints && (cp - end <= 512) && isSafeCjkBridgeable(end) && isSafeCjkBridgeable(cp)) {
      canBridge = true;
      for (let g = end + 1; g < cp; g++) {
        if (sourceCodepoints.has(g) || !isSafeCjkBridgeable(g)) {
          canBridge = false;
          break;
        }
      }
    }
    if (canBridge) {
      end = cp;
    } else {
      parts.push(formatSingleRangeToken(start, end, hex, isV4Bridge));
      start = cp;
      end = cp;
    }
  }
  parts.push(formatSingleRangeToken(start, end, hex, isV4Bridge));
  return parts.join(',');
}

function parseFontFaceBlocks(cssText) {
  const blocks = [];
  const regex = /@font-face\s*\{([^}]+)\}/gi;
  let match;
  while ((match = regex.exec(cssText)) !== null) {
    const body = match[1];
    const urlMatch = /url\(\s*["']?(?:\.\/)?([^"')]+?\.woff2)["']?\s*\)/i.exec(body);
    const rangeMatch = /unicode-range\s*:\s*([^;]+)/i.exec(body);
    if (!urlMatch || !rangeMatch) continue;
    const fileName = path.basename(urlMatch[1]);
    const codepoints = parseUnicodeRange(rangeMatch[1]);
    if (codepoints.length === 0) continue;
    const stemNum = Number.parseInt(path.basename(fileName, '.woff2'), 10);
    blocks.push({
      originalFile: fileName,
      numericIndex: Number.isFinite(stemNum) ? stemNum : Infinity,
      codepoints,
      minCp: codepoints[0],
      maxCp: codepoints[codepoints.length - 1],
    });
  }
  return blocks;
}

function computeBlockPriority(block, freqRankMap) {
  let asciiCount = 0;
  let bestFreqRank = Infinity;
  for (const cp of block.codepoints) {
    if (cp >= 0x20 && cp <= 0x7e) asciiCount++;
    if (freqRankMap && freqRankMap.has(cp)) {
      const r = freqRankMap.get(cp);
      if (r < bestFreqRank) bestFreqRank = r;
    }
  }
  if (asciiCount >= 10 || (block.codepoints.includes(0x41) && block.codepoints.includes(0x30))) {
    return { group: 0, rank: -asciiCount, minCp: block.minCp };
  }
  if (bestFreqRank !== Infinity) return { group: 1, rank: bestFreqRank, minCp: block.minCp };
  return { group: 2, rank: block.minCp, minCp: block.minCp };
}

function optimizeCssAndAssets(options) {
  const {
    outDir,
    familyName,
    fontWeight = '400',
    fontStyle = 'normal',
    fallbackCssRule = '',
    freqRankMap = null,
    preserveInputOrder = false,
    enableSmartRangeBridge = false,
    rangeBridgeMode = null,
    sourceCodepoints = null,
    unsafeUnmappedSet = null,
    bucketMeta = null,
  } = options;

  const cssPath = path.join(outDir, 'result.css');
  if (!fs.existsSync(cssPath)) throw new Error(`Missing result.css in output directory: ${outDir}`);

  const rawCss = fs.readFileSync(cssPath, 'utf8');
  const rawCssBytes = Buffer.byteLength(rawCss, 'utf8');
  const blocks = parseFontFaceBlocks(rawCss);
  if (blocks.length === 0) throw new Error(`No valid @font-face woff2 declarations found in ${cssPath}`);

  for (const block of blocks) block.priority = computeBlockPriority(block, freqRankMap);

  if (preserveInputOrder) {
    blocks.sort((a, b) => a.numericIndex - b.numericIndex || a.minCp - b.minCp);
  } else {
    blocks.sort((a, b) => {
      if (a.priority.group !== b.priority.group) return a.priority.group - b.priority.group;
      if (a.priority.rank !== b.priority.rank) return a.priority.rank - b.priority.rank;
      return a.minCp - b.minCp;
    });
  }

  const tempPaths = [];
  for (let i = 0; i < blocks.length; i++) {
    const srcPath = path.join(outDir, blocks[i].originalFile);
    if (!fs.existsSync(srcPath)) throw new Error(`Referenced chunk file missing on disk: ${srcPath}`);
    const tmpPath = path.join(outDir, `__v2_stage_${i}.woff2`);
    fs.renameSync(srcPath, tmpPath);
    tempPaths.push(tmpPath);
  }

  let totalWoff2Bytes = 0;
  const chunkRecords = [];
  const cleanFamily = String(familyName).replace(/["\\]/g, '').trim();
  const cleanStyle = String(fontStyle).trim();
  const cleanWeight = String(fontWeight).trim();
  const cssParts = [];
  if (fallbackCssRule) cssParts.push(fallbackCssRule.trim());

  for (let i = 0; i < blocks.length; i++) {
    const shortFile = `${i.toString(36)}.woff2`;
    const finalPath = path.join(outDir, shortFile);
    fs.renameSync(tempPaths[i], finalPath);

    const byteSize = fs.statSync(finalPath).size;
    totalWoff2Bytes += byteSize;
    const mergedRange = formatUnicodeRange(blocks[i].codepoints, {
      smartBridge: enableSmartRangeBridge,
      rangeBridgeMode,
      sourceCodepoints,
      unsafeUnmappedSet,
    });

    const stylePart = cleanStyle && cleanStyle !== 'normal' ? `font-style:${cleanStyle};` : '';
    const weightPart = cleanWeight && cleanWeight !== '400' && cleanWeight !== 'normal' ? `font-weight:${cleanWeight};` : '';
    cssParts.push(
      `@font-face{font-family:"${cleanFamily}";${stylePart}${weightPart}` +
      `font-display:swap;src:url(${shortFile})format(woff2);unicode-range:${mergedRange}}`
    );

    const metaItem = preserveInputOrder && Array.isArray(bucketMeta) ? bucketMeta[blocks[i].numericIndex] : null;
    chunkRecords.push({
      index: i,
      file: shortFile,
      bytes: byteSize,
      charCount: blocks[i].codepoints.length,
      priorityGroup: blocks[i].priority.group,
      ...(metaItem && metaItem.tier ? { tier: metaItem.tier } : {}),
      unicodeRange: formatUnicodeRange(blocks[i].codepoints, { smartBridge: false }),
    });
  }

  const optimizedCss = cssParts.join('');
  const cssBuf = Buffer.from(optimizedCss, 'utf8');
  const gzBuf = zlib.gzipSync(cssBuf, { level: 9 });
  const brBuf = zlib.brotliCompressSync(cssBuf, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
      [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
    },
  });

  fs.writeFileSync(cssPath, cssBuf);
  fs.writeFileSync(`${cssPath}.gz`, gzBuf);
  fs.writeFileSync(`${cssPath}.br`, brBuf);

  return {
    chunkCount: chunkRecords.length,
    totalWoff2Bytes,
    rawCssBytes,
    cssBytes: cssBuf.length,
    gzipBytes: gzBuf.length,
    brotliBytes: brBuf.length,
    topWarmupFiles: chunkRecords.slice(0, 20).map((c) => c.file),
    chunks: chunkRecords,
  };
}

module.exports = {
  parseUnicodeRange,
  formatUnicodeRange,
  parseFontFaceBlocks,
  optimizeCssAndAssets,
};
