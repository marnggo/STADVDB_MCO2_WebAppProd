// TransactionService
//
// (Concurrency Control, Bea)
import { pools } from './nodes.js';

const LEVELS = ['READ UNCOMMITTED', 'READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE'];
export const ISOLATION = process.env.ISOLATION_LEVEL || 'REPEATABLE READ';
if (!LEVELS.includes(ISOLATION)) throw new Error(`ISOLATION_LEVEL must be one of: ${LEVELS.join(', ')}`);

export async function runTransaction(node, fn) {
  const conn = await pools[node].getConnection();
  try {
    await conn.query(`SET TRANSACTION ISOLATION LEVEL ${ISOLATION}`); // applies to the next transaction only
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}
