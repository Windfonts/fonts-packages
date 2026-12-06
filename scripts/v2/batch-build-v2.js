#!/usr/bin/env node
'use strict';

const fs = require('fs-extra');
const path = require('path');
const yargs = require('yargs/yargs');
const { hideBin } = require('yargs/helpers');
const {
  SUPPORTED_ALGOS,
  DEFAULT_ALGO,
  buildV2FontPackage,
  resolveInputFontPath,
} = require('../build-v2-freq');

const ALLOWED_WAVES = new Set(['all', 'wave1-top5', 'wave1-top10', 'wave1-live-top15']);
const SLUG_RE = /^[a-z0-9_-]{1,64}$/;
const WEIGHT_DIR_RE = /^[A-Za-z0-9_-]{1,32}$/;

const NAMED_TO_CSS_WEIGHT = {
  thin: '100',
  extralight: '200',
  ultralight: '200',
  light: '300',
  demilight: '350',
  normal: '400',
  regular: '400',
  round: '400',
  book: '400',
  medium: '500',
  semibold: '600',
  demibold: '600',
  bold: '700',
  extrabold: '800',
  heavy: '800',
  black: '900',
};

const CSS_TO_NAMED_WEIGHT = {
  '100': 'Thin',
  '200': 'ExtraLight',
  '300': 'Light',
  '350': 'DemiLight',
  '400': 'Regular',
  '500': 'Medium',
  '600': 'SemiBold',
  '700': 'Bold',
  '800': 'ExtraBold',
  '900': 'Black',
};

function resolveWeightPair(rawWeight) {
  const token = String(rawWeight || 'Regular').trim();
  if (/^\d{3}$/.test(token)) {
    return {
      weightDir: CSS_TO_NAMED_WEIGHT[token] || `W${token}`,
      cssWeight: token,
    };
  }
  const lower = token.toLowerCase();
  return {
    weightDir: token,
    cssWeight: NAMED_TO_CSS_WEIGHT[lower] || '400',
  };
}

function matchesWave(entryWave, requestedWave) {
  const ew = String(entryWave || '').trim();
  if (requestedWave === 'all' || requestedWave === 'wave1-live-top15') {
    return true;
  }
  return ew === requestedWave;
}

function loadRolloutManifest(manifestPath) {
  const absPath = path.resolve(process.cwd(), manifestPath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`Rollout manifest not found: ${absPath}`);
  }
  const raw = fs.readJsonSync(absPath);
  const fonts = Array.isArray(raw) ? raw : raw.fonts;
  if (!Array.isArray(fonts) || fonts.length === 0) {
    throw new Error(`Rollout manifest contains no font entries: ${absPath}`);
  }
  const host = (raw && !Array.isArray(raw) && raw.host) ? String(raw.host).trim() : 'cn.windfonts.com';
  const urlPrefix = (raw && !Array.isArray(raw) && raw.urlPrefix) ? String(raw.urlPrefix).trim() : '/v2';
  return { absPath, host, urlPrefix, fonts };
}

function loadValidExistingManifest(pkgOutDir, expectedAlgo = null) {
  const manifestPath = path.join(pkgOutDir, 'manifest-v2.json');
  if (!fs.existsSync(manifestPath)) return null;
  try {
    const manifest = fs.readJsonSync(manifestPath);
    if (!manifest || manifest.schemaVersion !== '2.0.0') return null;
    if (expectedAlgo && manifest.sharding && manifest.sharding.algorithm && manifest.sharding.algorithm !== expectedAlgo) {
      return null;
    }
    const chunkCount = Number(manifest.sharding && manifest.sharding.chunkCount);
    if (!Number.isInteger(chunkCount) || chunkCount <= 0) return null;
    if (!manifest.compliance || manifest.compliance.lostCharCount !== 0) return null;

    for (const reqFile of ['result.css', 'result.css.gz', 'result.css.br', '0.woff2']) {
      const fp = path.join(pkgOutDir, reqFile);
      if (!fs.existsSync(fp) || fs.statSync(fp).size <= 0) return null;
    }
    const woffFiles = fs.readdirSync(pkgOutDir).filter((f) => f.endsWith('.woff2'));
    if (woffFiles.length !== chunkCount) return null;
    return manifest;
  } catch {
    return null;
  }
}

function normalizeAndValidateEntry(entry, index) {
  const slug = String(entry.slug || '').trim().toLowerCase();
  if (!SLUG_RE.test(slug)) {
    throw new Error(`Invalid slug at index ${index}: "${entry.slug}"`);
  }
  if (!entry.input || typeof entry.input !== 'string') {
    throw new Error(`Missing input path for "${slug}"`);
  }
  const resolvedInput = resolveInputFontPath(entry.input);
  const family = String(entry.family || `wenfeng-${slug}`).trim();
  const { weightDir, cssWeight } = resolveWeightPair(entry.weight);
  if (!WEIGHT_DIR_RE.test(weightDir)) {
    throw new Error(`Invalid weight directory token for "${slug}": "${weightDir}"`);
  }
  const wave = String(entry.wave || 'wave1-top10').trim();
  return {
    slug,
    name: String(entry.name || slug).trim(),
    input: entry.input,
    resolvedInput,
    family,
    weightDir,
    cssWeight,
    vertical: Boolean(entry.vertical),
    wave,
  };
}

function buildSummaryRecord(item, manifest, status, stepElapsedMs) {
  const reqIds = Array.isArray(manifest.compliance.preservedNameIds)
    ? manifest.compliance.preservedNameIds
    : [];
  const compliant = manifest.compliance.lostCharCount === 0 && manifest.compliance.verifiedChunks === manifest.sharding.chunkCount;
  return {
    slug: item.slug,
    name: item.name,
    family: item.family,
    weight: item.weightDir,
    cssWeight: item.cssWeight,
    wave: item.wave,
    vertical: item.vertical,
    algorithm: manifest.sharding.algorithm || DEFAULT_ALGO,
    status,
    elapsedMs: stepElapsedMs,
    outRelDir: `${item.slug}/${item.weightDir}`,
    sourceFile: manifest.font.sourceFile,
    sourceBytes: manifest.font.sourceBytes,
    sourceCharCount: manifest.compliance.sourceCharCount,
    chunkCount: manifest.sharding.chunkCount,
    totalWoff2Bytes: manifest.sharding.totalWoff2Bytes,
    avgChunkBytes: manifest.sharding.avgChunkBytes,
    topWarmupFiles: manifest.sharding.topWarmupFiles,
    css: {
      rawBeforeOptBytes: manifest.css.rawBeforeOptBytes,
      minifiedBytes: manifest.css.minifiedBytes,
      gzipBytes: manifest.css.gzipBytes,
      brotliBytes: manifest.css.brotliBytes,
    },
    metricOverride: {
      fallbackFamily: manifest.metricOverride.fallbackFamily,
      overrides: manifest.metricOverride.overrides,
    },
    compliance: {
      compliant,
      lostCharCount: manifest.compliance.lostCharCount,
      preservedNameIds: reqIds,
      layoutMode: manifest.compliance.layoutMode,
      retainedFeatures: manifest.compliance.retainedFeatures,
    },
  };
}

async function runBatchBuildV2(options = {}) {
  const batchStart = Date.now();
  const manifestArg = options.manifest || 'config/v2-rollout-wave1.json';
  const wave = String(options.wave || 'all').trim();
  if (!ALLOWED_WAVES.has(wave)) {
    throw new Error(`Unsupported --wave "${wave}". Expected one of: all, wave1-top5, wave1-top10, wave1-live-top15`);
  }
  const algo = String(options.algo || DEFAULT_ALGO).trim().toLowerCase();
  if (!SUPPORTED_ALGOS.includes(algo)) {
    throw new Error(`Unsupported --algo "${options.algo}". Expected one of: ${SUPPORTED_ALGOS.join(', ')}`);
  }
  const explicitAlgoCheck = options.algo ? algo : null;
  const outRoot = path.resolve(process.cwd(), options.out || '/tmp/v2-batch-out');
  const resume = Boolean(options.resume);
  const chunkSize = Number(options.chunkSize || 35);
  const limit = options.limit !== undefined && options.limit !== null ? Number(options.limit) : null;
  if (limit !== null && (!Number.isInteger(limit) || limit <= 0)) {
    throw new Error(`Invalid --limit "${options.limit}". Must be a positive integer.`);
  }

  const loaded = loadRolloutManifest(manifestArg);
  let filtered = loaded.fonts
    .filter((f) => matchesWave(f.wave, wave))
    .map((f, idx) => normalizeAndValidateEntry(f, idx));

  if (limit !== null) filtered = filtered.slice(0, limit);
  if (filtered.length === 0) {
    throw new Error(`No fonts matched wave="${wave}" in ${loaded.absPath}`);
  }

  await fs.ensureDir(outRoot);
  const records = [];
  const warmFonts = [];
  let builtCount = 0;
  let resumedCount = 0;

  for (const item of filtered) {
    const pkgOutDir = path.join(outRoot, item.slug, item.weightDir);
    const stepStart = Date.now();
    let pkgManifest = resume ? loadValidExistingManifest(pkgOutDir, explicitAlgoCheck) : null;
    let status = 'resumed';

    if (!pkgManifest) {
      status = 'built';
      const built = await buildV2FontPackage({
        font: item.slug,
        input: item.resolvedInput,
        out: pkgOutDir,
        family: item.family,
        weight: item.cssWeight,
        vertical: item.vertical,
        algo,
        chunkSize,
        silent: options.silent !== false,
      });
      pkgManifest = built.manifest;
      builtCount++;
    } else {
      resumedCount++;
    }

    const stepElapsed = status === 'built' ? Date.now() - stepStart : 0;
    const summary = buildSummaryRecord(item, pkgManifest, status, stepElapsed);
    records.push(summary);
    warmFonts.push({
      slug: item.slug,
      weights: [item.weightDir],
      top_woff2: pkgManifest.sharding.topWarmupFiles,
    });

    if (!options.quiet) {
      const tag = status === 'resumed' ? 'SKIP' : 'OK';
      console.log(
        `[${tag}] ${item.slug}/${item.weightDir} (${summary.algorithm}): chunks=${summary.chunkCount}, ` +
        `woff2=${(summary.totalWoff2Bytes / 1024 / 1024).toFixed(2)}MB, ` +
        `gz=${(summary.css.gzipBytes / 1024).toFixed(2)}KB, ` +
        `br=${(summary.css.brotliBytes / 1024).toFixed(2)}KB, elapsed=${stepElapsed}ms`
      );
    }
  }

  const catalogManifest = {
    schemaVersion: '2.0.0',
    algorithm: algo,
    generatedAt: new Date().toISOString(),
    manifestSource: path.basename(loaded.absPath),
    wave,
    totals: {
      fontCount: records.length,
      builtCount,
      resumedCount,
      totalSourceBytes: records.reduce((s, r) => s + r.sourceBytes, 0),
      totalWoff2Bytes: records.reduce((s, r) => s + r.totalWoff2Bytes, 0),
      totalChunks: records.reduce((s, r) => s + r.chunkCount, 0),
      totalCssMinifiedBytes: records.reduce((s, r) => s + r.css.minifiedBytes, 0),
      totalCssGzipBytes: records.reduce((s, r) => s + r.css.gzipBytes, 0),
      totalCssBrotliBytes: records.reduce((s, r) => s + r.css.brotliBytes, 0),
      allCompliant: records.every((r) => r.compliance.compliant),
      elapsedMs: Date.now() - batchStart,
    },
    fonts: records,
  };

  const warmManifest = {
    host: loaded.host,
    url_prefix: loaded.urlPrefix.replace(/\/+$/, '') || '/v2',
    fonts: warmFonts,
  };

  const catalogManifestPath = path.join(outRoot, 'v2-catalog-manifest.json');
  const warmManifestPath = path.join(outRoot, 'warm-manifest.json');
  await fs.writeJson(catalogManifestPath, catalogManifest, { spaces: 2 });
  await fs.writeJson(warmManifestPath, warmManifest, { spaces: 2 });

  return { outRoot, catalogManifestPath, warmManifestPath, catalogManifest, warmManifest };
}

async function runCli() {
  const argv = yargs(hideBin(process.argv))
    .usage('Usage: node scripts/v2/batch-build-v2.js [options]')
    .option('manifest', { alias: 'm', type: 'string', default: 'config/v2-rollout-wave1.json', describe: 'Rollout manifest JSON path' })
    .option('wave', { alias: 'w', type: 'string', default: 'all', describe: 'Target wave: all|wave1-top5|wave1-top10|wave1-live-top15' })
    .option('out', { alias: 'o', type: 'string', default: '/tmp/v2-batch-out', describe: 'Batch output directory' })
    .option('algo', { alias: 'a', type: 'string', default: DEFAULT_ALGO, choices: SUPPORTED_ALGOS, describe: 'Sharding algorithm' })
    .option('resume', { alias: 'r', type: 'boolean', default: false, describe: 'Skip fonts with valid manifest-v2.json' })
    .option('limit', { alias: 'l', type: 'number', describe: 'Build at most N fonts' })
    .option('chunk-size', { type: 'number', default: 35, describe: 'Target WOFF2 chunk size in KB' })
    .strict()
    .help()
    .parseSync();

  const res = await runBatchBuildV2(argv);
  const t = res.catalogManifest.totals;
  console.log(
    `[BATCH-OK] algo=${res.catalogManifest.algorithm}, fonts=${t.fontCount} (built=${t.builtCount}, resumed=${t.resumedCount}), ` +
    `chunks=${t.totalChunks}, woff2=${(t.totalWoff2Bytes / 1024 / 1024).toFixed(2)}MB, ` +
    `compliant=${t.allCompliant}, elapsed=${t.elapsedMs}ms`
  );
}

if (require.main === module) {
  runCli().catch((err) => {
    console.error(`[ERR] batch-build-v2 failed: ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  ALLOWED_WAVES,
  matchesWave,
  resolveWeightPair,
  loadRolloutManifest,
  loadValidExistingManifest,
  runBatchBuildV2,
};
