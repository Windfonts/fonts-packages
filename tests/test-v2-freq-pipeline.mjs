import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { fontSplit } = require('cn-font-split');
const { buildV2FontPackage, resolveInputFontPath } = require('../scripts/build-v2-freq.js');
const { readFontCmap, loadFreqTable } = require('../scripts/v2/freq-subsets.js');
const { parseFontFaceBlocks } = require('../scripts/v2/css-optimizer.js');

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_OUT_ROOT = '/tmp/wave-p1-lane-a-test';
const SUMMARY_JSON_PATH = process.env.V2_BENCH_SUMMARY_PATH || '';

const TARGET_FONTS = [
  {
    slug: 'Syhtcjk',
    family: 'wenfeng-syhtcjk',
    input: './fonts/Syhtcjk/Regular.ttf',
    expectedNameIds: [0, 1, 2, 4, 5, 6, 13, 14],
    viaCli: true,
  },
  {
    slug: 'syhtcn',
    family: 'wenfeng-syhtcn',
    input: './fonts/syhtcn/SourceHanSansCN-Regular.otf',
    expectedNameIds: [0, 1, 2, 4, 5, 6, 13, 14],
    viaCli: false,
  },
  {
    slug: 'Ddjbt',
    family: 'wenfeng-ddjbt',
    input: './fonts/Ddjbt/Regular.ttf',
    expectedNameIds: [0, 1, 2, 4, 5, 6],
    viaCli: false,
  },
];

// Construct an authentic Chinese web homepage sample containing exact 352 unique CJK characters
function buildShortPageCodepoints() {
  const seedProse =
    '文风字体是面向中文互联网与数字出版场景打造的高性能开源字体分发服务，提供思源黑体、思源宋体、霞鹜文楷、阿里巴巴普惠体与钉钉进步体等正版免费商用字库。' +
    '在现代网页排版中，全量中文字体往往体积庞大，传统按编码顺序粗粒度切分会让访客在打开首页、文章列表、产品导航、技术博客与阅读卡片时下载大量未使用的生僻字形。' +
    '通过结合现代汉语高频词序分桶、零布局抖动度量覆盖样式、短文件名重写与预压缩传输策略，浏览器只需拉取页面实际命中的少量高频分片即可迅速完成首屏渲染。' +
    '同时系统自动校准苹果苹方与微软雅黑降级字体的字宽缩放比例、上升部、下降部及行距参数，消除字体替换瞬间的段落重排与视觉跳动，兼顾版权许可合规与跨终端阅读体验。' +
    '无论是个人独立站点、企业门户、开发文档、电子商务商城还是古籍文献数字馆藏，均可按站点语种按需挂载轻量子集，显著降低源站回源带宽与边缘节点流量开销。' +
    '2026 WindFonts CDN Performance Suite - Fast, Compliant, Zero-CLS CJK Typography (v2.0).';

  const freq = loadFreqTable();
  const cjkSet = new Set();
  const outChars = [];

  for (const ch of seedProse) {
    const cp = ch.codePointAt(0);
    if (cp >= 0x4e00 && cp <= 0x9fff) {
      if (cjkSet.size >= 352 && !cjkSet.has(cp)) continue;
      cjkSet.add(cp);
    }
    outChars.push(ch);
  }

  // Deterministically pad from modern Chinese everyday vocabulary if needed to reach exact 352 unique CJK chars
  let cursor = 0;
  while (cjkSet.size < 352 && cursor < freq.simplifiedCodepoints.length) {
    const cp = freq.simplifiedCodepoints[cursor];
    cursor += 3; // realistic Zipf stride across everyday vocabulary (ranks 1..1050)
    if (cp >= 0x4e00 && cp <= 0x9fff && !cjkSet.has(cp)) {
      cjkSet.add(cp);
      outChars.push(String.fromCodePoint(cp));
    }
  }

  assert.equal(cjkSet.size, 352, 'Short page corpus must have exactly 352 unique CJK characters');
  return new Set(outChars.map((ch) => ch.codePointAt(0)));
}

function simulatePageDownload(outDir, pageCodepoints) {
  const cssText = fs.readFileSync(path.join(outDir, 'result.css'), 'utf8');
  const blocks = parseFontFaceBlocks(cssText);
  let totalBytes = 0;
  let requests = 0;
  for (const block of blocks) {
    if (block.codepoints.some((cp) => pageCodepoints.has(cp))) {
      totalBytes += fs.statSync(path.join(outDir, block.originalFile)).size;
      requests++;
    }
  }
  return { totalBytes, requests };
}

function verifyWoff2WithFontTools(woffPath) {
  const pyScript = [
    'import json, sys',
    'from fontTools.ttLib import TTFont',
    'tt = TTFont(sys.argv[1])',
    'nids = sorted({r.nameID for r in tt["name"].names if r.toUnicode().strip()})',
    'gsub = sorted({r.FeatureTag for r in tt["GSUB"].table.FeatureList.FeatureRecord}) if "GSUB" in tt else []',
    'gpos = sorted({r.FeatureTag for r in tt["GPOS"].table.FeatureList.FeatureRecord}) if "GPOS" in tt else []',
    'print(json.dumps({"nameIds": nids, "features": sorted(set(gsub + gpos)), "cmapCount": len(tt.getBestCmap())}))',
  ].join('; ');
  const out = execFileSync('python3', ['-c', pyScript, woffPath], { encoding: 'utf8' });
  return JSON.parse(out.trim());
}

describe('fonts-packages v2 frequency sharding & zero-jitter CSS pipeline', () => {
  const shortPageCps = buildShortPageCodepoints();
  const collectedMetrics = [];

  before(() => {
    fs.rmSync(TEST_OUT_ROOT, { recursive: true, force: true });
    fs.mkdirSync(TEST_OUT_ROOT, { recursive: true });
  });

  after(() => {
    if (SUMMARY_JSON_PATH) {
      fs.mkdirSync(path.dirname(SUMMARY_JSON_PATH), { recursive: true });
      fs.writeFileSync(SUMMARY_JSON_PATH, JSON.stringify(collectedMetrics, null, 2) + '\n', 'utf8');
    }
    fs.rmSync(TEST_OUT_ROOT, { recursive: true, force: true });
    assert.equal(fs.existsSync(TEST_OUT_ROOT), false, 'Temporary test directory must be cleaned up');
  });

  for (const target of TARGET_FONTS) {
    it(`builds, compresses, and verifies ${target.slug} with >=20% short-page savings`, async () => {
      const resolvedInput = resolveInputFontPath(target.input);
      const v2OutDir = path.join(TEST_OUT_ROOT, `${target.slug.toLowerCase()}-v2`);
      const baseOutDir = path.join(TEST_OUT_ROOT, `${target.slug.toLowerCase()}-base70k`);

      if (target.viaCli) {
        execFileSync(
          process.execPath,
          [
            path.join(ROOT_DIR, 'scripts/build-v2-freq.js'),
            '--font', target.slug,
            '--input', target.input,
            '--out', v2OutDir,
            '--family', target.family,
          ],
          { cwd: ROOT_DIR, stdio: 'pipe' }
        );
      } else {
        await buildV2FontPackage({
          font: target.slug,
          input: target.input,
          out: v2OutDir,
          family: target.family,
          silent: true,
        });
      }

      // Build 70 KB default baseline for A/B short-page download comparison
      fs.mkdirSync(baseOutDir, { recursive: true });
      await fontSplit({
        input: fs.readFileSync(resolvedInput),
        outDir: baseOutDir,
        chunkSize: 70 * 1024,
        languageAreas: true,
        testHtml: false,
        reporter: false,
        silent: true,
        renameOutputFont: '[index].[ext]',
      });

      const manifest = JSON.parse(fs.readFileSync(path.join(v2OutDir, 'manifest-v2.json'), 'utf8'));
      const cssBuf = fs.readFileSync(path.join(v2OutDir, 'result.css'));
      const gzBuf = fs.readFileSync(path.join(v2OutDir, 'result.css.gz'));
      const brBuf = fs.readFileSync(path.join(v2OutDir, 'result.css.br'));

      // 1. CSS pre-compression integrity & hard size budgets (gz <= 30 KB, br <= 24 KB)
      assert.equal(zlib.gunzipSync(gzBuf).equals(cssBuf), true, 'Gzip CSS must decompress losslessly');
      assert.equal(zlib.brotliDecompressSync(brBuf).equals(cssBuf), true, 'Brotli CSS must decompress losslessly');
      assert.ok(gzBuf.length <= 30 * 1024, `${target.slug} result.css.gz (${gzBuf.length} B) must be <= 30 KB`);
      assert.ok(brBuf.length <= 24 * 1024, `${target.slug} result.css.br (${brBuf.length} B) must be <= 24 KB`);

      // 2. Short base36 filenames & fallback @font-face injection
      const woffFiles = fs.readdirSync(v2OutDir).filter((f) => f.endsWith('.woff2'));
      assert.equal(woffFiles.length, manifest.sharding.chunkCount);
      for (const wf of woffFiles) {
        assert.match(wf, /^[0-9a-z]{1,3}\.woff2$/, `Chunk filename ${wf} must be 1-3 char base36`);
      }
      const cssStr = cssBuf.toString('utf8');
      assert.ok(cssStr.includes(`font-family:"${target.family} Fallback"`), 'Fallback @font-face must be injected');
      assert.ok(cssStr.includes('url(0.woff2)'), 'Base chunk 0.woff2 must be referenced');

      // 3. Zero lost characters vs raw source font cmap
      const rawSourceCmap = readFontCmap(fs.readFileSync(resolvedInput));
      const expectedCharCount = Array.from(rawSourceCmap.keys()).filter((cp) => cp > 0).length;
      assert.equal(manifest.compliance.sourceCharCount, expectedCharCount);
      assert.equal(manifest.compliance.woff2CoveredCharCount, expectedCharCount);
      assert.ok(manifest.compliance.cssCoveredCharCount >= expectedCharCount);
      assert.equal(manifest.compliance.lostCharCount, 0);

      // 4. OFL copyright & license Name IDs preserved (independent fontTools verification)
      for (const reqId of target.expectedNameIds) {
        assert.ok(
          manifest.compliance.preservedNameIds.includes(reqId),
          `${target.slug} manifest must preserve Name ID ${reqId}`
        );
      }
      const sampleFiles = ['0.woff2', `${Math.floor(woffFiles.length / 2).toString(36)}.woff2`, `${(woffFiles.length - 1).toString(36)}.woff2`];
      for (const sf of sampleFiles) {
        const ftInfo = verifyWoff2WithFontTools(path.join(v2OutDir, sf));
        for (const reqId of target.expectedNameIds) {
          assert.ok(ftInfo.nameIds.includes(reqId), `${target.slug}/${sf} missing OFL Name ID ${reqId}`);
        }
        assert.equal(ftInfo.features.includes('vert'), false, 'Horizontal mode should strip vert feature');
      }

      // 5. Metric Override range & non-NaN validation
      const ov = manifest.metricOverride.overrides;
      assert.ok(Number.isFinite(ov.sizeAdjustPct), 'size-adjust must be finite');
      assert.ok(ov.sizeAdjustPct >= 70 && ov.sizeAdjustPct <= 130, `size-adjust (${ov.sizeAdjustPct}%) must be within 70%-130%`);
      assert.ok(Number.isFinite(ov.ascentOverridePct) && ov.ascentOverridePct > 0, 'ascent-override must be positive finite');
      assert.ok(Number.isFinite(ov.descentOverridePct) && ov.descentOverridePct > 0, 'descent-override must be positive finite');
      assert.ok(Number.isFinite(ov.lineGapOverridePct) && ov.lineGapOverridePct >= 0, 'line-gap-override must be non-negative finite');

      // 6. Short-page (352 unique CJK chars) download savings >= 20% vs 70 KB baseline
      const baseDl = simulatePageDownload(baseOutDir, shortPageCps);
      const v2Dl = simulatePageDownload(v2OutDir, shortPageCps);
      const savingsRatio = 1 - v2Dl.totalBytes / baseDl.totalBytes;
      const savingsPct = Number((savingsRatio * 100).toFixed(2));
      assert.ok(
        savingsPct >= 20,
        `${target.slug} short-page savings (${savingsPct}%) must be >= 20% (base=${baseDl.totalBytes}, v2=${v2Dl.totalBytes})`
      );

      collectedMetrics.push({
        slug: target.slug,
        family: target.family,
        sourceBytes: manifest.font.sourceBytes,
        sourceChars: expectedCharCount,
        chunkCount: manifest.sharding.chunkCount,
        totalWoff2Bytes: manifest.sharding.totalWoff2Bytes,
        avgChunkKb: Number((manifest.sharding.avgChunkBytes / 1024).toFixed(2)),
        rawCssBeforeOptKb: Number((manifest.css.rawBeforeOptBytes / 1024).toFixed(2)),
        minifiedCssKb: Number((cssBuf.length / 1024).toFixed(2)),
        gzipCssBytes: gzBuf.length,
        gzipCssKb: Number((gzBuf.length / 1024).toFixed(2)),
        brotliCssBytes: brBuf.length,
        brotliCssKb: Number((brBuf.length / 1024).toFixed(2)),
        metricOverride: ov,
        pingfangSC: manifest.metricOverride.baselines.pingfangSC,
        microsoftYaHei: manifest.metricOverride.baselines.microsoftYaHei,
        preservedNameIds: manifest.compliance.preservedNameIds,
        retainedFeatures: manifest.compliance.retainedFeatures,
        shortPageBaseKb: Number((baseDl.totalBytes / 1024).toFixed(2)),
        shortPageBaseReqs: baseDl.requests,
        shortPageV2Kb: Number((v2Dl.totalBytes / 1024).toFixed(2)),
        shortPageV2Reqs: v2Dl.requests,
        shortPageSavingsPct: savingsPct,
      });
    });
  }

  it('preserves vert/vrt2 OpenType features when --vertical ancient/calligraphy mode is enabled', async () => {
    const vertOutDir = path.join(TEST_OUT_ROOT, 'syhtcn-vertical');
    const res = await buildV2FontPackage({
      font: 'syhtcn',
      input: './fonts/syhtcn/SourceHanSansCN-Regular.otf',
      out: vertOutDir,
      family: 'wenfeng-syhtcn-vert',
      vertical: true,
      silent: true,
    });

    assert.equal(res.manifest.compliance.layoutMode, 'vertical');
    assert.ok(res.manifest.compliance.retainedFeatures.includes('vert'), 'Vertical mode must preserve vert feature');
    assert.ok(res.manifest.compliance.retainedFeatures.includes('vrt2'), 'Vertical mode must preserve vrt2 feature');
    const ft0 = verifyWoff2WithFontTools(path.join(vertOutDir, '0.woff2'));
    assert.ok(ft0.features.includes('vert'), 'Unpacked punctuation WOFF2 chunk must retain vert feature in --vertical mode');
  });
});
