// Connection pools for the 3 database nodes + health check.
import mysql from 'mysql2/promise';

export const TABLE = 'payment'; // Rachel's table in distributed_db on each VM
export const COLS = 'payment_id, customer_name, store_id, amount, payment_date';
export const CENTRAL = 'server0';
export const STORE_NODE = { 1: 'server1', 2: 'server2' }; 
export const NODE_IDS = ['server0', 'server1', 'server2'];
export const SELF = NODE_IDS.includes(process.env.NODE_ID) ? process.env.NODE_ID : CENTRAL;
export const NODE_URL = Object.fromEntries(NODE_IDS.map((id) => [id, process.env[`${id.toUpperCase()}_APP_URL`]]));

// simulated crashes (for the failure/recovery demo)
const simulated = new Set();
export const simulateDown = (id) => simulated.add(id);
export const simulateUp = (id) => simulated.delete(id);
export const isSimulatedDown = (id) => simulated.has(id);
const outage = (id) => Object.assign(new Error(`${id} is down (simulated crash)`), { fatal: true });

export const pools = {};
NODE_IDS.forEach((id, i) => {
  const env = (k) => process.env[`${id.toUpperCase()}_${k}`];
  pools[id] = mysql.createPool({
    host: env('HOST'),
    port: Number(env('PORT') || 3306),
    user: env('USER'),
    password: env('PASSWORD'),
    database: env('DATABASE'),
    connectionLimit: 10,
    connectTimeout: 3000,
    dateStrings: true,    // 'YYYY-MM-DD HH:MM:SS'
  });
  // Gate every entry point so an in-flight transaction also dies when its node "crashes".
  // rollback()/release() stay un-gated so the real DB is left clean (a real crash rolls back too).
  const pool = pools[id];
  const gate = () => { if (simulated.has(id)) throw outage(id); };
  const rawQuery = pool.query.bind(pool);
  pool.query = async (...a) => { gate(); return rawQuery(...a); };
  const rawGetConnection = pool.getConnection.bind(pool);
  pool.getConnection = async () => {
    gate();
    const conn = await rawGetConnection();
    for (const m of ['query', 'execute', 'beginTransaction', 'commit']) {
      const raw = conn[m].bind(conn);
      conn[m] = async (...a) => { gate(); return raw(...a); };
    }
    return conn;
  };
  // Global-id safeguard (see sql/schema.sql)
  pools[id].pool.on('connection', (conn) =>
    conn.query(`SET SESSION auto_increment_increment = 3, auto_increment_offset = ${i + 1}`, () => {}));
});

// errors
export const isDown = (e) =>
  Boolean(e?.fatal) || ['ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENOTFOUND', 'ECONNRESET'].includes(e?.code);

export async function health() {
  const entries = await Promise.all(NODE_IDS.map(async (id) => {
    try {
      const [[r]] = await pools[id].query(`SELECT COUNT(*) AS num_rows FROM ${TABLE}`);
      return [id, { online: true, rows: Number(r.num_rows) }];
    } catch (e) {
      return [id, { online: false, error: e.code || e.message }];
    }
  }));
  return Object.fromEntries(entries);
}
