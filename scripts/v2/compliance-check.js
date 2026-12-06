'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const { loadFreqTable, findSfntTable, parseCmapSlice } = require('./freq-subsets');
const { parseFontFaceBlocks } = require('./css-optimizer');

const OFL_REQUIRED_NAME_IDS = [0, 1, 2, 4, 5, 6, 13, 14];
const KEPT_NAME_IDS = new Set([0, 1, 2, 3, 4, 5, 6, 13, 14]);
const WOFF2_KNOWN_TAGS = [
  'cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm', 'glyf', 'loca', 'prep',
  'CFF ', 'VORG', 'EBDT', 'EBLC', 'gasp', 'hdmx', 'kern', 'LTSH', 'PCLT', 'VDMX', 'vhea', 'vmtx', 'BASE',
  'GDEF', 'GPOS', 'GSUB', 'EBSC', 'JSTF', 'MATH', 'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt',
  'avar', 'bdat', 'bloc', 'bsln', 'cvar', 'fdsc', 'feat', 'fmtx', 'fvar', 'gvar', 'hsty', 'just', 'lcar',
  'mort', 'morx', 'opbd', 'prop', 'trak', 'Zapf', 'Silf', 'Glat', 'Gloc', 'Feat', 'Sill',
];

function findHbSubsetBinary() {
  for (const bin of ['/opt/homebrew/bin/hb-subset', '/usr/local/bin/hb-subset', 'hb-subset']) {
    try {
      execFileSync(bin, ['--version'], { stdio: 'ignore' });
      return bin;
    } catch { /* try next */ }
  }
  return null;
}

function resolveFeaturePolicy(options = {}) {
  const freqTable = loadFreqTable(options.freqTablePath);
  const slug = String(options.fontSlug || '').toLowerCase().replace(/^wenfeng-/, '');
  const isVertical = Boolean(options.vertical) || freqTable.verticalFontSlugs.has(slug);
  return isVertical
    ? {
        mode: 'vertical',
        vertical: true,
        keptFeatures: ['kern', 'palt', 'vert', 'vrt2', 'vhal', 'vpal', 'vkrn', 'ccmp', 'locl', 'liga', 'calt', 'mark', 'mkmk'],
        dropTables: [],
      }
    : {
        mode: 'modern-horizontal',
        vertical: false,
        keptFeatures: ['kern', 'palt', 'ccmp', 'liga', 'calt', 'mark', 'mkmk'],
        dropTables: ['vhea', 'vmtx', 'VORG'],
      };
}

function parseNameSlice(nameBuf) {
  const records = [];
  if (!nameBuf || nameBuf.length < 6) return records;
  const count = nameBuf.readUInt16BE(2);
  const strOffset = nameBuf.readUInt16BE(4);
  for (let i = 0; i < count; i++) {
    const off = 6 + i * 12;
    if (off + 12 > nameBuf.length) break;
    const platformID = nameBuf.readUInt16BE(off);
    const encodingID = nameBuf.readUInt16BE(off + 2);
    const languageID = nameBuf.readUInt16BE(off + 4);
    const nameID = nameBuf.readUInt16BE(off + 6);
    const length = nameBuf.readUInt16BE(off + 8);
    const absStart = strOffset + nameBuf.readUInt16BE(off + 10);
    if (absStart + length > nameBuf.length || length === 0) continue;
    const rawBytes = Buffer.from(nameBuf.subarray(absStart, absStart + length));
    if (rawBytes.some((b) => b !== 0 && b !== 0x20)) {
      records.push({ platformID, encodingID, languageID, nameID, rawBytes });
    }
  }
  return records;
}

function buildCleanNameTableBuffer(records) {
  const winIds = new Set(records.filter((r) => r.platformID === 3 && KEPT_NAME_IDS.has(r.nameID)).map((r) => r.nameID));
  const selected = records
    .filter((r) => KEPT_NAME_IDS.has(r.nameID) && (r.platformID === 3 || !winIds.has(r.nameID)))
    .sort((a, b) => a.platformID - b.platformID || a.encodingID - b.encodingID || a.languageID - b.languageID || a.nameID - b.nameID);

  const header = Buffer.alloc(6 + selected.length * 12);
  header.writeUInt16BE(0, 0);
  header.writeUInt16BE(selected.length, 2);
  header.writeUInt16BE(header.length, 4);

  const poolChunks = [];
  const seenOffsets = new Map();
  let poolLen = 0;
  selected.forEach((rec, idx) => {
    const key = rec.rawBytes.toString('hex');
    let strOff = seenOffsets.get(key);
    if (strOff === undefined) {
      strOff = poolLen;
      seenOffsets.set(key, strOff);
      poolChunks.push(rec.rawBytes);
      poolLen += rec.rawBytes.length;
    }
    const base = 6 + idx * 12;
    header.writeUInt16BE(rec.platformID, base);
    header.writeUInt16BE(rec.encodingID, base + 2);
    header.writeUInt16BE(rec.languageID, base + 4);
    header.writeUInt16BE(rec.nameID, base + 6);
    header.writeUInt16BE(rec.rawBytes.length, base + 8);
    header.writeUInt16BE(strOff, base + 10);
  });
  return Buffer.concat([header, ...poolChunks]);
}

function parseLayoutFeatureTags(tableBuf) {
  const tags = new Set();
  if (!tableBuf || tableBuf.length < 10) return tags;
  const featListOff = tableBuf.readUInt16BE(6);
  if (featListOff === 0 || featListOff + 2 > tableBuf.length) return tags;
  const count = tableBuf.readUInt16BE(featListOff);
  for (let i = 0; i < count && featListOff + 2 + (i + 1) * 6 <= tableBuf.length; i++) {
    tags.add(tableBuf.toString('ascii', featListOff + 2 + i * 6, featListOff + 6 + i * 6));
  }
  return tags;
}

function inspectSfntFeatures(sfntBuf) {
  const tags = new Set();
  for (const tag of ['GSUB', 'GPOS']) {
    const entry = findSfntTable(sfntBuf, tag);
    if (entry) {
      for (const ft of parseLayoutFeatureTags(sfntBuf.subarray(entry.offset, entry.offset + entry.length))) tags.add(ft);
    }
  }
  return Array.from(tags).sort();
}

function prepareCompliantSourceFont({ inputPath, fontSlug, vertical = false, workDir }) {
  const rawBuffer = fs.readFileSync(inputPath);
  const nameEntry = findSfntTable(rawBuffer, 'name');
  const nameRecords = nameEntry ? parseNameSlice(rawBuffer.subarray(nameEntry.offset, nameEntry.offset + nameEntry.length)) : [];
  const presentIds = new Set(nameRecords.map((r) => r.nameID));
  const sourceRequiredNameIds = OFL_REQUIRED_NAME_IDS.filter((id) => presentIds.has(id));
  const cleanNameBuf = buildCleanNameTableBuffer(nameRecords);
  const sourceFeatures = inspectSfntFeatures(rawBuffer);
  const policy = resolveFeaturePolicy({ fontSlug, vertical });

  const hbSubset = findHbSubsetBinary();
  let preparedBuffer = rawBuffer;
  if (hbSubset) {
    const ext = path.extname(inputPath).toLowerCase() === '.otf' ? '.otf' : '.ttf';
    const tmpFont = path.join(workDir, `__v2_pre_${process.pid}_${Date.now()}${ext}`);
    const args = [
      inputPath, '--unicodes=*', '--name-IDs=0,1,2,3,4,5,6,13,14',
      `--layout-features=${policy.keptFeatures.join(',')}`, `--output-file=${tmpFont}`,
    ];
    if (policy.dropTables.length > 0) args.push(`--drop-tables+=${policy.dropTables.join(',')}`);
    if (ext === '.otf') args.push('--desubroutinize');
    try {
      execFileSync(hbSubset, args, { stdio: 'pipe' });
      preparedBuffer = fs.readFileSync(tmpFont);
    } finally {
      if (fs.existsSync(tmpFont)) fs.unlinkSync(tmpFont);
    }
  }

  return { preparedBuffer, sourceRequiredNameIds, sourceFeatures, preparedFeatures: inspectSfntFeatures(preparedBuffer), policy, cleanNameBuf };
}

function readUIntBase128(buf, pos) {
  let accum = 0;
  for (let i = 0; i < 5; i++) {
    const byte = buf[pos++];
    accum = ((accum << 7) | (byte & 0x7f)) >>> 0;
    if ((byte & 0x80) === 0) return [accum, pos];
  }
  throw new Error('Invalid WOFF2 UIntBase128 sequence');
}

function writeUIntBase128(value) {
  let v = value >>> 0;
  const bytes = [v & 0x7f];
  for (v >>>= 7; v > 0; v >>>= 7) bytes.push((v & 0x7f) | 0x80);
  return Buffer.from(bytes.reverse());
}

function parseWoff2Container(woffBuf) {
  if (woffBuf.length < 48 || woffBuf.toString('ascii', 0, 4) !== 'wOF2') {
    throw new Error('Invalid WOFF2 header signature');
  }
  const numTables = woffBuf.readUInt16BE(12);
  const compLen = woffBuf.readUInt32BE(20);
  let pos = 48;
  let streamOff = 0;
  const tables = [];

  for (let i = 0; i < numTables; i++) {
    const entryStart = pos;
    const flags = woffBuf[pos++];
    const tagIdx = flags & 0x3f;
    const customTagBuf = tagIdx === 63 ? woffBuf.subarray(pos, pos + 4) : null;
    const tag = tagIdx === 63 ? woffBuf.toString('ascii', pos, (pos += 4)) : WOFF2_KNOWN_TAGS[tagIdx];
    const xform = (flags >> 6) & 0x03;
    let origLen;
    let xformLen = null;
    [origLen, pos] = readUIntBase128(woffBuf, pos);
    const hasXformLen = tag === 'glyf' || tag === 'loca' ? xform === 0 : xform !== 0;
    if (hasXformLen) [xformLen, pos] = readUIntBase128(woffBuf, pos);
    const byteLen = hasXformLen ? xformLen : origLen;
    tables.push({ tag, flags, customTagBuf, origLen, byteLen, offset: streamOff, rawEntry: woffBuf.subarray(entryStart, pos) });
    streamOff += byteLen;
  }
  return { header: woffBuf.subarray(0, 48), tables, compSlice: woffBuf.subarray(pos, pos + compLen), tailSlice: woffBuf.subarray(pos + compLen) };
}

const brotliDecompressAsync = (buf) =>
  new Promise((res, rej) => zlib.brotliDecompress(buf, (err, out) => (err ? rej(err) : res(out))));

const brotliCompressFontAsync = (buf) =>
  new Promise((res, rej) =>
    zlib.brotliCompress(
      buf,
      { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 8, [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_FONT } },
      (err, out) => (err ? rej(err) : res(out))
    )
  );

async function processWoff2File(filePath, sourceRequiredNameIds, cleanNameBuf) {
  let woffBuf = await fs.promises.readFile(filePath);
  let parsed = parseWoff2Container(woffBuf);
  let rawStream = await brotliDecompressAsync(parsed.compSlice);

  const nameTbl = parsed.tables.find((t) => t.tag === 'name');
  const presentIds = nameTbl
    ? new Set(parseNameSlice(rawStream.subarray(nameTbl.offset, nameTbl.offset + nameTbl.byteLen)).map((r) => r.nameID))
    : new Set();
  const missingIds = sourceRequiredNameIds.filter((id) => !presentIds.has(id));

  if (missingIds.length > 0 && cleanNameBuf && cleanNameBuf.length > 0 && nameTbl) {
    const dirParts = [];
    const streamParts = [];
    let totalSfnt = 12 + 16 * parsed.tables.length;
    for (const tbl of parsed.tables) {
      if (tbl.tag === 'name') {
        dirParts.push(Buffer.from([tbl.flags & 0x3f]));
        if (tbl.customTagBuf) dirParts.push(tbl.customTagBuf);
        dirParts.push(writeUIntBase128(cleanNameBuf.length));
        streamParts.push(cleanNameBuf);
        totalSfnt += (cleanNameBuf.length + 3) & ~3;
      } else {
        dirParts.push(tbl.rawEntry);
        streamParts.push(rawStream.subarray(tbl.offset, tbl.offset + tbl.byteLen));
        totalSfnt += (tbl.origLen + 3) & ~3;
      }
    }
    const newComp = await brotliCompressFontAsync(Buffer.concat(streamParts));
    const dirBuf = Buffer.concat(dirParts);
    const hdr = Buffer.from(parsed.header);
    hdr.writeUInt32BE(48 + dirBuf.length + newComp.length + parsed.tailSlice.length, 8);
    hdr.writeUInt32BE(totalSfnt, 16);
    hdr.writeUInt32BE(newComp.length, 20);
    woffBuf = Buffer.concat([hdr, dirBuf, newComp, parsed.tailSlice]);
    await fs.promises.writeFile(filePath, woffBuf);
    parsed = parseWoff2Container(woffBuf);
    rawStream = await brotliDecompressAsync(parsed.compSlice);
  }

  const finalNameTbl = parsed.tables.find((t) => t.tag === 'name');
  const finalIds = finalNameTbl
    ? new Set(parseNameSlice(rawStream.subarray(finalNameTbl.offset, finalNameTbl.offset + finalNameTbl.byteLen)).map((r) => r.nameID))
    : new Set();
  const stillMissing = sourceRequiredNameIds.filter((id) => !finalIds.has(id));
  if (stillMissing.length > 0) {
    throw new Error(`OFL compliance failure in ${path.basename(filePath)}: missing Name IDs [${stillMissing.join(',')}]`);
  }

  const cmapTbl = parsed.tables.find((t) => t.tag === 'cmap');
  const chunkCmap = cmapTbl ? parseCmapSlice(rawStream.subarray(cmapTbl.offset, cmapTbl.offset + cmapTbl.byteLen)) : new Map();
  const featureTags = new Set();
  for (const ltag of ['GSUB', 'GPOS']) {
    const ltbl = parsed.tables.find((t) => t.tag === ltag);
    if (ltbl) {
      for (const ft of parseLayoutFeatureTags(rawStream.subarray(ltbl.offset, ltbl.offset + ltbl.byteLen))) featureTags.add(ft);
    }
  }
  return { patched: missingIds.length > 0, byteSize: woffBuf.length, codepoints: Array.from(chunkCmap.keys()), features: Array.from(featureTags) };
}

async function restoreAndVerifyCompliance({ outDir, sourceCodepoints, sourceRequiredNameIds, sourceFeatures, policy, cleanNameBuf }) {
  const woffFiles = fs.readdirSync(outDir).filter((f) => f.endsWith('.woff2')).sort();
  if (woffFiles.length === 0) throw new Error(`No .woff2 files found in ${outDir}`);

  const results = new Array(woffFiles.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(8, woffFiles.length) }, async () => {
      while (cursor < woffFiles.length) {
        const idx = cursor++;
        results[idx] = await processWoff2File(path.join(outDir, woffFiles[idx]), sourceRequiredNameIds, cleanNameBuf);
      }
    })
  );

  const woffCovered = new Set();
  const retainedFeatures = new Set();
  let patchedChunks = 0;
  let totalWoff2Bytes = 0;
  for (const res of results) {
    if (res.patched) patchedChunks++;
    totalWoff2Bytes += res.byteSize;
    for (const cp of res.codepoints) woffCovered.add(cp);
    for (const ft of res.features) retainedFeatures.add(ft);
  }

  const cssCovered = new Set();
  for (const b of parseFontFaceBlocks(fs.readFileSync(path.join(outDir, 'result.css'), 'utf8'))) {
    for (const cp of b.codepoints) cssCovered.add(cp);
  }

  let missingWoff2 = 0;
  let missingCss = 0;
  for (const cp of sourceCodepoints) {
    if (!woffCovered.has(cp)) missingWoff2++;
    if (!cssCovered.has(cp)) missingCss++;
  }
  if (missingWoff2 > 0 || missingCss > 0) {
    throw new Error(`Character coverage loss: missingInWoff2=${missingWoff2}, missingInCss=${missingCss}`);
  }

  for (const vTag of ['vert', 'vrt2']) {
    if (policy.vertical && sourceFeatures.includes(vTag) && !retainedFeatures.has(vTag)) {
      throw new Error(`Vertical mode failed to preserve source OpenType feature '${vTag}'`);
    }
    if (!policy.vertical && retainedFeatures.has(vTag)) {
      throw new Error(`Horizontal mode unexpectedly retained vertical feature '${vTag}'`);
    }
  }

  return {
    verifiedChunks: woffFiles.length,
    patchedChunks,
    totalWoff2Bytes,
    sourceCharCount: sourceCodepoints.size,
    woff2CoveredCharCount: woffCovered.size,
    cssCoveredCharCount: cssCovered.size,
    lostCharCount: 0,
    preservedNameIds: sourceRequiredNameIds,
    layoutMode: policy.mode,
    sourceFeatures,
    retainedFeatures: Array.from(retainedFeatures).sort(),
  };
}

module.exports = { OFL_REQUIRED_NAME_IDS, resolveFeaturePolicy, prepareCompliantSourceFont, restoreAndVerifyCompliance };
