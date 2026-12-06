#!/usr/bin/env node
'use strict';

const fs = require('fs-extra');
const path = require('path');
const yargs = require('yargs/yargs');
const { hideBin } = require('yargs/helpers');
const { fontSplit } = require('cn-font-split');

const { buildFreqSubsets } = require('./v2/freq-subsets');
const { buildTaperSubsets } = require('./v2/algo-taper');
const { buildCooccurSubsets } = require('./v2/algo-cooccur');
const { buildParetoSubsets } = require('./v2/algo-pareto');
const { buildV4OptSubsets } = require('./v2/algo-v4-opt');
const { computeMetricOverrides } = require('./v2/metric-override');
const { optimizeCssAndAssets } = require('./v2/css-optimizer');
const { prepareCompliantSourceFont, restoreAndVerifyCompliance } = require('./v2/compliance-check');

const SUPPORTED_ALGOS = ['v4_opt', 'v3_pareto', 'v3_cooccur', 'v2_taper', 'v2_freq_flat'];
const DEFAULT_ALGO = 'v3_pareto';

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

function buildSubsetsByAlgo(algo, fontBuffer, options = {}) {
  const normalized = String(algo || DEFAULT_ALGO).trim().toLowerCase();
  if (normalized === 'v4_opt') return buildV4OptSubsets(fontBuffer, options);
  if (normalized === 'v3_pareto') return buildParetoSubsets(fontBuffer, options);
  if (normalized === 'v3_cooccur') return buildCooccurSubsets(fontBuffer, options);
  if (normalized === 'v2_taper') return buildTaperSubsets(fontBuffer, options);
  if (normalized === 'v2_freq_flat') return buildFreqSubsets(fontBuffer, options);
  throw new Error(`Unsupported sharding algorithm "${algo}". Expected one of: ${SUPPORTED_ALGOS.join(', ')}`);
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
  const algo = String(options.algo || DEFAULT_ALGO).trim().toLowerCase();
  if (!SUPPORTED_ALGOS.includes(algo)) {
    throw new Error(`Unsupported --algo "${options.algo}". Expected one of: ${SUPPORTED_ALGOS.join(', ')}`);
  }
  const fontSlug = String(options.font || path.basename(path.dirname(options.input))).trim();
  const inputPath = resolveInputFontPath(options.input);
  const outDir = path.resolve(process.cwd(), options.out);
  const familyName = String(options.family || `WF-${fontSlug}`).trim();
  const fontWeight = inferFontWeight(inputPath, options.weight);
  const fontStyle = String(options.style || 'normal').trim();
  const chunkSizeKb = Number(options.chunkSize || 35);
  const vertical = Boolean(options.vertical);

  await fs.emptyDir(outDir);

  const prep = prepareCompliantSourceFont({
    inputPath,
    fontSlug,
    vertical,
    workDir: outDir,
  });

  const shardPlan = buildSubsetsByAlgo(algo, prep.preparedBuffer, {
    freqTablePath: options.freqTablePath,
    cooccurCorpusPath: options.cooccurCorpusPath,
    cooccurOverride: options.cooccurOverride,
  });

  const metricOverride = computeMetricOverrides(prep.preparedBuffer, familyName);

  const effectiveChunkBytes = shardPlan.useExplicitFontFeature === false
    ? Math.max(chunkSizeKb, shardPlan.minChunkSizeKb || 180) * 1024
    : chunkSizeKb * 1024;

  await fontSplit({
    input: prep.preparedBuffer,
    outDir,
    chunkSize: effectiveChunkBytes,
    autoSubset: false,
    languageAreas: false,
    subsetRemainChars: false,
    fontFeature: shardPlan.useExplicitFontFeature !== false,
    reduceMins: false,
    testHtml: false,
    reporter: false,
    silent: Boolean(options.silent !== false),
    subsets: shardPlan.subsets,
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

  const cssStats = optimizeCssAndAssets({
    outDir,
    familyName,
    fontWeight,
    fontStyle,
    fallbackCssRule: metricOverride.cssRule,
    freqRankMap: shardPlan.freqRankMap,
    preserveInputOrder: Boolean(shardPlan.preserveInputOrder),
    enableSmartRangeBridge: Boolean(shardPlan.enableSmartRangeBridge),
    rangeBridgeMode: shardPlan.rangeBridgeMode || null,
    sourceCodepoints: shardPlan.sourceCodepoints,
    unsafeUnmappedSet: shardPlan.unsafeUnmappedSet || null,
    bucketMeta: shardPlan.bucketMeta,
  });

  const compliance = await restoreAndVerifyCompliance({
    outDir,
    sourceCodepoints: shardPlan.sourceCodepoints,
    sourceRequiredNameIds: prep.sourceRequiredNameIds,
    sourceFeatures: prep.sourceFeatures,
    policy: prep.policy,
    cleanNameBuf: prep.cleanNameBuf,
  });

  for (const item of cssStats.chunks) {
    item.bytes = fs.statSync(path.join(outDir, item.file)).size;
  }

  const shardingMeta = {
    algorithm: algo,
    targetChunkSizeKb: chunkSizeKb,
    chunkCount: cssStats.chunkCount,
    totalWoff2Bytes: compliance.totalWoff2Bytes,
    avgChunkBytes: Math.round(compliance.totalWoff2Bytes / cssStats.chunkCount),
    topWarmupFiles: cssStats.topWarmupFiles,
    subsetStats: shardPlan.stats,
  };
  if (options.cooccurOverride) {
    shardingMeta.cooccurOverride = typeof options.cooccurOverride === 'string'
      ? path.basename(options.cooccurOverride)
      : 'inline-object';
  }

  const elapsedMs = Date.now() - startTime;
  const manifest = {
    schemaVersion: '2.0.0',
    pipeline: `windfonts-${algo.replace(/_/g, '-')}`,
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
    sharding: shardingMeta,
    chunks: cssStats.chunks,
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
    .option('algo', { alias: 'a', type: 'string', default: DEFAULT_ALGO, choices: SUPPORTED_ALGOS, describe: 'Sharding algorithm' })
    .option('chunk-size', { type: 'number', default: 35, describe: 'Target WOFF2 chunk size in KB' })
    .option('vertical', { type: 'boolean', default: false, describe: 'Preserve vertical layout features (vert/vrt2)' })
    .option('cooccur-override', { type: 'string', describe: 'Path to edge-mined co-occurrence override JSON' })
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
    algo: argv.algo,
    chunkSize: argv.chunkSize,
    vertical: argv.vertical,
    cooccurOverride: argv.cooccurOverride,
    silent: true,
  });

  const m = res.manifest;
  console.log(
    `[OK] ${m.font.slug} (${m.sharding.algorithm}, ${m.compliance.layoutMode}): chunks=${m.sharding.chunkCount}, ` +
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
  SUPPORTED_ALGOS,
  DEFAULT_ALGO,
  inferFontWeight,
  buildSubsetsByAlgo,
  buildV2FontPackage,
  resolveInputFontPath,
};
