// TransactionService
//
// (Concurrency Control, Bea)
import { pools, SELF } from './nodes.js';
import { randomUUID } from 'node:crypto';

const LEVELS = ['READ UNCOMMITTED', 'READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE'];
export const ISOLATION = 'READ UNCOMMITTED';
if (!LEVELS.includes(ISOLATION)) throw new Error(`ISOLATION_LEVEL must be one of: ${LEVELS.join(', ')}`);

const LOCK_TIMEOUT_MS = Number(process.env.LOCK_TIMEOUT_MS || 15000);
const LOCK_POLL_MS = Number(process.env.LOCK_POLL_MS || 200);
const RELEASE_RETRIES = 3;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString();

export async function runTransaction(node, fn, lock = null) {
  const transID = lock?.transID ?? `${node}-${randomUUID()}`;
  let lockRequested = false;

  try{

  
   /* if(lock){
      lockRequested = true;
      await acquireLock(lock.paymentID, transID, lock.lockType, lock.primaryNode);
    }*/ 

  const conn = await pools[node].getConnection();
  try {
    await conn.query(`SET TRANSACTION ISOLATION LEVEL ${ISOLATION}`); // applies to the next transaction only
    await conn.beginTransaction();

    const result = await fn(conn);
    await new Promise(resolve => setTimeout(resolve, 3000));
    
    await conn.commit();

    return result;
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
} finally {

  
  //if(lock && lockRequested)
    //await releaseWithRetry(lock.paymentID, transID, lock.primaryNode);
  }
}

async function acquireLock(paymentID, transID, lockType, primaryNode){
  const requestedAt = Date.now();

  let { result } = await requestLock(paymentID, transID, lockType, primaryNode);
  console.log(`${transID} requested ${lockType} on ${paymentID} -> ${result}`);

  const deadline = requestedAt + LOCK_TIMEOUT_MS;

  while(result !== 'GRANTED'){
    if(result === 'NONE')
      throw lockError(503, `Lock for payment ${paymentID} was lost by the primary node`);
    if(Date.now() >= deadline)
      throw lockError(408, `Timed out waiting for ${lockType} lock on payment ${paymentID}`);
    
    await sleep(LOCK_POLL_MS);
    ({ result } = await requestStatus(paymentID, transID, primaryNode));
  }
  console.log(`${transID} GRANTED ${lockType} on ${paymentID} after ${Date.now() - requestedAt}ms`);
}

async function releaseWithRetry(paymentID, transID, primaryNode) {
  for (let attempt = 1; attempt <= RELEASE_RETRIES; attempt++) {
    try {
      await requestRelease(paymentID, transID, primaryNode);
      console.log(`${transID} RELEASED lock on ${paymentID}`);
      return;
    } catch (e) {
      console.error(`Release attempt ${attempt}/${RELEASE_RETRIES} failed for ${transID} on ${paymentID}: ${e.message}`);
      if (attempt < RELEASE_RETRIES) await sleep(200 * attempt);
    }
  }
  console.error(`LOCK LEAK: could not release ${transID} on payment ${paymentID} at ${primaryNode}`);
}

export async function withLock(lock, fn) {
  const transID = lock.transID ?? `${SELF}-${randomUUID()}`;
  try {
    await acquireLock(lock.paymentID, transID, lock.lockType, lock.primaryNode);
    await sleep(Number(process.env.DEBUG_HOLD_MS || 0)); // for demo
    return await fn();
  } finally {
    await releaseWithRetry(lock.paymentID, transID, lock.primaryNode);
  }
}

function lockError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

//primaryNode = https//{primarynode}
async function requestLock(paymentID, transID, lockType, primaryNode) {
  const response = await fetch(
    `${primaryNode}/node/locks/acquire`,
    {
      method: "POST",
      headers: {"Content-Type" : "application/json"},
      body: JSON.stringify({
        paymentID,
        transID,
        lockType
      })
    }
  );

  if(!response.ok) {
    throw new Error("Failed to request lock");
  }

  return await response.json();

}

async function requestStatus(paymentID, transID, primaryNode) {
  const response = await fetch(
    `${primaryNode}/node/locks/status`,
    {
      method: "POST",
      headers: {"Content-Type" : "application/json"},
      body: JSON.stringify({
        paymentID,
        transID
      })
    }
  );

  if(!response.ok){
    throw new Error("Failed to get lock status");
  }

  return await response.json();
}

async function requestRelease(paymentID, transID, primaryNode) {
  const response = await fetch(
    `${primaryNode}/node/locks/release`,
    {
      method: "POST",
      headers: { "Content-Type" : "application/json" },
      body: JSON.stringify({
        paymentID,
        transID,
      })
    }
  );

  if(!response.ok) {
    throw new Error("Failed to release lock");
  }

  return await response.json();
}