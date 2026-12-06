#!/usr/bin/env node
'use strict';

const fs = require('fs-extra');
const path = require('path');
const yargs = require('yargs/yargs');
const { hideBin } = require('yargs/helpers');
const { fontSplit } = require('cn-font-split');

const { buildFreqSubsets } = require('./v2/freq-subsets');
const { computeMetricOverrides } = require('./v2/metric-override');
const { optimizeCssAndAssets } = require('./v2/css-optimizer');
const { prepareCompliantSourceFont, restoreAndVerifyCompliance } = require('./v2/compliance-check');

const WEIGHT_MAP = {
  thin: '100',
  extralight: '200',
  ultralight: '200',
  light: '300',
  demilight: '350',
  normal: '400',
  regular: '400',
  book: '400',
  text: '400',
  medium: '500',
  semibold: '600',
  demibold: '600',
  bold: '700',
  extrabold: '800',
  heavy: '800',
  black: '900',
};

function inferFontWeight(filePath, explicitWeight) {
  if (explicitWeight) return String(explicitWeight);
  const stem = path.basename(filePath, path.extname(filePath)).toLowerCase();
  for (const [key, val] of Object.entries(WEIGHT_MAP)) {
    if (stem === key || stem.endsWith(`-${key}`) || stem.endsWith(`_${key}`)) {
      return val;
    }
  }
  return '400';
}

function resolveInputFontPath(inputArg) {
  const direct = path.resolve(process.cwd(), inputArg);
  if (fs.existsSync(direct)) return direct;

  const fallbackRoots = [
    process.env.WINDFONTS_SOURCE_ROOT,
    path.resolve(__dirname, '..'),
    '/Users/feibisi-studio/Projects/fonts-packages',
  ].filter(Boolean);

  const normalizedRel = inputArg.replace(/^\.?\//, '');
  for (const root of fallbackRoots) {
    const candidate = path.resolve(root, normalizedRel);
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`Source font file not found: ${inputArg}`);
}

async function cleanupSplitArtifacts(outDir) {
  for (const extra of ['index.proto', 'reporter.bin']) {
    const p = path.join(outDir, extra);
    if (await fs.pathExists(p)) {
      await fs.remove(p);
    }
  }
}

async function buildV2FontPackage(options) {
  const startTime = Date.now();
  const fontSlug = String(options.font || path.basename(path.dirname(options.input))).trim();
  const inputPath = resolveInputFontPath(options.input);
  const outDir = path.resolve(process.cwd(), options.out);
  const familyName = String(options.family || `WF-${fontSlug}`).trim();
  const fontWeight = inferFontWeight(inputPath, options.weight);
  const fontStyle = String(options.style || 'normal').trim();
  const chunkSizeKb = Number(options.chunkSize || 35);
  const vertical = Boolean(options.vertical);

  await fs.emptyDir(outDir);

  // 1. OpenType feature policy & OFL name extraction
  const prep = prepareCompliantSourceFont({
    inputPath,
    fontSlug,
    vertical,
    workDir: outDir,
  });

  // 2. Frequency-clustered explicit subsets covering 100% of source cmap
  const freqPlan = buildFreqSubsets(prep.preparedBuffer, {
    freqTablePath: options.freqTablePath,
  });

  // 3. Zero-jitter Metric Override computation against PingFang SC & Microsoft YaHei
  const metricOverride = computeMetricOverrides(prep.preparedBuffer, familyName);

  // 4. Execute cn-font-split v7.3.0 with explicit frequency subsets
  await fontSplit({
    input: prep.preparedBuffer,
    outDir,
    chunkSize: chunkSizeKb * 1024,
    autoSubset: false,
    languageAreas: false,
    subsetRemainChars: false,
    fontFeature: true,
    reduceMins: false,
    testHtml: false,
    reporter: false,
    silent: Boolean(options.silent !== false),
    subsets: freqPlan.subsets,
    renameOutputFont: '[index].[ext]',
    css: {
      fontFamily: familyName,
      fontWeight,
      fontStyle,
      fontDisplay: 'swap',
      compress: true,
      commentBase: false,
      commentNameTable: false,
      commentUnicodes: false,
    },
  });

  await cleanupSplitArtifacts(outDir);

  // 5. Base36 chunk rename, CSS minification, fallback injection & Gzip/Brotli pre-compression
  const cssStats = optimizeCssAndAssets({
    outDir,
    familyName,
    fontWeight,
    fontStyle,
    fallbackCssRule: metricOverride.cssRule,
    freqRankMap: freqPlan.freqRankMap,
  });

  // 6. Restore stripped OFL Name IDs (13/14) & full WOFF2/CSS zero-loss compliance verification
  const compliance = await restoreAndVerifyCompliance({
    outDir,
    sourceCodepoints: freqPlan.sourceCodepoints,
    sourceRequiredNameIds: prep.sourceRequiredNameIds,
    sourceFeatures: prep.sourceFeatures,
    policy: prep.policy,
    cleanNameBuf: prep.cleanNameBuf,
  });

  // Refresh exact final disk sizes after OFL name restoration
  for (const item of cssStats.chunks) {
    item.bytes = fs.statSync(path.join(outDir, item.file)).size;
  }

  const elapsedMs = Date.now() - startTime;
  const manifest = {
    schemaVersion: '2.0.0',
    pipeline: 'windfonts-v2-freq',
    generatedAt: new Date().toISOString(),
    elapsedMs,
    font: {
      slug: fontSlug,
      familyName,
      fallbackFamily: metricOverride.fallbackFamily,
      weight: fontWeight,
      style: fontStyle,
      sourceFile: path.basename(inputPath),
      sourceBytes: fs.statSync(inputPath).size,
    },
    sharding: {
      targetChunkSizeKb: chunkSizeKb,
      chunkCount: cssStats.chunkCount,
      totalWoff2Bytes: compliance.totalWoff2Bytes,
      avgChunkBytes: Math.round(compliance.totalWoff2Bytes / cssStats.chunkCount),
      topWarmupFiles: cssStats.topWarmupFiles,
      subsetStats: freqPlan.stats,
    },
    css: {
      rawBeforeOptBytes: cssStats.rawCssBytes,
      minifiedBytes: cssStats.cssBytes,
      gzipBytes: cssStats.gzipBytes,
      brotliBytes: cssStats.brotliBytes,
      files: ['result.css', 'result.css.gz', 'result.css.br'],
    },
    metricOverride: {
      fallbackFamily: metricOverride.fallbackFamily,
      overrides: metricOverride.overrides,
      baselines: metricOverride.baselines,
      sourceMetrics: metricOverride.sourceMetrics,
    },
    compliance,
  };

  const manifestPath = path.join(outDir, 'manifest-v2.json');
  await fs.writeJson(manifestPath, manifest, { spaces: 2 });

  return {
    outDir,
    manifestPath,
    manifest,
    chunks: cssStats.chunks,
  };
}

async function runCli() {
  const argv = yargs(hideBin(process.argv))
    .usage('Usage: node scripts/build-v2-freq.js --font <Slug> --input <FontPath> --out <OutDir> [options]')
    .option('font', { alias: 'n', type: 'string', demandOption: true, describe: 'Font slug identifier' })
    .option('input', { alias: 'i', type: 'string', demandOption: true, describe: 'Input TTF/OTF path' })
    .option('out', { alias: 'o', type: 'string', demandOption: true, describe: 'Output directory' })
    .option('family', { alias: 'f', type: 'string', describe: 'CSS font-family name' })
    .option('weight', { alias: 'w', type: 'string', describe: 'CSS font-weight value' })
    .option('style', { alias: 's', type: 'string', default: 'normal', describe: 'CSS font-style value' })
    .option('chunk-size', { type: 'number', default: 35, describe: 'Target WOFF2 chunk size in KB' })
    .option('vertical', { type: 'boolean', default: false, describe: 'Preserve vertical layout features (vert/vrt2)' })
    .strict()
    .help()
    .parseSync();

  const res = await buildV2FontPackage({
    font: argv.font,
    input: argv.input,
    out: argv.out,
    family: argv.family,
    weight: argv.weight,
    style: argv.style,
    chunkSize: argv.chunkSize,
    vertical: argv.vertical,
    silent: true,
  });

  const m = res.manifest;
  console.log(
    `[OK] ${m.font.slug} (${m.compliance.layoutMode}): chunks=${m.sharding.chunkCount}, ` +
    `woff2=${(m.sharding.totalWoff2Bytes / 1024 / 1024).toFixed(2)}MB, ` +
    `css=${(m.css.minifiedBytes / 1024).toFixed(2)}KB, ` +
    `gz=${(m.css.gzipBytes / 1024).toFixed(2)}KB, ` +
    `br=${(m.css.brotliBytes / 1024).toFixed(2)}KB, ` +
    `chars=${m.compliance.sourceCharCount} (lost=${m.compliance.lostCharCount}), ` +
    `sizeAdjust=${m.metricOverride.overrides.sizeAdjust}, elapsed=${m.elapsedMs}ms`
  );
}

if (require.main === module) {
  runCli().catch((err) => {
    console.error(`[ERR] build-v2-freq failed: ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  buildV2FontPackage,
  resolveInputFontPath,
};
