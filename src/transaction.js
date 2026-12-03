// TransactionService
//
// (Concurrency Control, Bea)
import { pools } from './nodes.js';

const LEVELS = ['READ UNCOMMITTED', 'READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE'];
export const ISOLATION = process.env.ISOLATION_LEVEL || 'REPEATABLE READ';
if (!LEVELS.includes(ISOLATION)) throw new Error(`ISOLATION_LEVEL must be one of: ${LEVELS.join(', ')}`);

/**
 * ALGORITHM:
 * 1. Check which fragment the node is trying to access
 * 
 * 2. Determine the node (primary copy) of where that fragment is
 *    -> Current implementation does not know what the primary node is yet
 * 
 * 3. Autogenerate a transaction ID(?)
 * 
 * 4. Send a lock request to that primary node
 * 
 * 5. If primary node responds with "GRANTED" continue with the operation
 * 
 * 6. If primary node responds with "WAITING", the transaction must wait
 *    -> Current implementation only sends "WAITING" once and does not receive 
 *       a response even if the lock has already been granted in the primary node.
 *       Hence, requesting node is unaware.
 * 
 * 7. Commit
 * 
 * 8. Send a request to release lock
 * 
 * 
 */
export async function runTransaction(node, fn) {
  const conn = await pools[node].getConnection();
  try {
    await conn.query(`SET TRANSACTION ISOLATION LEVEL ${ISOLATION}`); // applies to the next transaction only
    await conn.beginTransaction();
    //autogenerate a trans ID
    //determine primary node to pass the request to
    //call grantLock()


    const result = await fn(conn);
    await conn.commit();

    //call requestLock()
    return result;
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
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

  return await response.json;
}