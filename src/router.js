// Query router

import { pools, TABLE, COLS, CENTRAL, STORE_NODE, NODE_URL, isDown } from './nodes.js';
import { runTransaction, withLock } from './transaction.js';
import { isAvailable, markDown, event } from './cluster.js';
import { prepare, stampVersion, logChange, flush, entryStatus, applyChange } from './replication.js';

export { applyChange }; // versioned + idempotent; implemented in replication.js

export function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

export function planWrite(session, store) {
  const frag = STORE_NODE[store];
  return session === frag ? [frag, CENTRAL] : [CENTRAL, frag];
}

export function parsePayment(body, { requireStore = true } = {}) {
  const customer_name = String(body.customer_name ?? '').trim();
  if (!customer_name || customer_name.length > 100) throw httpError(400, 'customer_name must be 1-100 characters');
  const amount = String(body.amount ?? '').trim();
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(amount)) throw httpError(400, 'amount must be between 0.00 and 999.99');
  let payment_date = String(body.payment_date ?? '').trim().replace('T', ' ');
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(payment_date)) payment_date += ':00';
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(payment_date)) throw httpError(400, 'payment_date must be YYYY-MM-DD HH:MM[:SS]');
  const out = { customer_name, amount, payment_date };
  if (requireStore) {
    out.store_id = Number(body.store_id);
    if (!STORE_NODE[out.store_id]) throw httpError(400, 'store_id must be 1 or 2');
  }
  return out;
}

const retryDeadlock = async (fn) => {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) { if (e.code !== 'ER_LOCK_DEADLOCK' || i >= 3) throw e; }
  }
};

function replicatedWrite(session, store, primaryOp, paymentID = null) {
  //if (paymentID == null) return writeAndReplicate(session, store, primaryOp);
  return writeAndReplicate(session, store, primaryOp);
  
  /*
  return withLock(
    { paymentID, lockType: 'EXCLUSIVE', primaryNode: NODE_URL[STORE_NODE[store]] },
    () => writeAndReplicate(session, store, primaryOp));*/
}

// Write path (log first, then deliver):
// primaryOp(conn) returns a change record {type, row} (or null = not found).
async function writeAndReplicate(session, store, primaryOp) {
  const nodes = planWrite(session, store);
  for (const primary of nodes) {
    if (!isAvailable(primary)) continue;
    const target = nodes.find((n) => n !== primary);
    let change;
    try {
      await prepare(primary);
      change = await retryDeadlock(() => runTransaction(primary, async (conn) => {
        const c = await primaryOp(conn);
        if (!c) return null;
        const version = await stampVersion(conn, c);
        const logId = await logChange(conn, target, { ...c, version });
        return { ...c, version, logId };
      }));
    } catch (e) {
      if (!isDown(e)) throw e;
      markDown(primary, e.code || e.message);
      continue;
    }
    if (!change) throw httpError(404, 'Payment not found');
    const replicated = [], failed = [];
    let error = null;
    if (!isAvailable(target)) {
      error = `${target} is not online`;
    } else {
      await flush(target).catch((e) => { error = e.code || e.message; });
      const st = await entryStatus(primary, change.logId);
      if (st?.status !== 'DONE') error = st?.last_error || error || 'delivery pending';
    }
    if (error) {
      failed.push(target);
      event('queued', `${change.type} #${change.row.payment_id} committed on ${primary}; copy to ${target} queued (${error})`, target);
    } else {
      replicated.push(target);
    }
    return { ...change, primary, replicated, failed };
  }
  throw httpError(503, `${nodes.join(' and ')} are both unavailable; write rejected`);
}

// `sort` must match the SQL ORDER BY; it is only used when merging fragments.
export async function readFrom(session, { sql, params = [], store, sort, limit, offset = 0, only }) {
  const paged = (lim, off) => (limit == null ? [sql, params] : [`${sql} LIMIT ? OFFSET ?`, [...params, lim, off]]);
  const covering = only ? [only] : store ? [CENTRAL, STORE_NODE[store]] : [CENTRAL];
  const order = covering.includes(session) ? [session, ...covering.filter((n) => n !== session)] : covering;
  for (const node of order) {
    if (!only && !isAvailable(node)) continue; // OFFLINE or still RECOVERING (possibly stale): don't serve from it
    try {
      const [rows] = await pools[node].query(...paged(limit, offset));
      return { rows, servedBy: [node], missing: [] };
    } catch (e) {
      if (!isDown(e)) throw e;
      markDown(node, e.code || e.message);
    }
  }
  const frags = only || store ? [] : Object.values(STORE_NODE);
  const unavailable = (n) => Promise.reject(Object.assign(new Error(`${n} unavailable`), { fatal: true }));
  const results = await Promise.allSettled(frags.map((n) => (isAvailable(n) ? pools[n].query(...paged(limit + offset, 0)) : unavailable(n))));
  const up = frags.filter((_, i) => results[i].status === 'fulfilled');
  if (!up.length) throw httpError(503, `No online node holds this data (tried ${[...order, ...frags].join(', ')})`);
  let rows = results.flatMap((r) => (r.status === 'fulfilled' ? r.value[0] : []));
  if (sort) rows.sort(sort);
  if (limit != null) rows = rows.slice(offset, offset + limit);
  return { rows, servedBy: up, missing: frags.filter((n) => !up.includes(n)) };
}

const byIdDesc = (a, b) => b.payment_id - a.payment_id;

export function search(session, query) {
  const where = [], params = [];
  if (query.q) { where.push('customer_name LIKE ?'); params.push(`%${query.q}%`); }
  const store = STORE_NODE[query.store] ? Number(query.store) : undefined;
  if (store) { where.push('store_id = ?'); params.push(store); }
  if (Number(query.id)) { where.push('payment_id = ?'); params.push(Number(query.id)); }
  const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 200);
  const offset = Math.max(Number(query.offset) || 0, 0);
  return readFrom(session, {
    sql: `SELECT ${COLS} FROM ${TABLE}${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY payment_id DESC`,
    params, store, sort: byIdDesc, limit, offset,
    only: pools[query.node] ? query.node : undefined, // node inspector: read that node directly, no fallback
  });
}

export async function getById(session, id) {
  const { rows } = await readFrom(session, { sql: `SELECT ${COLS} FROM ${TABLE} WHERE payment_id = ?`, params: [id] });
  if (!rows[0]) throw httpError(404, 'Payment not found');
  return rows[0];
}

export async function getByIdLocked(session, id) {
  const { store_id } = await getById(session, id);
  return withLock(
    { paymentID: id, lockType: 'SHARED', primaryNode: NODE_URL[STORE_NODE[store_id]] },
    () => getById(session, id));
}

export function insertPayment(session, body) {
  const data = parsePayment(body);
  return replicatedWrite(session, data.store_id, async (conn) => {
    const [r] = await conn.query(
      `INSERT INTO ${TABLE} (customer_name, store_id, amount, payment_date) VALUES (?, ?, ?, ?)`,
      [data.customer_name, data.store_id, data.amount, data.payment_date]);
    return { type: 'upsert', row: { payment_id: r.insertId, ...data } };
  });
}

export async function updatePayment(session, id, body) {
  const data = parsePayment(body, { requireStore: false });
  const current = await getById(session, id);
  if (body.store_id != null && Number(body.store_id) !== current.store_id) {
    throw httpError(400, 'store_id is the fragmentation key and cannot be edited; delete and re-insert instead');
  }
  const row = { ...current, ...data };
  return replicatedWrite(session, current.store_id, async (conn) => {
    const [r] = await conn.query(
      `UPDATE ${TABLE} SET customer_name = ?, amount = ?, payment_date = ? WHERE payment_id = ?`,
      [row.customer_name, row.amount, row.payment_date, id]);
    return r.affectedRows ? { type: 'upsert', row } : null;
  }, id);
}

export async function deletePayment(session, id) {
  const current = await getById(session, id);
  return replicatedWrite(session, current.store_id, async (conn) => {
    const [r] = await conn.query(`DELETE FROM ${TABLE} WHERE payment_id = ?`, [id]);
    return r.affectedRows ? { type: 'delete', row: current } : null;
  }, id);
}