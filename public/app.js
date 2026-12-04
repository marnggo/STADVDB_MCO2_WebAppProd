const $ = (s) => document.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmt = (n) => Number(n).toLocaleString('en-US');
const PAGE = 50;
const SCOPE = { server0: 'All stores', server1: 'Store 1', server2: 'Store 2' };
const MENU_SCOPE = { server0: 'Central node', server1: 'Fragment, store 1', server2: 'Fragment, store 2' };
const STORE_NODE = { 1: 'server1', 2: 'server2' };
// A fragment session only sees its own store in the UI. The backend still lets nodes read each other (used by the test cases).
const OWN_STORE = { server1: '1', server2: '2' };
const CHECK = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
const ALERT = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/></svg>';

let config;
let health = null;          
let pending = 0;            
const lastRows = {};        // last known row count per node
let offset = 0, query = {}, rowsById = {}, editing = null, deleting = null, payError = null, payData = null;

// The server1/server2 apps are locked to their own node; only the central app can switch.
const session = () => (OWN_STORE[config.self] || !config.nodes.includes(localStorage.getItem('sessionNode')) ? config.self : localStorage.getItem('sessionNode'));
const online = (id) => Boolean(health?.[id]?.online);
const ownStore = () => OWN_STORE[session()]; // undefined for the central node
const visibleNodes = () => (ownStore() ? [session()] : config.nodes);
function applyScope() {
  const own = ownStore();
  const locked = Boolean(OWN_STORE[config.self]);
  $('#switchBtn').disabled = locked;
  $('#switchBtn svg').toggleAttribute('hidden', locked);
  $('#searchForm').store.closest('label').hidden = Boolean(own);
  const reportsTab = $('[data-tab="reports"]');
  reportsTab.hidden = Boolean(own); // reports cover every store
  if (own && reportsTab.getAttribute('aria-selected') === 'true') $('[data-tab="payments"]').click();
}
const sq = (on) => `<span class="sq${on ? '' : ' off'}" aria-hidden="true"></span>`;
const list = (items) => items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}` : items[0];

async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json', 'X-Node': session(), ...opts.headers } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.error || `Request failed (HTTP ${res.status})`), { status: res.status });
  return body;
}

function toast(msg, type = 'success') {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `show ${type}`;
  clearTimeout(t.timer);
  t.timer = setTimeout(() => (t.className = type), 5000);
}

const banner = (msg, type = 'warning') => (msg ? `<div class="banner${type === 'error' ? ' error' : ''}">${ALERT}<span>${esc(msg)}</span></div>` : '');

// ---------- node switcher ----------
function renderSwitcher() {
  const me = session();
  $('#switchNode').textContent = me;
  $('#switchSq').className = `sq${online(me) ? '' : ' off'}`;
  $('#nodeMenu').innerHTML = config.nodes.map((id) => `
    <button class="menu-item" role="menuitemradio" aria-checked="${id === me}" data-node="${id}">
      ${sq(online(id))}<span class="label"><b>${id}</b><small>${MENU_SCOPE[id]}${id === config.self ? ', this server' : ''}</small></span>${id === me ? CHECK : ''}
    </button>`).join('');
}
function toggleMenu(open) {
  $('#nodeMenu').hidden = !open;
  $('#switchBtn').setAttribute('aria-expanded', open);
  if (open) $('#nodeMenu [aria-checked="true"]')?.focus();
}
$('#switchBtn').onclick = (e) => { e.stopPropagation(); toggleMenu($('#nodeMenu').hidden); };
$('#nodeMenu').onclick = (e) => {
  const node = e.target.closest('[data-node]')?.dataset.node;
  if (!node) return;
  localStorage.setItem('sessionNode', node);
  toggleMenu(false);
  $('#switchBtn').focus();
  applyScope(); renderSwitcher(); renderStrip(); loadPayments();
  if (!$('#tab-nodes').hidden) loadNodes();
};
document.addEventListener('click', (e) => { if (!e.target.closest('.switcher')) toggleMenu(false); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#nodeMenu').hidden) { toggleMenu(false); $('#switchBtn').focus(); } });

// ---------- node cards ----------
function syncChip() {
  if (!['server0', 'server1', 'server2'].every(online)) return '';
  const ok = health.server0.rows === health.server1.rows + health.server2.rows;
  return ok ? '<span class="chip lime">In sync</span>' : '<span class="chip bad">Row counts differ</span>';
}
function nodeCard(id, compact) {
  const h = health?.[id];
  const count = !health ? '<span class="num off">…</span>'
    : h.online ? `<span class="num">${fmt(h.rows)}</span><span class="unit">rows</span>` : '<span class="num off">Offline</span>';
  const foot = !health || h.online ? `<span>${SCOPE[id]}</span>` : `<span class="danger">Unreachable (${esc(h.error || 'no response')})</span>`;
  return `<article class="node-card${compact ? ' compact' : ''}">
    <div class="node-head">${sq(online(id))}<span>${id}</span>${id === session() ? '<span class="chip dark">Session node</span>' : ''}</div>
    <div class="node-count">${count}</div>
    <div class="node-foot">${foot}${id === 'server0' && !compact ? syncChip() : ''}</div>
  </article>`;
}
const renderStrip = () => { $('#nodeStrip').innerHTML = visibleNodes().map((id) => nodeCard(id, false)).join(''); };

async function refreshHealth() {
  try {
    const h = await api('/api/health');
    health = h.nodes; pending = h.pendingReplication;
    for (const [id, n] of Object.entries(health)) if (n.online) lastRows[id] = n.rows;
  } catch {
    health = Object.fromEntries(config.nodes.map((id) => [id, { online: false, error: 'app server unreachable' }]));
  }
  renderSwitcher(); renderStrip(); renderPayBanner();
}

// ---------- payments ----------
function contextFor({ servedBy }) {
  if (servedBy.length > 1) return `Merged from ${servedBy.join(' + ')}`;
  if (servedBy[0] === 'server0') return 'Central node';
  return `Fragment for store ${servedBy[0] === 'server1' ? 1 : 2}`;
}
function renderPayBanner() {
  let html = '';
  if (payError) html = banner(payError, 'error');
  else if (payData?.missing?.length) html = banner(`${list(payData.missing)} ${payData.missing.length > 1 ? 'are' : 'is'} offline, so these results may be incomplete.`);
  else if (health && !online('server0') && !ownStore()) html = banner('server0 is offline. Showing rows merged from server1 and server2. Writes to server0 are queued.');
  $('#payBanner').innerHTML = html;
}
const storeChip = (s, compact) => `<span class="chip store s${s}"><i></i>${compact ? s : `Store ${s}`}</span>`;

async function loadPayments() {
  try {
    payData = await api(`/api/payments?${new URLSearchParams({ ...query, ...(ownStore() && { store: ownStore() }), limit: PAGE, offset })}`);
    payError = null;
  } catch (e) {
    payData = null; payError = e.message;
  }
  const rows = payData?.rows ?? [];
  rowsById = Object.fromEntries(rows.map((r) => [r.payment_id, r]));
  $('#payContext').textContent = payData ? contextFor(payData) : 'Unavailable';
  $('#payRows').innerHTML = rows.map((r) => `<tr>
      <td class="id">${esc(r.payment_id)}</td><td class="name">${esc(r.customer_name)}</td><td>${storeChip(r.store_id)}</td>
      <td class="amount right">${esc(r.amount)}</td><td class="date">${esc(r.payment_date)}</td>
      <td class="actions"><button class="btn soft" data-edit="${r.payment_id}">Edit</button><button class="btn danger" data-del="${r.payment_id}">Delete</button></td>
    </tr>`).join('');
  $('#payEmpty').innerHTML = rows.length || payError ? '' : emptyState();
  $('#pager').hidden = !rows.length;
  $('#pageInfo').textContent = `Showing ${offset + 1} to ${offset + rows.length}`;
  $('#prevBtn').disabled = offset === 0;
  $('#nextBtn').disabled = rows.length < PAGE;
  renderPayBanner();
}
function emptyState() {
  const filtered = query.q || query.store || query.id;
  const title = query.q ? `No payments match “${esc(query.q)}”` : filtered ? 'No payments match these filters' : 'No payments yet';
  const body = filtered ? 'Check the spelling, or clear the search to see all payments.' : 'Add the first one with New payment.';
  return `<div class="empty"><b>${title}</b><p>${body}</p>${filtered ? '<button class="btn" id="clearBtn">Clear search</button>' : ''}</div>`;
}
$('#searchForm').addEventListener('submit', (e) => {
  e.preventDefault();
  query = Object.fromEntries([...new FormData(e.target)].filter(([, v]) => v));
  offset = 0;
  loadPayments();
});
$('#searchForm').store.onchange = () => $('#searchForm').requestSubmit();
$('#payEmpty').onclick = (e) => { if (e.target.id === 'clearBtn') { $('#searchForm').reset(); $('#searchForm').requestSubmit(); } };
$('#prevBtn').onclick = () => { offset = Math.max(0, offset - PAGE); loadPayments(); };
$('#nextBtn').onclick = () => { offset += PAGE; loadPayments(); };

// ---------- new / edit dialog ----------
const form = $('#editorForm');
const LABELS = { customer_name: 'Customer name', store_id: 'Store', amount: 'Amount', payment_date: 'Payment date' };
function clearErrors() { for (const f of form.querySelectorAll('.field')) { f.classList.remove('error'); f.querySelector('.helper')?.remove(); } }
function showFieldError(message) {
  const key = Object.keys(LABELS).find((k) => message.startsWith(k));
  if (!key) return false;
  const field = form.querySelector(`[data-field="${key}"]`);
  field.classList.add('error');
  field.insertAdjacentHTML('beforeend', `<p class="helper">${esc(`${LABELS[key]}${message.slice(key.length)}.`)}</p>`);
  field.querySelector('input, select').focus();
  return true;
}
function storeHint() {
  $('#storeHint').textContent = editing
    ? 'Store decides which node holds the row, so it can’t be changed. Delete and re-add to move it.'
    : `Saved on server0 and ${STORE_NODE[form.store_id.value]} (store ${form.store_id.value} fragment).`;
}
const localNow = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 19);
function openEditor(row) {
  editing = row ?? null;
  clearErrors();
  $('#editorTitle').textContent = row ? `Edit payment #${row.payment_id}` : 'New payment';
  $('#saveBtn').textContent = row ? 'Save changes' : 'Save payment';
  form.customer_name.value = row?.customer_name ?? '';
  form.store_id.value = row?.store_id ?? ownStore() ?? '1';
  form.store_id.disabled = Boolean(row || ownStore()); // fragments can only add to their own store
  form.amount.value = row?.amount ?? '';
  form.payment_date.value = (row?.payment_date ?? localNow()).replace(' ', 'T');
  storeHint();
  $('#editor').showModal();
}
form.store_id.onchange = storeHint;
$('#newBtn').onclick = () => openEditor(null);
for (const b of document.querySelectorAll('[data-close]')) b.onclick = () => b.closest('dialog').close();

function describeWrite(verb, r) {
  const id = r.row.payment_id;
  if (r.failed.length) {
    const what = r.type === 'delete' ? `Removing it from ${list(r.failed)}` : `Copy to ${list(r.failed)}`;
    return [`${verb} #${id} on ${r.primary}. ${what} failed and is queued for recovery.`, 'warning'];
  }
  if (r.type === 'delete') return [`Deleted #${id} from ${list([r.primary, ...r.replicated])}.`, 'success'];
  return [`${verb} #${id} on ${r.primary}, copied to ${list(r.replicated)}.`, 'success'];
}
async function afterWrite(verb, r) {
  toast(...describeWrite(verb, r));
  await Promise.all([loadPayments(), refreshHealth()]);
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  clearErrors();
  const body = Object.fromEntries(new FormData(form)); // disabled store_id is left out
  if (!editing) body.store_id = form.store_id.value;
  try {
    const r = editing
      ? await api(`/api/payments/${editing.payment_id}`, { method: 'PUT', body: JSON.stringify(body) })
      : await api('/api/payments', { method: 'POST', body: JSON.stringify(body) });
    $('#editor').close();
    await afterWrite(editing ? 'Updated' : 'Saved', r);
  } catch (err) {
    if (!(err.status === 400 && showFieldError(err.message))) toast(err.message, 'error');
  }
});

// ---------- delete dialog ----------
$('#payRows').onclick = (e) => {
  const { edit, del } = e.target.dataset;
  if (edit) openEditor(rowsById[edit]);
  if (del) {
    deleting = rowsById[del];
    $('#confirmTitle').textContent = `Delete payment #${deleting.payment_id}?`;
    $('#confirmBody').textContent = `${deleting.customer_name}, ${deleting.amount}, store ${deleting.store_id}. This removes it from server0 and ${STORE_NODE[deleting.store_id]} and can’t be undone.`;
    $('#confirm').showModal();
  }
};
$('#confirmForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#confirm').close();
  try { await afterWrite('Deleted', await api(`/api/payments/${deleting.payment_id}`, { method: 'DELETE' })); }
  catch (err) { toast(err.message, 'error'); }
});

// ---------- node inspector ----------
async function loadNodes() {
  const q = $('#nodeForm').q.value;
  const results = await Promise.all(visibleNodes().map((id) =>
    api(`/api/payments?${new URLSearchParams({ node: id, q, limit: 15 })}`).then((d) => ({ id, rows: d.rows }), (e) => ({ id, error: e.message }))));
  const down = results.filter((r) => r.error).map((r) => r.id);
  const notes = [];
  if (down.length) notes.push(`${list(down)} ${down.length > 1 ? 'are' : 'is'} offline. Writes for ${down.length > 1 ? 'them' : 'it'} are queued.`);
  if (pending) notes.push(`${pending} write${pending > 1 ? 's are' : ' is'} waiting in the recovery queue.`);
  $('#nodeBanner').innerHTML = banner(notes.join(' '));
  $('#nodeGrid').innerHTML = results.map(({ id, rows, error }) => {
    if (error && health?.[id]) health[id] = { ...health[id], online: false, error: health[id].error || error };
    const body = error
      ? `<p class="note">Can’t read ${id} right now.${lastRows[id] != null ? ` Last known count: ${fmt(lastRows[id])} rows.` : ''}</p>`
      : rows.length
        ? `<table class="mini"><thead><tr><th>ID</th><th>Customer</th><th>Store</th><th class="right">Amount</th></tr></thead><tbody>${rows.map((r) =>
          `<tr><td class="id">${esc(r.payment_id)}</td><td>${esc(r.customer_name)}</td><td>${storeChip(r.store_id, true)}</td><td class="right">${esc(r.amount)}</td></tr>`).join('')}</tbody></table>`
        : `<p class="note">${q ? `No rows match “${esc(q)}” on ${id}.` : `${id} has no rows.`}</p>`;
    return `<section class="node-col" aria-label="${id}">${nodeCard(id, true)}${body}</section>`;
  }).join('');
}
$('#nodeForm').addEventListener('submit', (e) => { e.preventDefault(); refreshHealth().then(loadNodes); });

// ---------- reports ----------
$('#reportsBtn').onclick = async () => {
  $('#reportsMeta').textContent = 'Generating…';
  try {
    const { generated, reports } = await api('/api/reports');
    $('#reportsMeta').textContent = generated;
    $('#reportList').innerHTML = reports.map((r) => `<article class="card report">
      <h2>${esc(r.title)}</h2>
      <p class="meta">${r.servedBy.length ? `Served by ${esc(r.servedBy.join(' + '))}` : 'No node could answer'}${r.missing?.length ? `. ${esc(list(r.missing))} offline, so this may be incomplete` : ''}</p>
      <pre>${esc(r.text)}</pre></article>`).join('');
  } catch (e) {
    $('#reportsMeta').textContent = '';
    $('#reportList').innerHTML = banner(e.message, 'error');
  }
};

// ---------- recovery ----------
const CASES = [
  { n: 1, title: 'Replication to the central node fails', text: 'server0 crashes while server1 and server2 are saving payments. Their changes commit locally but cannot reach the central node, so they are queued.' },
  { n: 2, title: 'Central node recovers and missed writes', text: 'server0 restarts and replays the changes it missed, while new payments keep arriving. It serves traffic again only once it has caught up.' },
  { n: 3, title: 'Replication to a fragment fails', text: 'A fragment crashes while the central node is saving payments. The central node keeps accepting writes and queues the ones for the fragment.' },
  { n: 4, title: 'Fragment recovers and missed writes', text: 'The fragment restarts and replays what it missed, while writes continue. Outdated and duplicate replays are checked and skipped.' },
];
const STATE_CHIP = { ONLINE: 'lime', RECOVERING: 'warn', OFFLINE: 'bad' };
let recStatus = null, lastSeq = 0, recBusy = false, recTimer = null;
const logLines = [];

$('#caseGrid').innerHTML = CASES.map((c) => `<article class="card case" data-case="${c.n}">
  <div class="case-head"><h2>Case ${c.n}: ${c.title}</h2><span class="chip" id="verdict${c.n}" hidden></span></div>
  <p>${c.text}</p>
  <div class="case-actions"><button class="btn dark" data-run="${c.n}">Run case ${c.n}</button></div>
  <div id="caseResult${c.n}"></div>
</article>`).join('');

function renderRecNodes() {
  if (!recStatus) return;
  $('#recNodes').innerHTML = config.nodes.map((id) => {
    const n = recStatus.nodes[id];
    const act = n.state === 'ONLINE' ? `<button class="btn soft" data-crash="${id}" ${recBusy ? 'disabled' : ''}>Crash</button>`
      : n.simulatedDown ? `<button class="btn" data-restart="${id}" ${recBusy ? 'disabled' : ''}>Restart</button>` : '';
    const last = n.last ? (n.last.ok ? `Last recovery: ${n.last.applied} applied, ${n.last.stale} skipped, ${n.last.ms} ms` : `Last recovery failed: ${esc(n.last.error)}`) : SCOPE[id];
    return `<article class="node-card">
      <div class="node-head">${sq(n.state === 'ONLINE')}<span>${id}</span><span class="chip ${STATE_CHIP[n.state]}">${n.state === 'ONLINE' ? 'Online' : n.state === 'RECOVERING' ? 'Recovering' : 'Offline'}</span></div>
      <div class="node-count"><span class="num${n.queuedTo ? '' : ' off'}">${fmt(n.queuedTo)}</span><span class="unit">change${n.queuedTo === 1 ? '' : 's'} waiting to reach this node</span></div>
      <div class="node-foot"><span>${n.queuedFrom ? `${fmt(n.queuedFrom)} stored here for another node. ` : ''}${last}</span>${act}</div>
    </article>`;
  }).join('');
}
function renderQueue() {
  const p = recStatus?.pending;
  if (!p) return;
  const parts = [];
  if (p.unreadable.length) parts.push(`${list(p.unreadable)} can’t be read right now, so its share of the queue isn’t shown.`);
  $('#queueMeta').textContent = p.total ? `${fmt(p.total)} change${p.total === 1 ? '' : 's'} waiting. ${parts.join(' ')}` : `Nothing is waiting. Every committed change has reached both copies. ${parts.join(' ')}`;
  $('#queueBody').innerHTML = p.entries.length ? `<table class="mini"><thead><tr><th>Stored on</th><th>Waiting to reach</th><th>Payment</th><th>Change</th><th class="right">Attempts</th><th>Last error</th></tr></thead><tbody>${p.entries.map((e) =>
    `<tr><td>${esc(e.source)}</td><td>${esc(e.target_node)}</td><td class="id">#${esc(e.payment_id)}</td><td>${e.change_type === 'delete' ? 'Delete' : 'Save'}</td><td class="right">${e.attempts}</td><td class="id">${esc(e.last_error || '')}</td></tr>`).join('')}</tbody></table>${p.total > p.entries.length ? `<p class="note">Showing the first ${p.entries.length}.</p>` : ''}` : '';
}
function renderRecBanner() {
  const down = config.nodes.filter((id) => recStatus?.nodes[id].state === 'OFFLINE');
  const rec = config.nodes.filter((id) => recStatus?.nodes[id].state === 'RECOVERING');
  const msgs = [];
  if (down.length) msgs.push(`${list(down)} ${down.length > 1 ? 'are' : 'is'} offline. Reads fall back to the other copy and writes to ${down.length > 1 ? 'them are' : 'it is'} queued.`);
  if (rec.length) msgs.push(`${list(rec)} ${rec.length > 1 ? 'are' : 'is'} replaying missed changes and isn’t serving requests yet.`);
  $('#recBanner').innerHTML = banner(msgs.join(' '));
}
function appendEvents(events) {
  for (const e of events) logLines.push(`${e.at.slice(11, 23)}  ${e.kind.padEnd(8)} ${(e.node || '').padEnd(8)} ${e.msg}`);
  if (logLines.length > 250) logLines.splice(0, logLines.length - 250);
  const el = $('#eventLog'), stick = el.scrollTop + el.clientHeight >= el.scrollHeight - 24;
  el.textContent = logLines.join('\n');
  if (stick) el.scrollTop = el.scrollHeight;
}
async function refreshRecovery() {
  try {
    const [st, ev] = await Promise.all([api('/api/recovery/status'), api(`/api/recovery/events?since=${lastSeq}`)]);
    recStatus = st; recBusy = Boolean(st.runningCase);
    lastSeq = ev.lastSeq; appendEvents(ev.events);
    renderRecNodes(); renderQueue(); renderRecBanner();
    for (const b of document.querySelectorAll('#tab-recovery [data-run], #runAllBtn, #cleanupBtn')) b.disabled = recBusy;
  } catch (e) { $('#recBanner').innerHTML = banner(e.message, 'error'); }
}
function loadRecovery() {
  lastSeq = 0; logLines.length = 0;
  refreshRecovery();
  clearInterval(recTimer);
  recTimer = setInterval(() => { if ($('#tab-recovery').hidden) clearInterval(recTimer); else refreshRecovery(); }, 1500);
}

const WRITE_LABEL = { insert: 'Insert', update: 'Update', 'update (probe)': 'Update' };
function renderCase(r) {
  const n = r.case;
  $(`#verdict${n}`).hidden = false;
  $(`#verdict${n}`).className = `chip ${r.pass ? 'lime' : 'bad'}`;
  $(`#verdict${n}`).textContent = r.pass ? 'All checks passed' : 'Checks failed';
  const writes = r.writes ?? [];
  const trace = r.steps.map((s) => `${String(s.t).padStart(5)} ms  ${s.kind.padEnd(9)} ${s.text}`).join('\n');
  $(`#caseResult${n}`).innerHTML = `
    <ul class="checks">${r.checks.map((c) => `<li><span class="mark${c.pass ? '' : ' bad'}"></span><span><b>${esc(c.label)}</b><small>${esc(c.detail)}</small></span></li>`).join('')}</ul>
    <details><summary>Step-by-step trace (${(r.durationMs / 1000).toFixed(1)} s)</summary><pre class="log">${esc(trace)}</pre></details>
    ${writes.length ? `<details><summary>Concurrent writes (${writes.length})</summary><table class="mini"><thead><tr><th>From</th><th>Operation</th><th>Payment</th><th>Committed on</th><th>Copy</th></tr></thead><tbody>${writes.map((w) =>
      `<tr><td>${esc(w.session)}</td><td>${WRITE_LABEL[w.label] ?? esc(w.label)}</td><td class="id">${w.ok ? `#${w.id}` : ''}</td><td>${w.ok ? esc(w.primary) : `<span class="danger">${esc(w.error)}</span>`}</td><td>${!w.ok ? '' : w.failed.length ? `<span class="chip warn">Queued for ${esc(w.failed[0])}</span>` : `<span class="chip lime">Copied to ${esc(w.replicated[0])}</span>`}</td></tr>`).join('')}</tbody></table></details>` : ''}`;
  $(`#caseResult${n}`).scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
}
async function runCase(n) {
  $(`#caseResult${n}`).innerHTML = '<p class="note">Running. Watch the node cards and the event log update live.</p>';
  $(`#verdict${n}`).hidden = true;
  recBusy = true; refreshRecovery();
  try {
    const r = await api(`/api/recovery/cases/${n}`, { method: 'POST', body: JSON.stringify({ node: $('#fragSel').value }) });
    renderCase(r);
    return r;
  } catch (e) {
    $(`#caseResult${n}`).innerHTML = banner(e.message, 'error');
  } finally { await refreshRecovery(); refreshHealth(); }
}
$('#caseGrid').onclick = (e) => { const n = e.target.dataset.run; if (n) runCase(Number(n)); };
$('#runAllBtn').onclick = async () => {
  for (const c of CASES) { const r = await runCase(c.n); if (!r) break; }
  toast('Finished running the four cases.');
};
$('#recNodes').onclick = async (e) => {
  const { crash, restart } = e.target.dataset;
  try {
    if (crash) { await api(`/api/recovery/crash/${crash}`, { method: 'POST' }); toast(`${crash} crashed. Writes for it are now queued.`, 'warning'); }
    if (restart) {
      const { report } = await api(`/api/recovery/restart/${restart}`, { method: 'POST' });
      toast(report ? `${restart} recovered: ${report.applied} change${report.applied === 1 ? '' : 's'} replayed.` : `${restart} restarted.`);
    }
  } catch (err) { toast(err.message, 'error'); }
  refreshRecovery(); refreshHealth();
};
$('#verifyBtn').onclick = async () => {
  const card = $('#recVerify');
  card.hidden = false; card.innerHTML = '<h2>Synchronization check</h2><p class="meta">Checking…</p>';
  try {
    const v = await api('/api/recovery/verify');
    const sum = (x) => x ? `<span class="mono">${fmt(x.rows)} rows, ${esc(x.total)}, crc ${esc(x.checksum)}</span>` : '<span class="muted">unreachable</span>';
    const chip = (s) => s === 'IN_SYNC' ? '<span class="chip lime">In sync</span>' : s === 'DIVERGED' ? '<span class="chip bad">Diverged</span>' : '<span class="chip warn">Can’t verify</span>';
    card.innerHTML = `<h2>Synchronization check</h2><p class="meta">${esc(v.verdict)}</p>
      <table class="mini"><thead><tr><th>Store</th><th>server0 (central)</th><th>Fragment</th><th>Result</th></tr></thead><tbody>${v.stores.map((s) =>
        `<tr><td>${s.store}</td><td>${sum(s.central)}</td><td>${esc(s.fragment)}: ${sum(s.copy)}</td><td>${chip(s.status)}${s.differences.length ? `<div class="note">${s.differences.map((d) => `#${d.payment_id} ${esc(d.issue)}`).join(', ')}</div>` : ''}</td></tr>`).join('')}</tbody></table>`;
  } catch (e) { card.innerHTML = `<h2>Synchronization check</h2>${banner(e.message, 'error')}`; }
};
$('#cleanupBtn').onclick = async () => {
  try { const { removed } = await api('/api/recovery/cleanup', { method: 'POST' }); toast(`Removed ${removed} test row${removed === 1 ? '' : 's'}.`); }
  catch (e) { toast(e.message, 'error'); }
  refreshRecovery(); refreshHealth();
};

// ---------- concurrency ----------
// Each transaction is a real request sent "as" a node (X-Node); the backend takes SHARED/EXCLUSIVE locks
// on the row's primary node (primary-copy 2PL) before touching the database.
const CC_CASES = [
  { n: 1, title: 'Concurrent reads', text: 'server0, server1 and server2 read the same payment at once. Shared locks are compatible, so nobody waits.' },
  { n: 2, title: 'One writer, two readers', text: 'server1 updates the payment (exclusive lock) while server0 and server2 read it. The readers wait, then see the committed value.' },
  { n: 3, title: 'Three concurrent writers', text: 'server1, server2 and server0 update the same payment. Exclusive locks run them one at a time, in arrival order, with no lost update.' },
];
const ccSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ccNow = () => localNow().replace('T', ' ');
let ccBusy = false;

$('#ccGrid').innerHTML = CC_CASES.map((c) => `<article class="card case" data-cc="${c.n}">
  <div class="case-head"><h2>Case ${c.n}: ${c.title}</h2><span class="chip" id="ccVerdict${c.n}" hidden></span></div>
  <p>${c.text}</p>
  <div class="case-actions"><button class="btn dark" data-ccrun="${c.n}">Run case ${c.n}</button></div>
  <div id="ccResult${c.n}"></div>
</article>`).join('');

// One transaction from a given node; records when it started and finished relative to t0.
async function ccTx(t0, node, op, id, body) {
  const start = performance.now() - t0;
  try {
    const r = await api(`/api/payments/${id}`, { method: op === 'write' ? 'PUT' : 'GET', cache: 'no-store', headers: { 'X-Node': node }, body: body && JSON.stringify(body) });
    return { node, op, ok: true, start, end: performance.now() - t0, amount: (r.row ?? r).amount, primary: r.primary };
  } catch (e) {
    return { node, op, ok: false, start, end: performance.now() - t0, error: e.message };
  }
}
async function ccSeed(n) {
  const r = await api('/api/payments', { method: 'POST', headers: { 'X-Node': 'server0' }, body: JSON.stringify({ customer_name: `SIM-Case${n}`, store_id: 1, amount: '10.00', payment_date: ccNow() }) });
  return r.row.payment_id;
}
const ccWrite = (id, n, amount) => ({ customer_name: `SIM-Case${n}`, amount, payment_date: ccNow() });
const ccCheck = (label, pass, detail) => ({ label, pass: Boolean(pass), detail });

// Read the row straight from each node that should hold a copy and compare.
async function ccReplicas(id) {
  const nodes = ['server0', STORE_NODE[1]];
  const rows = await Promise.all(nodes.map((node) => api(`/api/payments?node=${node}&id=${id}`).then((r) => r.rows[0], () => null)));
  const vals = rows.map((r) => (r ? `${r.customer_name} ${r.amount}` : 'missing'));
  return ccCheck('Every copy holds the same committed row', rows.every(Boolean) && new Set(vals).size === 1, nodes.map((nd, i) => `${nd}: ${vals[i]}`).join(', '));
}

const CC_RUN = {
  1: async (id) => {
    const t0 = performance.now();
    const txs = await Promise.all(config.nodes.map((n) => ccTx(t0, n, 'read', id)));
    return { txs, checks: [
      ccCheck('All three reads succeeded', txs.every((t) => t.ok), txs.map((t) => `${t.node}: ${t.ok ? 'ok' : t.error}`).join(', ')),
      ccCheck('All three returned the same value', new Set(txs.map((t) => t.amount)).size === 1, txs.map((t) => t.amount).join(', ')),
      ccCheck('Readers did not wait for each other (their locks overlapped)', Math.max(...txs.map((t) => t.start)) < Math.min(...txs.map((t) => t.end)), 'every read was in flight at the same time'),
    ] };
  },
  2: async (id, n) => {
    const t0 = performance.now();
    const w = ccTx(t0, 'server1', 'write', id, ccWrite(id, n, '99.00'));
    await ccSleep(500); // readers arrive while the writer holds its lock
    const [writer, ...readers] = await Promise.all([w, ccTx(t0, 'server0', 'read', id), ccTx(t0, 'server2', 'read', id)]);
    return { txs: [writer, ...readers], checks: [
      ccCheck('Writer and both readers succeeded', writer.ok && readers.every((r) => r.ok), [writer, ...readers].map((t) => `${t.node}: ${t.ok ? 'ok' : t.error}`).join(', ')),
      ccCheck('Readers finished after the writer (they waited for its lock)', readers.every((r) => r.end > writer.end), readers.map((r) => `${r.node} +${Math.round(r.end - writer.end)} ms`).join(', ')),
      ccCheck('Readers saw the committed 99.00, not the old 10.00 (no dirty or stale read)', readers.every((r) => Number(r.amount) === 99), readers.map((r) => `${r.node}: ${r.amount}`).join(', ')),
    ] };
  },
  3: async (id, n) => {
    const order = [['server1', '11.00'], ['server2', '22.00'], ['server0', '33.00']];
    const t0 = performance.now(), ps = [];
    for (const [node, amount] of order) { ps.push(ccTx(t0, node, 'write', id, ccWrite(id, n, amount))); await ccSleep(300); }
    const txs = await Promise.all(ps);
    const finish = [...txs].sort((a, b) => a.end - b.end).map((t) => t.node);
    const final = await api(`/api/payments/${id}`, { headers: { 'X-Node': 'server0' } }).catch(() => ({}));
    return { txs, checks: [
      ccCheck('All three writes succeeded', txs.every((t) => t.ok), txs.map((t) => `${t.node}: ${t.ok ? 'ok' : t.error}`).join(', ')),
      ccCheck('Writers finished in arrival order', finish.join() === order.map((o) => o[0]).join(), finish.join(' → ')),
      ccCheck('Final value is the last writer’s 33.00 (no lost update)', Number(final.amount) === 33, `final amount ${final.amount}`),
    ] };
  },
};

function ccTimeline(txs) {
  const max = Math.max(...txs.map((t) => t.end));
  return `<div class="timeline">${txs.map((t) => `<div class="tl-row"><span class="tl-label">${esc(t.node)} <small>${t.op}</small></span>
    <span class="tl-track"><i class="tl-bar ${t.op}${t.ok ? '' : ' bad'}" style="left:${(t.start / max) * 100}%;width:${Math.max(((t.end - t.start) / max) * 100, 1)}%"></i></span>
    <span class="tl-ms">${Math.round(t.start)}–${Math.round(t.end)} ms</span></div>`).join('')}
    <p class="note">Bars show when each transaction was in flight. Waiting for a lock stretches a bar; serialized writers line up end to end.</p></div>`;
}
async function ccRun(n) {
  const out = $(`#ccResult${n}`), verdict = $(`#ccVerdict${n}`);
  out.innerHTML = '<p class="note">Running. Locks are requested from the row’s primary node.</p>';
  verdict.hidden = true;
  try {
    const id = await ccSeed(n);
    const { txs, checks } = await CC_RUN[n](id, n);
    checks.push(await ccReplicas(id));
    const pass = checks.every((c) => c.pass);
    verdict.hidden = false; verdict.className = `chip ${pass ? 'lime' : 'bad'}`; verdict.textContent = pass ? 'All checks passed' : 'Checks failed';
    out.innerHTML = `<p class="note">Test row #${id} (store 1, starts at 10.00)</p>${ccTimeline(txs)}
      <ul class="checks">${checks.map((c) => `<li><span class="mark${c.pass ? '' : ' bad'}"></span><span><b>${esc(c.label)}</b><small>${esc(c.detail)}</small></span></li>`).join('')}</ul>`;
    return pass;
  } catch (e) { out.innerHTML = banner(e.message, 'error'); return null; }
}
function ccLock(on) {
  ccBusy = on;
  for (const b of document.querySelectorAll('[data-ccrun], #ccRunAllBtn')) b.disabled = on;
}
$('#ccGrid').onclick = async (e) => { const n = e.target.dataset.ccrun; if (!n || ccBusy) return; ccLock(true); await ccRun(Number(n)); ccLock(false); refreshHealth(); };
$('#ccRunAllBtn').onclick = async () => {
  ccLock(true);
  for (const c of CC_CASES) if ((await ccRun(c.n)) === null) break;
  ccLock(false); refreshHealth();
  toast('Finished running the three cases.');
};
$('#ccVerifyBtn').onclick = async () => {
  const card = $('#ccVerify');
  card.hidden = false; card.innerHTML = '<h2>Consistency check</h2><p class="meta">Comparing the central node with both fragments…</p>';
  try {
    const v = await api('/api/recovery/verify');
    const sum = (x) => x ? `<span class="mono">${fmt(x.rows)} rows, ${esc(x.total)}, crc ${esc(x.checksum)}</span>` : '<span class="muted">unreachable</span>';
    const chip = (s) => s === 'IN_SYNC' ? '<span class="chip lime">Consistent</span>' : s === 'DIVERGED' ? '<span class="chip bad">Diverged</span>' : '<span class="chip warn">Can’t verify</span>';
    card.innerHTML = `<h2>Consistency check</h2><p class="meta">${esc(v.verdict)}</p>
      <table class="mini"><thead><tr><th>Store</th><th>server0 (central)</th><th>Fragment</th><th>Result</th></tr></thead><tbody>${v.stores.map((s) =>
        `<tr><td>${s.store}</td><td>${sum(s.central)}</td><td>${esc(s.fragment)}: ${sum(s.copy)}</td><td>${chip(s.status)}</td></tr>`).join('')}</tbody></table>`;
  } catch (e) { card.innerHTML = `<h2>Consistency check</h2>${banner(e.message, 'error')}`; }
};
function loadConcurrency() {
  $('#ccContext').textContent = `Primary-copy 2PL · ${config.isolation}`;
}

// ---------- tabs + boot ----------
for (const tab of document.querySelectorAll('[data-tab]')) tab.onclick = () => {
  for (const t of document.querySelectorAll('[data-tab]')) t.setAttribute('aria-selected', t === tab);
  for (const s of document.querySelectorAll('main > section')) s.hidden = s.id !== `tab-${tab.dataset.tab}`;
  if (tab.dataset.tab === 'payments') loadPayments();
  if (tab.dataset.tab === 'nodes') loadNodes();
  if (tab.dataset.tab === 'reports' && !$('#reportList').children.length) $('#reportsBtn').click();
  if (tab.dataset.tab === 'concurrency') loadConcurrency();
  if (tab.dataset.tab === 'recovery') loadRecovery();
};

(async () => {
  config = await fetch('/api/config').then((r) => r.json());
  applyScope(); renderSwitcher(); renderStrip();
  await refreshHealth();
  setInterval(refreshHealth, 5000);
  loadPayments();
})();
