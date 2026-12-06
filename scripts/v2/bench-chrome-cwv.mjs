#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const yargs = require('yargs/yargs');
const { hideBin } = require('yargs/helpers');
const { buildV2FontPackage, resolveInputFontPath } = require('../build-v2-freq.js');
const { loadGoogleFontsBaseline, buildGfSameFontPackage } = require('./bench-sim-helpers.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../..');
const CORPUS_PATH = path.join(ROOT_DIR, 'config/gold-benchmark-corpus.json');
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PW_PKG_JSON = '/Users/feibisi-studio/Projects/wpmind/package.json';
const MOBILE_4G = {
  offline: false,
  latency: 150,
  downloadThroughput: (1600 * 1024) / 8,
  uploadThroughput: (750 * 1024) / 8,
};

const loadPlaywright = () => (fs.existsSync(PW_PKG_JSON) ? createRequire(PW_PKG_JSON)('playwright') : require('playwright'));
const round = (v, d = 2) => Number(Number(v).toFixed(d));
const median = (arr) => {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

function buildLabPages() {
  const corpus = JSON.parse(fs.readFileSync(CORPUS_PATH, 'utf8'));
  const byId = Object.fromEntries(corpus.pages.map((p) => [p.id, p]));
  const pack = (id, name, title, body) => ({
    id, name, title,
    paragraphs: body.split('\n').filter(Boolean),
    charLength: Array.from(title + body).length,
  });
  return [
    pack('short_blog', '短博客 (~400字)', byId.tech_blog.heroText, Array.from(byId.tech_blog.text).slice(0, 405).join('')),
    pack('long_tech_doc', '长技术文档 (~1800字)', byId.wp_tutorial.heroText,
      [byId.tech_blog.text, byId.wp_tutorial.text, Array.from(byId.bilingual_api_doc.text).slice(0, 320).join('')].join('\n')),
    pack('ecommerce_landing', '电商着陆页 (~700字)', byId.short_landing.heroText,
      [byId.short_landing.text, Array.from(byId.woo_checkout.text).slice(0, 390).join('')].join('\n')),
  ];
}

function splitCriticalCssFor1Rtt(cssText, assetPrefix) {
  const blocks = cssText.match(/@font-face\{[^}]+\}/g) || [];
  const critical = [];
  const rest = [];
  const preloadFiles = [];
  for (const blk of blocks) {
    const m = /url\(([^)]+\.woff2)\)/.exec(blk);
    if (!m) {
      critical.push(blk);
    } else if (['0.woff2', '1.woff2', '2.woff2'].includes(m[1])) {
      critical.push(blk.replace(`url(${m[1]})`, `url(${assetPrefix}/${m[1]})`));
      preloadFiles.push(`${assetPrefix}/${m[1]}`);
    } else {
      rest.push(blk);
    }
  }
  const restBuf = Buffer.from(rest.join(''), 'utf8');
  return {
    criticalCss: critical.join(''),
    preloadFiles,
    restCssBuf: restBuf,
    restCssGz: zlib.gzipSync(restBuf, { level: 9 }),
    restCssBr: zlib.brotliCompressSync(restBuf, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT },
    }),
  };
}

function renderHtml(arm, pageDef) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const headLinks = arm.mode === '1rtt'
    ? [
      ...arm.preloadFiles.map((href) => `<link rel="preload" href="${href}" as="font" type="font/woff2" crossorigin fetchpriority="high">`),
      `<style>${arm.criticalCss}</style>`,
      `<link rel="stylesheet" href="/assets/${arm.id}/rest.css" media="print" onload="this.media='all'">`,
    ].join('\n  ')
    : `<link rel="stylesheet" href="/assets/${arm.id}/result.css">`;
  const paras = pageDef.paragraphs.map((p) => `<p>${esc(p)}</p>`).join('\n    ');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${esc(pageDef.name)} - ${arm.id}</title>
  ${headLinks}
  <style>body{margin:0;padding:16px;font-family:${arm.fontStack};font-size:16px;line-height:1.75;color:#111;background:#fff}
  main{max-width:680px;margin:0 auto}h1{font-size:24px;line-height:1.35;margin:0 0 12px;font-weight:400}
  .meta{font-size:13px;color:#555;margin-bottom:14px;padding-bottom:10px;border-bottom:1px solid #e5e7eb}
  .cta{display:inline-block;margin:10px 0 16px;padding:8px 14px;border:1px solid #111;border-radius:6px;font-size:14px}p{margin:0 0 14px}</style>
</head><body><main>
  <h1>${esc(pageDef.title)}</h1>
  <div class="meta">WindFonts CWV Lab · ${esc(pageDef.name)} · 2026-12-06</div>
  <div class="cta">立即体验 · 零布局抖动</div>
  ${paras}
</main></body></html>`;
}

function sendCompressed(res, enc, rawBuf, gzBuf, brBuf, commonHeaders) {
  const useBr = enc.includes('br') && brBuf;
  const useGz = !useBr && enc.includes('gzip') && gzBuf;
  const payload = useBr ? brBuf : (useGz ? gzBuf : rawBuf);
  const headers = { ...commonHeaders, 'Content-Type': 'text/css; charset=utf-8', 'Vary': 'Accept-Encoding', 'Content-Length': payload.length };
  if (useBr) headers['Content-Encoding'] = 'br';
  else if (useGz) headers['Content-Encoding'] = 'gzip';
  res.writeHead(200, headers);
  res.end(payload);
}

function createLabServer(armsById, pagesById) {
  return http.createServer((req, res) => {
    const urlPath = new URL(req.url, 'http://127.0.0.1').pathname;
    const enc = String(req.headers['accept-encoding'] || '');
    const common = { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' };

    const pMatch = /^\/page\/([^/]+)\/([^/]+)$/.exec(urlPath);
    if (pMatch) {
      const arm = armsById[pMatch[1]];
      const pageDef = pagesById[pMatch[2]];
      if (!arm || !pageDef) { res.writeHead(404); res.end('Not Found'); return; }
      const htmlBuf = Buffer.from(renderHtml(arm, pageDef), 'utf8');
      res.writeHead(200, { ...common, 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': htmlBuf.length });
      res.end(htmlBuf);
      return;
    }

    const aMatch = /^\/assets\/([^/]+)\/([^/]+)$/.exec(urlPath);
    if (aMatch) {
      const arm = armsById[aMatch[1]];
      const file = aMatch[2];
      if (!arm) { res.writeHead(404); res.end('Not Found'); return; }
      if (file === 'rest.css' && arm.restCssBuf) {
        sendCompressed(res, enc, arm.restCssBuf, arm.restCssGz, arm.restCssBr, common);
        return;
      }
      const fullPath = path.join(arm.dir, file);
      if (!fs.existsSync(fullPath)) { res.writeHead(404); res.end('Not Found'); return; }
      if (file.endsWith('.css')) {
        const br = fs.existsSync(`${fullPath}.br`) ? fs.readFileSync(`${fullPath}.br`) : null;
        const gz = fs.existsSync(`${fullPath}.gz`) ? fs.readFileSync(`${fullPath}.gz`) : null;
        sendCompressed(res, enc, fs.readFileSync(fullPath), gz, br, common);
        return;
      }
      if (file.endsWith('.woff2')) {
        const payload = fs.readFileSync(fullPath);
        res.writeHead(200, { ...common, 'Content-Type': 'font/woff2', 'Content-Length': payload.length });
        res.end(payload);
        return;
      }
    }
    res.writeHead(404);
    res.end('Not Found');
  });
}

async function measureSingleRun(browser, url) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, bypassCSP: true });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  await cdp.send('Network.emulateNetworkConditions', MOBILE_4G);

  const reqUrls = new Map();
  const wireBytesByUrl = new Map();
  cdp.on('Network.requestWillBeSent', (e) => reqUrls.set(e.requestId, e.request.url));
  cdp.on('Network.loadingFinished', (e) => {
    const u = reqUrls.get(e.requestId);
    if (u) wireBytesByUrl.set(u, (wireBytesByUrl.get(u) || 0) + (e.encodedDataLength || 0));
  });

  await page.addInitScript(() => {
    window.__cwv = { fcp: 0, lcp: 0, cls: 0 };
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) if (e.name === 'first-contentful-paint') window.__cwv.fcp = e.startTime;
      }).observe({ type: 'paint', buffered: true });
      new PerformanceObserver((list) => {
        const entries = list.getEntries();
        if (entries.length) window.__cwv.lcp = entries[entries.length - 1].startTime;
      }).observe({ type: 'largest-contentful-paint', buffered: true });
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) if (!e.hadRecentInput) window.__cwv.cls += e.value;
      }).observe({ type: 'layout-shift', buffered: true });
    } catch { /* ignore */ }
  });

  await page.goto(url, { waitUntil: 'load', timeout: 60000 });
  const navMetrics = await page.evaluate(async () => {
    await document.fonts.ready;
    // Wait briefly in case non-blocking rest.css swaps media='all' and triggers secondary font loads
    await new Promise((r) => setTimeout(r, 80));
    await document.fonts.ready;
    const fontReadyMs = performance.now();
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 150))));
    const paint = performance.getEntriesByName('first-contentful-paint')[0];
    return {
      fcpMs: window.__cwv.fcp || (paint ? paint.startTime : 0),
      lcpMs: window.__cwv.lcp || (paint ? paint.startTime : 0),
      cls: window.__cwv.cls,
      fontReadyMs,
    };
  });

  let fontRequests = 0;
  let fontBytes = 0;
  let cssBytes = 0;
  for (const [u, bytes] of wireBytesByUrl.entries()) {
    if (u.endsWith('.woff2')) { fontRequests++; fontBytes += bytes; }
    else if (u.endsWith('.css')) { cssBytes += bytes; }
  }
  await context.close();
  return {
    fcpMs: round(navMetrics.fcpMs, 1),
    lcpMs: round(navMetrics.lcpMs, 1),
    cls: round(navMetrics.cls, 4),
    fontReadyMs: round(navMetrics.fontReadyMs, 1),
    fontRequests,
    fontTransferKiB: round(fontBytes / 1024, 2),
    cssTransferKiB: round(cssBytes / 1024, 2),
  };
}

export async function runChromeCwvLab(options = {}) {
  const runsPerArm = Number(options.runs || 3);
  const workDir = `/tmp/wf-chrome-cwv-${process.pid}`;
  const inputPath = resolveInputFontPath('./fonts/syhtcn/SourceHanSansCN-Regular.otf');
  const gfBaseline = loadGoogleFontsBaseline();
  const pages = buildLabPages();
  const pagesById = Object.fromEntries(pages.map((p) => [p.id, p]));

  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });

  let server;
  let browser;
  try {
    const gfDir = path.join(workDir, 'gf_noto_v41');
    const v3Dir = path.join(workDir, 'v3_pareto');
    const v4Dir = path.join(workDir, 'v4_opt');

    await buildGfSameFontPackage({ inputPath, fontSlug: 'syhtcn', familyName: 'WF-GF-V41', vertical: false, outDir: gfDir, gfBaseline });
    await buildV2FontPackage({ font: 'syhtcn', input: inputPath, out: v3Dir, family: 'WF-V3-Pareto', algo: 'v3_pareto', silent: true });
    await buildV2FontPackage({ font: 'syhtcn', input: inputPath, out: v4Dir, family: 'WF-V4-Opt', algo: 'v4_opt', silent: true });

    const split1Rtt = splitCriticalCssFor1Rtt(fs.readFileSync(path.join(v4Dir, 'result.css'), 'utf8'), '/assets/v4_opt_1rtt');
    const arms = [
      { id: 'gf_noto_v41', label: 'Google Fonts Noto Sans SC v41', dir: gfDir, mode: 'link', fontStack: '"WF-GF-V41", sans-serif' },
      { id: 'v3_pareto', label: 'WindFonts v3_pareto', dir: v3Dir, mode: 'link', fontStack: '"WF-V3-Pareto", "WF-V3-Pareto Fallback", sans-serif' },
      { id: 'v4_opt', label: 'WindFonts v4_opt', dir: v4Dir, mode: 'link', fontStack: '"WF-V4-Opt", "WF-V4-Opt Fallback", sans-serif' },
      { id: 'v4_opt_1rtt', label: 'WindFonts v4_opt + 1-RTT', dir: v4Dir, mode: '1rtt', fontStack: '"WF-V4-Opt", "WF-V4-Opt Fallback", sans-serif', ...split1Rtt },
    ];
    const armsById = Object.fromEntries(arms.map((a) => [a.id, a]));

    server = createLabServer(armsById, pagesById);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const { chromium } = loadPlaywright();
    browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true, args: ['--disable-gpu', '--no-sandbox'] });

    const results = {};
    for (const p of pages) {
      results[p.id] = { name: p.name, charLength: p.charLength, arms: {} };
      for (const arm of arms) {
        const samples = [];
        for (let r = 0; r < runsPerArm; r++) {
          samples.push(await measureSingleRun(browser, `http://127.0.0.1:${port}/page/${arm.id}/${p.id}`));
        }
        results[p.id].arms[arm.id] = {
          label: arm.label,
          runs: samples,
          median: {
            fcpMs: round(median(samples.map((s) => s.fcpMs)), 1),
            lcpMs: round(median(samples.map((s) => s.lcpMs)), 1),
            cls: round(median(samples.map((s) => s.cls)), 4),
            fontReadyMs: round(median(samples.map((s) => s.fontReadyMs)), 1),
            fontRequests: round(median(samples.map((s) => s.fontRequests)), 0),
            fontTransferKiB: round(median(samples.map((s) => s.fontTransferKiB)), 2),
            cssTransferKiB: round(median(samples.map((s) => s.cssTransferKiB)), 2),
          },
        };
      }
    }
    return { generatedAt: new Date().toISOString(), networkProfile: 'Standard 4G Mobile (1.6Mbps down / 750kbps up / 150ms RTT, uncached)', runsPerArm, pages: results };
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (server) await new Promise((resolve) => server.close(resolve)).catch(() => {});
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

async function main() {
  const argv = yargs(hideBin(process.argv))
    .option('runs', { type: 'number', default: 3, describe: 'Uncached runs per page x arm' })
    .option('json-out', { type: 'string', default: '', describe: 'Optional JSON report output path' })
    .strict().help().parseSync();

  const report = await runChromeCwvLab({ runs: argv.runs });
  if (argv.jsonOut) {
    const outPath = path.resolve(process.cwd(), argv.jsonOut);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  console.log(`\n=== Real Headless Chromium 4G CWV Lab (${report.networkProfile}, median of ${report.runsPerArm} runs) ===`);
  for (const [pid, pRes] of Object.entries(report.pages)) {
    console.log(`\n--- ${pRes.name} (${pid}, ${pRes.charLength} chars) ---`);
    for (const [aid, aRes] of Object.entries(pRes.arms)) {
      const m = aRes.median;
      console.log(
        `  ${aid.padEnd(13)} | FCP=${String(m.fcpMs).padStart(6)}ms | LCP=${String(m.lcpMs).padStart(6)}ms | ` +
        `CLS=${m.cls.toFixed(4)} | fontsReady=${String(m.fontReadyMs).padStart(6)}ms | ` +
        `req=${String(m.fontRequests).padStart(2)} | woff2=${String(m.fontTransferKiB).padStart(6)} KiB | css=${String(m.cssTransferKiB).padStart(5)} KiB`
      );
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(`[ERR] bench-chrome-cwv failed: ${err.message}`);
    process.exit(1);
  });
}
