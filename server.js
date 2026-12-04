import express from 'express';
import { NODE_IDS, SELF, health, isDown } from './src/nodes.js';
import { ISOLATION } from './src/transaction.js';
import { pending } from './src/recovery.js';
import * as db from './src/router.js';
import { reports } from './src/reports.js';
import { grantLock, releaseLock, getLockStatus } from './src/LockManager.js';
const app = express();
app.use(express.json());
app.use(express.static(`${import.meta.dirname}/public`));

// The node this request "acts from": X-Node header (UI node switcher), else this server's NODE_ID.
const session = (req) => (NODE_IDS.includes(req.get('X-Node')) ? req.get('X-Node') : SELF);
const id = (req) => {
  const n = Number(req.params.id);
  if (!Number.isInteger(n) || n < 1) throw db.httpError(400, 'Invalid payment id');
  return n;
};

app.get('/api/config', (req, res) => res.json({ self: SELF, nodes: NODE_IDS, isolation: ISOLATION }));
app.get('/api/health', async (req, res) => res.json({ nodes: await health(), pendingReplication: pending.length }));
app.get('/api/payments', async (req, res) => res.json(await db.search(session(req), req.query)));
app.get('/api/payments/:id', async (req, res) => res.json(await db.getByIdLocked(session(req), id(req))));app.post('/api/payments', async (req, res) => res.status(201).json(await db.insertPayment(session(req), req.body ?? {})));
app.put('/api/payments/:id', async (req, res) => res.json(await db.updatePayment(session(req), id(req), req.body ?? {})));
app.delete('/api/payments/:id', async (req, res) => res.json(await db.deletePayment(session(req), id(req))));
app.get('/api/reports', async (req, res) => res.json(await reports(session(req))));
app.get('/api/replication/pending', (req, res) => res.json(pending));

//lock requests
app.post('/node/locks/acquire', (req, res) => {
  const { paymentID, transID, lockType } = req.body;
  const result = grantLock(paymentID, lockType, transID);
  res.json({ result }); //"GRANTED" or "WAITING"
})

app.post('/node/locks/status', (req, res) => {
  const { paymentID, transID } = req.body;
  const result = getLockStatus(paymentID, transID);
  res.json({ result });
})

app.post('/node/locks/release', (req, res) => {
  const {paymentID, transID} = req.body;
  const result = releaseLock(paymentID, transID);
  res.json({ result }); //true if released successfully, false if not
})

app.use((err, req, res, next) => {
  const status = err.status || (isDown(err) ? 503 : err.sqlState?.startsWith('22') ? 400 : 500);
  if (status === 500) console.error(err);
  res.status(status).json({ error: err.message });
});

const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, () => console.log(`MCO2 app on :${PORT} acting as ${SELF} (isolation ${ISOLATION})`));
