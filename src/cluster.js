// Shared cluster view
import { NODE_IDS } from './nodes.js';

export const state = Object.fromEntries(NODE_IDS.map((n) => [n, 'OFFLINE'])); // unknown until the first recovery pass
export const nodeState = (n) => state[n];
export const isAvailable = (n) => state[n] === 'ONLINE';

let seq = 0;
const events = [];
export function event(kind, msg, node = null) {
  events.push({ seq: ++seq, at: new Date().toISOString(), kind, node, msg });
  if (events.length > 400) events.shift();
  console.log(`[${kind}]${node ? ` ${node}:` : ''} ${msg}`);
}
export const eventsSince = (since = 0) => ({ events: events.filter((e) => e.seq > since), lastSeq: seq });

export function setState(node, next, why) {
  const prev = state[node];
  if (prev === next) return false;
  state[node] = next;
  event('state', `${prev} -> ${next}${why ? ` (${why})` : ''}`, node);
  return true;
}
export const markDown = (node, why = 'unreachable') => setState(node, 'OFFLINE', why);
