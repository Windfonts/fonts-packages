#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const yargs = require('yargs/yargs');
const { hideBin } = require('yargs/helpers');

const { resolveInputFontPath } = require('../build-v2-freq');

const DEFAULT_MANIFEST_PATH = path.resolve(__dirname, '../../config/v2-rollout-wave1.json');
const DEFAULT_BASELINE_PATH = path.resolve(__dirname, '../../config/cjk-sc-savings-baseline.json');

const round2 = (v) => Number(Number(v).toFixed(2));
const round4 = (v) => Number(Number(v).toFixed(4));

function inspectSourceFontFiles(manifestPath = DEFAULT_MANIFEST_PATH) {
  const abs = path.resolve(process.cwd(), manifestPath);
  if (!fs.existsSync(abs)) return {};
  const raw = JSON.parse(fs.readFileSync(abs, 'utf8'));
  const fonts = Array.isArray(raw) ? raw : (raw.fonts || []);
  const info = {};
  for (const target of ['syhtcjk', 'syhtcn']) {
    const entry = fonts.find((f) => String(f.slug || '').toLowerCase() === target);
    if (!entry || !entry.input) continue;
    try {
      const diskPath = resolveInputFontPath(entry.input);
      const bytes = fs.statSync(diskPath).size;
      info[target] = {
        slug: target,
        family: entry.family,
        wave: entry.wave,
        sourcePath: entry.input,
        sourceBytes: bytes,
        sourceMiB: round2(bytes / (1024 * 1024)),
        sourceMB: round2(bytes / 1e6),
      };
    } catch { /* fallback to baseline nominal values when offline */ }
  }
  return info;
}

function parseEdgeSummaryInput(edgeSummaryInput) {
  if (!edgeSummaryInput) return null;
  const raw = typeof edgeSummaryInput === 'string'
    ? JSON.parse(fs.readFileSync(path.resolve(process.cwd(), edgeSummaryInput), 'utf8'))
    : edgeSummaryInput;

  if (Array.isArray(raw.top_hosts_24h)) {
    const wfRows = raw.top_hosts_24h.filter((r) => r.host === 'cn.windfonts.com');
    if (wfRows.length > 0) {
      const cnGb = wfRows.filter((r) => String(r.region_group).startsWith('cn')).reduce((s, r) => s + Number(r.gb_24h || 0), 0);
      const hkGb = wfRows.filter((r) => r.region_group === 'hk').reduce((s, r) => s + Number(r.gb_24h || 0), 0);
      const totalGb = cnGb + hkGb;
      if (totalGb > 0) {
        return {
          dailyValidFontTrafficGb: round2(totalGb),
          cnRegionTrafficShare: round4(cnGb / totalGb),
          hkRegionTrafficShare: round4(hkGb / totalGb),
          syhtcjkTrafficShare: raw.syhtcjkTrafficShare !== undefined ? Number(raw.syhtcjkTrafficShare) : undefined,
        };
      }
    }
  }

  return {
    dailyValidFontTrafficGb: raw.dailyValidFontTrafficGb ?? raw.dailyFontTrafficGb,
    syhtcjkTrafficShare: raw.syhtcjkTrafficShare ?? raw.cjkShare,
    cnRegionTrafficShare: raw.cnRegionTrafficShare ?? raw.cnShare,
    hkRegionTrafficShare: raw.hkRegionTrafficShare ?? raw.hkShare,
  };
}

function parseRatios(ratiosInput, fallback) {
  const list = Array.isArray(ratiosInput)
    ? ratiosInput
    : (typeof ratiosInput === 'string' && ratiosInput.trim()
        ? ratiosInput.split(',').map((s) => Number(s.trim()))
        : fallback);
  const normalized = list
    .map((v) => (v > 1 ? v / 100 : Number(v)))
    .filter((v) => Number.isFinite(v) && v > 0 && v <= 1);
  if (normalized.length === 0) throw new Error('At least one valid mainland migration ratio in (0, 1] is required');
  return normalized;
}

function estimateCjkToScSavings(options = {}) {
  const baseline = JSON.parse(fs.readFileSync(
    path.resolve(process.cwd(), options.baselinePath || DEFAULT_BASELINE_PATH),
    'utf8'
  ));
  const edgeOverride = parseEdgeSummaryInput(options.edgeSummary);
  const diskFonts = inspectSourceFontFiles(options.manifestPath || DEFAULT_MANIFEST_PATH);

  const dailyValidFontTrafficGb = Number(
    options.dailyGb ?? edgeOverride?.dailyValidFontTrafficGb ?? baseline.edgeTelemetry.dailyValidFontTrafficGb
  );
  const syhtcjkTrafficShare = Number(
    options.cjkShare ?? edgeOverride?.syhtcjkTrafficShare ?? baseline.edgeTelemetry.syhtcjkTrafficShare
  );
  const hkShareRaw = options.hkShare !== undefined
    ? Number(options.hkShare)
    : Number(edgeOverride?.hkRegionTrafficShare ?? baseline.edgeTelemetry.hkRegionTrafficShare);
  const hkRegionTrafficShare = Math.max(0, Math.min(1, hkShareRaw));
  const cnRegionTrafficShare = round4(1 - hkRegionTrafficShare);
  const daysPerMonth = Number(options.daysPerMonth ?? baseline.edgeTelemetry.daysPerMonth ?? 30);

  const cnRate = Number(options.cnRate ?? baseline.pricingCnyPerGb.cn ?? 0.18);
  const hkRate = Number(options.hkRate ?? baseline.pricingCnyPerGb.hk ?? 0.26);
  const blendedRate = cnRegionTrafficShare * cnRate + hkRegionTrafficShare * hkRate;

  const cjkBench = baseline.fontBenchmarks.syhtcjk;
  const scBench = baseline.fontBenchmarks.syhtcn;
  const ratios = parseRatios(options.ratios, baseline.defaultMainlandMigrationRatios);

  const syhtcjkDailyGb = dailyValidFontTrafficGb * syhtcjkTrafficShare;
  const syhtcjkMonthlyGb = syhtcjkDailyGb * daysPerMonth;

  // Transfer reduction factors across technical layers
  const scParetoOnlyReduction = 1 - (scBench.v3ParetoPageKiB / cjkBench.legacyLivePageKiB);
  const scHybridReduction = 1 - (scBench.v3HybridSubsetdPageKiB / cjkBench.legacyLivePageKiB);
  const scHybridV1CompilerReduction = 1 - (scBench.v3HybridSubsetdPageKiB / cjkBench.v1UnicodePageKiB);
  const cjkInPlaceParetoReduction = 1 - (cjkBench.v3ParetoPageKiB / cjkBench.legacyLivePageKiB);
  const marginalOverCjkParetoReduction = 1 - (scBench.v3HybridSubsetdPageKiB / cjkBench.v3ParetoPageKiB);

  const scenarios = ratios.map((ratio) => {
    const migratedDailyBaselineGb = syhtcjkDailyGb * ratio;
    const unmigratedDailyBaselineGb = syhtcjkDailyGb * (1 - ratio);

    // 1. Migrated mainland sites only: syhtcjk (legacy live) -> syhtcn + v3_pareto + windfonts-subsetd
    const directParetoOnlyDailySavedGb = migratedDailyBaselineGb * scParetoOnlyReduction;
    const directDailySavedGb = migratedDailyBaselineGb * scHybridReduction;
    const directMonthlySavedGb = directDailySavedGb * daysPerMonth;
    const strictV1MonthlySavedGb = migratedDailyBaselineGb * scHybridV1CompilerReduction * daysPerMonth;

    // 2. Full syhtcjk pool: migrated (ratio) on syhtcn+v3_pareto+subsetd + remaining (1-ratio) upgraded to syhtcjk v3_pareto
    const combinedDailySavedGb = directDailySavedGb + unmigratedDailyBaselineGb * cjkInPlaceParetoReduction;
    const combinedMonthlySavedGb = combinedDailySavedGb * daysPerMonth;

    // 3. Pure incremental gain over an already-upgraded syhtcjk v3_pareto fleet
    const cjkParetoFleetDailyGb = syhtcjkDailyGb * (cjkBench.v3ParetoPageKiB / cjkBench.legacyLivePageKiB);
    const incrementalOverParetoMonthlyGb = cjkParetoFleetDailyGb * ratio * marginalOverCjkParetoReduction * daysPerMonth;

    const costForMonthlyGb = (gb) => ({
      cnOnlyCny: round2(gb * cnRate),
      hkOnlyCny: round2(gb * hkRate),
      blendedCnHkCny: round2(gb * blendedRate),
      cnPartCny: round2(gb * cnRegionTrafficShare * cnRate),
      hkPartCny: round2(gb * hkRegionTrafficShare * hkRate),
    });

    return {
      mainlandMigrationRatio: ratio,
      mainlandMigrationPct: `${Math.round(ratio * 100)}%`,
      migratedBaselineDailyGb: round2(migratedDailyBaselineGb),
      directMigratedCohort: {
        scParetoOnlyDailySavedGb: round2(directParetoOnlyDailySavedGb),
        subsetdExtraDailySavedGb: round2(directDailySavedGb - directParetoOnlyDailySavedGb),
        dailySavedGb: round2(directDailySavedGb),
        monthlySavedGb: round2(directMonthlySavedGb),
        strictSameCompilerMonthlySavedGb: round2(strictV1MonthlySavedGb),
        savingsPctOnMigratedCohort: round2(scHybridReduction * 100),
        savingsPctOfTotalFontTraffic: round2((directDailySavedGb / dailyValidFontTrafficGb) * 100),
        costSaved: costForMonthlyGb(directMonthlySavedGb),
      },
      fullPoolWithRemainingPareto: {
        dailySavedGb: round2(combinedDailySavedGb),
        monthlySavedGb: round2(combinedMonthlySavedGb),
        savingsPctOfSyhtcjkPool: round2((combinedDailySavedGb / syhtcjkDailyGb) * 100),
        savingsPctOfTotalFontTraffic: round2((combinedDailySavedGb / dailyValidFontTrafficGb) * 100),
        costSaved: costForMonthlyGb(combinedMonthlySavedGb),
      },
      incrementalOverCjkParetoMonthlyGb: round2(incrementalOverParetoMonthlyGb),
    };
  });

  return {
    schemaVersion: '1.0.0',
    generatedAt: new Date().toISOString(),
    baseline: {
      host: baseline.edgeTelemetry.host,
      dailyValidFontTrafficGb: round2(dailyValidFontTrafficGb),
      syhtcjkTrafficShare: round4(syhtcjkTrafficShare),
      syhtcjkDailyGb: round2(syhtcjkDailyGb),
      syhtcjkMonthlyGb: round2(syhtcjkMonthlyGb),
      cnRegionTrafficShare,
      hkRegionTrafficShare,
      daysPerMonth,
      pricingCnyPerGb: { cn: cnRate, hk: hkRate, blended: round4(blendedRate) },
      fonts: {
        syhtcjk: { ...cjkBench, ...(diskFonts.syhtcjk || {}) },
        syhtcn: { ...scBench, ...(diskFonts.syhtcn || {}) },
      },
      reductionFactorsPct: {
        migratedToScParetoOnly: round2(scParetoOnlyReduction * 100),
        migratedToScParetoPlusSubsetd: round2(scHybridReduction * 100),
        strictSameCompilerV1ToScHybrid: round2(scHybridV1CompilerReduction * 100),
        unmigratedCjkInPlacePareto: round2(cjkInPlaceParetoReduction * 100),
        marginalScHybridOverCjkPareto: round2(marginalOverCjkParetoReduction * 100),
        edgeCachePackageShrinkPct: round2((1 - scBench.woff2TotalMiB / cjkBench.woff2TotalMiB) * 100),
      },
    },
    scenarios,
  };
}

function formatSavingsMarkdown(report) {
  const b = report.baseline;
  const fCjk = b.fonts.syhtcjk;
  const fSc = b.fonts.syhtcn;
  const lines = [
    '# WindFonts `syhtcjk -> syhtcn` Migration & Stack Savings Report',
    '',
    `- Host baseline: \`${b.host}\` valid font egress **${b.dailyValidFontTrafficGb} GB/day**; \`syhtcjk\` share **${round2(b.syhtcjkTrafficShare * 100)}%** (**${b.syhtcjkDailyGb} GB/day** / **${b.syhtcjkMonthlyGb} GB/month**).`,
    `- Source font footprint: \`syhtcjk\` (**${fCjk.sourceMiB || fCjk.nominalSourceMb} MiB**, ${fCjk.charCount} chars, WOFF2 pack ${fCjk.woff2TotalMiB} MiB) -> \`syhtcn\` (**${fSc.sourceMiB || fSc.nominalSourceMb} MiB**, ${fSc.charCount} chars, WOFF2 pack ${fSc.woff2TotalMiB} MiB, **-${b.reductionFactorsPct.edgeCachePackageShrinkPct}%** edge cache footprint).`,
    `- Weighted 12-genre page transfer: \`syhtcjk\` legacy **${fCjk.legacyLivePageKiB} KiB** (\`v1_unicode\` ${fCjk.v1UnicodePageKiB} KiB, \`v3_pareto\` ${fCjk.v3ParetoPageKiB} KiB) -> \`syhtcn\` \`v3_pareto\` **${fSc.v3ParetoPageKiB} KiB** -> \`syhtcn\` + \`v3_pareto\` + \`windfonts-subsetd\` **${fSc.v3HybridSubsetdPageKiB} KiB** (**-${b.reductionFactorsPct.migratedToScParetoPlusSubsetd}%**).`,
    `- Commercial CDN reference pricing: CN **${b.pricingCnyPerGb.cn.toFixed(2)} CNY/GB**, HK **${b.pricingCnyPerGb.hk.toFixed(2)} CNY/GB** (regional mix ${(b.cnRegionTrafficShare * 100).toFixed(1)}% CN / ${(b.hkRegionTrafficShare * 100).toFixed(1)}% HK -> blended **${b.pricingCnyPerGb.blended} CNY/GB**).`,
    '',
    '## 1. Migrated Mainland Cohort Direct Savings (`syhtcjk -> syhtcn + v3_pareto + windfonts-subsetd`)',
    '',
    '| Mainland Switch | Migrated Base (GB/d) | Daily Saved (GB/d) | Monthly Saved (GB/mo) | CN Rate @0.18 (CNY/mo) | HK Rate @0.26 (CNY/mo) | Blended CN+HK (CNY/mo) |',
    '|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const s of report.scenarios) {
    const d = s.directMigratedCohort;
    lines.push(`| ${s.mainlandMigrationPct} | ${s.migratedBaselineDailyGb.toFixed(2)} | **${d.dailySavedGb.toFixed(2)}** | **${d.monthlySavedGb.toFixed(2)}** | ${d.costSaved.cnOnlyCny.toFixed(2)} | ${d.costSaved.hkOnlyCny.toFixed(2)} | **${d.costSaved.blendedCnHkCny.toFixed(2)}** |`);
  }
  lines.push(
    '',
    '## 2. Full `syhtcjk` Pool Combined Rollout (Migrated `syhtcn` Hybrid + Remaining `syhtcjk v3_pareto`)',
    '',
    '| Mainland Switch | Full Pool Saved (GB/d) | Full Pool Saved (GB/mo) | Share of Total Egress | CN Rate @0.18 (CNY/mo) | HK Rate @0.26 (CNY/mo) | Blended CN+HK (CNY/mo) |',
    '|---:|---:|---:|---:|---:|---:|---:|'
  );
  for (const s of report.scenarios) {
    const c = s.fullPoolWithRemainingPareto;
    lines.push(`| ${s.mainlandMigrationPct} | **${c.dailySavedGb.toFixed(2)}** | **${c.monthlySavedGb.toFixed(2)}** | ${c.savingsPctOfTotalFontTraffic.toFixed(2)}% | ${c.costSaved.cnOnlyCny.toFixed(2)} | ${c.costSaved.hkOnlyCny.toFixed(2)} | **${c.costSaved.blendedCnHkCny.toFixed(2)}** |`);
  }
  return lines.join('\n');
}

if (require.main === module) {
  const argv = yargs(hideBin(process.argv))
    .option('manifest', { type: 'string', default: DEFAULT_MANIFEST_PATH, describe: 'Path to v2-rollout-wave1.json' })
    .option('baseline', { type: 'string', default: DEFAULT_BASELINE_PATH, describe: 'Path to calibrated benchmark JSON' })
    .option('edge-summary', { type: 'string', describe: 'Optional edge summary JSON path' })
    .option('daily-gb', { type: 'number', describe: 'Override daily valid font traffic in GB' })
    .option('cjk-share', { type: 'number', describe: 'Override syhtcjk share in (0, 1]' })
    .option('hk-share', { type: 'number', describe: 'Override HK traffic share in [0, 1]' })
    .option('cn-rate', { type: 'number', describe: 'CN commercial CDN rate (CNY/GB)' })
    .option('hk-rate', { type: 'number', describe: 'HK commercial CDN rate (CNY/GB)' })
    .option('ratios', { type: 'string', describe: 'Comma-separated mainland switch ratios (e.g. 0.3,0.5,0.7,0.9)' })
    .option('json', { type: 'boolean', default: false, describe: 'Output machine-readable JSON' })
    .option('out', { type: 'string', describe: 'Optional file path to write report' })
    .strict()
    .help()
    .parseSync();

  const report = estimateCjkToScSavings({
    manifestPath: argv.manifest,
    baselinePath: argv.baseline,
    edgeSummary: argv.edgeSummary,
    dailyGb: argv.dailyGb,
    cjkShare: argv.cjkShare,
    hkShare: argv.hkShare,
    cnRate: argv.cnRate,
    hkRate: argv.hkRate,
    ratios: argv.ratios,
  });
  const text = argv.json ? JSON.stringify(report, null, 2) : formatSavingsMarkdown(report);
  if (argv.out) fs.writeFileSync(path.resolve(process.cwd(), argv.out), text + '\n', 'utf8');
  console.log(text);
}

module.exports = { inspectSourceFontFiles, parseEdgeSummaryInput, estimateCjkToScSavings, formatSavingsMarkdown };
