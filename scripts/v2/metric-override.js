'use strict';

const { findSfntTable, readFontCmap } = require('./freq-subsets');

// Canonical desktop & mobile CJK system fallback font baselines
const SYSTEM_CJK_BASELINES = {
  pingfangSC: {
    name: 'PingFang SC',
    platform: 'macOS / iOS',
    unitsPerEm: 1000,
    ascent: 1060,
    descent: -340,
    lineGap: 0,
    cjkAvgEm: 1.0,
    latinAvgEm: 0.528,
    weightedAdvanceEm: 0.85 * 1.0 + 0.15 * 0.528,
  },
  microsoftYaHei: {
    name: 'Microsoft YaHei',
    platform: 'Windows',
    unitsPerEm: 2048,
    ascent: 2167,
    descent: -536,
    lineGap: 0,
    cjkAvgEm: 1.0,
    latinAvgEm: 1075 / 2048,
    weightedAdvanceEm: 0.85 * 1.0 + 0.15 * (1075 / 2048),
  },
};

function readAdvanceWidth(hmtxBuf, numHMetrics, gid) {
  if (!hmtxBuf || hmtxBuf.length < 4 || numHMetrics <= 0) return null;
  const clampedGid = Math.min(gid, numHMetrics - 1);
  const off = clampedGid * 4;
  if (off + 2 > hmtxBuf.length) return null;
  return hmtxBuf.readUInt16BE(off);
}

function extractFontMetrics(fontBuffer) {
  const headEntry = findSfntTable(fontBuffer, 'head');
  const hheaEntry = findSfntTable(fontBuffer, 'hhea');
  const os2Entry = findSfntTable(fontBuffer, 'OS/2');
  const hmtxEntry = findSfntTable(fontBuffer, 'hmtx');
  if (!headEntry || !hheaEntry) {
    throw new Error('Font buffer is missing required head or hhea table');
  }

  const head = fontBuffer.subarray(headEntry.offset, headEntry.offset + headEntry.length);
  const hhea = fontBuffer.subarray(hheaEntry.offset, hheaEntry.offset + hheaEntry.length);
  const unitsPerEm = head.readUInt16BE(18);
  if (!unitsPerEm || unitsPerEm <= 0) {
    throw new Error(`Invalid unitsPerEm value: ${unitsPerEm}`);
  }

  const hheaAscent = hhea.readInt16BE(4);
  const hheaDescent = hhea.readInt16BE(6);
  const hheaLineGap = hhea.readInt16BE(8);
  const numberOfHMetrics = hhea.readUInt16BE(34);

  let xAvgCharWidth = 0;
  let fsSelection = 0;
  let sTypoAscender = hheaAscent;
  let sTypoDescender = hheaDescent;
  let sTypoLineGap = hheaLineGap;
  let usWinAscent = Math.max(0, hheaAscent);
  let usWinDescent = Math.abs(hheaDescent);

  if (os2Entry && os2Entry.length >= 78) {
    const os2 = fontBuffer.subarray(os2Entry.offset, os2Entry.offset + os2Entry.length);
    xAvgCharWidth = os2.readInt16BE(2);
    fsSelection = os2.readUInt16BE(62);
    sTypoAscender = os2.readInt16BE(68);
    sTypoDescender = os2.readInt16BE(70);
    sTypoLineGap = os2.readInt16BE(72);
    usWinAscent = os2.readUInt16BE(74);
    usWinDescent = os2.readUInt16BE(76);
  }

  const cmapMap = readFontCmap(fontBuffer);
  const hmtx = hmtxEntry ? fontBuffer.subarray(hmtxEntry.offset, hmtxEntry.offset + hmtxEntry.length) : null;

  let cjkSum = 0;
  let cjkCount = 0;
  let latinSum = 0;
  let latinCount = 0;

  if (hmtx && numberOfHMetrics > 0) {
    for (const [cp, gid] of cmapMap.entries()) {
      if (cp >= 0x4e00 && cp <= 0x9fff) {
        const adv = readAdvanceWidth(hmtx, numberOfHMetrics, gid);
        if (adv && adv > 0) {
          cjkSum += adv;
          cjkCount++;
        }
      } else if (cp >= 0x20 && cp <= 0x7e) {
        const adv = readAdvanceWidth(hmtx, numberOfHMetrics, gid);
        if (adv && adv > 0) {
          latinSum += adv;
          latinCount++;
        }
      }
    }
  }

  const fallbackAvg = xAvgCharWidth > 0 ? xAvgCharWidth : unitsPerEm;
  const cjkAvgWidth = cjkCount > 0 ? cjkSum / cjkCount : fallbackAvg;
  const latinAvgWidth = latinCount > 0 ? latinSum / latinCount : fallbackAvg * 0.53;
  const useTypoMetrics = Boolean(fsSelection & 0x80) && sTypoAscender > 0;

  const effectiveAscent = useTypoMetrics ? sTypoAscender : (hheaAscent > 0 ? hheaAscent : sTypoAscender);
  const effectiveDescent = useTypoMetrics ? sTypoDescender : (hheaDescent !== 0 ? hheaDescent : sTypoDescender);
  const effectiveLineGap = useTypoMetrics ? sTypoLineGap : hheaLineGap;

  return {
    unitsPerEm,
    ascent: hheaAscent,
    descent: hheaDescent,
    lineGap: hheaLineGap,
    sTypoAscender,
    sTypoDescender,
    sTypoLineGap,
    usWinAscent,
    usWinDescent,
    xAvgCharWidth,
    useTypoMetrics,
    effectiveAscent,
    effectiveDescent,
    effectiveLineGap,
    cjkAvgWidth: Number(cjkAvgWidth.toFixed(2)),
    latinAvgWidth: Number(latinAvgWidth.toFixed(2)),
    cjkGlyphSampleCount: cjkCount,
    latinGlyphSampleCount: latinCount,
  };
}

function calcAgainstBaseline(metrics, baseline) {
  const upm = metrics.unitsPerEm;
  const cjkEm = metrics.cjkAvgWidth / upm;
  const latinEm = metrics.latinAvgWidth / upm;
  const targetWeightedEm = metrics.cjkGlyphSampleCount > 0
    ? 0.85 * cjkEm + 0.15 * latinEm
    : latinEm;
  const baseWeightedEm = metrics.cjkGlyphSampleCount > 0
    ? baseline.weightedAdvanceEm
    : baseline.latinAvgEm;

  const rawRatio = targetWeightedEm / baseWeightedEm;
  const clampedRatio = Math.min(1.30, Math.max(0.70, rawRatio));

  const normAscent = Math.max(0, metrics.effectiveAscent) / upm;
  const normDescent = Math.abs(metrics.effectiveDescent) / upm;
  const normLineGap = Math.max(0, metrics.effectiveLineGap) / upm;

  const sizeAdjustPct = Number((clampedRatio * 100).toFixed(2));
  const ascentOverridePct = Number(((normAscent / clampedRatio) * 100).toFixed(2));
  const descentOverridePct = Number(((normDescent / clampedRatio) * 100).toFixed(2));
  const lineGapOverridePct = Number(((normLineGap / clampedRatio) * 100).toFixed(2));

  return {
    baselineFont: baseline.name,
    platform: baseline.platform,
    sizeAdjustPct,
    ascentOverridePct,
    descentOverridePct,
    lineGapOverridePct,
    sizeAdjust: `${sizeAdjustPct.toFixed(2)}%`,
    ascentOverride: `${ascentOverridePct.toFixed(2)}%`,
    descentOverride: `${descentOverridePct.toFixed(2)}%`,
    lineGapOverride: `${lineGapOverridePct.toFixed(2)}%`,
  };
}

function computeMetricOverrides(fontBuffer, familyName) {
  const cleanFamily = String(familyName || 'wenfeng-font').replace(/["\\]/g, '').trim();
  const fallbackFamily = `${cleanFamily} Fallback`;
  const sourceMetrics = extractFontMetrics(fontBuffer);

  const pingfangSC = calcAgainstBaseline(sourceMetrics, SYSTEM_CJK_BASELINES.pingfangSC);
  const microsoftYaHei = calcAgainstBaseline(sourceMetrics, SYSTEM_CJK_BASELINES.microsoftYaHei);

  const blendedBaseline = {
    name: 'PingFang SC / Microsoft YaHei',
    platform: 'Desktop & Mobile Unified',
    latinAvgEm: (SYSTEM_CJK_BASELINES.pingfangSC.latinAvgEm + SYSTEM_CJK_BASELINES.microsoftYaHei.latinAvgEm) / 2,
    weightedAdvanceEm:
      (SYSTEM_CJK_BASELINES.pingfangSC.weightedAdvanceEm + SYSTEM_CJK_BASELINES.microsoftYaHei.weightedAdvanceEm) / 2,
  };
  const overrides = calcAgainstBaseline(sourceMetrics, blendedBaseline);

  const cssRule =
    `@font-face{font-family:"${fallbackFamily}";` +
    `src:local("PingFang SC"),local("Microsoft YaHei"),local("Hiragino Sans GB"),local("Noto Sans CJK SC");` +
    `size-adjust:${overrides.sizeAdjust};` +
    `ascent-override:${overrides.ascentOverride};` +
    `descent-override:${overrides.descentOverride};` +
    `line-gap-override:${overrides.lineGapOverride}}`;

  return {
    fallbackFamily,
    cssRule,
    sourceMetrics,
    baselines: {
      pingfangSC,
      microsoftYaHei,
    },
    overrides,
  };
}

module.exports = {
  SYSTEM_CJK_BASELINES,
  extractFontMetrics,
  computeMetricOverrides,
};
