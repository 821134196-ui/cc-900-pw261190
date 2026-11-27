// Bounded external sort explorer — client controller.
// All numbers shown come from the server-side engine's actual run report.

const STAGES = [
  { key: 'plan', label: '计划' },
  { key: 'generate-runs', label: '生成运行段' },
  { key: 'inject-faults', label: '故障注入' },
  { key: 'validate-runs', label: '校验运行段' },
  { key: 'merge', label: '归并' },
  { key: 'finalize', label: '定稿' },
  { key: 'verify-output', label: '回读验证' },
];

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const state = {
  running: false,
  lastOk: null,
  outputLines: null,
  outputMeta: null,
  sweep: null,
};

const el = {
  form: $('#filters'),
  runBtn: $('#btn-run'),
  sweepBtn: $('#btn-sweep'),
  banner: $('#banner'),
  stages: $('#stages'),
  kpis: $('#kpis'),
  runsNote: $('#runs-note'),
  runsStrip: $('#runs-strip'),
  runsAxisLo: $('#runs-axis-lo'),
  runsAxisHi: $('#runs-axis-hi'),
  runsTip: $('#runs-tooltip'),
  runsTable: $('#runs-table'),
  mergeTree: $('#merge-tree'),
  layersTable: $('#layers-table'),
  sweepPlot: $('#sweep-plot'),
  sweepLegend: $('#sweep-legend'),
  sweepTable: $('#sweep-table'),
  sweepSub: $('#sweep-sub'),
  outputPre: $('#output-pre'),
  outputHead: $('#output-head'),
  previewBtn: $('#btn-preview'),
  previewSource: $('#preview-source'),
  dupTable: $('#dup-table'),
  crossTable: $('#crosskey-table'),
  tooltip: $('#tooltip'),
  chunkWrap: $('#chunk-rec-wrap'),
  chunkSelect: $('#f-chunk'),
};

// ---------------------------------------------------------------------------
// Form helpers
// ---------------------------------------------------------------------------
function readForm() {
  const fd = new FormData(el.form);
  const chunkStrategy = String(fd.get('chunkStrategy') ?? 'auto-fit');
  const config = {
    count: num(fd.get('count')),
    memoryMB: num(fd.get('memoryMB')),
    handles: num(fd.get('handles')),
    chunkStrategy,
    chunkRecords: num(fd.get('chunkRecords')),
    keySpace: num(fd.get('keySpace')),
    tieBreak: String(fd.get('tieBreak') ?? 'seq'),
    seed: num(fd.get('seed')),
  };
  const faultType = String(fd.get('fault') ?? '');
  if (faultType === 'truncate-tail') config.fault = { type: 'truncate-tail', target: 'last', bytes: 8 };
  if (faultType === 'flip-byte') config.fault = { type: 'flip-byte', target: 'last', offset: 64 };
  return config;
}

function applyForm(config) {
  const set = (name, value) => {
    const input = el.form.elements.namedItem(name);
    if (input) input.value = String(value);
  };
  set('count', config.count ?? 60000);
  set('memoryMB', config.memoryMB ?? 2);
  set('handles', config.handles ?? 8);
  set('chunkStrategy', config.chunkStrategy ?? 'auto-fit');
  set('chunkRecords', config.chunkRecords ?? 4096);
  set('keySpace', config.keySpace ?? 900);
  set('tieBreak', config.tieBreak ?? 'seq');
  set('seed', config.seed ?? 20261127);
  set('fault', config.fault ? config.fault.type : '');
  syncConditionalControls();
}

function syncConditionalControls() {
  el.chunkWrap.hidden = el.chunkSelect.value !== 'fixed-records';
}

el.chunkSelect.addEventListener('change', syncConditionalControls);

function num(v) {
  const n = Number.parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}

$('#btn-random').addEventListener('click', () => {
  el.form.elements.namedItem('seed').value = String(Math.floor(Math.random() * 1e9));
});

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------
const fmtInt = (n) => (n == null ? '—' : Math.round(n).toLocaleString('zh-CN'));
const fmtBytes = (n) => {
  if (n == null) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1048576 * 1024) return `${(n / 1048576).toFixed(1)} MiB`;
  return `${(n / 1073741824).toFixed(2)} GiB`;
};
const fmtMB = (n) => (n == null ? '—' : `${n.toFixed(2)} MB`);
const fmtPct = (n) => `${(n * 100).toFixed(0)}%`;

function setText(node, text) {
  if (node) node.textContent = text;
}

// ---------------------------------------------------------------------------
// Banner + stage timeline
// ---------------------------------------------------------------------------
const ICONS = {
  ok: '<circle cx="10" cy="10" r="8"/><path d="M6.4 10.2l2.4 2.4 4.8-5"/>',
  warn: '<path d="M10 3.2l7.4 13.2H2.6z"/><path d="M10 7.8v3.6"/><circle cx="10" cy="14.1" r=".6" fill="currentColor"/>',
  bad: '<circle cx="10" cy="10" r="8"/><path d="M7 7l6 6M13 7l-6 6"/>',
};

function showBanner(kind, inner) {
  el.banner.hidden = false;
  el.banner.className = 'banner ' + kind;
  const icon = $('.icn', el.banner);
  icon.innerHTML = ICONS[kind];
  const body = $('.banner-body', el.banner);
  body.replaceChildren(...inner);
}

function clearBanner() {
  el.banner.hidden = true;
}

function renderTimeline(statusByStage, note) {
  const frag = document.createDocumentFragment();
  STAGES.forEach((s, i) => {
    const status = statusByStage[s.key] ?? 'pending';
    const chip = document.createElement('span');
    chip.className = 'stage ' + status;
    chip.setAttribute('aria-label', `${s.label}：${stageLabel(status)}`);
    const dot = document.createElement('span');
    dot.className = 'dot';
    const label = document.createElement('span');
    label.textContent = s.label;
    chip.append(dot, label);
    if (status === 'failed') {
      const tag = document.createElement('span');
      tag.textContent = '失败';
      tag.className = 'stage-tag';
      chip.append(tag);
    }
    frag.append(chip);
    if (i < STAGES.length - 1) {
      const arrow = document.createElement('span');
      arrow.className = 'arrow';
      arrow.textContent = '→';
      arrow.setAttribute('aria-hidden', 'true');
      frag.append(arrow);
    }
  });
  el.stages.replaceChildren(frag);
  if (note) setText($('#timeline-sub'), note);
}

function stageLabel(status) {
  return { done: '完成', active: '进行中', failed: '失败', skipped: '跳过', pending: '未执行' }[status] ?? status;
}

function markAllStagesActiveDuringRun() {
  const map = {};
  for (const s of STAGES) map[s.key] = 'skipped';
  map.plan = 'active';
  renderTimeline(map, '正在运行：服务端按命名阶段推进。');
}

// ---------------------------------------------------------------------------
// KPI tiles
// ---------------------------------------------------------------------------
function renderKpis(report, config, { partial = false } = {}) {
  const t = report;
  const prefix = partial ? '失败前 · ' : '';
  const tiles = [
    {
      lbl: '运行段 · 批',
      val: fmtInt(t.runs.length),
      unit: ' 段',
      foot: `${fmtInt(t.input.records)} 条输入记录`,
    },
    {
      lbl: '归并层数',
      val: fmtInt(t.layers.length),
      unit: ' 层',
      foot: `扇入 ${t.plan?.fanIn ?? '—'}（句柄 ${config?.handles ?? '—'}→可用 ${t.plan?.usableHandles ?? t.handles.usable}）`,
    },
    {
      lbl: '写入放大',
      val: t.io.writeAmplification.toFixed(2),
      unit: '×',
      foot: `总写出 ${fmtBytes(t.io.totalBodyBytesWritten)} · 输入 ${fmtBytes(t.input.bodyBytes)}`,
    },
    {
      lbl: '峰值估算内存',
      val: t.memory.peakEstimatedMB.toFixed(2),
      unit: ' MB',
      foot: `预算 ${t.memory.budgetMB.toFixed(1)} MB · 上限 ${t.memory.chunkLimitMB.toFixed(2)} MB`,
    },
    {
      lbl: '句柄峰值',
      val: fmtInt(t.handles.peak),
      unit: ` / ${t.handles.usable}`,
      foot: t.handles.neverExceeded ? '从未超出预算 ✓' : '超出预算 ✗',
    },
  ];
  const frag = document.createDocumentFragment();
  for (const tile of tiles) {
    const card = document.createElement('div');
    card.className = 'kpi';
    const lbl = document.createElement('div');
    lbl.className = 'lbl';
    lbl.textContent = prefix + tile.lbl;
    const val = document.createElement('div');
    val.className = 'val';
    val.append(document.createTextNode(tile.val));
    const small = document.createElement('small');
    small.textContent = tile.unit;
    val.append(small);
    const foot = document.createElement('div');
    foot.className = 'foot';
    foot.textContent = tile.foot;
    card.append(lbl, val, foot);
    frag.append(card);
  }
  el.kpis.replaceChildren(frag);
}

// ---------------------------------------------------------------------------
// Run segment strip (one block per run batch)
// ---------------------------------------------------------------------------
const RAMP_STEPS = 5;

function renderRuns(runs, plan) {
  if (!runs || runs.length === 0) {
    el.runsStrip.replaceChildren();
    setText(el.runsNote, '本次没有生成运行段。');
    return;
  }
  const maxEst = Math.max(...runs.map((r) => r.estimatedBytes), 1);
  const limit = plan.chunkBytesLimit || maxEst;
  const frag = document.createDocumentFragment();
  runs.forEach((r) => {
    const seg = document.createElement('button');
    seg.type = 'button';
    seg.className = 'run-seg';
    seg.dataset.runId = String(r.runId);
    const ratio = Math.min(1, r.estimatedBytes / limit);
    const step = Math.min(RAMP_STEPS - 1, Math.floor(ratio * RAMP_STEPS));
    const shades = ['--ramp-200', '--ramp-300', '--ramp-400', '--ramp-500', '--ramp-600'];
    seg.style.background = `var(${shades[step]})`;
    // Share of the strip proportional to records, floored so tiny segments
    // remain hittable.
    const share = Math.max(12, (r.records / totalRecords(runs)) * 100);
    seg.style.flex = `${share} 1 0`;
    seg.setAttribute('aria-label', `第 ${r.batch + 1} 批：${fmtInt(r.records)} 条记录，键 ${r.firstKey} → ${r.lastKey}`);
    const detail = `第 ${r.batch + 1} 批 · ${fmtInt(r.records)} 条记录 · 体量 ${fmtBytes(r.bodyBytes)} · 估算内存 ${fmtBytes(r.estimatedBytes)}（上限 ${fmtBytes(limit)}）· 键 ${r.firstKey} → ${r.lastKey}`;
    seg.addEventListener('mouseenter', (ev) => showTip(ev, detail));
    seg.addEventListener('mousemove', (ev) => moveTip(ev));
    seg.addEventListener('mouseleave', hideTip);
    seg.addEventListener('focus', () => {
      const box = seg.getBoundingClientRect();
      showTipAt(box.left + box.width / 2, box.top, detail);
    });
    seg.addEventListener('blur', hideTip);
    seg.addEventListener('click', () => setText(el.runsTip, detail));
    frag.append(seg);
  });
  el.runsStrip.replaceChildren(frag);

  const totalBytes = runs.reduce((s, r) => s + r.bodyBytes, 0);
  const avgRecords = Math.round(totalRecords(runs) / runs.length);
  setText(
    el.runsNote,
    `${runs.length} 段，平均 ${fmtInt(avgRecords)} 条/段，运行段总体量 ${fmtBytes(totalBytes)}；` +
      `每段在写入前按估算字节封口，峰值估算 ${fmtBytes(Math.max(...runs.map((r) => r.estimatedBytes)))}。`,
  );
  setText(el.runsAxisLo, `第 1 批 · ${runs[0].firstKey}`);
  setText(el.runsAxisHi, `第 ${runs.length} 批 · ${runs[runs.length - 1].lastKey}`);

  // Table twin
  const tbody = $('tbody', el.runsTable);
  const rows = document.createDocumentFragment();
  for (const r of runs) {
    const tr = document.createElement('tr');
    tr.append(
      cell(String(r.batch + 1), 'num'),
      cell(fmtInt(r.records), 'num'),
      cell(fmtBytes(r.bodyBytes), 'num'),
      cell(fmtBytes(r.estimatedBytes), 'num'),
      cell(r.firstKey),
      cell(r.lastKey),
    );
    rows.append(tr);
  }
  tbody.replaceChildren(rows);
}

function totalRecords(runs) {
  return runs.reduce((s, r) => s + r.records, 0);
}

// ---------------------------------------------------------------------------
// Merge layers
// ---------------------------------------------------------------------------
function renderLayers(layers, emptyText = '尚未运行。') {
  if (!layers || layers.length === 0) {
    el.mergeTree.replaceChildren(emptyDiv(emptyText));
    return;
  }
  const frag = document.createDocumentFragment();
  const maxOut = Math.max(...layers.map((l) => l.runsOut), 1);
  for (const layer of layers) {
    const row = document.createElement('div');
    row.className = 'layer-row';
    const name = document.createElement('div');
    name.className = 'layer-name';
    name.textContent = layer.kind === 'final' ? `第 ${layer.pass + 1} 层（终）` : `第 ${layer.pass + 1} 层`;
    const bars = document.createElement('div');
    bars.className = 'layer-bars';
    // One bar per merge group; the bar's share of the row is proportional to
    // the records that group's output carries, so a 2-way final layer reads as
    // one full-width bar and a wide intermediate layer as many thin ones.
    const groups = Math.max(1, layer.groups);
    const perGroup = (layer.runsIn / groups) / maxOut;
    for (let i = 0; i < groups; i++) {
      const bar = document.createElement('div');
      bar.className = 'layer-bar' + (layer.kind === 'final' ? ' final' : '');
      bar.style.width = `calc(${(100 / groups).toFixed(3)}% - 2px)`;
      bar.style.opacity = String(0.55 + 0.45 * Math.min(1, perGroup));
      bar.title = `${layer.runsIn} 段分 ${groups} 组 → 每组 ${layer.runsOut / groups} 段输出`;
      bars.append(bar);
    }
    const meta = document.createElement('div');
    meta.className = 'layer-meta';
    meta.textContent = `输入 ${layer.runsIn} 段 → 输出 ${layer.runsOut} 段 · ${layer.groups} 组`;
    row.append(name, bars, meta);
    frag.append(row);
  }
  el.mergeTree.replaceChildren(frag);

  const tbody = $('tbody', el.layersTable);
  const rows = document.createDocumentFragment();
  for (const l of layers) {
    const tr = document.createElement('tr');
    tr.append(
      cell(String(l.pass + 1), 'num'),
      cell(l.kind === 'final' ? '最终（写输出）' : '中间'),
      cell(String(l.runsIn), 'num'),
      cell(String(l.runsOut), 'num'),
      cell(String(l.groups), 'num'),
    );
    rows.append(tr);
  }
  tbody.replaceChildren(rows);
}

function emptyDiv(text) {
  const d = document.createElement('div');
  d.className = 'empty';
  d.textContent = text;
  return d;
}

function cell(text, cls) {
  const td = document.createElement('td');
  td.textContent = text;
  if (cls) td.className = cls;
  return td;
}

// ---------------------------------------------------------------------------
// Sweep chart (write amplification across budgets)
// ---------------------------------------------------------------------------
function renderSweep(result) {
  state.sweep = result;
  if (!result || result.status !== 'ok') {
    el.sweepPlot.replaceChildren(emptyDiv('对照矩阵运行失败。'));
    el.sweepLegend.replaceChildren();
    return;
  }
  const { rows } = result;
  const okRows = rows.filter((r) => r.status === 'ok');
  const handles = [...new Set(okRows.map((r) => r.handles))].sort((a, b) => a - b);
  el.sweepPlot.replaceChildren(drawSweepChart(rows));
  renderSweepLegend(handles);
  setText(el.sweepSub, `固定数据集 ${fmtInt(result.dataset.count)} 条、种子 ${result.dataset.seed}，仅改预算。柱高为写放大；下方标出段数。点柱或表格行可回填设置。`);

  const tbody = $('tbody', el.sweepTable);
  const frag = document.createDocumentFragment();
  for (const r of rows) {
    const tr = document.createElement('tr');
    if (r.status !== 'ok') {
      tr.append(cell(fmtMB(r.memoryMB), 'num'), cell(String(r.handles), 'num'), cell('—', 'num'), cell('—', 'num'),
        cell('—', 'num'), cell('失败: ' + r.code), cell('—', 'num'), cell(''));
    } else {
      tr.append(
        cell(fmtMB(r.memoryMB), 'num'),
        cell(String(r.handles), 'num'),
        cell(String(r.fanIn), 'num'),
        cell(String(r.runs), 'num'),
        cell(String(r.layers), 'num'),
        cell(r.writeAmplification.toFixed(2) + '×', 'num'),
        cell(r.peakEstimatedMB.toFixed(2), 'num'),
      );
      const btnTd = document.createElement('td');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'link';
      btn.textContent = '回填';
      btn.addEventListener('click', () => backfillBudget(r));
      btnTd.append(btn);
      tr.append(btnTd);
      tr.classList.add('pick-row');
      tr.addEventListener('click', (ev) => {
        if (ev.target.closest('button')) return;
        backfillBudget(r);
      });
    }
    frag.append(tr);
  }
  tbody.replaceChildren(frag);
}

function backfillBudget(row) {
  applyForm({ ...readForm(), memoryMB: row.memoryMB, handles: row.handles });
  clearBanner();
  el.form.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function renderSweepLegend(handles) {
  const swatches = handles.map((h, i) => {
    const key = document.createElement('span');
    key.className = 'key';
    const sw = document.createElement('span');
    sw.className = 'sw-rect';
    sw.style.background = seriesColor(i);
    const label = document.createElement('span');
    label.textContent = `句柄 ${h}`;
    key.append(sw, label);
    return key;
  });
  el.sweepLegend.replaceChildren(...swatches);
}

// Categorical order is fixed: colour follows the series (handle budget), never
// its rank in the current chart.
function seriesColor(index) {
  return `var(--series-${Math.min(index, 2) + 1})`;
}

function drawSweepChart(rows) {
  const W = 900;
  const H = 320;
  const M = { top: 22, right: 16, bottom: 46, left: 48 };
  const plotW = W - M.left - M.right;
  const plotH = H - M.top - M.bottom;
  const svgNS = 'http://www.w3.org/2000/svg';
  const groups = [...new Set(rows.map((r) => r.memoryMB))].sort((a, b) => a - b);
  const handles = [...new Set(rows.map((r) => r.handles))].sort((a, b) => a - b);
  const okRows = rows.filter((r) => r.status === 'ok');
  const maxAmp = Math.max(1, ...okRows.map((r) => r.writeAmplification));
  const yMax = Math.ceil(maxAmp * 1.08);
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('class', 'plot');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', '不同内存与句柄预算下的磁盘写入放大');

  const y = (v) => M.top + plotH - (v / yMax) * plotH;
  const ticks = niceTicks(0, yMax, 4);
  for (const tk of ticks) {
    const line = document.createElementNS(svgNS, 'line');
    line.setAttribute('x1', M.left);
    line.setAttribute('x2', W - M.right);
    line.setAttribute('y1', y(tk));
    line.setAttribute('y2', y(tk));
    line.setAttribute('class', tk === 0 ? 'base-line' : 'grid-line');
    svg.append(line);
    const label = document.createElementNS(svgNS, 'text');
    label.setAttribute('x', M.left - 8);
    label.setAttribute('y', y(tk) + 4);
    label.setAttribute('text-anchor', 'end');
    label.setAttribute('class', 'axis-text');
    label.textContent = tk.toFixed(tk < 10 ? 1 : 0) + '×';
    svg.append(label);
  }
  // Group slots: one per memory value. One series per handle budget, drawn as
  // grouped bars.
  const slotW = plotW / groups.length;
  const barW = Math.max(4, Math.min(24, (slotW - 18) / Math.max(1, handles.length)));
  const hitRegions = [];

  groups.forEach((g, gi) => {
    handles.forEach((h, hi) => {
      const row = rows.find((r) => r.memoryMB === g && r.handles === h);
      if (!row || row.status !== 'ok') return;
      const color = seriesColor(hi);
      const x = M.left + slotW * gi + 9 + (slotW - 18 - barW * handles.length) / 2 + hi * (barW + 2);
      const barH = ((row.writeAmplification) / yMax) * plotH;
      const rect = document.createElementNS(svgNS, 'rect');
      rect.setAttribute('x', x);
      rect.setAttribute('y', M.top + plotH - barH);
      rect.setAttribute('width', Math.max(1, barW - 2));
      rect.setAttribute('height', barH);
      rect.setAttribute('rx', 4);
      rect.setAttribute('ry', 4);
      rect.setAttribute('fill', color);
      rect.dataset.focused = 'false';
      svg.append(rect);
      hitRegions.push({ x, y: M.top + plotH - barH, w: Math.max(1, barW - 2), h: barH, color, row });
    });
    const lab = document.createElementNS(svgNS, 'text');
    lab.setAttribute('x', M.left + slotW * gi + slotW / 2);
    lab.setAttribute('y', H - M.bottom + 18);
    lab.setAttribute('text-anchor', 'middle');
    lab.setAttribute('class', 'axis-text');
    lab.textContent = `${g} MB`;
    svg.append(lab);
    // Runs/layers annotation under the group. Run count depends only on the
    // memory budget, so one number is exact for the whole group; layer count
    // depends on handles, so it stays in the tooltip and the table.
    const ann = document.createElementNS(svgNS, 'text');
    ann.setAttribute('x', M.left + slotW * gi + slotW / 2);
    ann.setAttribute('y', H - M.bottom + 33);
    ann.setAttribute('text-anchor', 'middle');
    ann.setAttribute('class', 'axis-text');
    const anyRow = rows.find((r) => r.memoryMB === g && r.status === 'ok');
    ann.textContent = anyRow ? `${anyRow.runs} 段` : '—';
    svg.append(ann);
  });
  // One value label on the top bar of each memory slot (selective labeling).
  for (const g of groups) {
    const best = okRows.filter((r) => r.memoryMB === g).sort((a, b) => b.writeAmplification - a.writeAmplification)[0];
    if (!best) continue;
    const hi = handles.indexOf(best.handles);
    const gi = groups.indexOf(g);
    const x = M.left + slotW * gi + 9 + (slotW - 18 - barW * handles.length) / 2 + hi * (barW + 2) + (barW - 2) / 2;
    const txt = document.createElementNS(svgNS, 'text');
    txt.setAttribute('x', x);
    txt.setAttribute('y', y(best.writeAmplification) - 6);
    txt.setAttribute('text-anchor', 'middle');
    txt.setAttribute('class', 'data-label');
    txt.textContent = best.writeAmplification.toFixed(2) + '×';
    svg.append(txt);
  }
  // Hit layer with tooltips; a click is the same action as the table row.
  attachSweepHover(svg, hitRegions);
  return svg;
}

function attachSweepHover(svg, regions) {
  const svgNS = 'http://www.w3.org/2000/svg';
  for (const region of regions) {
    const hot = document.createElementNS(svgNS, 'rect');
    // The hit target is wider and at least 24px tall: a 6px bar is a pinpoint
    // nobody can reliably hit, and the pointer only needs to be close.
    const padX = Math.max(3, (26 - region.w) / 2);
    hot.setAttribute('x', region.x - padX);
    hot.setAttribute('y', Math.min(region.y, region.y + region.h - 24));
    hot.setAttribute('width', region.w + padX * 2);
    hot.setAttribute('height', Math.max(24, region.h));
    hot.setAttribute('fill', 'transparent');
    hot.style.cursor = 'pointer';
    const detail = `内存 ${region.row.memoryMB} MB · 句柄 ${region.row.handles} · 扇入 ${region.row.fanIn} · ` +
      `${region.row.runs} 段 · ${region.row.layers} 层 · 写放大 ${region.row.writeAmplification.toFixed(2)}× · ` +
      `峰值估算 ${region.row.peakEstimatedMB.toFixed(2)} MB · 点击回填`;
    hot.addEventListener('mouseenter', (ev) => showTip(ev, detail));
    hot.addEventListener('mousemove', (ev) => moveTip(ev));
    hot.addEventListener('mouseleave', hideTip);
    hot.addEventListener('click', () => backfillBudget(region.row));
    svg.append(hot);
  }
}

function niceTicks(min, max, count) {
  const span = max - min;
  const step0 = span / count;
  const mag = Math.pow(10, Math.floor(Math.log10(step0)));
  const steps = [1, 2, 2.5, 5, 10].map((s) => s * mag);
  const step = steps.find((s) => s >= step0) ?? mag * 10;
  const out = [];
  for (let v = min; v <= max + 1e-9; v += step) out.push(+v.toFixed(6));
  return out;
}

// ---------------------------------------------------------------------------
// Preview: fetch the real published output, render lines + duplicate samples
// ---------------------------------------------------------------------------
async function loadPreview(url) {
  if (!url) return;
  el.previewBtn.disabled = true;
  setText(el.outputPre, '读取输出文件…');
  try {
    const resp = await fetch(url);
    if (!resp.ok) throw new Error('预览文件已过期（' + resp.status + '）');
    const text = await resp.text();
    const totalBytes = Number(resp.headers.get('x-total-bytes')) || null;
    // The server serves a byte cap, which can cut the final record mid-line.
    // Drop that fragment rather than show half a JSON record as if it were a
    // valid output row.
    const served = text.length;
    const truncated = totalBytes !== null && served < totalBytes;
    const lines = text.split('\n');
    if (truncated) lines.pop();
    state.outputLines = lines.filter((l) => l.length > 0);
    state.outputMeta = { totalBytes, servedBytes: served, truncated, shownLines: state.outputLines.length };
    renderOutputLines(state.outputLines, state.lastOk, state.outputMeta);
  } catch (err) {
    setText(el.outputPre, '无法读取输出文件：' + err.message);
  } finally {
    el.previewBtn.disabled = !state.lastOk?.previewFile;
  }
}

function renderOutputLines(lines, report, meta = null) {
  if (!lines || lines.length === 0) {
    el.outputPre.textContent = '（输出为空。）';
    return;
  }
  // The server serves a capped prefix; be explicit about what is shown.
  const head = [];
  if (report) {
    head.push(`输出共 ${fmtInt(report.verification?.records)} 行；本页读取前 ${fmtInt(lines.length)} 行` +
      (meta?.truncated ? `（服务端上限 256 KiB，末行截断已丢弃）` : '（完整输出）') + '。');
  }
  setText(el.outputHead, head.join(' '));
  const text = lines.slice(0, 80).join('\n');
  el.outputPre.textContent = text + (lines.length > 80 ? '\n…' : '');
}

function renderDuplicateSamples(report) {
  const groups = report.verification?.duplicateGroups ?? [];
  const tbody = $('tbody', el.dupTable);
  const frag = document.createDocumentFragment();
  for (const g of groups) {
    const tr = document.createElement('tr');
    tr.append(
      cell(g.key),
      cell(fmtInt(g.count), 'num'),
      cell(g.seqs.slice(0, 8).join(', ') + (g.seqs.length > 8 ? ' …' : ''), 'num'),
      cell(g.ascending ? '✓ 保持到达先后' : '✗ 顺序被打乱'),
    );
    frag.append(tr);
  }
  tbody.replaceChildren(frag);
  el.dupTable.hidden = groups.length === 0;
}

function renderCrossKey(report) {
  const groups = report.verification?.previewGroups ?? [];
  const tbody = $('tbody', el.crossTable);
  const frag = document.createDocumentFragment();
  for (const g of groups.slice(0, 16)) {
    const tr = document.createElement('tr');
    tr.append(cell(g.key), cell(fmtInt(g.groupSize), 'num'), cell(fmtInt(g.firstSeq), 'num'), cell(g.line, 'mono'));
    frag.append(tr);
  }
  tbody.replaceChildren(frag);
  el.crossTable.hidden = groups.length === 0;
}

// ---------------------------------------------------------------------------
// Tooltip
// ---------------------------------------------------------------------------
function showTip(ev, detail) {
  el.tooltip.hidden = false;
  el.tooltip.textContent = detail;
  moveTip(ev);
}

function moveTip(ev) {
  if (el.tooltip.hidden) return;
  const pad = 14;
  const w = el.tooltip.offsetWidth;
  const h = el.tooltip.offsetHeight;
  let x = ev.clientX + pad;
  let y = ev.clientY - h - pad;
  if (x + w > window.innerWidth - 8) x = ev.clientX - w - pad;
  if (y < 8) y = ev.clientY + pad;
  el.tooltip.style.left = x + 'px';
  el.tooltip.style.top = y + 'px';
}

function showTipAt(x, y, detail) {
  el.tooltip.hidden = false;
  el.tooltip.textContent = detail;
  const w = el.tooltip.offsetWidth;
  const h = el.tooltip.offsetHeight;
  el.tooltip.style.left = Math.min(window.innerWidth - w - 8, Math.max(8, x - w / 2)) + 'px';
  el.tooltip.style.top = Math.max(8, y - h - 10) + 'px';
}

function hideTip() {
  el.tooltip.hidden = true;
}

// ---------------------------------------------------------------------------
// Run lifecycle
// ---------------------------------------------------------------------------
el.form.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (state.running) return;
  await runSort(readForm());
});

async function runSort(config) {
  state.running = true;
  el.runBtn.disabled = true;
  el.runBtn.textContent = '运行中…';
  clearBanner();
  markAllStagesActiveDuringRun();
  el.kpis.replaceChildren();
  setText(el.runsNote, '正在生成运行段…');
  el.runsStrip.replaceChildren();
  el.mergeTree.replaceChildren(emptyDiv('正在归并…'));
  setText(el.outputPre, '（等待运行完成。）');
  setText(el.outputHead, '');
  setText(el.previewSource, '尚未运行');
  el.dupTable.hidden = true;
  el.crossTable.hidden = true;
  el.previewBtn.disabled = true;
  state.lastOk = null;
  state.outputLines = null;

  try {
    const resp = await fetch('/api/sort', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(config),
    });
    const payload = await resp.json();
    if (payload.status === 'ok') {
      handleSuccess(payload);
    } else {
      handleFailure(payload);
    }
  } catch (err) {
    renderTimeline(allSkipped(), '运行中断：无法连接本地服务。');
    showBanner('bad', [
      textNode('运行中断：'),
      codeNode(String(err.message)),
      textNode('。请确认已执行 npm run serve。'),
    ]);
  } finally {
    state.running = false;
    el.runBtn.disabled = false;
    el.runBtn.textContent = '运行排序';
  }
}

function textNode(t) { return document.createTextNode(t); }
function codeNode(t) {
  const c = document.createElement('span');
  c.className = 'code';
  c.textContent = t;
  return c;
}

function allSkipped() {
  const m = {};
  for (const s of STAGES) m[s.key] = 'skipped';
  return m;
}

function handleSuccess(payload) {
  const { report, config } = payload;
  state.lastOk = { ...report, config, previewFile: payload.previewFile, dataset: payload.dataset };
  renderTimeline(stageMapFromReport(report, null), '全部命名阶段完成：回读校验通过后才发布输出。');
  renderKpis(report, config);
  renderRuns(report.runs, report.plan);
  renderLayers(report.layers);
  renderDuplicateSamples(report);
  renderCrossKey(report);
  setText(el.previewSource, `输出 ${fmtInt(report.verification.records)} 行 · 已回读校验`);
  el.previewBtn.disabled = !payload.previewFile;
  const stableText = report.verification.stable ? '同键按到达顺序保持' : '同键顺序被打乱';
  showBanner('ok', [    textNode(`排序完成 · ${fmtInt(report.input.records)} 条记录 · ${report.runs.length} 段 · ${report.layers.length} 层 · 写放大 ${report.io.writeAmplification.toFixed(2)}× · `),
    textNode(stableText),
    textNode(` · 耗时 ${payload.wallMs} ms（引擎 ${report.totalMs} ms）`),
  ]);
  if (payload.previewFile) loadPreview(payload.previewFile);
}

function stageMapFromReport(report, failure) {
  const map = allSkipped();
  const has = (k) => Object.prototype.hasOwnProperty.call(report?.timings ?? {}, k)
    || (k === 'merge' && report.layers?.some((l) => l.kind === 'final'))
    || (k === 'inject-faults' && report.fault);
  for (const s of STAGES) {
    if (s.key === 'inject-faults' && !report.fault) { map[s.key] = 'skipped'; continue; }
    map[s.key] = has(s.key) ? 'done' : 'skipped';
  }
  if (failure) {
    const idx = STAGES.findIndex((s) => s.key === failure.stage);
    if (idx >= 0) {
      for (let i = 0; i < idx; i++) map[STAGES[i].key] = 'done';
      map[failure.stage] = 'failed';
      for (let i = idx + 1; i < STAGES.length; i++) map[STAGES[i].key] = 'skipped';
    }
  }
  return map;
}

function handleFailure(payload) {
  const stageInfo = STAGES.find((s) => s.key === payload.stage);
  const partial = payload.partialReport ?? payload.report ?? null;
  renderTimeline(
    stageMapFromReport(partial, payload),
    payload.stage
      ? `停在阶段“${stageInfo?.label ?? payload.stage}”，其后的阶段已跳过。`
      : '运行失败。',
  );
  if (partial) {
    // Show what was produced before the failure — clearly marked as partial.
    renderKpis(partial, payload.config, { partial: true });
    renderRuns(partial.runs, partial.plan);
    renderLayers(partial.layers, '失败前未生成归并层。');
    const note = `失败前已生成 ${partial.runs.length} 个运行段、${partial.layers.length} 个归并层；这些中间结果已随失败一并丢弃，没有可预览的输出。`;
    setText(el.runsNote, note);
  } else {
    el.kpis.replaceChildren();
    setText(el.runsNote, '失败前未生成可展示的运行段。');
  }
  setText(el.outputPre, '（运行失败：没有发布任何输出文件。）');
  setText(el.outputHead, '');
  el.dupTable.hidden = true;
  el.crossTable.hidden = true;
  setText(el.previewSource, '无输出（失败）');
  state.lastOk = null;

  const body = [];
  const chip = document.createElement('span');
  chip.className = 'stage-chip';
  chip.textContent = stageInfo?.label ?? payload.stage ?? '未知阶段';
  body.push(chip, textNode(' '));
  body.push(codeNode(payload.code ?? 'failure'));
  body.push(textNode(' — '));
  body.push(textNode(payload.message ?? '运行失败'));
  const detText = compactDetails(payload.details);
  if (detText) {
    const det = document.createElement('div');
    det.className = 'code';
    det.style.marginTop = '4px';
    det.textContent = detText;
    body.push(det);
  }
  const tail = document.createElement('div');
  tail.style.marginTop = '4px';
  tail.textContent = '未发布任何输出文件，运行时生成的中间文件也已清理。';
  body.push(tail);
  showBanner('bad', body);
}

function compactDetails(d) {
  const keys = ['runName', 'declaredBodyBytes', 'presentBodyBytes', 'declaredRecords', 'expectedCrc', 'actualCrc', 'fileSize'];
  const parts = [];
  for (const k of keys) {
    if (d[k] !== undefined) parts.push(`${k}=${d[k]}`);
  }
  return parts.length ? parts.join(' · ') : '';
}

// ---------------------------------------------------------------------------
// Sweep lifecycle
// ---------------------------------------------------------------------------
el.sweepBtn.addEventListener('click', async () => {
  if (state.running || state.sweeping) return;
  state.sweeping = true;
  el.sweepBtn.disabled = true;
  el.sweepBtn.textContent = '运行中…';
  el.sweepPlot.replaceChildren(emptyDiv('正在运行预算矩阵…（每个组合都会真正跑一次）'));
  try {
    const base = readForm();
    const resp = await fetch('/api/sweep', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...base,
        count: Math.min(base.count, 120000),
        fault: null,
        sweepMemoryMB: [0.5, 1, 2, 4, 8],
        sweepHandles: [4, 8, 16],
      }),
    });
    const payload = await resp.json();
    renderSweep(payload);
  } catch (err) {
    el.sweepPlot.replaceChildren(emptyDiv('预算矩阵运行失败：' + err.message));
  } finally {
    state.sweeping = false;
    el.sweepBtn.disabled = false;
    el.sweepBtn.textContent = '运行对照矩阵';
  }
});

// ---------------------------------------------------------------------------
// Chart/table toggles
// ---------------------------------------------------------------------------
const VIEW_TARGETS = {
  runs: { chart: () => el.runsStrip.parentElement, table: () => el.runsTable },
  layers: { chart: () => el.mergeTree, table: () => el.layersTable },
  sweep: { chart: () => el.sweepPlot, table: () => el.sweepTable },
};

$$('.toggle button').forEach((btn) => {
  btn.addEventListener('click', () => {
    const view = btn.dataset.view;
    const kind = btn.dataset.kind;
    const group = btn.parentElement;
    $$('button', group).forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
    const targets = VIEW_TARGETS[view];
    if (!targets) return;
    if (kind === 'table') {
      targets.table().hidden = false;
      if (view !== 'runs') targets.chart().hidden = true;
      else {
        el.runsStrip.hidden = true;
        el.runsTip.hidden = true;
      }
    } else {
      targets.table().hidden = true;
      targets.chart().hidden = false;
      el.runsStrip.hidden = false;
      el.runsTip.hidden = false;
    }
  });
});

// ---------------------------------------------------------------------------
// Preview button
// ---------------------------------------------------------------------------
el.previewBtn.addEventListener('click', () => {
  if (state.lastOk?.previewFile) loadPreview(state.lastOk.previewFile);
});

// Initial state
syncConditionalControls();
renderTimeline(allSkipped(), '每次运行都依次经过这些命名阶段。失败会精确停在发生的阶段，其后的阶段标记为跳过。');
setText(el.sweepSub, '固定数据集与种子，仅改预算。图中是磁盘写入放大（总写出体量 / 输入体量）；选择一行可回填预算并重跑。');
