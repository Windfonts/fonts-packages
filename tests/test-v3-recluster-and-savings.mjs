import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildV2FontPackage, resolveInputFontPath } = require('../scripts/build-v2-freq.js');
const { buildParetoSubsets } = require('../scripts/v2/algo-pareto.js');
const { loadChunkIndex, simulateStaticTransfer } = require('../scripts/v2/bench-sim-helpers.js');
const {
  anonymizeClientToken,
  parseEdgeLogLine,
  aggregateEdgeSessions,
  mineEdgeCooccurrence,
} = require('../scripts/v2/mine-edge-cooccur.js');
const {
  estimateCjkToScSavings,
  formatSavingsMarkdown,
} = require('../scripts/v2/estimate-cjk-to-sc-savings.js');

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_OUT = `/tmp/wf-v3-recluster-savings-test-${process.pid}`;

function formatClfTime(ms) {
  const d = new Date(ms);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getUTCDate())}/${months[d.getUTCMonth()]}/${d.getUTCFullYear()}:${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +0000`;
}

describe('Gold-Standard F2: Edge-log co-occurrence reclustering & syhtcjk->syhtcn savings estimator', () => {
  before(() => {
    fs.rmSync(TEST_OUT, { recursive: true, force: true });
    fs.mkdirSync(TEST_OUT, { recursive: true });
  });

  after(() => {
    fs.rmSync(TEST_OUT, { recursive: true, force: true });
    assert.equal(fs.existsSync(TEST_OUT), false);
  });

  it('anonymizes raw IPs, filters bots/4xx, and groups (client_hash, 10s window, font_slug) sessions', () => {
    const t0 = Date.parse('2026-12-06T10:00:00Z');
    const rawIp = '198.51.100.42';
    const lines = [
      // Session 1 for syhtcjk (0s, +3s, +9s -> merged within 10s window; duplicate 0.woff2 deduplicated)
      `${rawIp} - - [${formatClfTime(t0)}] "GET /v2/syhtcjk/Regular/0.woff2 HTTP/2.0" 200 13400 "https://a.example/" "Mozilla/5.0" cache=HIT host=cn.windfonts.com rt=0.001 urt=-`,
      `${rawIp} - - [${formatClfTime(t0 + 3000)}] "GET /v2/syhtcjk/Regular/1.woff2 HTTP/2.0" 200 52100 "https://a.example/" "Mozilla/5.0" cache=HIT host=cn.windfonts.com rt=0.002 urt=-`,
      `${rawIp} - - [${formatClfTime(t0 + 4000)}] "GET /v2/syhtcjk/Regular/0.woff2 HTTP/2.0" 304 0 "https://a.example/" "Mozilla/5.0" cache=HIT host=cn.windfonts.com`,
      `${rawIp} - - [${formatClfTime(t0 + 9500)}] "GET /wenfeng/fonts-v2/syhtcjk/Regular/c.woff2 HTTP/2.0" 200 18200 "https://a.example/" "Mozilla/5.0"`,
      // Same client +15s -> splits into Session 2
      `${rawIp} - - [${formatClfTime(t0 + 15000)}] "GET /v2/syhtcjk/Regular/2.woff2 HTTP/2.0" 200 48900 "https://a.example/p2" "Mozilla/5.0" cache=MISS host=cn.windfonts.com`,
      // Different font_slug at same timestamp -> isolated session
      `${rawIp} - - [${formatClfTime(t0 + 2000)}] "GET /v2/ddjbt/Regular/0.woff2 HTTP/2.0" 200 11200 "https://a.example/" "Mozilla/5.0"`,
      // Pre-anonymized JSON line
      JSON.stringify({ client_hash: 'anon_abcdef0123456789', ts: t0 + 1000, uri: '/v2/syhtcjk/Regular/5.woff2', status: 200, bytes: 16400, ua: 'Mozilla/5.0' }),
      // Filtered bot & 403/444 lines
      `203.0.113.77 - - [${formatClfTime(t0 + 1000)}] "GET /v2/syhtcjk/Regular/1.woff2 HTTP/1.1" 403 6283 "-" "Mozilla/5.0 (compatible; YisouSpider/5.0)" cache=- host=cn.windfonts.com`,
      `203.0.113.88 - - [${formatClfTime(t0 + 2000)}] "GET /v2/syhtcjk/Regular/1.woff2 HTTP/1.1" 444 0 "-" "Mozilla/5.0"`,
      `114.218.49.57 - - [${formatClfTime(t0 + 2500)}] "GET /v2/syhtcjk/Regular/1.woff2 HTTP/1.1" 200 52100 "-" "curl/8.7.1"`,
    ];

    const single = parseEdgeLogLine(lines[0]);
    assert.equal(single.status, 'ok');
    assert.equal(single.event.clientHash, anonymizeClientToken(rawIp));
    assert.equal(single.event.clientHash.includes(rawIp), false, 'Raw IP must never appear in clientHash');

    const aggAll = aggregateEdgeSessions(lines, { windowSec: 10 });
    assert.equal(aggAll.skippedBotLines, 2);
    assert.equal(aggAll.skippedStatusLines, 1);
    assert.equal(aggAll.sessions.length, 4);

    const aggCjk = aggregateEdgeSessions(lines, { windowSec: 10, fontSlug: 'syhtcjk' });
    assert.equal(aggCjk.sessions.length, 3);
    const firstSession = aggCjk.sessions.find((s) => s.chunks.length === 3);
    assert.ok(firstSession, 'Expected merged 3-chunk session within 10s window');
    assert.deepEqual(firstSession.chunks.slice().sort(), ['0.woff2', '1.woff2', 'c.woff2']);
    assert.equal(JSON.stringify(aggAll).includes(rawIp), false, 'Zero raw IP leakage in aggregated output');
  });

  it('mines co-occurrence overrides via CLI, keeps default v3_pareto 100% unchanged, and compresses transfer >= 5% with zero lost chars', async () => {
    const fontPath = resolveInputFontPath('./fonts/syhtcn/SourceHanSansCN-Regular.otf');
    const rawBuf = fs.readFileSync(fontPath);
    const snapBefore = buildParetoSubsets(rawBuf);

    const baseDir = path.join(TEST_OUT, 'syhtcn-base');
    const optDir = path.join(TEST_OUT, 'syhtcn-reclustered');
    const baseBuilt = await buildV2FontPackage({
      font: 'syhtcn',
      input: fontPath,
      out: baseDir,
      family: 'wenfeng-syhtcn',
      algo: 'v3_pareto',
      silent: true,
    });
    assert.equal(baseBuilt.manifest.compliance.lostCharCount, 0);
    assert.ok(Array.isArray(baseBuilt.manifest.chunks) && baseBuilt.manifest.chunks.length === baseBuilt.manifest.sharding.chunkCount);

    const baseIdx = loadChunkIndex(baseDir);
    const domainPages = [
      '云原生边缘加速控制台：节点健康探针、缓存命中率、回源带宽限流阈值、证书续签工单与告警订阅管理。¥299',
      '分布式存储引擎调优：固态盘异步刷盘、布隆过滤器、环形页帧缓冲、令牌桶限速器与套接字连接池监控。',
      '收银台订单结算：顺丰特快包邮、春季优惠礼券抵扣、增值税电子普通发票抬头校验与微信扫码快捷支付。',
      '开源网页字体按需加载指南：高频词序分桶、苹方与雅黑度量校准参数、预压缩样式表与不可变强缓存策略。',
      '接口签名校验参考：幂等投递标识、重放攻击防护窗口、指数退避重试队列与十六进制消息认证码验签工具。',
      '集装箱码头绿色智能调度：海上风电出力预测、磷酸铁锂液冷储能舱、飞轮调频机组与数字孪生排产看板。',
      '微服务连接池排障实录：慢查询未提交事务、容器健康探针握手开销、空闲套接字回收与事务级连接复用代理。',
      '多字重排版样张预览：纤细体至特粗体阶梯、字怀敞亮、撇捺利落、直角引号与书名号挤压间距测试。¥1,980',
    ];
    const recurringVerticalTerms = [
      '璀璨穹窿麒麟鲲鹏琥珀琉璃翡翠珊瑚玳瑁玛瑙璎珞',
      '阈值幂等套接字吞吐量火焰图拓扑禅让惰性淘汰令牌桶',
      '优惠券收银台驿站纳税人识别号增值税抵扣顺丰包邮',
    ];

    const trainPages = [];
    const evalPages = [];
    for (let i = 0; i < 72; i++) {
      const txt = domainPages[i % domainPages.length] + recurringVerticalTerms[i % recurringVerticalTerms.length];
      trainPages.push(new Set(Array.from(txt, (c) => c.codePointAt(0))));
    }
    for (let i = 0; i < 24; i++) {
      const txt = domainPages[(i + 1) % domainPages.length] + recurringVerticalTerms[i % recurringVerticalTerms.length] + ` · 第${i + 1}期周报`;
      evalPages.push(new Set(Array.from(txt, (c) => c.codePointAt(0))));
    }

    const logFile = path.join(TEST_OUT, 'windfonts-edge.access.log');
    const overrideFile = path.join(TEST_OUT, 'syhtcn-cooccur-override.json');
    const diagFile = path.join(TEST_OUT, 'syhtcn-diag.json');
    const logLines = [];
    const startEpoch = Date.parse('2026-12-06T12:00:00Z');

    trainPages.forEach((cpSet, sIdx) => {
      const ip = `203.0.113.${(sIdx % 45) + 10}`;
      const sessionStart = startEpoch + sIdx * 20000;
      let offsetMs = 0;
      for (const ch of baseIdx) {
        let hit = false;
        for (const cp of cpSet) {
          if (ch.cpSet.has(cp)) { hit = true; break; }
        }
        if (hit) {
          offsetMs = Math.min(8500, offsetMs + 120);
          logLines.push(
            `${ip} - - [${formatClfTime(sessionStart + offsetMs)}] "GET /v2/syhtcn/Regular/${ch.file} HTTP/2.0" 200 ${ch.bytes} "https://portal.example/page/${sIdx}" "Mozilla/5.0" cache=HIT host=cn.windfonts.com rt=0.001 urt=-`
          );
        }
      }
    });
    fs.writeFileSync(logFile, logLines.join('\n') + '\n', 'utf8');

    // Run mine-edge-cooccur.js via CLI
    execFileSync(
      process.execPath,
      [
        path.join(ROOT_DIR, 'scripts/v2/mine-edge-cooccur.js'),
        '--log', logFile,
        '--manifest', path.join(baseDir, 'manifest-v2.json'),
        '--top-n', '6',
        '--out', overrideFile,
        '--report-json', diagFile,
      ],
      { cwd: ROOT_DIR, stdio: 'pipe' }
    );

    const diag = JSON.parse(fs.readFileSync(diagFile, 'utf8'));
    assert.equal(diag.summary.sessionCount, 72);
    assert.ok(diag.summary.promotedCount > 0, 'Must promote active trigger codepoints from high-waste Band-3 slices');
    assert.ok(diag.summary.pairBoostCount > 100, 'Must generate incremental co-occurrence pair boosts');
    assert.ok(diag.diagnostics.topHighWasteChunks.length > 0);
    assert.equal(diag.diagnostics.topHighWasteChunks[0].tier, 'band3-tail');
    assert.ok(diag.diagnostics.topHighWasteChunks[0].wasteRatio > 0.9);
    assert.ok(diag.diagnostics.topPairedChunks.length > 0);
    assert.ok(diag.diagnostics.topPairedChunks[0].jaccard >= 0.8);

    // Verify algo-pareto.js CLI supports --cooccur-override directly
    const algoCliOut = execFileSync(
      process.execPath,
      [
        path.join(ROOT_DIR, 'scripts/v2/algo-pareto.js'),
        '--input', fontPath,
        '--cooccur-override', overrideFile,
        '--json',
      ],
      { cwd: ROOT_DIR, encoding: 'utf8' }
    );
    const algoStats = JSON.parse(algoCliOut);
    assert.equal(algoStats.cooccurOverrideApplied, true);
    assert.equal(algoStats.sourceCharCount, 30926);

    // Verify default buildParetoSubsets without --cooccur-override remains 100% byte-identical
    const snapAfter = buildParetoSubsets(rawBuf);
    assert.deepEqual(snapAfter.subsets, snapBefore.subsets, 'Default v3_pareto without --cooccur-override must be 100% unchanged');

    // Rebuild package via build-v2-freq.js CLI with --cooccur-override
    execFileSync(
      process.execPath,
      [
        path.join(ROOT_DIR, 'scripts/build-v2-freq.js'),
        '--font', 'syhtcn',
        '--input', fontPath,
        '--out', optDir,
        '--family', 'wenfeng-syhtcn',
        '--algo', 'v3_pareto',
        '--cooccur-override', overrideFile,
      ],
      { cwd: ROOT_DIR, stdio: 'pipe' }
    );

    const optManifest = JSON.parse(fs.readFileSync(path.join(optDir, 'manifest-v2.json'), 'utf8'));
    assert.equal(optManifest.compliance.lostCharCount, 0);
    assert.equal(optManifest.compliance.woff2CoveredCharCount, 30926);
    assert.equal(optManifest.sharding.cooccurOverride, 'syhtcn-cooccur-override.json');
    assert.ok(optManifest.sharding.chunkCount <= 195);
    assert.ok(optManifest.css.brotliBytes <= 14.5 * 1024);

    const optIdx = loadChunkIndex(optDir);
    let baseTotal = 0;
    let optTotal = 0;
    for (const cpSet of evalPages) {
      baseTotal += simulateStaticTransfer(baseIdx, baseBuilt.manifest.css.brotliBytes, cpSet).totalTransferBytes;
      optTotal += simulateStaticTransfer(optIdx, optManifest.css.brotliBytes, cpSet).totalTransferBytes;
    }
    const extraSavingsPct = (1 - optTotal / baseTotal) * 100;
    assert.ok(
      extraSavingsPct >= 5.0,
      `Reclustered v3_pareto must achieve >= 5% extra transfer savings on held-out pages (got ${extraSavingsPct.toFixed(2)}%)`
    );
  });

  it('quantifies syhtcjk -> syhtcn + v3_pareto + windfonts-subsetd savings across 30%/50%/70%/90% tiers in JSON & Markdown', () => {
    const report = estimateCjkToScSavings({
      manifestPath: path.join(ROOT_DIR, 'config/v2-rollout-wave1.json'),
    });
    assert.equal(report.scenarios.length, 4);
    assert.deepEqual(report.scenarios.map((s) => s.mainlandMigrationRatio), [0.3, 0.5, 0.7, 0.9]);
    assert.equal(report.baseline.pricingCnyPerGb.cn, 0.18);
    assert.equal(report.baseline.pricingCnyPerGb.hk, 0.26);
    assert.ok(report.baseline.fonts.syhtcjk.sourceMiB > 14 && report.baseline.fonts.syhtcn.sourceMiB < 9);

    for (let i = 0; i < report.scenarios.length; i++) {
      const s = report.scenarios[i];
      const d = s.directMigratedCohort;
      assert.ok(d.dailySavedGb > 0 && d.monthlySavedGb > d.dailySavedGb * 29);
      assert.equal(d.costSaved.cnOnlyCny, Number((d.monthlySavedGb * 0.18).toFixed(2)));
      assert.equal(d.costSaved.hkOnlyCny, Number((d.monthlySavedGb * 0.26).toFixed(2)));
      assert.ok(s.fullPoolWithRemainingPareto.monthlySavedGb > d.monthlySavedGb);
      if (i > 0) {
        assert.ok(d.monthlySavedGb > report.scenarios[i - 1].directMigratedCohort.monthlySavedGb);
      }
    }

    // Verify edge-summary ingestion (AdminCDN top_hosts_24h format) & CLI --json / Markdown
    const customEdgePath = path.join(TEST_OUT, 'edge-summary.json');
    fs.writeFileSync(
      customEdgePath,
      JSON.stringify({
        top_hosts_24h: [
          { host: 'cn.windfonts.com', region_group: 'cn', gb_24h: 58.0 },
          { host: 'cn.windfonts.com', region_group: 'hk', gb_24h: 2.0 },
        ],
      }),
      'utf8'
    );
    const cliJson = JSON.parse(
      execFileSync(
        process.execPath,
        [
          path.join(ROOT_DIR, 'scripts/v2/estimate-cjk-to-sc-savings.js'),
          '--edge-summary', customEdgePath,
          '--json',
        ],
        { cwd: ROOT_DIR, encoding: 'utf8' }
      )
    );
    assert.equal(cliJson.baseline.dailyValidFontTrafficGb, 60);
    assert.equal(cliJson.baseline.hkRegionTrafficShare, 0.0333);

    const md = formatSavingsMarkdown(report);
    assert.ok(md.includes('30%') && md.includes('50%') && md.includes('70%') && md.includes('90%'));
    assert.ok(md.includes('0.18 CNY/GB') && md.includes('0.26 CNY/GB'));
  });
});
