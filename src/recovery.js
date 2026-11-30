// (Failure & Recovery, Miguel)
export const pending = [];

export function onReplicationFailure({ node, change, error }) {
  pending.push({ node, change, error, at: new Date().toISOString() });
  console.error(`[replication] ${change.type} #${change.row.payment_id} -> ${node} failed: ${error}`);
}
