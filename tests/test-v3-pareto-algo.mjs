import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  SUPPORTED_ALGOS,
  DEFAULT_ALGO,
  buildV2FontPackage,
} = require('../scripts/build-v2-freq.js');
const { loadChunkIndex, simulateStaticTransfer, loadGoogleFontsBaseline } = require('../scripts/v2/bench-sim-helpers.js');

const TEST_OUT = `/tmp/wf-v3-pareto-algo-test-${process.pid}`;

describe('v3_pareto algorithm selection & Pareto-dominance budgets', () => {
  before(() => {
    fs.rmSync(TEST_OUT, { recursive: true, force: true });
    fs.mkdirSync(TEST_OUT, { recursive: true });
  });

  after(() => {
    fs.rmSync(TEST_OUT, { recursive: true, force: true });
  });

  it('exposes v3_pareto as DEFAULT_ALGO alongside all legacy selectable algorithms', () => {
    assert.equal(DEFAULT_ALGO, 'v3_pareto');
    for (const algo of ['v3_pareto', 'v3_cooccur', 'v2_taper', 'v2_freq_flat']) {
      assert.ok(SUPPORTED_ALGOS.includes(algo), `SUPPORTED_ALGOS must include ${algo}`);
    }
  });

  it('builds all 4 algorithms cleanly with zero lost characters on compact font Ddjbt', async () => {
    for (const algo of SUPPORTED_ALGOS) {
      const outDir = path.join(TEST_OUT, `ddjbt-${algo}`);
      const res = await buildV2FontPackage({
        font: 'ddjbt',
        input: './fonts/Ddjbt/Regular.ttf',
        out: outDir,
        family: 'wenfeng-ddjbt',
        algo,
        silent: true,
      });
      assert.equal(res.manifest.sharding.algorithm, algo);
      assert.equal(res.manifest.compliance.lostCharCount, 0);
      assert.ok(res.manifest.sharding.chunkCount > 0);
    }
  });

  it('meets strict Pareto slice and CSS budgets on syhtcn and syhtcjk', async () => {
    const gf = loadGoogleFontsBaseline();
    for (const target of [
      { slug: 'syhtcn', input: './fonts/syhtcn/SourceHanSansCN-Regular.otf', family: 'wenfeng-syhtcn' },
      { slug: 'syhtcjk', input: './fonts/Syhtcjk/Regular.ttf', family: 'wenfeng-syhtcjk' },
    ]) {
      const outDir = path.join(TEST_OUT, `${target.slug}-pareto`);
      const res = await buildV2FontPackage({
        font: target.slug,
        input: target.input,
        out: outDir,
        family: target.family,
        algo: 'v3_pareto',
        silent: true,
      });
      const m = res.manifest;
      assert.equal(m.compliance.lostCharCount, 0);
      assert.ok(m.sharding.chunkCount <= 195, `${target.slug} slices (${m.sharding.chunkCount}) must be <= 195`);
      assert.ok(m.css.gzipBytes <= 28 * 1024, `${target.slug} css.gz (${m.css.gzipBytes} B) must be <= 28 KiB`);
      assert.ok(m.css.brotliBytes <= 14.5 * 1024, `${target.slug} css.br (${m.css.brotliBytes} B) must be <= 14.5 KiB`);
      assert.ok(m.css.brotliBytes < gf.brotliCssBytes, `${target.slug} css.br must strictly beat Google Fonts v41`);

      const idx = loadChunkIndex(outDir);
      const sample = new Set(Array.from('文风字体面向中文网站提供开源网页字体分发服务，2026年高性能零抖动体验。¥199', (c) => c.codePointAt(0)));
      const sim = simulateStaticTransfer(idx, m.css.brotliBytes, sample);
      assert.ok(sim.hitRequests <= 6, `${target.slug} short hero hitRequests (${sim.hitRequests}) must be <= 6`);
    }
  });
});
