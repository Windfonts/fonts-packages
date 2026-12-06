#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const yargs = require('yargs/yargs');
const { hideBin } = require('yargs/helpers');
const { buildV2FontPackage, resolveInputFontPath } = require('../build-v2-freq.js');
const { prepareCompliantSourceFont } = require('./compliance-check.js');
const {
  measureSfntDuplicateOverhead,
  loadGoogleFontsBaseline,
  buildMonolithicWoff2Bytes,
  buildGfSameFontPackage,
  buildV1UnicodePackage,
  measureHeroDynamicSubset,
  loadChunkIndex,
  simulateStaticTransfer,
} = require('./bench-sim-helpers.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../..');
const DEFAULT_CORPUS_PATH = path.join(ROOT_DIR, 'config/gold-benchmark-corpus.json');

const BENCH_FONTS = {
  syhtcn: { slug: 'syhtcn', name: '思源黑体 CN', input: './fonts/syhtcn/SourceHanSansCN-Regular.otf', family: 'wenfeng-syhtcn' },
  syhtcjk: { slug: 'syhtcjk', name: '思源黑体 CJK', input: './fonts/Syhtcjk/Regular.ttf', family: 'wenfeng-syhtcjk' },
};

const ALGO_LABELS = {
  v2_freq_flat: 'v2_freq_flat (Phase 1 一维词频 35KB)',
  v2_taper: 'v2_taper (自适应梯度分片 + 智能区间桥接)',
  v3_cooccur: 'v3_cooccur (Round 1 宽带 PMI 共现聚簇)',
  v3_pareto: 'v3_pareto (倒U多档共现 + 紧凑BMP/ExtA冷尾)',
  v4_opt: 'v4_opt (字形字节权重 + SA互换精炼 + 孔洞桥接)',
};

const toKiB = (bytes) => Number((bytes / 1024).toFixed(2));

function computeMedian(values) {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function summarizePageResults(pageMetrics, pages) {
  let wTotalBytes = 0;
  let wWoff2Bytes = 0;
  let wReqs = 0;
  let wSum = 0;
  for (let i = 0; i < pages.length; i++) {
    const w = Number(pages[i].weight || 1 / pages.length);
    wSum += w;
    wTotalBytes += pageMetrics[i].totalTransferBytes * w;
    wWoff2Bytes += pageMetrics[i].hitWoff2Bytes * w;
    wReqs += pageMetrics[i].hitRequests * w;
  }
  const allTotals = pageMetrics.map((m) => m.totalTransferBytes);
  const allWoff2 = pageMetrics.map((m) => m.hitWoff2Bytes);
  const allReqs = pageMetrics.map((m) => m.hitRequests);
  const mean = (arr) => arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length);

  return {
    weightedMeanTotalBytes: Math.round(wTotalBytes / wSum),
    weightedMeanTotalKiB: toKiB(wTotalBytes / wSum),
    weightedMeanWoff2KiB: toKiB(wWoff2Bytes / wSum),
    weightedMeanRequests: Number((wReqs / wSum).toFixed(2)),
    unweightedMeanTotalKiB: toKiB(mean(allTotals)),
    unweightedMeanRequests: Number(mean(allReqs).toFixed(2)),
    medianTotalBytes: Math.round(computeMedian(allTotals)),
    medianTotalKiB: toKiB(computeMedian(allTotals)),
    medianWoff2KiB: toKiB(computeMedian(allWoff2)),
    medianRequests: Number(computeMedian(allReqs).toFixed(2)),
  };
}

function extractCodepointSet(str) {
  const set = new Set();
  for (const ch of String(str || '')) {
    const cp = ch.codePointAt(0);
    if (cp > 0x1f && !(cp >= 0x7f && cp <= 0x9f)) set.add(cp);
  }
  return set;
}

function packStrategyRecord({ label, chunkCount, extra = {}, totalWoff2Bytes, monolithicWoff2Bytes, sfnt, rawCssBytes, gzipCssBytes, brotliCssBytes, hasMetricOverride, pageResults, pages }) {
  return {
    label,
    chunkCount,
    ...extra,
    totalWoff2Bytes,
    woff2SplitOverheadKiB: toKiB(totalWoff2Bytes - monolithicWoff2Bytes),
    sfntRedundantRawKiB: toKiB(sfnt.redundantSharedSfntRawBytes),
    cssRawKiB: toKiB(rawCssBytes),
    cssGzipKiB: toKiB(gzipCssBytes),
    cssBrotliBytes: brotliCssBytes,
    cssBrotliKiB: toKiB(brotliCssBytes),
    hasMetricOverride,
    summary: summarizePageResults(pageResults, pages),
    perPage: pageResults,
  };
}

export async function runGoldBenchmark(options = {}) {
  const fontKeys = options.fonts || ['syhtcn', 'syhtcjk'];
  const workRoot = options.workDir || `/tmp/wf-gold-bench-${process.pid}`;
  const keepWorkDir = Boolean(options.keepWorkDir);
  const corpus = JSON.parse(fs.readFileSync(options.corpusPath || DEFAULT_CORPUS_PATH, 'utf8'));
  const gfBaseline = loadGoogleFontsBaseline(options.gfCssPath);
  const preparedPages = corpus.pages.map((p) => ({
    ...p,
    charLength: Array.from(p.text).length,
    pageCps: extractCodepointSet(p.text),
    heroCps: extractCodepointSet(p.heroText),
  }));

  fs.rmSync(workRoot, { recursive: true, force: true });
  fs.mkdirSync(workRoot, { recursive: true });
  const fontReports = {};

  try {
    for (const fKey of fontKeys) {
      const fMeta = BENCH_FONTS[fKey];
      if (!fMeta) throw new Error(`Unknown benchmark font key: ${fKey}`);
      const inputPath = resolveInputFontPath(fMeta.input);
      const fontWorkDir = path.join(workRoot, fMeta.slug);
      fs.mkdirSync(fontWorkDir, { recursive: true });

      const prep = prepareCompliantSourceFont({ inputPath, fontSlug: fMeta.slug, vertical: false, workDir: fontWorkDir });
      const monolithicWoff2Bytes = await buildMonolithicWoff2Bytes(prep, fontWorkDir);

      const heroSubsets = [];
      for (const p of preparedPages) {
        const targetHeroSet = p.pageCps.size <= 100 ? p.pageCps : p.heroCps;
        heroSubsets.push(await measureHeroDynamicSubset(prep, targetHeroSet, fontWorkDir));
      }

      const strategies = {};
      const evalPages = (idx, cssBr) => preparedPages.map((p) => ({
        id: p.id, name: p.name, ...simulateStaticTransfer(idx, cssBr, p.pageCps),
      }));

      const gfDir = path.join(fontWorkDir, 'gf_noto_v41');
      const gfPkg = await buildGfSameFontPackage({ inputPath, fontSlug: fMeta.slug, familyName: fMeta.family, vertical: false, outDir: gfDir, gfBaseline });
      strategies.gf_noto_v41 = packStrategyRecord({
        label: 'Google Fonts Noto Sans SC v41 (同字源映射)',
        chunkCount: gfPkg.nativeSliceCount,
        extra: { fullCmapChunkCount: gfPkg.fullCmapChunkCount },
        totalWoff2Bytes: gfPkg.totalWoff2Bytes,
        monolithicWoff2Bytes,
        sfnt: measureSfntDuplicateOverhead(gfDir),
        rawCssBytes: gfPkg.rawCssBytes,
        gzipCssBytes: gfPkg.gzipCssBytes,
        brotliCssBytes: gfPkg.brotliCssBytes,
        hasMetricOverride: false,
        pageResults: evalPages(loadChunkIndex(gfDir), gfPkg.brotliCssBytes),
        pages: preparedPages,
      });

      const v1Dir = path.join(fontWorkDir, 'v1_unicode');
      const v1Pkg = await buildV1UnicodePackage({ inputPath, fontSlug: fMeta.slug, familyName: fMeta.family, vertical: false, outDir: v1Dir });
      strategies.v1_unicode = packStrategyRecord({
        label: 'v1_unicode (默认 Unicode 70KB)',
        chunkCount: v1Pkg.chunkCount,
        totalWoff2Bytes: v1Pkg.totalWoff2Bytes,
        monolithicWoff2Bytes,
        sfnt: measureSfntDuplicateOverhead(v1Dir),
        rawCssBytes: v1Pkg.rawCssBytes,
        gzipCssBytes: v1Pkg.gzipCssBytes,
        brotliCssBytes: v1Pkg.brotliCssBytes,
        hasMetricOverride: true,
        pageResults: evalPages(loadChunkIndex(v1Dir), v1Pkg.brotliCssBytes),
        pages: preparedPages,
      });

      const buildHybridPages = (chunkIdx, cssBr) => preparedPages.map((p, idx) => {
        const hero = heroSubsets[idx];
        const remBodyCps = new Set();
        for (const cp of p.pageCps) if (!hero.coveredSet.has(cp)) remBodyCps.add(cp);
        if (remBodyCps.size === 0) {
          return {
            id: p.id, name: p.name, hero1RttKiB: toKiB(hero.woff2Bytes),
            hitRequests: 1, hitWoff2Bytes: hero.woff2Bytes, totalTransferBytes: hero.cssBrotliBytes + hero.woff2Bytes,
          };
        }
        const bodySim = simulateStaticTransfer(chunkIdx, cssBr, remBodyCps);
        return {
          id: p.id, name: p.name, hero1RttKiB: toKiB(hero.woff2Bytes),
          hitRequests: 1 + bodySim.hitRequests,
          hitWoff2Bytes: hero.woff2Bytes + bodySim.hitWoff2Bytes,
          totalTransferBytes: hero.cssBrotliBytes + hero.woff2Bytes + bodySim.totalTransferBytes,
        };
      });

      const algoRuns = {};
      for (const algo of ['v2_freq_flat', 'v2_taper', 'v3_cooccur', 'v3_pareto', 'v4_opt']) {
        const outDir = path.join(fontWorkDir, algo);
        const built = await buildV2FontPackage({ font: fMeta.slug, input: inputPath, out: outDir, family: fMeta.family, algo, silent: true });
        const m = built.manifest;
        const idx = loadChunkIndex(outDir);
        algoRuns[algo] = { idx, cssBr: m.css.brotliBytes };
        strategies[algo] = packStrategyRecord({
          label: ALGO_LABELS[algo],
          chunkCount: m.sharding.chunkCount,
          extra: { lostCharCount: m.compliance.lostCharCount },
          totalWoff2Bytes: m.sharding.totalWoff2Bytes,
          monolithicWoff2Bytes,
          sfnt: measureSfntDuplicateOverhead(outDir),
          rawCssBytes: m.css.minifiedBytes,
          gzipCssBytes: m.css.gzipBytes,
          brotliCssBytes: m.css.brotliBytes,
          hasMetricOverride: true,
          pageResults: evalPages(idx, m.css.brotliBytes),
          pages: preparedPages,
        });
      }

      const v3HybridPages = buildHybridPages(algoRuns.v3_pareto.idx, algoRuns.v3_pareto.cssBr);
      strategies.v3_hybrid = {
        ...strategies.v3_pareto,
        label: 'v3_hybrid (subsetd 1-RTT 首屏标题 + v3_pareto 正文)',
        summary: summarizePageResults(v3HybridPages, preparedPages),
        perPage: v3HybridPages,
      };

      const v4HybridPages = buildHybridPages(algoRuns.v4_opt.idx, algoRuns.v4_opt.cssBr);
      strategies.v4_hybrid = {
        ...strategies.v4_opt,
        label: 'v4_hybrid (subsetd 1-RTT 首屏标题 + v4_opt 正文)',
        summary: summarizePageResults(v4HybridPages, preparedPages),
        perPage: v4HybridPages,
      };

      fontReports[fMeta.slug] = {
        slug: fMeta.slug,
        name: fMeta.name,
        monolithicWoff2KiB: toKiB(monolithicWoff2Bytes),
        strategies,
      };
    }
  } finally {
    if (!keepWorkDir) fs.rmSync(workRoot, { recursive: true, force: true });
  }

  return {
    generatedAt: new Date().toISOString(),
    gfBaseline: {
      source: gfBaseline.source,
      nativeSliceCount: gfBaseline.nativeSliceCount,
      rawCssKiB: toKiB(gfBaseline.rawCssBytes),
      gzipCssKiB: toKiB(gfBaseline.gzipCssBytes),
      brotliCssKiB: toKiB(gfBaseline.brotliCssBytes),
    },
    pages: preparedPages.map((p) => ({
      id: p.id, name: p.name, weight: p.weight, charLength: p.charLength,
      uniqueCodepoints: p.pageCps.size, heroUniqueCodepoints: p.heroCps.size,
    })),
    fonts: fontReports,
  };
}

async function main() {
  const argv = yargs(hideBin(process.argv))
    .option('fonts', { type: 'string', default: 'syhtcn,syhtcjk', describe: 'Comma-separated font slugs' })
    .option('json-out', { type: 'string', default: '', describe: 'Optional JSON report output path' })
    .strict()
    .help()
    .parseSync();

  const fonts = argv.fonts.split(',').map((s) => s.trim()).filter(Boolean);
  const report = await runGoldBenchmark({ fonts });

  if (argv.jsonOut) {
    const outPath = path.resolve(process.cwd(), argv.jsonOut);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }

  for (const [slug, fRep] of Object.entries(report.fonts)) {
    console.log(`\n=== ${fRep.name} (${slug}) | 单文件基准 WOFF2: ${fRep.monolithicWoff2KiB} KiB ===`);
    for (const [sKey, st] of Object.entries(fRep.strategies)) {
      const s = st.summary;
      console.log(
        `  ${sKey.padEnd(14)} | slices=${String(st.chunkCount).padStart(3)} | ` +
        `css.gz=${String(st.cssGzipKiB).padStart(5)} KiB | css.br=${String(st.cssBrotliKiB).padStart(5)} KiB | ` +
        `sfntDup=${String(st.sfntRedundantRawKiB).padStart(7)} KiB | ` +
        `wMean=${String(s.weightedMeanTotalKiB).padStart(6)} KiB (${String(s.weightedMeanRequests).padStart(5)} req) | ` +
        `median=${String(s.medianTotalKiB).padStart(6)} KiB (${String(s.medianRequests).padStart(4)} req)`
      );
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(`[ERR] bench-gold-standard failed: ${err.message}`);
    process.exit(1);
  });
}
