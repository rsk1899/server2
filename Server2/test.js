const test = require('node:test'), assert = require('node:assert');
const { open } = require('./db'), { app } = require('./server');
const order = (x = {}) => ({ requestKey: 'k'.repeat(16) + Math.random(), name: 'Test User', phone: '9000000000', address: 'Test address, Kolhapur', method: 'cod', items: [{ id: 1, qty: 2, price: 1 }], ...x });

test('server sets the price', () => assert.equal(open(':memory:').create(order()).total, 560));
test('rejects unavailable items, bad quantity and duplicates', () => {
  const s = open(':memory:');
  for (const items of [[{ id: 4, qty: 1 }], [{ id: 1, qty: 0 }], [{ id: 1, qty: 1.5 }], [{ id: 1, qty: 1 }, { id: 1, qty: 1 }], []])
    assert.throws(() => s.create(order({ items })), { code: 400 });
});
test('retry does not create a second order', () => {
  const s = open(':memory:'), o = order();
  assert.equal(s.create(o).id, s.create(o).id);
});
test('UPI is blocked until configured', () => assert.throws(() => open(':memory:').create(order({ method: 'upi' })), { code: 409 }));
test('UTR never marks an order paid; unpaid UPI cannot be prepared', () => {
  const s = open(':memory:'); s.set('upi_id', 'TEST-PLACEHOLDER');
  const o = s.create(order({ method: 'upi' }));
  assert.equal(s.submitUtr(o.id, o.token, '123456789012').payment, 'submitted');
  s.adminStatus(o.id, 'accepted', 'admin');
  assert.throws(() => s.adminStatus(o.id, 'preparing', 'admin'), { code: 409 });
  s.adminPayment(o.id, 'paid', 'admin');
  assert.equal(s.adminStatus(o.id, 'preparing', 'admin').status, 'preparing');
});
test('HTTP: create, private read, no admin routes, rate limit', async () => {
  const server = app(open(':memory:'), { limit: 2 }).listen(0);
  const url = `http://127.0.0.1:${server.address().port}/api/orders`;
  const post = body => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  try {
    const r = await post(JSON.stringify(order())); assert.equal(r.status, 201);
    const o = await r.json();
    assert.equal((await fetch(`${url}/${o.id}`)).status, 404);
    assert.equal((await fetch(`${url}/${o.id}`, { headers: { 'X-Order-Token': o.token } })).status, 200);
    assert.equal((await fetch(`${url}/${o.id}/paid`, { method: 'POST' })).status, 404);
    assert.equal((await post('{bad')).status, 400);
    assert.equal((await post('{}')).status, 429);
  } finally { server.close(); }
});
