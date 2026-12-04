// replication
import { pools, TABLE, COLS, NODE_IDS, isDown } from './nodes.js';
import { runTransaction } from './transaction.js';
import { event, markDown } from './cluster.js';

export const tuning = { replayDelayMs: 0 }; // slows replay so writes arriving mid-recovery are observable
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DDL = [
  // Newest version seen per payment_id. deleted=1 is a tombstone, so a late/stale upsert can't resurrect a deleted row.
  `CREATE TABLE IF NOT EXISTS row_version (
     payment_id INT NOT NULL PRIMARY KEY,
     version    BIGINT NOT NULL,
     deleted    TINYINT(1) NOT NULL DEFAULT 0
   ) ENGINE = InnoDB`,
  // Outbox. Lives on the node that committed the write; target_node is the copy that still needs it.
  `CREATE TABLE IF NOT EXISTS replication_log (
     log_id      BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     target_node VARCHAR(16) NOT NULL,
     payment_id  INT NOT NULL,
     change_type VARCHAR(8) NOT NULL,
     row_json    TEXT NOT NULL,
     version     BIGINT NOT NULL,
     status      VARCHAR(8) NOT NULL DEFAULT 'PENDING',
     outcome     VARCHAR(16) NULL,
     attempts    INT NOT NULL DEFAULT 0,
     last_error  VARCHAR(255) NULL,
     created_at  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     applied_at  DATETIME(3) NULL,
     INDEX idx_target_status (target_node, status, log_id),
     INDEX idx_payment (payment_id)
   ) ENGINE = InnoDB`,
];
const ready = new Set();
// DDL auto-commits, so call this BEFORE opening a transaction on the node.
export async function prepare(node) {
  if (ready.has(node)) return;
  for (const sql of DDL) await pools[node].query(sql);
  ready.add(node);
}

// primary side: runs inside the primary's transaction
export async function stampVersion(conn, { type, row }) {
  await conn.query(
    `INSERT INTO row_version (payment_id, version, deleted) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE version = GREATEST(version + 1, VALUES(version)), deleted = VALUES(deleted)`,
    [row.payment_id, Date.now() * 1000, type === 'delete' ? 1 : 0]);
  const [[v]] = await conn.query('SELECT version FROM row_version WHERE payment_id = ?', [row.payment_id]);
  return Number(v.version);
}

export async function logChange(conn, target, { type, row, version }) {
  const [r] = await conn.query(
    `INSERT INTO replication_log (target_node, payment_id, change_type, row_json, version) VALUES (?, ?, ?, ?, ?)`,
    [target, row.payment_id, type, JSON.stringify(row), version]);
  return r.insertId;
}

// target side
export async function applyChange(node, { type, row, version }) {
  await prepare(node);
  return runTransaction(node, async (conn) => {
    // Version row is raised to max(existing, incoming) atomically; only the change that "wins" touches the data.
    await conn.query(
      `INSERT INTO row_version (payment_id, version, deleted) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE deleted = IF(VALUES(version) > version, VALUES(deleted), deleted),
                               version = GREATEST(version, VALUES(version))`,
      [row.payment_id, version, type === 'delete' ? 1 : 0]);
    const [[v]] = await conn.query('SELECT version FROM row_version WHERE payment_id = ?', [row.payment_id]);
    if (Number(v.version) !== Number(version)) return 'SKIPPED_STALE';
    if (type === 'delete') {
      await conn.query(`DELETE FROM ${TABLE} WHERE payment_id = ?`, [row.payment_id]);
    } else {
      await conn.query(
        `INSERT INTO ${TABLE} (${COLS}) VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE customer_name = VALUES(customer_name), store_id = VALUES(store_id),
           amount = VALUES(amount), payment_date = VALUES(payment_date)`,
        [row.payment_id, row.customer_name, row.store_id, row.amount, row.payment_date]);
    }
    return 'APPLIED';
  });
}

// delivery 
const chains = new Map();
export function flush(target) {
  const run = (chains.get(target) ?? Promise.resolve()).then(() => drain(target));
  chains.set(target, run.catch(() => {}));
  return run;
}

async function drain(target) {
  const out = { target, applied: 0, stale: 0, failed: 0, unreadable: [], error: null };
  for (const src of NODE_IDS) {
    if (src === target) continue;
    let rows;
    try {
      await prepare(src);
      [rows] = await pools[src].query(
        `SELECT log_id, payment_id, change_type, row_json, version FROM replication_log
         WHERE target_node = ? AND status = 'PENDING' ORDER BY log_id LIMIT 1000`, [target]);
    } catch (e) {
      if (!isDown(e)) throw e;
      out.unreadable.push(src);
      markDown(src, 'unreachable while reading its replication log');
      continue;
    }
    for (const e of rows) {
      if (tuning.replayDelayMs) await sleep(tuning.replayDelayMs);
      let outcome;
      try {
        outcome = await applyChange(target, { type: e.change_type, row: JSON.parse(e.row_json), version: Number(e.version) });
      } catch (err) {
        out.failed++; out.error = err.code || err.message;
        await pools[src].query('UPDATE replication_log SET attempts = attempts + 1, last_error = ? WHERE log_id = ?',
          [String(out.error).slice(0, 255), e.log_id]).catch(() => {});
        if (isDown(err)) { markDown(target, 'unreachable while replaying'); return out; }
        break; // e.g. deadlock: keep this source's order, retry on the next pass
      }
      // If this UPDATE is lost the entry stays PENDING and is re-applied later.
      await pools[src].query(
        `UPDATE replication_log SET status = 'DONE', outcome = ?, attempts = attempts + 1, last_error = NULL, applied_at = NOW(3)
         WHERE log_id = ?`, [outcome, e.log_id]).catch(() => {});
      if (outcome === 'APPLIED') out.applied++; else out.stale++;
    }
  }
  if (out.applied + out.stale > 1) event('replay', `applied ${out.applied}, skipped ${out.stale} outdated`, target);
  return out;
}

export async function entryStatus(src, logId) {
  try {
    const [[r]] = await pools[src].query('SELECT status, outcome, last_error FROM replication_log WHERE log_id = ?', [logId]);
    return r ?? null;
  } catch { return null; }
}

// inspection 
export async function pendingSnapshot(limit = 100) {
  const snap = { total: 0, byTarget: {}, bySource: {}, unreadable: [], entries: [] };
  await Promise.all(NODE_IDS.map(async (src) => {
    try {
      await prepare(src);
      const [counts] = await pools[src].query(
        `SELECT target_node, COUNT(*) AS n FROM replication_log WHERE status = 'PENDING' GROUP BY target_node`);
      for (const c of counts) {
        snap.total += Number(c.n);
        snap.byTarget[c.target_node] = (snap.byTarget[c.target_node] ?? 0) + Number(c.n);
        snap.bySource[src] = (snap.bySource[src] ?? 0) + Number(c.n);
      }
      if (limit > 1) {
        const [rows] = await pools[src].query(
          `SELECT log_id, target_node, payment_id, change_type, version, attempts, last_error, created_at
           FROM replication_log WHERE status = 'PENDING' ORDER BY log_id LIMIT ?`, [limit]);
        snap.entries.push(...rows.map((r) => ({ ...r, source: src, version: Number(r.version) })));
      }
    } catch (e) {
      if (!isDown(e)) throw e;
      snap.unreadable.push(src);
    }
  }));
  snap.entries.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.log_id - b.log_id);
  snap.entries = snap.entries.slice(0, limit);
  return snap;
}

// Row that was changed most often for target
export async function mostChangedRow(target) {
  let best = null;
  for (const src of NODE_IDS) {
    if (src === target) continue;
    try {
      const [[r]] = await pools[src].query(
        `SELECT payment_id, COUNT(*) AS c, MAX(log_id) AS last FROM replication_log
         WHERE target_node = ? GROUP BY payment_id HAVING c >= 2 ORDER BY last DESC LIMIT 1`, [target]);
      if (r && (!best || Number(r.last) > best.last)) best = { src, payment_id: r.payment_id, last: Number(r.last) };
    } catch (e) { if (!isDown(e)) throw e; }
  }
  return best;
}
export async function entriesFor(src, target, paymentId) {
  const [rows] = await pools[src].query(
    `SELECT log_id, change_type, row_json, version, status, outcome FROM replication_log
     WHERE target_node = ? AND payment_id = ? ORDER BY log_id`, [target, paymentId]);
  return rows.map((r) => ({ ...r, version: Number(r.version), row: JSON.parse(r.row_json) }));
}
