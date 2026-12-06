import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  SUPPORTED_ALGOS,
  DEFAULT_ALGO,
  buildV2FontPackage,
  resolveInputFontPath,
} = require('../scripts/build-v2-freq.js');
const { extractGlyphWeights } = require('../scripts/v2/glyph-weights.js');
const { buildV4OptSubsets } = require('../scripts/v2/algo-v4-opt.js');
const { formatUnicodeRange, parseUnicodeRange, parseFontFaceBlocks } = require('../scripts/v2/css-optimizer.js');
const { loadChunkIndex, simulateStaticTransfer, loadGoogleFontsBaseline } = require('../scripts/v2/bench-sim-helpers.js');

const ROOT_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const CORPUS_PATH = path.join(ROOT_DIR, 'config/gold-benchmark-corpus.json');
const TEST_OUT = `/tmp/wf-v4-opt-algo-test-${process.pid}`;

function assertExactPartition(plan, label) {
  const seen = new Set();
  let total = 0;
  for (const sub of plan.subsets) {
    assert.ok(sub.length > 0, `${label}: empty subset found`);
    for (const cp of sub) {
      assert.ok(!seen.has(cp), `${label}: duplicate codepoint U+${cp.toString(16)}`);
      seen.add(cp);
      total++;
    }
  }
  assert.equal(total, plan.sourceCodepoints.size, `${label}: assigned count mismatch`);
  for (const cp of plan.sourceCodepoints) {
    assert.ok(seen.has(cp), `${label}: lost codepoint U+${cp.toString(16)}`);
  }
}

describe('v4_opt frontier sharding, glyph weights, SA refiner & CSS hole-bridging safety', () => {
  before(() => {
    fs.rmSync(TEST_OUT, { recursive: true, force: true });
    fs.mkdirSync(TEST_OUT, { recursive: true });
  });

  after(() => {
    fs.rmSync(TEST_OUT, { recursive: true, force: true });
  });

  it('extracts deterministic positive glyph outline weights for both OTF/CFF and TTF/glyf', () => {
    const otfBuf = fs.readFileSync(resolveInputFontPath('./fonts/syhtcn/SourceHanSansCN-Regular.otf'));
    const ttfBuf = fs.readFileSync(resolveInputFontPath('./fonts/Ddjbt/Regular.ttf'));

    const cff1 = extractGlyphWeights(otfBuf);
    const cff2 = extractGlyphWeights(otfBuf);
    assert.equal(cff1.outlineFormat, 'cff');
    assert.ok(cff1.stats.mappedCodepoints > 25000);
    assert.ok(cff1.stats.meanCjkBytes > 50);
    assert.ok(cff1.stats.complexityRatioMaxToMin > 2.0);
    assert.equal(cff1.codepointWeights.get(0x4e00), cff2.codepointWeights.get(0x4e00));
    assert.ok(cff1.codepointWeights.get(0x9f99) > cff1.codepointWeights.get(0x4e00));
    assert.ok(cff1.estimateChunkWoff2Bytes([0x4e00, 0x7684, 0x4e2d]) > cff1.woff2Model.fixedChunkOverheadBytes);

    const glyf1 = extractGlyphWeights(ttfBuf);
    const glyf2 = extractGlyphWeights(ttfBuf);
    assert.equal(glyf1.outlineFormat, 'glyf');
    assert.ok(glyf1.stats.mappedCodepoints > 3000);
    assert.ok(glyf1.stats.meanCjkBytes > 50);
    for (const [, w] of glyf1.codepointWeights) {
      assert.ok(Number.isFinite(w) && w > 0, 'Every mapped glyph must have positive weight');
    }
    assert.equal(glyf1.codepointWeights.get(0x7684), glyf2.codepointWeights.get(0x7684));
  });

  it('produces zero lost/duplicate chars and deterministic SA output across runs', () => {
    assert.equal(DEFAULT_ALGO, 'v3_pareto', 'Default algorithm must remain v3_pareto');
    assert.ok(SUPPORTED_ALGOS.includes('v4_opt'));

    const otfBuf = fs.readFileSync(resolveInputFontPath('./fonts/syhtcn/SourceHanSansCN-Regular.otf'));
    const plan1 = buildV4OptSubsets(otfBuf);
    const plan2 = buildV4OptSubsets(otfBuf);

    assertExactPartition(plan1, 'syhtcn');
    assert.ok(plan1.stats.saAcceptedMoves > 0, 'SA refiner must accept improving moves');
    assert.equal(plan1.subsets.length, plan2.subsets.length);
    for (let i = 0; i < plan1.subsets.length; i++) {
      assert.deepEqual(plan1.subsets[i], plan2.subsets[i], `Subset ${i} must be deterministic`);
    }

    const cjkBuf = fs.readFileSync(resolveInputFontPath('./fonts/Syhtcjk/Regular.ttf'));
    const cjkPlan = buildV4OptSubsets(cjkBuf);
    assertExactPartition(cjkPlan, 'syhtcjk');
  });

  it('enforces css-optimizer v4_cmap_holes safety: never bridges across another slice or ASCII/unsafe codepoints', () => {
    const sliceA = [0x4e00, 0x4e05, 0x4e08];
    const sliceB = [0x4e03];
    const sourceCodepoints = new Set([...sliceA, ...sliceB, 0x0041, 0x0043]);

    const rangeA = formatUnicodeRange(sliceA, {
      rangeBridgeMode: 'v4_cmap_holes',
      sourceCodepoints,
    });
    const parsedA = new Set(parseUnicodeRange(rangeA));
    assert.ok(!parsedA.has(0x4e03), 'MUST NEVER bridge across codepoint assigned to another slice');
    assert.ok(parsedA.has(0x4e00) && parsedA.has(0x4e05) && parsedA.has(0x4e08));
    assert.ok(parsedA.has(0x4e06) && parsedA.has(0x4e07), 'Should bridge across unmapped CJK holes');

    // ASCII gap (0x42 unmapped) must NEVER bridge
    const asciiRange = formatUnicodeRange([0x0041, 0x0043], {
      rangeBridgeMode: 'v4_cmap_holes',
      sourceCodepoints,
    });
    const parsedAscii = new Set(parseUnicodeRange(asciiRange));
    assert.ok(!parsedAscii.has(0x0042), 'ASCII holes must never be bridged');

    // Protected unsafeUnmappedSet codepoint must block bridging
    const blockedRange = formatUnicodeRange([0x4e05, 0x4e08], {
      rangeBridgeMode: 'v4_cmap_holes',
      sourceCodepoints,
      unsafeUnmappedSet: new Set([0x4e06]),
    });
    const parsedBlocked = new Set(parseUnicodeRange(blockedRange));
    assert.ok(!parsedBlocked.has(0x4e06), 'unsafeUnmappedSet must block bridging');
  });

  it('meets strict slice/CSS budgets and strictly beats v3_pareto on 12-genre transfer without CSS collisions', async () => {
    const gf = loadGoogleFontsBaseline();
    const corpus = JSON.parse(fs.readFileSync(CORPUS_PATH, 'utf8'));
    const pages = corpus.pages.map((p) => ({
      weight: p.weight,
      cps: new Set(Array.from(p.text, (c) => c.codePointAt(0)).filter((c) => c > 0x1f)),
    }));

    const v3Dir = path.join(TEST_OUT, 'syhtcn-v3');
    const v4Dir = path.join(TEST_OUT, 'syhtcn-v4');
    const v3Res = await buildV2FontPackage({
      font: 'syhtcn', input: './fonts/syhtcn/SourceHanSansCN-Regular.otf',
      out: v3Dir, family: 'wenfeng-syhtcn', algo: 'v3_pareto', silent: true,
    });
    const v4Res = await buildV2FontPackage({
      font: 'syhtcn', input: './fonts/syhtcn/SourceHanSansCN-Regular.otf',
      out: v4Dir, family: 'wenfeng-syhtcn', algo: 'v4_opt', silent: true,
    });

    const m4 = v4Res.manifest;
    assert.equal(m4.compliance.lostCharCount, 0);
    assert.ok(m4.sharding.chunkCount <= 200, `syhtcn slices (${m4.sharding.chunkCount}) must be <= 200`);
    assert.ok(m4.css.brotliBytes <= 13.5 * 1024, `syhtcn css.br (${m4.css.brotliBytes} B) must be <= 13.5 KiB`);
    assert.ok(m4.css.brotliBytes < gf.brotliCssBytes, 'v4_opt css.br must beat Google Fonts v41');

    // Verify zero cross-slice overlap on mapped source codepoints in final result.css
    const cssText = fs.readFileSync(path.join(v4Dir, 'result.css'), 'utf8');
    const blocks = parseFontFaceBlocks(cssText);
    const plan = buildV4OptSubsets(fs.readFileSync(resolveInputFontPath('./fonts/syhtcn/SourceHanSansCN-Regular.otf')));
    const claimedMapped = new Set();
    for (const blk of blocks) {
      for (const cp of blk.codepoints) {
        if (!plan.sourceCodepoints.has(cp)) continue;
        assert.ok(!claimedMapped.has(cp), `Overlapping mapped codepoint U+${cp.toString(16)} in result.css`);
        claimedMapped.add(cp);
      }
    }

    const evalWeighted = (dir, cssBr) => {
      const idx = loadChunkIndex(dir);
      let wTot = 0;
      let wSum = 0;
      for (const p of pages) {
        wTot += simulateStaticTransfer(idx, cssBr, p.cps).totalTransferBytes * p.weight;
        wSum += p.weight;
      }
      return wTot / wSum;
    };
    const v3Mean = evalWeighted(v3Dir, v3Res.manifest.css.brotliBytes);
    const v4Mean = evalWeighted(v4Dir, m4.css.brotliBytes);
    assert.ok(v4Mean < v3Mean, `v4_opt wMean (${(v4Mean / 1024).toFixed(2)} KiB) must strictly beat v3_pareto (${(v3Mean / 1024).toFixed(2)} KiB)`);
  });

  it('builds cleanly via CLI scripts/build-v2-freq.js --algo v4_opt', () => {
    const cliOut = path.join(TEST_OUT, 'cli-ddjbt-v4');
    const stdout = execFileSync(
      'node',
      [
        path.join(ROOT_DIR, 'scripts/build-v2-freq.js'),
        '--font', 'ddjbt',
        '--input', './fonts/Ddjbt/Regular.ttf',
        '--out', cliOut,
        '--family', 'wenfeng-ddjbt',
        '--algo', 'v4_opt',
      ],
      { cwd: ROOT_DIR, encoding: 'utf8' }
    );
    assert.match(stdout, /\[OK\] ddjbt \(v4_opt,/);
    const manifest = JSON.parse(fs.readFileSync(path.join(cliOut, 'manifest-v2.json'), 'utf8'));
    assert.equal(manifest.sharding.algorithm, 'v4_opt');
    assert.equal(manifest.compliance.lostCharCount, 0);
    assert.ok(fs.existsSync(path.join(cliOut, 'result.css.br')));
  });
});
