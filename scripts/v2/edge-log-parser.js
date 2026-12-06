'use strict';

const crypto = require('crypto');

const MONTH_MAP = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
  Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
};

const BOT_UA_RE = /(?:YisouSpider|DotBot|Bytespider|AhrefsBot|SemrushBot|MJ12bot|DataForSeoBot|PetalBot|curl\/|python-requests|Go-http-client|Wget\/)/i;
const CLF_LINE_RE = /^(\S+)\s+\S+\s+\S+\s+\[([^\]]+)\]\s+"([A-Z]+)\s+([^"\s]+)(?:\s+HTTP\/[0-9.]+)?"\s+(\d{3})\s+(\d+|-)(?:\s+"([^"]*)"\s+"([^"]*)")?(.*)$/;
const WOFF2_PATH_RE = /^\/(?:v2|v1|wenfeng\/fonts(?:-v2)?|fonts-packages)\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)\/(?:[^/?#]+\/)?([A-Za-z0-9_-]+\.woff2)$/i;

function parseNginxTimestamp(rawTs) {
  if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
    return rawTs < 1e12 ? Math.round(rawTs * 1000) : Math.round(rawTs);
  }
  const str = String(rawTs || '').trim();
  const m = /^(\d{2})\/([A-Za-z]{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2})\s*([+-]\d{4})?$/.exec(str);
  if (m && MONTH_MAP[m[2]] !== undefined) {
    const utcMs = Date.UTC(Number(m[3]), MONTH_MAP[m[2]], Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6]));
    const tz = m[7] || '+0000';
    const sign = tz[0] === '-' ? -1 : 1;
    const tzOffsetMs = sign * (Number(tz.slice(1, 3)) * 60 + Number(tz.slice(3, 5))) * 60 * 1000;
    return utcMs - tzOffsetMs;
  }
  const parsed = Date.parse(str);
  return Number.isFinite(parsed) ? parsed : NaN;
}

function anonymizeClientToken(rawToken, salt = 'wf-edge-anon-v1') {
  const token = String(rawToken || '').trim();
  if (!token || token === '-') return 'anon_unknown';
  if (/^(?:anon_|ch_)[a-f0-9]{8,64}$/i.test(token)) return token.toLowerCase();
  if (/^sha256:[a-f0-9]{12,64}$/i.test(token)) return `anon_${token.slice(7, 23).toLowerCase()}`;
  const digest = crypto.createHash('sha256').update(`${salt}|${token}`).digest('hex').slice(0, 16);
  return `anon_${digest}`;
}

function extractFontRequestInfo(rawUri) {
  let cleanUri = String(rawUri || '').trim();
  if (/^https?:\/\//i.test(cleanUri)) {
    try {
      const u = new URL(cleanUri);
      cleanUri = u.pathname + u.search;
    } catch { /* keep raw */ }
  }
  const qIdx = cleanUri.indexOf('?');
  const pathname = qIdx >= 0 ? cleanUri.slice(0, qIdx) : cleanUri;
  const query = qIdx >= 0 ? cleanUri.slice(qIdx + 1) : '';

  const wm = WOFF2_PATH_RE.exec(pathname);
  if (wm) {
    return {
      kind: 'woff2',
      fontSlug: wm[1].toLowerCase(),
      weight: wm[2],
      chunkFile: wm[3].toLowerCase(),
      textCps: [],
    };
  }
  if (query && /^\/(?:subset\/css|api\/css)$/i.test(pathname)) {
    const params = new URLSearchParams(query);
    const fam = (params.get('family') || params.get('font') || '').toLowerCase().replace(/^wenfeng-/, '');
    const text = params.get('text') || '';
    if (fam && text) {
      const cps = Array.from(text, (c) => c.codePointAt(0)).filter((cp) => cp > 0x20);
      return { kind: 'subset_text', fontSlug: fam, weight: params.get('weight') || 'Regular', chunkFile: null, textCps: cps };
    }
  }
  return null;
}

function parseEdgeLogLine(line, options = {}) {
  const trimmed = String(line || '').trim();
  if (!trimmed || trimmed.startsWith('#')) return { status: 'empty' };
  const salt = options.salt || 'wf-edge-anon-v1';

  let rawClient = '';
  let tsMs = NaN;
  let method = 'GET';
  let uri = '';
  let httpStatus = 0;
  let bytesSent = 0;
  let ua = '';
  let cacheStatus = '-';

  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed);
      rawClient = obj.client_hash || obj.remote_addr || obj.client_ip || '';
      tsMs = parseNginxTimestamp(obj.time_local ?? obj.timestamp ?? obj.ts);
      method = String(obj.method || (obj.request ? obj.request.split(' ')[0] : 'GET')).toUpperCase();
      uri = obj.uri || (obj.request ? obj.request.split(' ')[1] : '');
      httpStatus = Number(obj.status || 0);
      bytesSent = Number(obj.body_bytes_sent ?? obj.bytes ?? 0);
      ua = String(obj.http_user_agent || obj.ua || '');
      cacheStatus = String(obj.cache || obj.upstream_cache_status || '-');
    } catch {
      return { status: 'malformed' };
    }
  } else {
    const m = CLF_LINE_RE.exec(trimmed);
    if (!m) return { status: 'malformed' };
    rawClient = m[1];
    tsMs = parseNginxTimestamp(m[2]);
    method = m[3].toUpperCase();
    uri = m[4];
    httpStatus = Number(m[5]);
    bytesSent = m[6] === '-' ? 0 : Number(m[6]);
    ua = m[8] || '';
    const kvRe = /\b([a-z_]+)=([^\s"]+)/gi;
    let km;
    while ((km = kvRe.exec(m[9] || '')) !== null) {
      const k = km[1].toLowerCase();
      if (k === 'cache') cacheStatus = km[2];
      else if (k === 'client_hash') rawClient = km[2];
    }
  }

  if (method !== 'GET' && method !== 'HEAD') return { status: 'ignored_method' };
  if (ua && BOT_UA_RE.test(ua)) return { status: 'skipped_bot' };
  if (httpStatus !== 200 && httpStatus !== 206 && httpStatus !== 304) return { status: 'skipped_status', httpStatus };
  if (!Number.isFinite(tsMs)) return { status: 'malformed' };

  const reqInfo = extractFontRequestInfo(uri);
  if (!reqInfo) return { status: 'non_font_uri' };

  return {
    status: 'ok',
    event: {
      clientHash: anonymizeClientToken(rawClient, salt),
      tsMs,
      fontSlug: reqInfo.fontSlug,
      weight: reqInfo.weight,
      chunkFile: reqInfo.chunkFile,
      textCps: reqInfo.textCps,
      httpStatus,
      bytesSent,
      cacheStatus,
    },
  };
}

function aggregateEdgeSessions(lines, options = {}) {
  const windowMs = Number(options.windowSec || 10) * 1000;
  const targetFont = options.fontSlug ? String(options.fontSlug).toLowerCase().replace(/^wenfeng-/, '') : null;
  const grouped = new Map();
  let totalLines = 0;
  let parsedEvents = 0;
  let skippedBotLines = 0;
  let skippedStatusLines = 0;

  for (const line of lines) {
    totalLines++;
    const res = parseEdgeLogLine(line, options);
    if (res.status === 'skipped_bot') { skippedBotLines++; continue; }
    if (res.status === 'skipped_status') { skippedStatusLines++; continue; }
    if (res.status !== 'ok') continue;
    if (targetFont && res.event.fontSlug !== targetFont) continue;
    parsedEvents++;
    const key = `${res.event.clientHash}|${res.event.fontSlug}`;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(res.event);
  }

  const sessions = [];
  const flush = (cur) => {
    if (cur && (cur.chunkSet.size > 0 || cur.textCpSet.size > 0)) {
      sessions.push({
        clientHash: cur.clientHash,
        fontSlug: cur.fontSlug,
        startTsMs: cur.startTsMs,
        endTsMs: cur.endTsMs,
        chunks: Array.from(cur.chunkSet),
        textCps: Array.from(cur.textCpSet),
      });
    }
  };

  for (const events of grouped.values()) {
    events.sort((a, b) => a.tsMs - b.tsMs);
    let cur = null;
    for (const ev of events) {
      if (!cur || ev.tsMs - cur.startTsMs > windowMs) {
        flush(cur);
        cur = { clientHash: ev.clientHash, fontSlug: ev.fontSlug, startTsMs: ev.tsMs, endTsMs: ev.tsMs, chunkSet: new Set(), textCpSet: new Set() };
      }
      cur.endTsMs = Math.max(cur.endTsMs, ev.tsMs);
      if (ev.chunkFile) cur.chunkSet.add(ev.chunkFile);
      for (const cp of ev.textCps) cur.textCpSet.add(cp);
    }
    flush(cur);
  }

  return { sessions, totalLines, parsedEvents, skippedBotLines, skippedStatusLines };
}

module.exports = {
  parseNginxTimestamp,
  anonymizeClientToken,
  extractFontRequestInfo,
  parseEdgeLogLine,
  aggregateEdgeSessions,
};
