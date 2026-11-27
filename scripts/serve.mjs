import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { externalSort } from '../src/engine/sorter.js';
import { generateDataset } from '../src/engine/dataset.js';
import { makeSource } from '../src/engine/source.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 4317);

// Request body limits keep the demo server from being used as a data dump.
const MAX_BODY_BYTES = 4096;
const MAX_COUNT = 1_500_000;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'POST' && url.pathname === '/api/sort') {
      await handleSort(req, res);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/sweep') {
      await handleSweep(req, res);
      return;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/files/')) {
      servePreviewFile(url.pathname, res);
      return;
    }
    if (req.method === 'GET') {
      serveStatic(url.pathname, res);
      return;
    }
    res.writeHead(405, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'method-not-allowed' }));
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json' });
    }
    res.end(JSON.stringify({ error: 'internal', message: err.message }));
  }
});

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw Object.assign(new Error('request body too large'), { code: 'body-too-large' });
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('request body is not valid JSON'), { code: 'bad-json' });
  }
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function normalizeConfig(raw) {
  const cfg = raw ?? {};
  const count = clampInt(cfg.count, 1000, 800_000, 60_000);
  const memoryMB = clampNum(cfg.memoryMB, 0.25, 256, 4);
  const handles = clampInt(cfg.handles, 3, 128, 12);
  const reserved = clampInt(cfg.reservedHandles, 0, Math.max(0, handles - 3), 1);
  const seed = clampInt(cfg.seed, 0, 2_000_000_000, 20261127);
  const keySpace = clampInt(cfg.keySpace, 2, 20_000, 900);
  const payloadBytes = clampInt(cfg.payloadBytes, 0, 400, 20);
  const chunkStrategy = cfg.chunkStrategy === 'fixed-records' ? 'fixed-records' : 'auto-fit';
  const chunkRecords = clampInt(cfg.chunkRecords, 1, 2_000_000, 4096);
  const tieBreak = cfg.tieBreak === 'none' ? 'none' : 'seq';
  const fault = normalizeFault(cfg.fault);
  return {
    count, memoryMB, handles, reservedHandles: reserved, seed, keySpace,
    payloadBytes, chunkStrategy, chunkRecords, tieBreak, fault,
    deepValidate: cfg.deepValidate !== false,
  };
}

function normalizeFault(f) {
  if (!f || typeof f !== 'object') return null;
  if (f.type !== 'truncate-tail' && f.type !== 'flip-byte') return null;
  if (f.type === 'truncate-tail') {
    return { type: 'truncate-tail', target: f.target === 'last' ? 'last' : 0, bytes: clampInt(f.bytes, 1, 4096, 8) };
  }
  return { type: 'flip-byte', target: f.target === 'last' ? 'last' : 0, offset: clampInt(f.offset, 16, 1 << 20, 64) };
}

async function handleSort(req, res) {
  let cfg;
  try {
    cfg = normalizeConfig(await readJson(req));
  } catch (err) {
    sendJson(res, 400, { status: 'failed', stage: 'request', code: err.code ?? 'bad-request', message: err.message });
    return;
  }
  if (cfg.count > MAX_COUNT) {
    sendJson(res, 413, { status: 'failed', stage: 'plan', code: 'count-too-large', message: `max count is ${MAX_COUNT}` });
    return;
  }
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'extsort-run-'));
  const outputPath = path.join(workDir, 'sorted.jsonl');
  const genT0 = performance.now();
  const dataset = generateDataset({
    count: cfg.count,
    seed: cfg.seed,
    keySpace: cfg.keySpace,
    payloadBytes: cfg.payloadBytes,
  });
  const generateMs = Math.round(performance.now() - genT0);
  const runT0 = performance.now();
  try {
    const report = await externalSort(
      {
        workDir,
        outputPath,
        memoryBudgetBytes: Math.round(cfg.memoryMB * 1024 * 1024),
        handleBudget: cfg.handles,
        reservedHandles: cfg.reservedHandles,
        chunkStrategy: cfg.chunkStrategy,
        chunkRecords: cfg.chunkRecords,
        tieBreak: cfg.tieBreak,
        deepValidate: cfg.deepValidate,
        fault: cfg.fault,
        previewLimit: 24,
      },
      makeSource(dataset),
    );
    // The published output is retained briefly so the page can read its real
    // first lines; everything else in the work dir is removed immediately.
    const id = String(++previewCounter);
    const entry = { path: outputPath, workDir, expires: Date.now() + PREVIEW_TTL_MS };
    previewFiles.set(id, entry);
    cleanupWorkDirExcept(workDir, outputPath);
    sendJson(res, 200, {
      status: 'ok',
      config: cfg,
      dataset: dataset.stats,
      report: scrubOutputPath(report),
      wallMs: Math.round(performance.now() - runT0),
      generateMs,
      previewFile: '/files/' + id,
    });
    setTimeout(() => {
      previewFiles.delete(id);
      fs.rmSync(workDir, { recursive: true, force: true });
    }, PREVIEW_TTL_MS);
  } catch (err) {
    sendJson(res, 422, {
      status: 'failed',
      stage: err.stage ?? 'unknown',
      code: err.code ?? 'internal-error',
      message: err.message,
      details: sanitizeDetails(err.details),
      partialReport: partialReportForClient(err.details?.partialReport),
      partialOutputRemoved: true,
      config: cfg,
      dataset: dataset.stats,
      wallMs: Math.round(performance.now() - runT0),
      generateMs,
      previewFile: null,
    });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

async function handleSweep(req, res) {
  // The sweep is a bounded, server-side matrix run of the same engine.
  let cfg;
  try {
    cfg = normalizeConfig(await readJson(req));
  } catch (err) {
    sendJson(res, 400, { status: 'failed', stage: 'request', code: err.code ?? 'bad-request', message: err.message });
    return;
  }
  if (cfg.count > 200_000) {
    sendJson(res, 413, { status: 'failed', stage: 'plan', code: 'sweep-count-too-large', message: 'sweep count max is 200,000' });
    return;
  }
  const memoryList = clampList(cfg.sweepMemoryMB, [0.5, 1, 2, 4, 8], 0.25, 256, 6);
  const handleList = clampList(cfg.sweepHandles, [4, 8, 16], 3, 64, 4);
  const rows = [];
  for (const memoryMB of memoryList) {
    for (const handles of handleList) {
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'extsort-sweep-'));
      const outputPath = path.join(workDir, 'sorted.jsonl');
      const dataset = generateDataset({ count: cfg.count, seed: cfg.seed, keySpace: cfg.keySpace, payloadBytes: cfg.payloadBytes });
      const t0 = performance.now();
      try {
        const r = await externalSort(
          {
            workDir, outputPath,
            memoryBudgetBytes: Math.round(memoryMB * 1024 * 1024),
            handleBudget: handles, reservedHandles: cfg.reservedHandles,
            chunkStrategy: cfg.chunkStrategy, chunkRecords: cfg.chunkRecords,
            tieBreak: cfg.tieBreak, deepValidate: false,
          },
          makeSource(dataset),
        );
        rows.push({
          memoryMB, handles, fanIn: r.plan.fanIn,
          runs: r.runs.length,
          layers: r.layers.length,
          mergePasses: r.layers.filter((l) => l.kind === 'intermediate').length,
          writeAmplification: r.io.writeAmplification,
          writtenMB: +(r.io.totalBodyBytesWritten / 1048576).toFixed(2),
          peakEstimatedMB: r.memory.peakEstimatedMB,
          handlesPeak: r.handles.peak,
          records: r.input.records,
          stable: r.verification.stable,
          status: 'ok',
          wallMs: Math.round(performance.now() - t0),
        });
      } catch (err) {
        rows.push({ memoryMB, handles, status: 'failed', stage: err.stage, code: err.code, message: err.message, wallMs: Math.round(performance.now() - t0) });
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    }
  }
  sendJson(res, 200, { status: 'ok', config: cfg, dataset: { count: cfg.count, seed: cfg.seed, keySpace: cfg.keySpace, payloadBytes: cfg.payloadBytes }, rows });
}

// ---------------------------------------------------------------------------
// Temporary result files, served for the in-page preview, and cleanup.
// ---------------------------------------------------------------------------
const previewFiles = new Map(); // id -> { path, workDir, expires }
let previewCounter = 0;
const PREVIEW_TTL_MS = 10 * 60 * 1000;

function cleanupWorkDirExcept(workDir, keepPath) {
  for (const name of fs.readdirSync(workDir)) {
    const p = path.join(workDir, name);
    if (p !== keepPath) fs.rmSync(p, { recursive: true, force: true });
  }
}

function servePreviewFile(pathname, res) {
  const id = pathname.slice('/files/'.length);
  const entry = previewFiles.get(id);
  if (!entry || Date.now() > entry.expires || !fs.existsSync(entry.path)) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'preview-expired' }));
    return;
  }
  const size = fs.statSync(entry.path).size;
  const MAX_SERVE = 256 * 1024;
  const contentLength = Math.min(size, MAX_SERVE);
  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'content-length': contentLength,
    'x-total-bytes': size,
    'cache-control': 'no-store',
  });
  fs.createReadStream(entry.path, { start: 0, end: contentLength - 1 }).pipe(res);
}

function serveStatic(pathname, res) {
  const file = pathname === '/' ? '/src/ui/index.html' : pathname;
  const abs = path.join(ROOT, '..', file);
  if (!abs.startsWith(path.join(ROOT, '..')) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
    return;
  }
  const ext = path.extname(abs);
  res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(abs).pipe(res);
}

// Serialize failures without leaking absolute work paths to the client.
function scrubOutputPath(report) {
  delete report.outputPath;
  return report;
}

function sanitizeDetails(details) {
  if (!details) return null;
  const out = { ...details };
  if (out.path) out.path = path.basename(String(out.path));
  delete out.stack;
  delete out.partialReport; // sent separately, and compacted
  return out;
}

/** Shrinks the partial report so a failure response stays small. */
function partialReportForClient(report) {
  if (!report) return null;
  return {
    status: report.status,
    plan: report.plan,
    input: report.input,
    runs: (report.runs ?? []).map((r) => ({
      runId: r.runId, batch: r.batch, records: r.records, bodyBytes: r.bodyBytes,
      estimatedBytes: r.estimatedBytes, firstKey: r.firstKey, lastKey: r.lastKey,
    })),
    layers: report.layers,
    io: report.io,
    memory: report.memory,
    handles: report.handles,
    verification: report.verification,
    timings: report.timings,
  };
}

function clampInt(v, lo, hi, dflt) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, n));
}

/** Sanitizes a sweep axis: bounded length, finite numbers, clamped range. */
function clampList(value, fallback, lo, hi, maxLen) {
  if (!Array.isArray(value) || value.length === 0) return fallback;
  const out = [];
  for (const v of value.slice(0, maxLen)) {
    const n = Number.parseFloat(v);
    if (!Number.isFinite(n)) continue;
    out.push(Math.max(lo, Math.min(hi, n)));
  }
  return out.length > 0 ? [...new Set(out)] : fallback;
}

function clampNum(v, lo, hi, dflt) {
  const n = Number.parseFloat(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, n));
}

const host = process.env.HOST ?? '127.0.0.1';
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`port ${PORT} is already in use; set PORT=… to pick another one`);
    process.exit(1);
  }
  console.error(err);
  process.exit(1);
});
server.listen(PORT, host, () => {
  console.log(`external-sort explorer listening on http://${host}:${PORT}`);
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));
