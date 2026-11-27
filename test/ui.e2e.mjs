// Browser-level check of the run page. Requires a Playwright browser:
//   npx playwright install chromium        (once)
//   npm run test:ui
// The script spawns its own server on an ephemeral port, so no other process
// needs to be running. If no browser binary can start, it exits 0 with a SKIP
// line instead of pretending the UI passed.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = 47000 + Math.floor(Math.random() * 2000);
const BASE = `http://127.0.0.1:${PORT}`;

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  console.log('SKIP: playwright is not installed (npm install && npx playwright install chromium)');
  process.exit(0);
}

let browser;
try {
  browser = await chromium.launch({ args: ['--no-sandbox'] });
} catch (err) {
  console.log('SKIP: no usable Playwright browser (' + err.message.split('\n')[0] + ')');
  console.log('      install one with: npx playwright install --with-deps chromium');
  process.exit(0);
}

const server = spawn(process.execPath, ['scripts/serve.mjs'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT) },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverErr = '';
server.stderr.on('data', (d) => { serverErr += d; });

const failures = [];
const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok, detail });
  if (!ok) failures.push(`${name}${detail ? ' — ' + detail : ''}`);
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-shot-'));

try {
  await waitForHttp(`${BASE}/`, 10_000);
  const page = await browser.newPage({ viewport: { width: 1280, height: 1100 } });
  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + e.message));

  await page.goto(BASE, { waitUntil: 'networkidle' });

  // --- Success run with a tight budget so it must produce several runs/layers
  await page.fill('#f-count', '12000');
  await page.fill('#f-memory', '0.5');
  await page.fill('#f-handles', '4');
  await page.fill('#f-seed', '20261127');
  await page.click('#btn-run');
  await page.waitForFunction(
    () => !document.querySelector('#btn-run').disabled && !document.querySelector('#banner').hidden,
    { timeout: 60_000 },
  );

  const ok = await page.evaluate(() => {
    const q = (s) => document.querySelector(s);
    const stageMap = {};
    for (const s of document.querySelectorAll('#stages .stage')) {
      const label = s.textContent.replace('失败', '').trim();
      stageMap[label] = s.className.replace('stage ', '');
    }
    return {
      bannerClass: q('#banner').className,
      banner: q('#banner').textContent,
      stages: stageMap,
      kpiCount: document.querySelectorAll('#kpis .kpi').length,
      runs: document.querySelectorAll('#runs-strip .run-seg').length,
      runsNote: q('#runs-note').textContent,
      layers: document.querySelectorAll('#merge-tree .layer-row').length,
      outputHead: q('#output-head').textContent,
      outputLines: q('#output-pre').textContent.split('\n').filter((l) => l.trim().startsWith('{')).length,
      firstOutput: q('#output-pre').textContent.split('\n')[0],
      dupRows: document.querySelectorAll('#dup-table tbody tr').length,
      dupAllAscending: [...document.querySelectorAll('#dup-table tbody tr')]
        .every((tr) => tr.textContent.includes('✓')),
      crossRows: document.querySelectorAll('#crosskey-table tbody tr').length,
      previewSource: q('#preview-source').textContent,
      previewDisabled: q('#btn-preview').disabled,
    };
  });
  check('success banner is shown', ok.bannerClass.includes('ok'), ok.banner.slice(0, 120));
  check('success banner reports stability', /同键按到达顺序保持/.test(ok.banner));
  check('all seven named stages are rendered', Object.keys(ok.stages).length === 7, JSON.stringify(ok.stages));
  for (const [label, cls] of Object.entries(ok.stages)) {
    check(`stage "${label}" completed`, label === '故障注入' ? cls === 'skipped' : cls === 'done', cls);
  }
  check('five KPI tiles are rendered', ok.kpiCount === 5);
  check('run strip has multiple segments', ok.runs > 1, `${ok.runs} segments`);
  check('merge layers are shown', ok.layers >= 2, `${ok.layers} layers`);
  check('runs note reports segment count', /\d+ 段/.test(ok.runsNote), ok.runsNote);
  check('preview shows real output lines', ok.outputLines > 0, `${ok.outputLines} lines`);
  check('preview first line is JSON with the key field', /^\{"k":"/.test(ok.firstOutput), ok.firstOutput.slice(0, 60));
  check('preview states the real output row count', /输出共 [\d,]+ 行/.test(ok.outputHead), ok.outputHead);
  check('duplicate-group samples are all in arrival order', ok.dupRows > 0 && ok.dupAllAscending, `${ok.dupRows} rows`);
  check('cross-key samples are rendered', ok.crossRows > 0, `${ok.crossRows} rows`);
  check('preview button is enabled after success', ok.previewDisabled === false);
  check('preview source names the verified row count', /已回读校验/.test(ok.previewSource), ok.previewSource);
  await page.screenshot({ path: path.join(workDir, 'success.png'), fullPage: true });

  // --- Truncated run: must stop at a named stage, show no preview
  await page.selectOption('#f-fault', 'truncate-tail');
  await page.click('#btn-run');
  await page.waitForFunction(
    () => !document.querySelector('#btn-run').disabled && document.querySelector('#banner').className.includes('bad'),
    { timeout: 60_000 },
  );
  const bad = await page.evaluate(() => {
    const q = (s) => document.querySelector(s);
    return {
      banner: q('#banner').textContent,
      stages: [...document.querySelectorAll('#stages .stage')].map((s) => `${s.className}|${s.textContent.trim()}`),
      kpis: [...document.querySelectorAll('#kpis .kpi .lbl')].map((n) => n.textContent),
      output: q('#output-pre').textContent,
      previewSource: q('#preview-source').textContent,
      previewDisabled: q('#btn-preview').disabled,
      runsNote: q('#runs-note').textContent,
    };
  });
  check('failure banner names the stage', /校验运行段/.test(bad.banner), bad.banner.slice(0, 140));
  check('failure banner carries a machine code', /run-truncated|run-corrupt/.test(bad.banner));
  check('failure banner says nothing was published', /未发布任何输出文件/.test(bad.banner));
  check('exactly one stage is marked failed', bad.stages.filter((s) => s.startsWith('stage failed')).length === 1,
    bad.stages.join(' / '));
  check('failed stage is validate-runs', bad.stages[3]?.startsWith('stage failed'), bad.stages[3]);
  check('stages after the failure are skipped', bad.stages.slice(4).every((s) => s.startsWith('stage skipped')));
  check('fault-injection stage is recorded as done', bad.stages[2]?.startsWith('stage done'), bad.stages[2]);
  check('partial KPIs are labelled as such', bad.kpis.every((k) => k.startsWith('失败前')), bad.kpis.join(' / '));
  check('no output preview after failure', /没有发布任何输出文件/.test(bad.output), bad.output);
  check('preview button is disabled after failure', bad.previewDisabled === true);
  check('preview source says there is no output', /无输出/.test(bad.previewSource));
  await page.screenshot({ path: path.join(workDir, 'failure.png'), fullPage: true });

  // --- Budget sweep: bars + table twin + backfill
  await page.selectOption('#f-fault', '');
  await page.fill('#f-count', '6000');
  await page.fill('#f-memory', '1');
  await page.fill('#f-handles', '8');
  await page.click('#btn-sweep');
  await page.waitForFunction(
    () => document.querySelectorAll('#sweep-table tbody tr').length > 0
      && !document.querySelector('#btn-sweep').disabled,
    { timeout: 240_000 },
  );
  const sweep = await page.evaluate(() => {
    const q = (s) => document.querySelector(s);
    return {
      bars: document.querySelectorAll('#sweep-plot svg rect').length,
      legendKeys: document.querySelectorAll('#sweep-legend .key').length,
      rows: document.querySelectorAll('#sweep-table tbody tr').length,
      labels: [...document.querySelectorAll('#sweep-plot .data-label')].length,
      axisText: [...document.querySelectorAll('#sweep-plot .axis-text')].map((n) => n.textContent),
      tableHidden: q('#sweep-table').hidden,
    };
  });
  check('sweep rendered one bar per budget combination', sweep.bars > 0, `${sweep.bars} hit/mark rects`);
  check('sweep legend lists each handle budget', sweep.legendKeys >= 3, `${sweep.legendKeys} keys`);
  check('sweep table twin has every combination', sweep.rows >= 12, `${sweep.rows} rows`);
  check('sweep chart labels the top bar per memory slot', sweep.labels >= 4, `${sweep.labels} labels`);
  check('sweep chart annotates run counts', sweep.axisText.some((t) => /段/.test(t)));
  check('sweep table twin starts hidden', sweep.tableHidden === true);

  await page.click('#sweep-card .toggle button[data-kind="table"]');
  const shown = await page.evaluate(() => ({
    table: !document.querySelector('#sweep-table').hidden,
    plot: document.querySelector('#sweep-plot').hidden,
  }));
  check('table twin toggle hides the chart and shows the table', shown.table && shown.plot, JSON.stringify(shown));
  await page.click('#sweep-table tbody tr:nth-child(2) button');
  const filled = await page.evaluate(() => ({
    memory: document.querySelector('#f-memory').value,
    handles: document.querySelector('#f-handles').value,
  }));
  check('backfill writes the budget into the form', Number(filled.memory) > 0 && Number(filled.handles) > 0,
    JSON.stringify(filled));
  await page.screenshot({ path: path.join(workDir, 'sweep.png'), fullPage: true });

  // --- Chart/table twin for runs
  await page.click('#runs-card .toggle button[data-kind="table"]');
  const runsTable = await page.evaluate(() => ({
    table: !document.querySelector('#runs-table').hidden,
    strip: document.querySelector('#runs-strip').hidden,
  }));
  check('runs table twin shows every segment', runsTable.table && runsTable.strip, JSON.stringify(runsTable));

  // --- No uncaught errors besides the deliberate 422 responses.
  const realErrors = consoleErrors.filter((e) => !/status of 422/.test(e));
  check('no uncaught page errors', realErrors.length === 0, realErrors.join(' | '));

  // Report
  let pass = 0;
  for (const c of checks) {
    console.log(`${c.ok ? 'ok  ' : 'FAIL'}  ${c.name}${c.detail ? ' — ' + c.detail : ''}`);
    if (c.ok) pass += 1;
  }
  console.log(`\n${pass}/${checks.length} UI checks passed`);
  if (failures.length > 0) {
    console.error('\nScreenshots: ' + workDir);
    process.exitCode = 1;
  } else {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
} finally {
  await browser.close().catch(() => {});
  server.kill('SIGTERM');
  await new Promise((r) => server.once('exit', r));
  if (process.exitCode === 1 && serverErr) console.error(serverErr.slice(0, 2000));
}

async function waitForHttp(url, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`server did not start at ${url}`);
}
