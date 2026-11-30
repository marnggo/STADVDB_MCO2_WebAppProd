import { pools, TABLE, COLS, NODE_IDS, STORE_NODE } from './nodes.js';
import { readFrom } from './router.js';

function textTable(rows, cols) {
  if (!rows.length) return '(no rows)';
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? '-').length)));
  const line = (vals) => vals.map((v, i) => String(v ?? '-').padEnd(w[i])).join('  ').trimEnd();
  return [line(cols), w.map((n) => '-'.repeat(n)).join('  '), ...rows.map((r) => line(cols.map((c) => r[c])))].join('\n');
}

const REPORTS = [
  {
    title: 'Revenue by store',
    sql: `SELECT store_id, COUNT(*) AS payments, SUM(amount) AS revenue, ROUND(AVG(amount), 2) AS avg_payment,
            MIN(payment_date) AS first_payment, MAX(payment_date) AS last_payment
          FROM ${TABLE} GROUP BY store_id ORDER BY store_id`,
    sort: (a, b) => a.store_id - b.store_id,
  },
  {
    title: 'Monthly revenue by store',
    sql: `SELECT DATE_FORMAT(payment_date, '%Y-%m') AS month, store_id, COUNT(*) AS payments, SUM(amount) AS revenue
          FROM ${TABLE} GROUP BY month, store_id ORDER BY month, store_id`,
    sort: (a, b) => a.month.localeCompare(b.month) || a.store_id - b.store_id,
  },
  {
    title: 'Top 10 customers by total spend',
    sql: `SELECT customer_name, store_id, COUNT(*) AS payments, SUM(amount) AS total
          FROM ${TABLE} GROUP BY customer_name, store_id ORDER BY total DESC`,
    sort: (a, b) => Number(b.total) - Number(a.total),
    limit: 10,
  },
  {
    title: '10 most recent payments',
    sql: `SELECT ${COLS} FROM ${TABLE} ORDER BY payment_date DESC, payment_id DESC`,
    sort: (a, b) => b.payment_date.localeCompare(a.payment_date) || b.payment_id - a.payment_id,
    limit: 10,
  },
];

async function syncAudit() {
  const storeOf = (node) => Number(Object.keys(STORE_NODE).find((s) => STORE_NODE[s] === node)) || null;
  const rows = await Promise.all(NODE_IDS.map(async (node) => {
    try {
      const [[r]] = await pools[node].query(
        `SELECT COUNT(*) AS num_rows, COALESCE(SUM(amount), 0) AS total_amount, MAX(payment_id) AS max_id,
           SUM(store_id <> ?) AS wrong_store FROM ${TABLE}`, [storeOf(node)]);
      return { node, status: 'online', ...r };
    } catch (e) {
      return { node, status: `OFFLINE (${e.code || e.message})` };
    }
  }));
  const [c, f1, f2] = rows;
  let verdict;
  if (rows.some((r) => r.status !== 'online')) verdict = 'CANNOT VERIFY: at least one node is offline.';
  else {
    const problems = [];
    if (Number(c.num_rows) !== Number(f1.num_rows) + Number(f2.num_rows)) problems.push('row counts: server0 != server1 + server2');
    if (Number(c.total_amount).toFixed(2) !== (Number(f1.total_amount) + Number(f2.total_amount)).toFixed(2)) problems.push('amount totals differ');
    if (Number(f1.wrong_store) || Number(f2.wrong_store)) problems.push('a fragment holds rows of the other store');
    verdict = problems.length ? `MISMATCH: ${problems.join('; ')}` : 'CONSISTENT: server1 + server2 = server0 (row count and amount total).';
  }

  return {
    title: 'Node synchronization audit',
    servedBy: NODE_IDS,
    missing: [],
    text: `${textTable(rows, ['node', 'status', 'num_rows', 'total_amount', 'max_id', 'wrong_store'])}\n\n${verdict}`,
  };
}

export async function reports(session) {
  const generated = `Generated ${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC`;
  const results = await Promise.all(REPORTS.map(async (r) => {
    try {
      const { rows, servedBy, missing } = await readFrom(session, r);
      return { title: r.title, servedBy, missing, text: textTable(rows, Object.keys(rows[0] ?? {})) };
    } catch (e) {
      return { title: r.title, servedBy: [], missing: [], text: `UNAVAILABLE: ${e.message}` };
    }
  }));
  return { generated, reports: [...results, await syncAudit()] };
}
