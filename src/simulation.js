// Failure & recovery simulation
//   Case 1  fragment -> central replication fails (central crashes mid-workload)
//   Case 2  central comes back and missed writes
//   Case 3  central -> fragment replication fails (a fragment crashes mid-workload)
//   Case 4  the fragment comes back and missed writes
// (if the node is not already down, 2 and 4 create the outage themselves first).
import * as db from './router.js';
import { pools, COLS, TABLE, CENTRAL, STORE_NODE, isSimulatedDown } from './nodes.js';
import { nodeState, event } from './cluster.js';
import { crashNode, restartNode, settle, verifySync } from './recovery.js';
import { pendingSnapshot, tuning, mostChangedRow, entriesFor, applyChange } from './replication.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const storeOf = (node) => Number(Object.keys(STORE_NODE).find((s) => STORE_NODE[s] === node));
const nowStr = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
let seq = 0;
const payload = (c, tag, store) => ({
  customer_name: `SIM-C${c}-${tag}-${++seq}`, store_id: store, amount: (5 + ((seq * 37) % 900)).toFixed(2), payment_date: nowStr(),
});

function newTrace(c) {
  const t0 = Date.now(), steps = [];
  return { t0, steps, log(kind, text) { steps.push({ t: Date.now() - t0, kind, text }); event('sim', `[case ${c}] ${text}`); } };
}

async function timed(label, session, fn) {
  const t = Date.now();
  try {
    const r = await fn();
    return { label, session, ok: true, type: r.type, id: r.row.payment_id, store: r.row.store_id, primary: r.primary, replicated: r.replicated, failed: r.failed, ms: Date.now() - t };
  } catch (e) {
    return { label, session, ok: false, error: e.message, ms: Date.now() - t };
  }
}
const staggered = (jobs, gap) => Promise.all(jobs.map((j, i) => sleep(i * gap).then(j)));

async function ensureHealthy(t) {
  for (const n of Object.keys(pools)) if (isSimulatedDown(n)) await restartNode(n);
  if (!(await settle())) throw db.httpError(409, 'A node is genuinely unreachable (not a simulated crash) or changes are stuck; fix that before running the simulation.');
  t.log('setup', 'all three nodes ONLINE, replication queue empty');
}

async function seed(c) {
  const seeds = { 1: [], 2: [] };
  for (const store of [1, 2]) for (let k = 0; k < 3; k++) seeds[store].push((await db.insertPayment(STORE_NODE[store], payload(c, 'seed', store))).row);
  return seeds;
}

function buildJobs(c, tag, writers, n, seeds) {
  const used = { 1: 0, 2: 0 };
  return Array.from({ length: n }, (_, i) => {
    const w = writers[i % writers.length];
    if (i % 3 === 2 && seeds && used[w.store] < 2) {
      const row = seeds[w.store][used[w.store]++];
      return () => timed('update', w.session, () => db.updatePayment(w.session, row.payment_id,
        { customer_name: row.customer_name, amount: (100 + i).toFixed(2), payment_date: nowStr() }));
    }
    return () => timed('insert', w.session, () => db.insertPayment(w.session, payload(c, tag, w.store)));
  });
}

const check = (label, pass, detail) => ({ label, pass: Boolean(pass), detail });
const summarize = (rs) => `${rs.filter((r) => r.ok).length}/${rs.length} accepted, ${rs.filter((r) => r.ok && !r.failed.length).length} replicated immediately, ${rs.filter((r) => r.ok && r.failed.length).length} queued`;

// outage phase (Cases 1 and 3)
async function outagePhase(c, t, { down, writers, n = 8 }) {
  await ensureHealthy(t);
  const seeds = await seed(c);
  const before = (await pendingSnapshot(1)).byTarget[down] ?? 0;
  const gap = 80, crashAt = 3 * gap;
  t.log('inject', `${n} concurrent writes from ${[...new Set(writers.map((w) => w.session))].join(' and ')}; ${down} will crash ${crashAt} ms in, while they are still running`);
  const crash = sleep(crashAt).then(() => { crashNode(down); t.log('crash', `${down} crashed (simulated)`); });
  const [results] = await Promise.all([staggered(buildJobs(c, 'w', writers, n, seeds), gap), crash]);

  // Same row updated twice while the copy is unreachable: two outbox entries with increasing versions.
  const probeStore = down === CENTRAL ? 1 : storeOf(down);
  const probeSession = writers.find((w) => w.store === probeStore).session;
  const probeRow = seeds[probeStore][2];
  const probe = [];
  for (const amount of ['111.11', '222.22']) {
    probe.push(await timed('update (probe)', probeSession, () => db.updatePayment(probeSession, probeRow.payment_id,
      { customer_name: probeRow.customer_name, amount, payment_date: nowStr() })));
  }
  const all = [...results, ...probe];
  const queued = all.filter((r) => r.ok && r.failed.length);
  const accepted = all.filter((r) => r.ok);
  t.log('result', summarize(all));
  for (const r of queued.slice(0, 4)) t.log('queued', `${r.type} #${r.id} committed on ${r.primary}; copy to ${r.failed[0]} queued`);

  const after = await pendingSnapshot(20);
  const readSession = down === CENTRAL ? 'server1' : CENTRAL;
  const reads = await db.search(readSession, down === CENTRAL ? { limit: 5 } : { store: storeOf(down), limit: 5 }).catch((e) => ({ error: e.message }));
  t.log('reads', reads.error ? `reads failed: ${reads.error}` : `acting from ${readSession}, a read still succeeded, served by ${reads.servedBy.join(' + ')}${reads.missing?.length ? ` (missing ${reads.missing.join(', ')})` : ''}`);
  const delta = (after.byTarget[down] ?? 0) - before;
  t.log('queue', `${down} is missing ${after.byTarget[down] ?? 0} change(s), stored in the outbox of ${Object.keys(after.bySource).join(', ') || 'nobody'}`);

  return {
    results: all,
    checks: [
      check('Every write was accepted, so no user saw an error', accepted.length === all.length, `${accepted.length}/${all.length} accepted`),
      check(`Writes that could not reach ${down} were queued, not lost`, queued.length > 0 && delta === queued.length, `${queued.length} queued; the queue for ${down} grew by ${delta}`),
      check('Queued changes sit in the outbox of the surviving node', Object.keys(after.bySource).filter((s) => s !== down).length > 0, `outboxes: ${JSON.stringify(after.bySource)}`),
      check(`Reads kept working while ${down} was down`, !reads.error && reads.rows.length > 0, reads.error ?? `served by ${reads.servedBy.join(' + ')}`),
    ],
    queue: after.entries.slice(0, 10),
  };
}

//recovery phase (Cases 2 and 4)
async function recoveryPhase(c, t, { node, writers }) {
  const backlog = (await pendingSnapshot(1)).byTarget[node] ?? 0;
  t.log('state', `${node} is ${nodeState(node)} and misses ${backlog} change(s)`);
  const targets = {};
  for (const s of [1, 2]) targets[s] = (await db.search('server1', { q: 'SIM-C', store: s, limit: 6 }).catch(() => ({ rows: [] }))).rows.slice(0, 2);
  const used = { 1: 0, 2: 0 };
  const jobs = Array.from({ length: 6 }, (_, i) => {
    const w = writers[i % writers.length];
    const row = i % 3 === 2 ? targets[w.store][used[w.store]++] : null;
    return row
      ? () => timed('update', w.session, () => db.updatePayment(w.session, row.payment_id, { customer_name: row.customer_name, amount: (300 + i).toFixed(2), payment_date: nowStr() }))
      : () => timed('insert', w.session, () => db.insertPayment(w.session, payload(c, 'r', w.store)));
  });

  tuning.replayDelayMs = 60; // slow the replay a little so writes landing mid-recovery are visible
  t.log('restart', `${node} restarts; new writes keep arriving while it replays its backlog`);
  const [report, during] = await Promise.all([restartNode(node), staggered(jobs, 50)]);
  tuning.replayDelayMs = 0;
  if (report) t.log('recovered', `${node}: ${report.applied} applied, ${report.stale} outdated skipped, ${report.rounds} pass(es), ${report.ms} ms`);
  t.log('during', `writes issued during recovery: ${summarize(during)}`);
  await settle();
  const verify = await verifySync();
  t.log('verify', verify.verdict);

  // replay the oldest (stale) and the newest (duplicate) entry again.
  let replay = null;
  const probe = await mostChangedRow(node);
  if (probe) {
    const entries = await entriesFor(probe.src, node, probe.payment_id);
    const oldest = entries[0], latest = entries.at(-1);
    const read = async () => JSON.stringify((await pools[node].query(`SELECT ${COLS} FROM ${TABLE} WHERE payment_id = ?`, [probe.payment_id]))[0][0]);
    const base = await read();
    const stale = await applyChange(node, { type: oldest.change_type, row: oldest.row, version: oldest.version });
    const mid = await read();
    const dup = await applyChange(node, { type: latest.change_type, row: latest.row, version: latest.version });
    replay = { payment_id: probe.payment_id, stale, dup, unchanged: base === mid && base === await read() };
    t.log('replay', `re-sent the OLD version of #${probe.payment_id} -> ${stale}; re-sent the NEWEST version again -> ${dup}; row ${replay.unchanged ? 'unchanged' : 'CHANGED'}`);
  }
  return {
    results: during,
    verify,
    checks: [
      check(`${node} is back ONLINE`, nodeState(node) === 'ONLINE', nodeState(node)),
      check('It replayed the changes it missed', report && backlog > 0 && report.applied + report.stale >= backlog, `${backlog} missed, ${report?.applied ?? 0} applied, ${report?.stale ?? 0} skipped as outdated`),
      check('Writes issued during recovery were accepted', during.every((r) => r.ok), summarize(during)),
      check('Central and both fragments are identical afterwards', verify.synced, verify.verdict),
      check('Outdated or duplicate replays change nothing', replay && replay.stale === 'SKIPPED_STALE' && replay.unchanged, replay ? `old version -> ${replay.stale}, newest again -> ${replay.dup}, row unchanged: ${replay.unchanged}` : 'no multi-version row found'),
    ],
  };
}

// the four cases
const fragWriters = [{ session: 'server1', store: 1 }, { session: 'server2', store: 2 }];
const centralWriters = [{ session: CENTRAL, store: 1 }, { session: CENTRAL, store: 2 }];
const reusable = async (node) => isSimulatedDown(node) && nodeState(node) === 'OFFLINE' && ((await pendingSnapshot(1)).byTarget[node] ?? 0) > 0;

export const CASES = {
  1: { title: 'Replication to the central node fails', node: CENTRAL,
    run: async (t) => outagePhase(1, t, { down: CENTRAL, writers: fragWriters }) },
  2: { title: 'Central node recovers and missed writes', node: CENTRAL,
    run: async (t) => {
      let outage = null;
      if (await reusable(CENTRAL)) t.log('reuse', `continuing from Case 1: ${CENTRAL} is still down with its backlog`);
      else outage = await outagePhase(2, t, { down: CENTRAL, writers: fragWriters });
      const rec = await recoveryPhase(2, t, { node: CENTRAL, writers: fragWriters });
      return { ...rec, results: [...(outage?.results ?? []), ...rec.results] };
    } },
  3: { title: 'Replication to a fragment fails', needsFragment: true,
    run: async (t, node) => outagePhase(3, t, { down: node, writers: centralWriters }) },
  4: { title: 'Fragment recovers and missed writes', needsFragment: true,
    run: async (t, node) => {
      let outage = null;
      if (await reusable(node)) t.log('reuse', `continuing from Case 3: ${node} is still down with its backlog`);
      else outage = await outagePhase(4, t, { down: node, writers: centralWriters });
      const rec = await recoveryPhase(4, t, { node, writers: centralWriters });
      return { ...rec, results: [...(outage?.results ?? []), ...rec.results] };
    } },
};

let running = null;
export async function runCase(c, { node } = {}) {
  const def = CASES[c];
  if (!def) throw db.httpError(404, 'Unknown case');
  if (running) throw db.httpError(409, `Case ${running} is still running`);
  const frag = node === 'server1' ? 'server1' : 'server2';
  const target = def.needsFragment ? frag : def.node;
  running = c;
  const t = newTrace(c);
  try {
    t.log('start', `Case ${c}: ${def.title}${def.needsFragment ? ` (${frag})` : ''}`);
    const out = await def.run(t, frag);
    const pass = out.checks.every((x) => x.pass);
    t.log('end', pass ? 'all checks passed' : 'some checks failed');
    return { case: c, title: def.title, node: target, pass, durationMs: Date.now() - t.t0, checks: out.checks, steps: t.steps, writes: out.results, queue: out.queue, verify: out.verify ?? null };
  } finally {
    tuning.replayDelayMs = 0;
    running = null;
  }
}
export const runningCase = () => running;

// Removes the rows created by the simulation
export async function cleanup() {
  const t = newTrace(0);
  await ensureHealthy(t);
  let removed = 0;
  for (;;) {
    const { rows } = await db.search(CENTRAL, { q: 'SIM-C', limit: 200 });
    if (!rows.length) break;
    for (const r of rows) { await db.deletePayment(CENTRAL, r.payment_id); removed++; }
  }
  await settle();
  event('sim', `cleanup removed ${removed} simulation row(s)`);
  return { removed };
}
