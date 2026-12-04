// (Failure & Recovery)
import { pools, TABLE, CENTRAL, STORE_NODE, NODE_IDS, NODE_URL, SELF, isDown, simulateDown, simulateUp, isSimulatedDown } from './nodes.js';
import { state, nodeState, isAvailable, setState, markDown, event } from './cluster.js';
import { flush, pendingSnapshot } from './replication.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const lastRecovery = {}; // node -> report of its most recent recovery

// recovery of one node
const active = new Map();
export function recoverNode(node) {
  if (!active.has(node)) active.set(node, doRecover(node).finally(() => active.delete(node)));
  return active.get(node);
}

async function doRecover(node) {
  const t0 = Date.now();
  const report = { node, applied: 0, stale: 0, rounds: 0, unreadableSources: [], ok: false, error: null };
  setState(node, 'RECOVERING', 'reachable again; replaying missed changes before serving traffic');
  try {
    // Writes keep arriving during recovery, loop until the backlog is empty.
    while (report.rounds < 20) {
      report.rounds++;
      const r = await flush(node);
      report.applied += r.applied; report.stale += r.stale; report.unreadableSources = r.unreadable;
      if (state[node] !== 'RECOVERING') throw new Error('node failed again during recovery');
      const snap = await pendingSnapshot(1);
      if (!snap.byTarget[node]) break;
      if (r.failed) await sleep(100);
    }
    if (state[node] === 'RECOVERING' && report.rounds >= 20) throw new Error('backlog did not drain');
    setState(node, 'ONLINE', `caught up: ${report.applied} applied, ${report.stale} outdated skipped`);
    report.ok = true;
    if (report.unreadableSources.length) {
      event('warn', `could not read the replication log of ${report.unreadableSources.join(', ')}; changes held there reach ${node} when they return`, node);
    }
  } catch (e) {
    report.error = e.message;
    event('warn', `recovery aborted: ${e.message}`, node);
  }
  report.ms = Date.now() - t0;
  report.finishedAt = new Date().toISOString();
  if (report.ok) {
    report.verify = await verifySync().catch(() => null);
    if (report.verify) event('verify', report.verify.verdict, node);
  }
  lastRecovery[node] = report;
  return report;
}

// background worker 
// Probes every node. A reachable OFFLINE node starts recovery; a reachable ONLINE node with a backlog gets it flushed.
export async function tick({ wait = false } = {}) {
  const recoveries = [];
  await Promise.all(NODE_IDS.map(async (n) => {
    try {
      await pools[n].query('SELECT 1');
    } catch (e) {
      if (isDown(e)) markDown(n, e.code || e.message);
      return;
    }
    if (nodeState(n) === 'OFFLINE') recoveries.push(recoverNode(n));
  }));
  if (wait) await Promise.all(recoveries);
  const snap = await pendingSnapshot(1);
  for (const target of Object.keys(snap.byTarget)) if (isAvailable(target)) await flush(target);
}

let timer;
export async function startRecovery(intervalMs = 1500) {
  // First pass doubles as global crash recovery: any PENDING outbox entries left by a crashed app server are replayed now.
  await tick({ wait: true });
  const snap = await pendingSnapshot(1);
  event('startup', `recovery pass done; ${snap.total} change(s) still waiting${snap.unreadable.length ? ` (cannot read ${snap.unreadable.join(', ')})` : ''}`);
  timer = setInterval(() => tick().catch((e) => console.error('[recovery] tick failed:', e.message)), intervalMs);
}
export const stopRecovery = () => clearInterval(timer);

// Waits until every node is ONLINE and nothing is queued (used by the demo between cases).
export async function settle(timeoutMs = 15000) {
  const t0 = Date.now();
  for (;;) {
    await tick({ wait: true });
    const snap = await pendingSnapshot(1);
    if (NODE_IDS.every(isAvailable) && snap.total === 0) return true;
    if (Date.now() - t0 > timeoutMs) return false;
    await sleep(150);
  }
}

// simulated crash / restart 
// The simulated crash lives in this app's memory, so the other app servers are told too;
// otherwise their background worker would keep delivering to a node this one pretends is down.
function tellPeers(action, node) {
  return Promise.all(NODE_IDS.filter((id) => id !== SELF && NODE_URL[id]).map((id) =>
    fetch(`${NODE_URL[id]}/node/sim/${action}/${node}`, { method: 'POST', signal: AbortSignal.timeout(5000) })
      .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); })
      .catch((e) => event('warn', `could not tell ${id} about the simulated ${action}: ${e.message}`, node))));
}
export function crashNode(node) {
  simulateDown(node);
  markDown(node, 'simulated crash');
  event('crash', 'simulated crash: node stops answering', node);
  return tellPeers('crash', node);
}
export async function restartNode(node) {
  simulateUp(node);
  event('restart', 'simulated restart: node answers again', node);
  const report = nodeState(node) === 'ONLINE' ? null : await recoverNode(node);
  await tellPeers('restart', node); // after our replay, so the peers find nothing left and don't race it
  return report;
}
// Same crash/restart, received from another app server (no re-broadcast).
export function peerCrash(node) {
  simulateDown(node);
  markDown(node, 'simulated crash on another app server');
}
export const peerRestart = (node) => simulateUp(node); // the worker's next tick brings it back ONLINE

// sync check
const CRC = `CRC32(CONCAT_WS('|', payment_id, customer_name, store_id, amount, payment_date))`;
const summary = async (node, store) => {
  try {
    const [[r]] = await pools[node].query(
      `SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS total, COALESCE(SUM(${CRC}), 0) AS crc FROM ${TABLE} WHERE store_id = ?`, [store]);
    return { rows: Number(r.n), total: Number(r.total).toFixed(2), checksum: String(r.crc) };
  } catch (e) {
    if (!isDown(e)) throw e;
    return null;
  }
};
async function diffIds(frag, store) {
  const read = async (n) => new Map((await pools[n].query(`SELECT payment_id, ${CRC} AS crc FROM ${TABLE} WHERE store_id = ?`, [store]))[0].map((r) => [r.payment_id, String(r.crc)]));
  const [c, f] = await Promise.all([read(CENTRAL), read(frag)]);
  const out = [];
  for (const [id, crc] of c) if (!f.has(id)) out.push({ payment_id: id, issue: `missing on ${frag}` }); else if (f.get(id) !== crc) out.push({ payment_id: id, issue: 'different content' });
  for (const id of f.keys()) if (!c.has(id)) out.push({ payment_id: id, issue: `missing on ${CENTRAL}` });
  return out.slice(0, 20);
}

export async function verifySync() {
  const pending = await pendingSnapshot(1);
  const stores = await Promise.all(Object.entries(STORE_NODE).map(async ([store, frag]) => {
    const [central, fragment] = await Promise.all([summary(CENTRAL, store), summary(frag, store)]);
    const same = central && fragment && central.rows === fragment.rows && central.total === fragment.total && central.checksum === fragment.checksum;
    const status = !central || !fragment ? 'UNVERIFIABLE' : same ? 'IN_SYNC' : 'DIVERGED';
    return { store: Number(store), fragment: frag, central, copy: fragment, status, differences: status === 'DIVERGED' ? await diffIds(frag, store).catch(() => []) : [] };
  }));
  const inSync = stores.every((s) => s.status === 'IN_SYNC');
  const verdict = stores.some((s) => s.status === 'UNVERIFIABLE') ? 'CANNOT VERIFY: a node is offline.'
    : !inSync ? `DIVERGED: ${stores.filter((s) => s.status === 'DIVERGED').map((s) => `store ${s.store}`).join(', ')} differ${pending.total ? `; ${pending.total} change(s) still queued` : ''}.`
    : pending.total ? `Data matches, but ${pending.total} change(s) are still queued.`
    : 'IN SYNC: every fragment matches the central node and no changes are queued.';
  return { at: new Date().toISOString(), synced: inSync && !pending.total, verdict, stores, pending: { total: pending.total, byTarget: pending.byTarget } };
}

export function clusterStatus(snap) {
  return Object.fromEntries(NODE_IDS.map((n) => [n, {
    state: nodeState(n),
    simulatedDown: isSimulatedDown(n),
    queuedTo: snap.byTarget[n] ?? 0,     // changes this node still has to receive
    queuedFrom: snap.bySource[n] ?? 0,   // changes stored on this node waiting to reach the other copy
    last: lastRecovery[n] ? { ...lastRecovery[n], verify: undefined } : null,
  }]));
}
