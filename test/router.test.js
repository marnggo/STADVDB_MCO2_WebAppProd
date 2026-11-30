import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planWrite, parsePayment } from '../src/router.js';

test('planWrite: origin node writes first, then the other copy', () => {
  assert.deepEqual(planWrite('server1', 1), ['server1', 'server0']); // fragment -> central
  assert.deepEqual(planWrite('server2', 2), ['server2', 'server0']);
  assert.deepEqual(planWrite('server0', 1), ['server0', 'server1']); // central -> fragment
  assert.deepEqual(planWrite('server0', 2), ['server0', 'server2']);
  assert.deepEqual(planWrite('server1', 2), ['server0', 'server2']); // session doesn't hold store 2
});

test('parsePayment: accepts form input and normalises the date', () => {
  assert.deepEqual(
    parsePayment({ customer_name: ' Clark Kent ', store_id: '1', amount: '18.99', payment_date: '2026-05-04T10:30' }),
    { customer_name: 'Clark Kent', store_id: 1, amount: '18.99', payment_date: '2026-05-04 10:30:00' });
});

test('parsePayment: rejects bad input', () => {
  const ok = { customer_name: 'A', store_id: 1, amount: '1.00', payment_date: '2026-05-04 10:30:00' };
  assert.throws(() => parsePayment({ ...ok, store_id: 3 }), /store_id/);
  assert.throws(() => parsePayment({ ...ok, amount: '1899' }), /amount/); // DECIMAL(5,2) max is 999.99
  assert.throws(() => parsePayment({ ...ok, amount: '-1' }), /amount/);
  assert.throws(() => parsePayment({ ...ok, customer_name: '' }), /customer_name/);
  assert.throws(() => parsePayment({ ...ok, payment_date: '04-05-2026' }), /payment_date/);
  assert.equal(parsePayment({ ...ok, store_id: undefined }, { requireStore: false }).store_id, undefined);
});
