import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { resolveInputFontPath } = require('../scripts/build-v2-freq.js');
const { loadFreqTable } = require('../scripts/v2/freq-subsets.js');
const { parseFontFaceBlocks } = require('../scripts/v2/css-optimizer.js');
const {
  loadRolloutManifest,
  loadValidExistingManifest,
  runBatchBuildV2,
} = require('../scripts/v2/batch-build-v2.js');
const {
  assertSafeV2Prefix,
  resolveObjectHeaders,
  executeUploadPlan,
} = require('../scripts/v2/upload-v2-oss.js');

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WARMER_SCRIPT = '/Users/feibisi-studio/Projects/linuxjoy/scripts/ops/warm-windfonts-v2-edges.py';
const TEST_OUT_ROOT = `/tmp/wf-v2-batch-test-${process.pid}`;
const SUMMARY_OUT = process.env.V2_TOP10_SUMMARY_OUT || '';

function buildCorpusCodepoints(targetCjkCount) {
  const seed =
    '文风字体面向中文网站与数字出版提供开源网页字体分发服务，包含思源黑体、思源等宽、霞鹜文楷、霞鹜新晰黑、阿里巴巴普惠体与钉钉进步体等正版免费商用字库。' +
    '通过现代汉语高频词序分桶、降级字体度量校准、短文件名重写与静态预压缩样式表，浏览器只需按需请求页面命中的少量分片即可完成首屏文字渲染。' +
    '2026 WindFonts v2 Rollout Verification Suite (HTTP/2 & HTTP/3 Static Slice Pipeline).';
  const freq = loadFreqTable();
  const cjk = new Set();
  const chars = [];
  for (const ch of seed) {
    const cp = ch.codePointAt(0);
    if (cp >= 0x4e00 && cp <= 0x9fff) {
      if (cjk.size >= targetCjkCount && !cjk.has(cp)) continue;
      cjk.add(cp);
    }
    chars.push(ch);
  }
  let idx = 0;
  while (cjk.size < targetCjkCount && idx < freq.simplifiedCodepoints.length) {
    const cp = freq.simplifiedCodepoints[idx];
    idx += 2;
    if (cp >= 0x4e00 && cp <= 0x9fff && !cjk.has(cp)) {
      cjk.add(cp);
      chars.push(String.fromCodePoint(cp));
    }
  }
  assert.equal(cjk.size, targetCjkCount);
  return new Set(chars.map((ch) => ch.codePointAt(0)));
}

function simulatePageDownload(pkgDir, pageCodepoints) {
  const cssText = fs.readFileSync(path.join(pkgDir, 'result.css'), 'utf8');
  const blocks = parseFontFaceBlocks(cssText);
  let totalBytes = 0;
  let requests = 0;
  for (const block of blocks) {
    if (block.codepoints.some((cp) => pageCodepoints.has(cp))) {
      totalBytes += fs.statSync(path.join(pkgDir, block.originalFile)).size;
      requests++;
    }
  }
  return { totalBytes, requests };
}

describe('Phase 1.5 Lane 1: Top 10 batch v2 builder, edge warmer manifest & safe OSS uploader', () => {
  const shortPageCps = buildCorpusCodepoints(352);
  const articlePageCps = buildCorpusCodepoints(952);
  const batchOutDir = path.join(TEST_OUT_ROOT, 'v2-out');
  let finalCatalog = null;
  let pageBenchmarks = [];
  let uploadDryRunSummary = null;
  let warmerDryRunPlan = null;

  before(() => {
    fs.rmSync(TEST_OUT_ROOT, { recursive: true, force: true });
    fs.mkdirSync(TEST_OUT_ROOT, { recursive: true });
  });

  after(() => {
    if (SUMMARY_OUT && finalCatalog) {
      fs.mkdirSync(path.dirname(SUMMARY_OUT), { recursive: true });
      fs.writeFileSync(
        SUMMARY_OUT,
        JSON.stringify(
          {
            catalog: finalCatalog,
            pageBenchmarks,
            warmerDryRunPlan,
            uploadSummary: {
              prefix: uploadDryRunSummary?.prefix,
              totalObjects: uploadDryRunSummary?.totalObjects,
              totalBytes: uploadDryRunSummary?.totalBytes,
              sampleObjects: uploadDryRunSummary?.sampleObjects,
            },
          },
          null,
          2
        ) + '\n',
        'utf8'
      );
    }
    fs.rmSync(TEST_OUT_ROOT, { recursive: true, force: true });
    assert.equal(fs.existsSync(TEST_OUT_ROOT), false, 'Temporary /tmp test directory must be cleaned up');
  });

  it('validates config/v2-rollout-wave1.json Top 15 entries and local font files', () => {
    const loaded = loadRolloutManifest(path.join(ROOT_DIR, 'config/v2-rollout-wave1.json'));
    assert.equal(loaded.fonts.length, 15, 'Rollout wave1 manifest must list exact 15 fonts');

    const slugs = loaded.fonts.map((f) => f.slug.toLowerCase());
    for (const mustHave of ['syhtcjk', 'syhtcn', 'sydkmjp', 'albbpht', 'ddjbt', 'almmsht', 'zyytrhr', 'hctyt', 'hcdht', 'mkwxy']) {
      assert.ok(slugs.includes(mustHave), `Manifest must include required font ${mustHave}`);
    }

    const top5 = loaded.fonts.filter((f) => f.wave === 'wave1-top5');
    const top10 = loaded.fonts.filter((f) => f.wave === 'wave1-top10');
    const liveTop15 = loaded.fonts.filter((f) => f.wave === 'wave1-live-top15');
    assert.equal(top5.length, 5, 'wave1-top5 must contain 5 fonts');
    assert.equal(top10.length, 5, 'wave1-top10 must contain 5 fonts');
    assert.equal(liveTop15.length, 5, 'wave1-live-top15 must add 5 live top-bandwidth fonts');

    for (const entry of loaded.fonts) {
      assert.equal(typeof entry.vertical, 'boolean');
      assert.ok(entry.family && entry.weight && entry.input);
      const diskPath = resolveInputFontPath(entry.input);
      assert.equal(fs.existsSync(diskPath), true, `Source font must exist on disk: ${diskPath}`);
    }

    const verticalSlugs = loaded.fonts.filter((f) => f.vertical).map((f) => f.slug);
    assert.ok(verticalSlugs.includes('sydkmjp') && verticalSlugs.includes('xwwk'));
  });

  it('builds wave1-top5 via CLI, resumes wave1-live-top15 for all 15 fonts, and verifies --limit', async () => {
    // 1. CLI build for wave1-top5 (5 fonts)
    execFileSync(
      process.execPath,
      [
        path.join(ROOT_DIR, 'scripts/v2/batch-build-v2.js'),
        '--manifest', 'config/v2-rollout-wave1.json',
        '--wave', 'wave1-top5',
        '--out', batchOutDir,
      ],
      { cwd: ROOT_DIR, stdio: 'pipe' }
    );

    const catWave5 = JSON.parse(fs.readFileSync(path.join(batchOutDir, 'v2-catalog-manifest.json'), 'utf8'));
    assert.equal(catWave5.totals.fontCount, 5);
    assert.equal(catWave5.totals.builtCount, 5);
    assert.equal(catWave5.totals.resumedCount, 0);

    // 2. CLI build for wave1-live-top15 with --resume (skips 5 built, builds remaining 10)
    execFileSync(
      process.execPath,
      [
        path.join(ROOT_DIR, 'scripts/v2/batch-build-v2.js'),
        '--manifest', 'config/v2-rollout-wave1.json',
        '--wave', 'wave1-live-top15',
        '--out', batchOutDir,
        '--resume',
      ],
      { cwd: ROOT_DIR, stdio: 'pipe' }
    );

    const catAll = JSON.parse(fs.readFileSync(path.join(batchOutDir, 'v2-catalog-manifest.json'), 'utf8'));
    assert.equal(catAll.totals.fontCount, 15);
    assert.equal(catAll.totals.builtCount, 10, 'Second pass with --resume must only build 10 remaining fonts');
    assert.equal(catAll.totals.resumedCount, 5, 'Second pass with --resume must skip 5 existing fonts');
    assert.equal(catAll.totals.allCompliant, true);
    finalCatalog = catAll;

    // 3. Programmatic wave1-top10 backward compat + --limit + --resume verification
    const wave10Only = await runBatchBuildV2({
      manifest: path.join(ROOT_DIR, 'config/v2-rollout-wave1.json'),
      wave: 'wave1-top10',
      out: batchOutDir,
      resume: true,
      quiet: true,
    });
    assert.equal(wave10Only.catalogManifest.totals.fontCount, 5);
    assert.equal(wave10Only.catalogManifest.totals.resumedCount, 5);

    const limited = await runBatchBuildV2({
      manifest: path.join(ROOT_DIR, 'config/v2-rollout-wave1.json'),
      wave: 'all',
      out: batchOutDir,
      resume: true,
      limit: 3,
      quiet: true,
    });
    assert.equal(limited.catalogManifest.totals.fontCount, 3);
    assert.equal(limited.catalogManifest.totals.builtCount, 0);
    assert.equal(limited.catalogManifest.totals.resumedCount, 3);

    const brokenDir = path.join(TEST_OUT_ROOT, 'corrupt-pkg');
    fs.mkdirSync(brokenDir, { recursive: true });
    fs.writeFileSync(path.join(brokenDir, 'manifest-v2.json'), '{"schemaVersion":"2.0.0"}');
    assert.equal(loadValidExistingManifest(brokenDir), null, 'Incomplete package must not pass --resume check');

    const restored = await runBatchBuildV2({
      manifest: path.join(ROOT_DIR, 'config/v2-rollout-wave1.json'),
      wave: 'all',
      out: batchOutDir,
      resume: true,
      quiet: true,
    });
    assert.equal(restored.catalogManifest.totals.fontCount, 15);
    assert.equal(restored.catalogManifest.totals.resumedCount, 15);

    // 4. Verify all 10 built packages (CSS gz/br, OFL, vertical layout features, page simulation)
    for (const f of finalCatalog.fonts) {
      const pkgDir = path.join(batchOutDir, f.slug, f.weight);
      const cssBuf = fs.readFileSync(path.join(pkgDir, 'result.css'));
      const gzBuf = fs.readFileSync(path.join(pkgDir, 'result.css.gz'));
      const brBuf = fs.readFileSync(path.join(pkgDir, 'result.css.br'));
      assert.equal(zlib.gunzipSync(gzBuf).equals(cssBuf), true);
      assert.equal(zlib.brotliDecompressSync(brBuf).equals(cssBuf), true);
      assert.equal(f.compliance.lostCharCount, 0);
      assert.equal(f.compliance.layoutMode, f.vertical ? 'vertical' : 'modern-horizontal');
      if (f.vertical) {
        assert.ok(f.compliance.retainedFeatures.includes('vert'), `${f.slug} must keep vert feature`);
      } else {
        assert.equal(f.compliance.retainedFeatures.includes('vert'), false, `${f.slug} must strip vert feature`);
      }
      const shortDl = simulatePageDownload(pkgDir, shortPageCps);
      const articleDl = simulatePageDownload(pkgDir, articlePageCps);
      pageBenchmarks.push({
        slug: f.slug,
        shortPageKb: Number((shortDl.totalBytes / 1024).toFixed(2)),
        shortPageReqs: shortDl.requests,
        articlePageKb: Number((articleDl.totalBytes / 1024).toFixed(2)),
        articlePageReqs: articleDl.requests,
      });
    }
  });

  it('passes generated warm-manifest.json directly to warm-windfonts-v2-edges.py --dry-run', () => {
    const warmManifestPath = path.join(batchOutDir, 'warm-manifest.json');
    const warmPlanOut = path.join(TEST_OUT_ROOT, 'warmer-plan.json');
    assert.equal(fs.existsSync(warmManifestPath), true);

    execFileSync(
      'python3',
      [
        WARMER_SCRIPT,
        '--dry-run',
        '--shield', 'hz-swas-shield=198.51.100.10:443',
        '--edges', 'edge-01=203.0.113.11:443,edge-02=203.0.113.12:443',
        '--fonts-manifest', warmManifestPath,
        '--json-out', warmPlanOut,
      ],
      { stdio: 'pipe' }
    );

    warmerDryRunPlan = JSON.parse(fs.readFileSync(warmPlanOut, 'utf8'));
    assert.equal(warmerDryRunPlan.ok, true);
    assert.equal(warmerDryRunPlan.mode, 'dry-run');
    assert.equal(warmerDryRunPlan.host, 'cn.windfonts.com');
    assert.equal(warmerDryRunPlan.targets_per_node, 330, '15 fonts * (2 CSS + 20 slices) must equal 330 targets');
    assert.ok(warmerDryRunPlan.sample_paths.includes('/v2/syhtcjk/Regular/result.css'));
    assert.ok(warmerDryRunPlan.sample_paths.includes('/v2/syhtcjk/Regular/0.woff2'));
  });

  it('enforces wenfeng/fonts-v2/ prefix guardrails, exact headers, and zero secret leakage', async () => {
    const forbiddenPrefixes = [
      '',
      'wenfeng/fonts/',
      'wenfeng/fonts/syhtcjk/',
      '/v1/syhtcjk',
      'v1/syhtcjk/',
      'fonts-packages/',
      'wenfeng/fonts-v2/../fonts/',
      '/wenfeng/fonts-v2/',
    ];
    for (const bad of forbiddenPrefixes) {
      assert.throws(() => assertSafeV2Prefix(bad), /guardrail|must|Unsafe|traversal/i);
    }

    const badCli = spawnSync(
      process.execPath,
      [path.join(ROOT_DIR, 'scripts/v2/upload-v2-oss.js'), '--dir', batchOutDir, '--prefix', 'wenfeng/fonts/'],
      { cwd: ROOT_DIR, encoding: 'utf8' }
    );
    assert.notEqual(badCli.status, 0, 'CLI must exit non-zero on legacy wenfeng/fonts/ prefix');

    const woffHdr = resolveObjectHeaders('0.woff2');
    assert.deepEqual(woffHdr.headers, {
      'Content-Type': 'font/woff2',
      'Cache-Control': 'public, max-age=31536000, immutable',
    });
    const cssHdr = resolveObjectHeaders('result.css');
    assert.deepEqual(cssHdr.headers, {
      'Content-Type': 'text/css; charset=utf-8',
      'Cache-Control': 'public, max-age=86400, stale-while-revalidate=604800',
    });
    assert.equal(resolveObjectHeaders('result.css.gz').headers['Content-Encoding'], 'gzip');
    assert.equal(resolveObjectHeaders('result.css.br').headers['Content-Encoding'], 'br');

    // Default --dry-run CLI invocation (without passing --dry-run) + secret non-leakage check
    const canarySecret = 'CANARY_OSS_SECRET_DO_NOT_PRINT_8821';
    const uploadJsonOut = path.join(TEST_OUT_ROOT, 'upload-plan.json');
    const okCli = spawnSync(
      process.execPath,
      [path.join(ROOT_DIR, 'scripts/v2/upload-v2-oss.js'), '--dir', batchOutDir, '--json-out', uploadJsonOut],
      {
        cwd: ROOT_DIR,
        encoding: 'utf8',
        env: { ...process.env, OSS_ACCESS_KEY_ID: 'MOCK_AK', OSS_ACCESS_KEY_SECRET: canarySecret },
      }
    );
    assert.equal(okCli.status, 0, okCli.stderr);
    assert.equal(okCli.stdout.includes(canarySecret), false, 'CLI stdout must never leak OSS secret');
    assert.equal(okCli.stderr.includes(canarySecret), false, 'CLI stderr must never leak OSS secret');

    const rawPlanText = fs.readFileSync(uploadJsonOut, 'utf8');
    assert.equal(rawPlanText.includes(canarySecret), false, 'JSON plan must never leak OSS secret');
    uploadDryRunSummary = JSON.parse(rawPlanText);
    assert.equal(uploadDryRunSummary.mode, 'dry-run');
    assert.equal(uploadDryRunSummary.prefix, 'wenfeng/fonts-v2/');
    assert.equal(uploadDryRunSummary.totalObjects, finalCatalog.totals.totalChunks + 60);
    assert.equal(uploadDryRunSummary.items.every((i) => i.remoteKey.startsWith('wenfeng/fonts-v2/')), true);

    await assert.rejects(
      () => executeUploadPlan({ dir: batchOutDir, dryRun: true, execute: true }),
      /Conflicting flags/
    );

    const putCalls = [];
    const mockExec = await executeUploadPlan({
      dir: batchOutDir,
      prefix: 'wenfeng/fonts-v2/canary',
      execute: true,
      ossClient: { put: async (key, file, opts) => putCalls.push({ key, file, opts }) },
    });
    assert.equal(mockExec.mode, 'execute');
    assert.equal(putCalls.length, uploadDryRunSummary.totalObjects);
    assert.equal(putCalls.every((c) => c.key.startsWith('wenfeng/fonts-v2/canary/')), true);
  });
});
