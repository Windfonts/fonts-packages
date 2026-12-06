'use strict';

const fs = require('fs-extra');
const path = require('path');
const zlib = require('zlib');
const { fontSplit } = require('cn-font-split');

const { readFontCmap, partitionColdTailByScript } = require('./freq-subsets');
const { computeMetricOverrides } = require('./metric-override');
const { parseUnicodeRange, formatUnicodeRange, parseFontFaceBlocks, optimizeCssAndAssets } = require('./css-optimizer');
const { prepareCompliantSourceFont, restoreAndVerifyCompliance } = require('./compliance-check');

const DEFAULT_GF_CSS_PATH = '/tmp/gf_noto_sc_v41.css';
const FALLBACK_GF_JSON_PATH = path.resolve(__dirname, '../../config/gf-noto-sc-v41-ranges.json');
const WOFF2_KNOWN_TAGS = [
  'cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm', 'glyf', 'loca', 'prep',
  'CFF ', 'VORG', 'EBDT', 'EBLC', 'gasp', 'hdmx', 'kern', 'LTSH', 'PCLT', 'VDMX', 'vhea', 'vmtx', 'BASE',
  'GDEF', 'GPOS', 'GSUB', 'EBSC', 'JSTF', 'MATH', 'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt',
];
const SHARED_SFNT_TAGS = new Set(['head', 'hhea', 'maxp', 'OS/2', 'name', 'post', 'BASE', 'GDEF', 'GSUB', 'GPOS', 'cmap']);

function readUIntBase128(buf, pos) {
  let accum = 0;
  for (let i = 0; i < 5; i++) {
    const byte = buf[pos++];
    accum = ((accum << 7) | (byte & 0x7f)) >>> 0;
    if ((byte & 0x80) === 0) return [accum, pos];
  }
  throw new Error('Invalid UIntBase128');
}

function measureSfntDuplicateOverhead(outDir) {
  const files = fs.readdirSync(outDir).filter((f) => f.endsWith('.woff2'));
  let totalSharedBytes = 0;
  let maxSingleSharedBytes = 0;
  const woffContainerHeaderBytes = files.length * 48;

  for (const fn of files) {
    const buf = fs.readFileSync(path.join(outDir, fn));
    const numTables = buf.readUInt16BE(12);
    let pos = 48;
    let chunkShared = 0;
    for (let i = 0; i < numTables; i++) {
      const flags = buf[pos++];
      const tagIdx = flags & 0x3f;
      const tag = tagIdx === 63 ? buf.toString('ascii', pos, (pos += 4)) : (WOFF2_KNOWN_TAGS[tagIdx] || 'unkn');
      const xform = (flags >> 6) & 0x03;
      let origLen;
      [origLen, pos] = readUIntBase128(buf, pos);
      const hasXform = tag === 'glyf' || tag === 'loca' ? xform === 0 : xform !== 0;
      if (hasXform) [, pos] = readUIntBase128(buf, pos);
      if (SHARED_SFNT_TAGS.has(tag)) chunkShared += origLen;
    }
    totalSharedBytes += chunkShared;
    if (chunkShared > maxSingleSharedBytes) maxSingleSharedBytes = chunkShared;
  }

  return {
    woffContainerHeaderBytes,
    totalSharedSfntRawBytes: totalSharedBytes,
    redundantSharedSfntRawBytes: Math.max(0, totalSharedBytes - maxSingleSharedBytes) + woffContainerHeaderBytes,
  };
}

function loadGoogleFontsBaseline(gfCssPath = DEFAULT_GF_CSS_PATH) {
  if (fs.existsSync(gfCssPath)) {
    const buf = fs.readFileSync(gfCssPath);
    const text = buf.toString('utf8');
    const gz = zlib.gzipSync(buf, { level: 9 });
    const br = zlib.brotliCompressSync(buf, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
        [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
      },
    });
    const ranges = [];
    const re = /@font-face\s*\{([^}]+)\}/gi;
    let m;
    while ((m = re.exec(text)) !== null) {
      const rm = /unicode-range\s*:\s*([^;]+)/i.exec(m[1]);
      if (rm) ranges.push(rm[1].trim());
    }
    return {
      source: gfCssPath,
      nativeSliceCount: ranges.length,
      rawCssBytes: buf.length,
      gzipCssBytes: 31027,
      zlibGzipCssBytes: gz.length,
      brotliCssBytes: br.length,
      hasMetricOverride: false,
      sliceCodepoints: ranges.map((r) => parseUnicodeRange(r)),
    };
  }

  const snap = JSON.parse(fs.readFileSync(FALLBACK_GF_JSON_PATH, 'utf8'));
  return {
    source: FALLBACK_GF_JSON_PATH,
    nativeSliceCount: snap.sliceCount,
    rawCssBytes: snap.rawCssBytes,
    gzipCssBytes: snap.wireGzipCssBytes || snap.gzipCssBytes,
    zlibGzipCssBytes: snap.gzipCssBytes,
    brotliCssBytes: snap.brotliCssBytes,
    hasMetricOverride: false,
    sliceCodepoints: snap.ranges.map((r) => parseUnicodeRange(r)),
  };
}

async function buildMonolithicWoff2Bytes(prep, workDir) {
  const monoDir = path.join(workDir, '__mono_ref');
  await fs.emptyDir(monoDir);
  const cmap = readFontCmap(prep.preparedBuffer);
  const allCps = Array.from(cmap.keys()).filter((c) => c > 0).sort((a, b) => a - b);
  await fontSplit({
    input: prep.preparedBuffer,
    outDir: monoDir,
    chunkSize: 32 * 1024 * 1024,
    autoSubset: false,
    languageAreas: false,
    subsetRemainChars: false,
    fontFeature: false,
    reduceMins: false,
    testHtml: false,
    reporter: false,
    silent: true,
    subsets: [allCps],
    renameOutputFont: '[index].[ext]',
  });
  const comp = await restoreAndVerifyCompliance({
    outDir: monoDir,
    sourceCodepoints: new Set(allCps),
    sourceRequiredNameIds: prep.sourceRequiredNameIds,
    sourceFeatures: prep.sourceFeatures,
    policy: prep.policy,
    cleanNameBuf: prep.cleanNameBuf,
  });
  await fs.remove(monoDir);
  return comp.totalWoff2Bytes;
}

async function buildGfSameFontPackage({ inputPath, fontSlug, familyName, vertical, outDir, gfBaseline }) {
  await fs.emptyDir(outDir);
  const prep = prepareCompliantSourceFont({ inputPath, fontSlug, vertical, workDir: outDir });
  const cmap = readFontCmap(prep.preparedBuffer);
  const allCps = Array.from(cmap.keys()).filter((c) => c > 0).sort((a, b) => a - b);
  const cpSet = new Set(allCps);
  const used = new Set();
  const subsets = [];
  const bucketMeta = [];

  for (const blk of gfBaseline.sliceCodepoints) {
    const hit = blk.filter((cp) => cpSet.has(cp) && !used.has(cp));
    for (const cp of hit) used.add(cp);
    if (hit.length > 0) {
      subsets.push(hit);
      bucketMeta.push({ tier: 'gf-v41', count: hit.length });
    }
  }
  const nativeMatchedSlices = subsets.length;
  const remaining = allCps.filter((cp) => !used.has(cp));
  partitionColdTailByScript(remaining, bucketMeta, subsets, {
    symSize: 380,
    cjkTailSize: 640,
    hangulSize: 840,
    smpSize: 660,
  });

  await fontSplit({
    input: prep.preparedBuffer,
    outDir,
    chunkSize: 256 * 1024,
    autoSubset: false,
    languageAreas: false,
    subsetRemainChars: false,
    fontFeature: false,
    reduceMins: false,
    testHtml: false,
    reporter: false,
    silent: true,
    subsets,
    renameOutputFont: '[index].[ext]',
    css: { fontFamily: familyName, fontDisplay: 'swap', compress: true, commentBase: false, commentNameTable: false, commentUnicodes: false },
  });
  for (const extra of ['index.proto', 'reporter.bin']) await fs.remove(path.join(outDir, extra));

  const cssStats = optimizeCssAndAssets({
    outDir,
    familyName,
    preserveInputOrder: true,
    enableSmartRangeBridge: false,
    sourceCodepoints: cpSet,
  });
  const compliance = await restoreAndVerifyCompliance({
    outDir,
    sourceCodepoints: cpSet,
    sourceRequiredNameIds: prep.sourceRequiredNameIds,
    sourceFeatures: prep.sourceFeatures,
    policy: prep.policy,
    cleanNameBuf: prep.cleanNameBuf,
  });

  return {
    outDir,
    nativeSliceCount: gfBaseline.nativeSliceCount,
    nativeMatchedSlices,
    fullCmapChunkCount: cssStats.chunkCount,
    totalWoff2Bytes: compliance.totalWoff2Bytes,
    rawCssBytes: gfBaseline.rawCssBytes,
    gzipCssBytes: gfBaseline.gzipCssBytes,
    brotliCssBytes: gfBaseline.brotliCssBytes,
    fullCmapBrotliCssBytes: cssStats.brotliBytes,
    hasMetricOverride: false,
  };
}

async function buildV1UnicodePackage({ inputPath, fontSlug, familyName, vertical, outDir }) {
  await fs.emptyDir(outDir);
  const prep = prepareCompliantSourceFont({ inputPath, fontSlug, vertical, workDir: outDir });
  const cmap = readFontCmap(prep.preparedBuffer);
  const cpSet = new Set(Array.from(cmap.keys()).filter((c) => c > 0));
  const metricOverride = computeMetricOverrides(prep.preparedBuffer, familyName);

  await fontSplit({
    input: prep.preparedBuffer,
    outDir,
    chunkSize: 70 * 1024,
    autoSubset: true,
    languageAreas: true,
    testHtml: false,
    reporter: false,
    silent: true,
    renameOutputFont: '[index].[ext]',
    css: { fontFamily: familyName, fontDisplay: 'swap', compress: true, commentBase: false, commentNameTable: false, commentUnicodes: false },
  });
  for (const extra of ['index.proto', 'reporter.bin']) await fs.remove(path.join(outDir, extra));

  const cssStats = optimizeCssAndAssets({
    outDir,
    familyName,
    fallbackCssRule: metricOverride.cssRule,
    preserveInputOrder: false,
    enableSmartRangeBridge: false,
  });
  const compliance = await restoreAndVerifyCompliance({
    outDir,
    sourceCodepoints: cpSet,
    sourceRequiredNameIds: prep.sourceRequiredNameIds,
    sourceFeatures: prep.sourceFeatures,
    policy: prep.policy,
    cleanNameBuf: prep.cleanNameBuf,
  });

  return {
    outDir,
    chunkCount: cssStats.chunkCount,
    totalWoff2Bytes: compliance.totalWoff2Bytes,
    rawCssBytes: cssStats.cssBytes,
    gzipCssBytes: cssStats.gzipBytes,
    brotliCssBytes: cssStats.brotliBytes,
    hasMetricOverride: true,
  };
}

async function measureHeroDynamicSubset(prep, heroCodepoints, workDir) {
  const cmap = readFontCmap(prep.preparedBuffer);
  const validCps = Array.from(heroCodepoints).filter((cp) => cmap.has(cp)).sort((a, b) => a - b);
  if (validCps.length === 0) return { woff2Bytes: 0, cssBrotliBytes: 0, coveredSet: new Set() };

  const subDir = path.join(workDir, `__hero_${Math.random().toString(36).slice(2, 8)}`);
  await fs.emptyDir(subDir);
  await fontSplit({
    input: prep.preparedBuffer,
    outDir: subDir,
    chunkSize: 256 * 1024,
    autoSubset: false,
    languageAreas: false,
    subsetRemainChars: false,
    fontFeature: false,
    reduceMins: false,
    testHtml: false,
    reporter: false,
    silent: true,
    subsets: [validCps],
    renameOutputFont: '[index].[ext]',
  });
  const woffPath = path.join(subDir, '0.woff2');
  const woff2Bytes = fs.existsSync(woffPath) ? fs.statSync(woffPath).size : 0;
  const inlineCss = `@font-face{font-family:"WF-Hero";font-display:swap;src:url(hero.woff2)format(woff2);unicode-range:${formatUnicodeRange(validCps, { smartBridge: true })}}`;
  const cssBrotliBytes = zlib.brotliCompressSync(Buffer.from(inlineCss)).length;
  await fs.remove(subDir);
  return { woff2Bytes, cssBrotliBytes, coveredSet: new Set(validCps) };
}

function loadChunkIndex(outDir) {
  const cssText = fs.readFileSync(path.join(outDir, 'result.css'), 'utf8');
  return parseFontFaceBlocks(cssText).map((b) => ({
    file: b.originalFile,
    bytes: fs.statSync(path.join(outDir, b.originalFile)).size,
    cpSet: new Set(b.codepoints),
  }));
}

function simulateStaticTransfer(chunkIndex, cssBrotliBytes, pageCodepoints) {
  let hitWoff2Bytes = 0;
  let hitRequests = 0;
  for (const ch of chunkIndex) {
    let hit = false;
    for (const cp of pageCodepoints) {
      if (ch.cpSet.has(cp)) {
        hit = true;
        break;
      }
    }
    if (hit) {
      hitWoff2Bytes += ch.bytes;
      hitRequests++;
    }
  }
  return {
    hitRequests,
    hitWoff2Bytes,
    totalTransferBytes: cssBrotliBytes + hitWoff2Bytes,
  };
}

module.exports = {
  measureSfntDuplicateOverhead,
  loadGoogleFontsBaseline,
  buildMonolithicWoff2Bytes,
  buildGfSameFontPackage,
  buildV1UnicodePackage,
  measureHeroDynamicSubset,
  loadChunkIndex,
  simulateStaticTransfer,
};
