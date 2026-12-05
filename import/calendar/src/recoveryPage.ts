// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {BatchReport} from './types.ts'

function escapeHtml(value: unknown): string {
    return String(value ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;')
}

function statusClass(status: string): string {
    if (status === 'completed') return 'badge badge-ok'
    if (status.startsWith('failed')) return 'badge badge-fail'
    if (status === 'committing' || status === 'validating' || status === 'reading') return 'badge badge-run'
    return 'badge badge-idle'
}

/** Server-rendered recovery page. The embedded script re-fetches live state. */
export function renderRecoveryPage(batches: BatchReport[]): string {
    const initialData = JSON.stringify(batches).replaceAll('<', '\\u003c')
    const rowsHtml = batches.map((batch) => {
        const failedRows = batch.rows.filter((row) => row.status === 'failed')
        const rowDetails = batch.rows.map((row) => `
            <tr class="row-${escapeHtml(row.status)}">
                <td>${escapeHtml(row.page)}:${escapeHtml(row.rowIndex)}</td>
                <td>${escapeHtml(row.sourceUid ?? row.externalKey)}</td>
                <td>${escapeHtml(row.dayKey ?? '—')}</td>
                <td><span class="row-status">${escapeHtml(row.status)}</span></td>
                <td class="error-cell">${escapeHtml(row.error ?? '')}</td>
                <td>${escapeHtml(row.cardId ?? '')}</td>
            </tr>`).join('')
        return `
        <section class="batch-card" data-batch-id="${escapeHtml(batch.batchId)}">
            <header class="batch-header">
                <div>
                    <h2>${escapeHtml(batch.batchId)}</h2>
                    <div class="batch-meta">
                        <span class="${statusClass(batch.status)}" data-role="status">${escapeHtml(batch.status)}</span>
                        <span>account tz: <code>${escapeHtml(batch.accountTimeZone)}</code></span>
                        <span>board: <code>${escapeHtml(batch.boardId)}</code></span>
                        <span>pages: ${escapeHtml(batch.pageCount)}</span>
                        <span>events: ${escapeHtml(batch.eventCount)}</span>
                        <span>attempts: ${escapeHtml(batch.attempts)}</span>
                        <span>updated: ${escapeHtml(batch.updatedAt)}</span>
                    </div>
                    ${batch.error ? `<p class="batch-error" data-role="batch-error">${escapeHtml(batch.error)}</p>` : ''}
                </div>
                <div class="batch-actions">
                    <button type="button" class="retry-btn" data-retry="${escapeHtml(batch.batchId)}">
                        Retry batch
                    </button>
                    <button type="button" class="toggle-rows" data-toggle="${escapeHtml(batch.batchId)}">
                        ${batch.rows.length} rows
                    </button>
                </div>
            </header>
            <div class="counts" data-role="counts">
                <span class="count-created">created <b>${batch.summary.created}</b></span>
                <span class="count-reused">reused <b>${batch.summary.reused}</b></span>
                <span class="count-updated">updated <b>${batch.summary.updated}</b></span>
                <span class="count-manual">manual preserved <b>${batch.summary.preservedManual}</b></span>
                <span class="count-failed">failed <b>${batch.summary.failed}</b></span>
            </div>
            <div class="rows-wrap" data-rows="${escapeHtml(batch.batchId)}" ${failedRows.length > 0 ? '' : 'hidden'}>
                <table class="rows-table">
                    <thead><tr><th>page:row</th><th>source uid</th><th>account day</th><th>status</th><th>error</th><th>card id</th></tr></thead>
                    <tbody>${rowDetails}</tbody>
                </table>
            </div>
        </section>`
    }).join('')

    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>Calendar import — failed task recovery</title>
<style>
  :root { color-scheme: light dark; font-family: -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif; }
  body { margin: 0; background: #f4f6f8; color: #1f2933; }
  header.page { background: #1d3254; color: #fff; padding: 20px 28px; }
  header.page h1 { margin: 0 0 6px; font-size: 20px; }
  header.page p { margin: 0; opacity: .85; font-size: 13px; }
  main { max-width: 1180px; margin: 24px auto; padding: 0 20px; }
  .toolbar { display:flex; gap:12px; align-items:center; margin-bottom:16px; }
  .toolbar button { background:#2f6bff; color:#fff; border:0; border-radius:6px; padding:8px 14px; cursor:pointer; font-size:13px; }
  .batch-card { background:#fff; border:1px solid #d9e0e8; border-radius:10px; padding:16px 18px; margin-bottom:16px; box-shadow:0 1px 2px rgba(16,24,40,.05); }
  .batch-header { display:flex; justify-content:space-between; gap:16px; align-items:flex-start; }
  .batch-header h2 { margin:0 0 8px; font-size:16px; word-break:break-all; }
  .batch-meta { display:flex; flex-wrap:wrap; gap:6px 14px; font-size:12px; color:#52606d; }
  .batch-meta code { background:#eef2f7; padding:1px 5px; border-radius:4px; }
  .badge { display:inline-block; padding:2px 9px; border-radius:999px; font-size:11px; font-weight:700; letter-spacing:.02em; }
  .badge-ok { background:#dcfce7; color:#166534; }
  .badge-fail { background:#fee2e2; color:#991b1b; }
  .badge-run { background:#dbeafe; color:#1e40af; }
  .badge-idle { background:#e5e7eb; color:#374151; }
  .batch-error { background:#fef2f2; border:1px solid #fecaca; color:#991b1b; padding:8px 10px; border-radius:6px; font-size:12px; margin:10px 0 0; }
  .batch-actions { display:flex; flex-direction:column; gap:8px; }
  button.retry-btn, button.toggle-rows { border-radius:6px; padding:7px 12px; font-size:13px; cursor:pointer; border:1px solid #2f6bff; }
  button.retry-btn { background:#2f6bff; color:#fff; }
  button.retry-btn:disabled { opacity:.55; cursor:wait; }
  button.toggle-rows { background:#fff; color:#2f6bff; }
  .counts { display:flex; flex-wrap:wrap; gap:14px; margin:12px 0 4px; font-size:12px; color:#52606d; }
  .counts b { font-size:14px; color:#1f2933; }
  .count-failed b { color:#b91c1c; }
  .count-manual b { color:#92400e; }
  .rows-wrap { margin-top:10px; overflow-x:auto; }
  table.rows-table { width:100%; border-collapse:collapse; font-size:12px; }
  .rows-table th, .rows-table td { text-align:left; padding:6px 8px; border-bottom:1px solid #eef2f7; vertical-align:top; }
  .rows-table th { color:#7b8794; font-weight:600; }
  .error-cell { color:#991b1b; max-width:380px; }
  .row-status { font-weight:700; }
  tr.row-created .row-status, tr.row-reused .row-status { color:#166534; }
  tr.row-preserved_manual .row-status { color:#92400e; }
  tr.row-failed .row-status { color:#991b1b; }
  .flash { position:fixed; right:20px; bottom:20px; background:#111827; color:#fff; padding:10px 16px; border-radius:8px; font-size:13px; opacity:0; transition:opacity .2s; }
  .flash.show { opacity:.95; }
  .empty { color:#7b8794; font-size:14px; padding:24px; text-align:center; }
</style>
</head>
<body>
<header class="page">
  <h1>Legacy calendar import — failed task recovery</h1>
  <p>Batches are validated as a whole and published atomically. Retries reconcile by stable source UID: no duplicate cards, and manually dated blocks are preserved.</p>
</header>
<main>
  <div class="toolbar">
    <button type="button" id="refresh-btn">Refresh</button>
    <span id="updated-at" class="batch-meta"></span>
  </div>
  <div id="batch-list">${rowsHtml || '<div class="empty">No import batches yet. Submit a paginated calendar batch to get started.</div>'}</div>
</main>
<div class="flash" id="flash"></div>
<script id="initial-batches" type="application/json">${initialData}</script>
<script>
(function () {
  var listEl = document.getElementById('batch-list');
  var flashEl = document.getElementById('flash');
  function flash(msg) { flashEl.textContent = msg; flashEl.classList.add('show'); setTimeout(function(){ flashEl.classList.remove('show'); }, 2600); }
  function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }
  function badgeClass(s) { return s === 'completed' ? 'badge badge-ok' : (String(s).indexOf('failed') === 0 ? 'badge badge-fail' : (s === 'committing' || s === 'validating' || s === 'reading' ? 'badge badge-run' : 'badge badge-idle')); }
  function render(batches) {
    document.getElementById('updated-at').textContent = 'last refreshed ' + new Date().toISOString();
    if (!batches.length) { listEl.innerHTML = '<div class="empty">No import batches yet.</div>'; return; }
    listEl.innerHTML = batches.map(function (b) {
      var rows = b.rows.map(function (r) {
        return '<tr class="row-' + esc(r.status) + '"><td>' + esc(r.page) + ':' + esc(r.rowIndex) + '</td><td>' + esc(r.sourceUid || r.externalKey) + '</td><td>' + esc(r.dayKey || '—') + '</td><td><span class="row-status">' + esc(r.status) + '</span></td><td class="error-cell">' + esc(r.error || '') + '</td><td>' + esc(r.cardId || '') + '</td></tr>';
      }).join('');
      var failed = b.summary.failed > 0 || String(b.status).indexOf('failed') === 0;
      return '<section class="batch-card" data-batch-id="' + esc(b.batchId) + '">' +
        '<header class="batch-header"><div><h2>' + esc(b.batchId) + '</h2>' +
        '<div class="batch-meta"><span class="' + badgeClass(b.status) + '" data-role="status">' + esc(b.status) + '</span>' +
        '<span>account tz: <code>' + esc(b.accountTimeZone) + '</code></span><span>board: <code>' + esc(b.boardId) + '</code></span>' +
        '<span>pages: ' + esc(b.pageCount) + '</span><span>events: ' + esc(b.eventCount) + '</span><span>attempts: ' + esc(b.attempts) + '</span></div>' +
        (b.error ? '<p class="batch-error">' + esc(b.error) + '</p>' : '') + '</div>' +
        '<div class="batch-actions"><button type="button" class="retry-btn" data-retry="' + esc(b.batchId) + '">' + (failed ? 'Retry failed batch' : 'Retry / reconcile') + '</button>' +
        '<button type="button" class="toggle-rows" data-toggle="' + esc(b.batchId) + '">' + b.rows.length + ' rows</button></div></header>' +
        '<div class="counts"><span class="count-created">created <b>' + b.summary.created + '</b></span>' +
        '<span class="count-reused">reused <b>' + b.summary.reused + '</b></span>' +
        '<span class="count-updated">updated <b>' + b.summary.updated + '</b></span>' +
        '<span class="count-manual">manual preserved <b>' + b.summary.preservedManual + '</b></span>' +
        '<span class="count-failed">failed <b>' + b.summary.failed + '</b></span></div>' +
        '<div class="rows-wrap" data-rows="' + esc(b.batchId) + '" hidden><table class="rows-table"><thead><tr><th>page:row</th><th>source uid</th><th>account day</th><th>status</th><th>error</th><th>card id</th></tr></thead><tbody>' + rows + '</tbody></table></div></section>';
    }).join('');
  }
  async function refresh() {
    try {
      var res = await fetch('/api/calendar-imports/batches');
      var data = await res.json();
      render(data.batches || []);
    } catch (e) { flash('refresh failed: ' + e.message); }
  }
  listEl.addEventListener('click', async function (ev) {
    var toggle = ev.target.closest('[data-toggle]');
    if (toggle) {
      var id = toggle.getAttribute('data-toggle');
      var wrap = listEl.querySelector('[data-rows="' + id + '"]');
      if (wrap) { wrap.hidden = !wrap.hidden; }
      return;
    }
    var btn = ev.target.closest('[data-retry]');
    if (btn) {
      var batchId = btn.getAttribute('data-retry');
      btn.disabled = true; btn.textContent = 'Retrying…';
      try {
        var res = await fetch('/api/calendar-imports/batches/' + encodeURIComponent(batchId) + '/retry', {method: 'POST', headers: {'content-type': 'application/json'}, body: '{}'});
        var report = await res.json();
        flash('Retry ' + batchId + ': ' + report.status + (report.error ? ' — ' + report.error : ''));
        await refresh();
      } catch (e) { flash('retry failed: ' + e.message); btn.disabled = false; btn.textContent = 'Retry batch'; }
    }
  });
  document.getElementById('refresh-btn').addEventListener('click', refresh);
  try { render(JSON.parse(document.getElementById('initial-batches').textContent)); } catch (e) { /* server render already shows rows */ }
})();
</script>
</body>
</html>`
}
