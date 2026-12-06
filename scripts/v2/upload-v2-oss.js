#!/usr/bin/env node
'use strict';

const fs = require('fs-extra');
const path = require('path');
const OSS = require('ali-oss');
const pLimit = require('p-limit');
const yargs = require('yargs/yargs');
const { hideBin } = require('yargs/helpers');

const REQUIRED_OSS_PREFIX = 'wenfeng/fonts-v2/';
const SAFE_PREFIX_RE = /^wenfeng\/fonts-v2\/(?:[a-z0-9_-]+\/)*$/;
const SAFE_REMOTE_KEY_RE = /^wenfeng\/fonts-v2\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+$/;
const WOFF2_FILE_RE = /^[0-9a-z]{1,4}\.woff2$/;
const ROOT_SKIP_FILES = new Set(['v2-catalog-manifest.json', 'warm-manifest.json', 'urls.json']);

function assertSafeV2Prefix(rawPrefix) {
  if (typeof rawPrefix !== 'string' || !rawPrefix.trim()) {
    throw new Error('Target OSS prefix must be a non-empty string starting with wenfeng/fonts-v2/');
  }
  const trimmed = rawPrefix.trim();
  if (trimmed.includes('\\') || trimmed.includes('\0') || trimmed.includes('?') || trimmed.includes('#')) {
    throw new Error(`Unsafe characters detected in OSS prefix: "${trimmed}"`);
  }
  if (trimmed.startsWith('/')) {
    throw new Error(`OSS object prefix must not start with "/": "${trimmed}"`);
  }
  const segments = trimmed.split('/');
  if (segments.some((seg) => seg === '..' || seg === '.')) {
    throw new Error(`Path traversal segment rejected in OSS prefix: "${trimmed}"`);
  }

  const withSlash = trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
  if (!withSlash.startsWith(REQUIRED_OSS_PREFIX) || !SAFE_PREFIX_RE.test(withSlash)) {
    throw new Error(
      `Immutable v2 guardrail blocked prefix "${trimmed}": target must strictly reside under "${REQUIRED_OSS_PREFIX}"`
    );
  }
  return withSlash;
}

function resolveObjectHeaders(fileName) {
  if (WOFF2_FILE_RE.test(fileName)) {
    return {
      headers: {
        'Content-Type': 'font/woff2',
        'Cache-Control': 'public, max-age=31536000, immutable',
      },
      encodingNote: 'identity woff2 binary (brotli-compressed internally by WOFF2 container)',
    };
  }
  if (fileName === 'result.css') {
    return {
      headers: {
        'Content-Type': 'text/css; charset=utf-8',
        'Cache-Control': 'public, max-age=86400, stale-while-revalidate=604800',
      },
      encodingNote: 'plain utf-8 stylesheet for standard origin fetch',
    };
  }
  if (fileName === 'result.css.gz') {
    return {
      headers: {
        'Content-Type': 'text/css; charset=utf-8',
        'Content-Encoding': 'gzip',
        'Cache-Control': 'public, max-age=86400, stale-while-revalidate=604800',
      },
      encodingNote: 'pre-compressed gzip sidecar stylesheet (Content-Encoding: gzip)',
    };
  }
  if (fileName === 'result.css.br') {
    return {
      headers: {
        'Content-Type': 'text/css; charset=utf-8',
        'Content-Encoding': 'br',
        'Cache-Control': 'public, max-age=86400, stale-while-revalidate=604800',
      },
      encodingNote: 'pre-compressed brotli sidecar stylesheet (Content-Encoding: br)',
    };
  }
  if (fileName === 'manifest-v2.json') {
    return {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=86400, stale-while-revalidate=604800',
      },
      encodingNote: 'per-font v2 build metadata manifest',
    };
  }
  return null;
}

async function collectCandidateFiles(rootDir) {
  const out = [];
  async function walk(currentDir) {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        if (currentDir === rootDir && ROOT_SKIP_FILES.has(entry.name)) continue;
        out.push(fullPath);
      }
    }
  }
  await walk(rootDir);
  return out;
}

async function buildUploadPlan(options = {}) {
  const safePrefix = assertSafeV2Prefix(options.prefix || REQUIRED_OSS_PREFIX);
  if (!options.dir || typeof options.dir !== 'string') {
    throw new Error('Missing required --dir path for v2 upload');
  }
  const rootDir = path.resolve(process.cwd(), options.dir);
  if (!(await fs.pathExists(rootDir))) {
    throw new Error(`Upload source directory does not exist: ${rootDir}`);
  }

  const allFiles = await collectCandidateFiles(rootDir);
  const items = [];
  let skippedCount = 0;

  for (const localPath of allFiles) {
    const relPosix = path.relative(rootDir, localPath).split(path.sep).join('/');
    const parts = relPosix.split('/');
    if (parts.some((p) => !p || p === '.' || p === '..')) {
      throw new Error(`Unsafe relative path rejected: "${relPosix}"`);
    }
    if (parts.length !== 3) {
      skippedCount++;
      continue;
    }

    const fileName = parts[2];
    const headerSpec = resolveObjectHeaders(fileName);
    if (!headerSpec) {
      skippedCount++;
      continue;
    }

    const slugLower = parts[0].toLowerCase();
    const weightDir = parts[1];
    const remoteKey = `${safePrefix}${slugLower}/${weightDir}/${fileName}`;
    if (!remoteKey.startsWith(REQUIRED_OSS_PREFIX) || !SAFE_REMOTE_KEY_RE.test(remoteKey)) {
      throw new Error(`Computed remote key failed immutable v2 check: "${remoteKey}"`);
    }

    const stat = await fs.stat(localPath);
    items.push({
      localPath,
      relPath: relPosix,
      remoteKey,
      bytes: stat.size,
      headers: headerSpec.headers,
      encodingNote: headerSpec.encodingNote,
    });
  }

  if (items.length === 0) {
    throw new Error(`No valid v2 font package assets (<slug>/<Weight>/*) found in ${rootDir}`);
  }

  const requiredEnv = ['OSS_ACCESS_KEY_ID', 'OSS_ACCESS_KEY_SECRET', 'OSS_BUCKET', 'OSS_REGION'];
  const missingEnv = requiredEnv.filter((k) => !process.env[k]);

  return {
    prefix: safePrefix,
    sourceDir: rootDir,
    totalObjects: items.length,
    skippedFiles: skippedCount,
    totalBytes: items.reduce((sum, item) => sum + item.bytes, 0),
    credentialsConfigured: missingEnv.length === 0,
    missingEnvNames: missingEnv,
    items,
  };
}

function createOssClientFromEnv(env = process.env) {
  const required = ['OSS_ACCESS_KEY_ID', 'OSS_ACCESS_KEY_SECRET', 'OSS_BUCKET', 'OSS_REGION'];
  const missing = required.filter((name) => !env[name]);
  if (missing.length > 0) {
    throw new Error(`Missing required OSS environment variables for --execute: ${missing.join(', ')}`);
  }
  const clientConfig = {
    accessKeyId: env.OSS_ACCESS_KEY_ID,
    accessKeySecret: env.OSS_ACCESS_KEY_SECRET,
    bucket: env.OSS_BUCKET,
    region: env.OSS_REGION,
  };
  if (env.OSS_ENDPOINT) {
    clientConfig.endpoint = env.OSS_ENDPOINT;
  }
  return new OSS(clientConfig);
}

async function putWithRetry(client, item, maxRetries = 3) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await client.put(item.remoteKey, item.localPath, { headers: item.headers });
      return;
    } catch (err) {
      if (attempt === maxRetries) throw err;
      await new Promise((r) => setTimeout(r, attempt * 500));
    }
  }
}

async function executeUploadPlan(options = {}) {
  if (options.dryRun && options.execute) {
    throw new Error('Conflicting flags: cannot pass both --dry-run and --execute');
  }
  const dryRun = !Boolean(options.execute);
  const concurrency = Math.max(1, Number(options.concurrency || 8));
  const plan = await buildUploadPlan(options);

  if (dryRun) {
    return {
      ok: true,
      mode: 'dry-run',
      prefix: plan.prefix,
      totalObjects: plan.totalObjects,
      totalBytes: plan.totalBytes,
      credentialsConfigured: plan.credentialsConfigured,
      sampleObjects: plan.items.slice(0, 8).map((i) => ({
        remoteKey: i.remoteKey,
        bytes: i.bytes,
        headers: i.headers,
        encodingNote: i.encodingNote,
      })),
      items: plan.items,
    };
  }

  const client = options.ossClient || createOssClientFromEnv(process.env);
  const limiter = pLimit(concurrency);
  let uploaded = 0;

  await Promise.all(
    plan.items.map((item) =>
      limiter(async () => {
        if (!item.remoteKey.startsWith(REQUIRED_OSS_PREFIX)) {
          throw new Error(`Refusing non-v2 upload key: ${item.remoteKey}`);
        }
        await putWithRetry(client, item);
        uploaded++;
      })
    )
  );

  return {
    ok: true,
    mode: 'execute',
    prefix: plan.prefix,
    uploadedObjects: uploaded,
    totalBytes: plan.totalBytes,
  };
}

async function runCli() {
  const argv = yargs(hideBin(process.argv))
    .usage('Usage: node scripts/v2/upload-v2-oss.js --dir <BatchOutDir> [--prefix wenfeng/fonts-v2/] [--execute]')
    .option('dir', { alias: ['d', 'in'], type: 'string', demandOption: true, describe: 'Local v2 batch output directory' })
    .option('prefix', { alias: 'p', type: 'string', default: REQUIRED_OSS_PREFIX, describe: 'Target OSS prefix under wenfeng/fonts-v2/' })
    .option('dry-run', { type: 'boolean', default: false, describe: 'Simulate upload without network calls (default behavior)' })
    .option('execute', { type: 'boolean', default: false, describe: 'Perform live OSS upload (requires explicit flag)' })
    .option('concurrency', { alias: 'c', type: 'number', default: 8, describe: 'Max concurrent OSS PUT requests' })
    .option('json-out', { type: 'string', describe: 'Optional file path to write JSON upload summary' })
    .strict()
    .help()
    .parseSync();

  const summary = await executeUploadPlan(argv);
  const cliReport = {
    ok: summary.ok,
    mode: summary.mode,
    prefix: summary.prefix,
    totalObjects: summary.totalObjects ?? summary.uploadedObjects,
    totalBytes: summary.totalBytes,
    credentialsConfigured: summary.credentialsConfigured,
    sampleObjects: summary.sampleObjects,
  };

  if (argv.jsonOut) {
    await fs.outputJson(path.resolve(process.cwd(), argv.jsonOut), summary, { spaces: 2 });
  }

  console.log(
    `[UPLOAD-V2] mode=${cliReport.mode} prefix=${cliReport.prefix} ` +
    `objects=${cliReport.totalObjects} bytes=${cliReport.totalBytes}`
  );
}

if (require.main === module) {
  runCli().catch((err) => {
    console.error(`[ERR] upload-v2-oss failed: ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  REQUIRED_OSS_PREFIX,
  assertSafeV2Prefix,
  resolveObjectHeaders,
  buildUploadPlan,
  executeUploadPlan,
};
