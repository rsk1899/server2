const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');

const FLOW = { new: ['accepted', 'cancelled'], accepted: ['preparing', 'cancelled'], preparing: ['out_for_delivery', 'cancelled'], out_for_delivery: ['delivered'], delivered: [], cancelled: [] };
const PAY = { cod: { due: ['paid'], paid: ['refunded'] }, upi: { pending: ['submitted', 'paid'], submitted: ['paid', 'rejected'], rejected: ['submitted', 'paid'], paid: ['refunded'] } };

class Fail extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const text = (v, min, max, name) => { const s = typeof v === 'string' ? v.trim() : ''; if (s.length < min || s.length > max) throw new Fail(400, `Invalid ${name}`); return s; };

function open(file = 'dumora.db') {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
  CREATE TABLE IF NOT EXISTS products(id INTEGER PRIMARY KEY, name TEXT NOT NULL, price INTEGER CHECK(price>0), available INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY, token TEXT NOT NULL, request_key TEXT UNIQUE NOT NULL, name TEXT, phone TEXT, address TEXT, note TEXT,
    method TEXT, payment TEXT, status TEXT, total INTEGER, utr TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE IF NOT EXISTS items(order_id INTEGER REFERENCES orders(id), product_id INTEGER, name TEXT, price INTEGER, qty INTEGER);
  CREATE TABLE IF NOT EXISTS events(order_id INTEGER REFERENCES orders(id), actor TEXT, change TEXT, at TEXT DEFAULT CURRENT_TIMESTAMP);`);
  const seed = db.prepare('INSERT OR IGNORE INTO products VALUES(?,?,?,?)');
  [['Classic Chicken Dum Biryani', 280], ['Jumbo Classic', 850], ['GenZ Chicken Biryani', 199], ['Hyderabadi Dumora Special'], ['Jumbo Hyderabadi Special'], ['Jumbo GenZ']]
    .forEach(([n, p], i) => seed.run(i + 1, n, p ?? null, p ? 1 : 0));

  const one = (sql, ...a) => db.prepare(sql).get(...a);
  const run = (sql, ...a) => db.prepare(sql).run(...a);
  const log = (id, actor, change) => run('INSERT INTO events(order_id,actor,change) VALUES(?,?,?)', id, actor, change);
  const tx = fn => { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };
  const setting = k => one('SELECT value FROM settings WHERE key=?', k)?.value;
  const view = o => ({ id: o.id, status: o.status, method: o.method, payment: o.payment, total: o.total, items: db.prepare('SELECT name,price,qty FROM items WHERE order_id=?').all(o.id) });
  const get = id => one('SELECT * FROM orders WHERE id=?', id) || (() => { throw new Fail(404, 'Order not found'); })();
  const owned = (id, token) => { const o = get(id); if (o.token !== token) throw new Fail(404, 'Order not found'); return o; };

  return {
    db,
    menu: () => db.prepare('SELECT * FROM products').all(),
    set: (k, v) => run('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', k, v),
    create(body) {
      const b = body || {};
      const key = text(b.requestKey, 16, 64, 'request key');
      const name = text(b.name, 2, 60, 'name'), phone = text(b.phone, 10, 10, 'phone'), address = text(b.address, 8, 300, 'address');
      const note = text(b.note ?? '', 0, 200, 'note');
      if (!/^[6-9]\d{9}$/.test(phone)) throw new Fail(400, 'Invalid phone');
      if (!['cod', 'upi'].includes(b.method)) throw new Fail(400, 'Invalid payment method');
      if (b.method === 'upi' && !setting('upi_id')) throw new Fail(409, 'UPI is not set up yet');
      if (!Array.isArray(b.items) || !b.items.length || b.items.length > 20) throw new Fail(400, 'Invalid items');
      return tx(() => {
        const old = one('SELECT * FROM orders WHERE request_key=?', key);
        if (old) {
          if (old.phone !== phone) throw new Fail(409, 'Request key already used');
          return { ...view(old), token: old.token };
        }
        const seen = new Set();
        const lines = b.items.map(i => {
          const p = Number.isInteger(i?.id) && one('SELECT * FROM products WHERE id=? AND available=1 AND price IS NOT NULL', i.id);
          if (!p || seen.has(p.id) || !Number.isInteger(i.qty) || i.qty < 1 || i.qty > 20) throw new Fail(400, 'Invalid or unavailable item');
          seen.add(p.id);
          return { ...p, qty: i.qty };
        });
        const total = lines.reduce((s, l) => s + l.price * l.qty, 0); // client prices are ignored
        const token = crypto.randomBytes(24).toString('hex');
        const id = Number(run('INSERT INTO orders(token,request_key,name,phone,address,note,method,payment,status,total) VALUES(?,?,?,?,?,?,?,?,?,?)',
          token, key, name, phone, address, note, b.method, b.method === 'cod' ? 'due' : 'pending', 'new', total).lastInsertRowid);
        for (const l of lines) run('INSERT INTO items VALUES(?,?,?,?,?)', id, l.id, l.name, l.price, l.qty);
        log(id, 'customer', 'created');
        return { ...view(get(id)), token };
      });
    },
    read: (id, token) => view(owned(id, token)),
    submitUtr(id, token, utr) {
      const o = owned(id, token);
      if (!/^\d{12}$/.test(utr || '')) throw new Fail(400, 'UTR must be 12 digits');
      if (o.status === 'cancelled' || !PAY[o.method][o.payment]?.includes('submitted')) throw new Fail(409, 'UTR not accepted for this order');
      run('UPDATE orders SET utr=?, payment=? WHERE id=?', utr, 'submitted', id);
      log(id, 'customer', 'payment: submitted');
      return view(get(id));
    },
    // Admin only: not reachable over HTTP until milestone 2 adds login.
    adminPayment(id, to, actor) {
      const o = get(id);
      if (!actor || !PAY[o.method][o.payment]?.includes(to)) throw new Fail(409, 'Payment change not allowed');
      run('UPDATE orders SET payment=? WHERE id=?', to, id); log(id, actor, `payment: ${to}`);
      return view(get(id));
    },
    adminStatus(id, to, actor) {
      const o = get(id);
      if (!actor || !FLOW[o.status].includes(to)) throw new Fail(409, 'Status change not allowed');
      if (o.method === 'upi' && o.payment !== 'paid' && ['preparing', 'out_for_delivery', 'delivered'].includes(to)) throw new Fail(409, 'Verify the UPI payment first');
      run('UPDATE orders SET status=? WHERE id=?', to, id); log(id, actor, `status: ${to}`);
      return view(get(id));
    }
  };
}
module.exports = { open, Fail };
