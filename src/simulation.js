// Simulation of the 3 concurrency cases (primary-copy 2PL).

const HOLD = Number(process.env.DEBUG_HOLD_MS || 3000);
const NODES = ['server0', 'server1', 'server2'];
const URLS = Object.fromEntries(NODES.map((n) => [n, process.env[`${n.toUpperCase()}_APP_URL`]]));

const missing = NODES.filter((n) => !URLS[n]);
if (missing.length) {
  console.error(`Missing env vars: ${missing.map((n) => `${n.toUpperCase()}_APP_URL`).join(', ')}`);
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DATE = '2026-12-04 10:00:00';

let origin = Date.now();
const log = (msg) => console.log(`[+${((Date.now() - origin) / 1000).toFixed(2)}s] ${msg}`);

let failures = 0;
function check(label, ok) {
  console.log(`   ${ok ? 'PASS' : 'FAIL'}: ${label}`);
  if (!ok) failures++;
}

// One HTTP call to a specific node's API, with timing.
async function call(node, method, path, body) {
  const started = Date.now();
  log(`${node}: ${method} ${path} started`);
  const res = await fetch(`${URLS[node]}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  const finishedAt = Date.now() - origin;
  log(`${node}: ${method} ${path} -> ${res.status} (took ${Date.now() - started}ms)`);
  return { node, status: res.status, data, finishedAt };
}

// Fresh row per case so the cases don't affect each other. INSERT needs no lock.
async function createPayment(name, amount) {
  const res = await call('server0', 'POST', '/api/payments',
    { customer_name: name, store_id: 1, amount, payment_date: DATE });
  if (res.status !== 201) throw new Error(`Setup failed: ${JSON.stringify(res.data)}`);
  return res.data.row.payment_id;
}

const update = (node, id, name, amount) =>
  call(node, 'PUT', `/api/payments/${id}`, { customer_name: name, amount, payment_date: DATE });

const read = (node, id) => call(node, 'GET', `/api/payments/${id}`);

// Case 1: concurrent transactions in all three nodes read the same data item.
// Expected: all get SHARED locks immediately, so total time is about one hold, not three.
async function case1() {
  console.log('\n=== CASE 1: concurrent reads of the same item (server0, server1, server2) ===');
  const id = await createPayment('SIM-Case1', '10.00');
  console.log(`   test row: payment_id ${id}`);

  origin = Date.now();
  const results = await Promise.all(NODES.map((n) => read(n, id)));
  const wall = Date.now() - origin;

  check('all three reads succeeded', results.every((r) => r.status === 200));
  check(`all three returned the same value (${results.map((r) => r.data.amount).join(', ')})`,
    new Set(results.map((r) => r.data.amount)).size === 1);
  check(`readers did not wait for each other: total ${wall}ms < ${1.5 * HOLD}ms (serialized would be ~${3 * HOLD}ms)`,
    wall < 1.5 * HOLD);
}

// Case 2: one transaction writes (update) while others read the same item.
// Expected: the readers wait for the writer's EXCLUSIVE lock, then see the new value.
async function case2() {
  console.log('\n=== CASE 2: one writer (server1) + two readers (server0, server2) on the same item ===');
  const id = await createPayment('SIM-Case2', '10.00');
  console.log(`   test row: payment_id ${id} (amount 10.00, writer sets 99.00)`);

  origin = Date.now();
  const writerP = update('server1', id, 'SIM-Case2', '99.00'); // gets the EXCLUSIVE lock first
  await sleep(500);                                             // readers arrive while it is held
  const readerPs = ['server0', 'server2'].map((n) => read(n, id));
  const [writer, ...readers] = await Promise.all([writerP, ...readerPs]);

  check('writer succeeded', writer.status === 200);
  check('both readers succeeded', readers.every((r) => r.status === 200));
  check('readers finished after the writer (they waited for its lock)',
    readers.every((r) => r.finishedAt > writer.finishedAt));
  check(`readers saw the writer's committed value (${readers.map((r) => r.data.amount).join(', ')}), not the old 10.00`,
    readers.every((r) => Number(r.data.amount) === 99));
}

// Case 3: concurrent transactions in all three nodes write (update) the same item.
// Expected: the writers run one at a time, in arrival order; no lost update.
async function case3() {
  console.log('\n=== CASE 3: three concurrent writers (server1, server2, server0) on the same item ===');
  const id = await createPayment('SIM-Case3', '10.00');
  console.log(`   test row: payment_id ${id}`);

  const writers = [
    { node: 'server1', amount: '11.00' },
    { node: 'server2', amount: '22.00' },
    { node: 'server0', amount: '33.00' }
  ];

  origin = Date.now();
  const promises = [];
  for (const w of writers) {                       // staggered so the arrival order is known
    promises.push(update(w.node, id, 'SIM-Case3', w.amount));
    await sleep(300);
  }
  const results = await Promise.all(promises);

  check('all three writes succeeded', results.every((r) => r.status === 200));

  const finishOrder = [...results].sort((a, b) => a.finishedAt - b.finishedAt).map((r) => r.node);
  check(`writers finished in arrival order (${finishOrder.join(' -> ')})`,
    finishOrder.join() === writers.map((w) => w.node).join());

  const times = results.map((r) => r.finishedAt).sort((a, b) => a - b);
  const gaps = times.slice(1).map((t, i) => t - times[i]);
  check(`writers ran one at a time: gaps between finishes were ${gaps.join('ms, ')}ms (each >= ${0.8 * HOLD}ms)`,
    gaps.every((g) => g >= 0.8 * HOLD));

  const final = await read('server0', id);
  check(`final value is the last writer's (${final.data.amount}), no lost update`,
    Number(final.data.amount) === 33);
}

const CASES = { 1: case1, 2: case2, 3: case3 };
const wanted = process.argv[2] ? [process.argv[2]] : Object.keys(CASES);

if (wanted.some((c) => !CASES[c])) {
  console.error('Usage: node simulation.js [1|2|3]');
  process.exit(1);
}
if (HOLD < 1000) console.warn(`Warning: DEBUG_HOLD_MS=${HOLD} is short; the timing checks may be unreliable.`);

for (const c of wanted) await CASES[c]();

console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
process.exit(failures ? 1 : 0);