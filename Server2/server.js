const http = require('node:http');
const { open, Fail } = require('./db');

function app(store, { limit = 20 } = {}) {
  const hits = new Map();
  setInterval(() => hits.clear(), 60000).unref();
  return http.createServer(async (req, res) => {
    const send = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': 'https://localhost', 'Access-Control-Allow-Headers': 'Content-Type, X-Order-Token' }); res.end(JSON.stringify(data)); };
    try {
      if (req.method === 'OPTIONS') return send(204);
      const path = req.url.split('?')[0];
      if (req.method === 'GET' && path === '/api/menu') return send(200, store.menu());
      const m = path.match(/^\/api\/orders\/(\d+)(\/utr)?$/);
      if (req.method === 'GET' && m && !m[2]) return send(200, store.read(+m[1], req.headers['x-order-token']));
      if (req.method === 'POST' && (path === '/api/orders' || m?.[2])) {
        const ip = req.headers['x-real-ip'] || req.socket.remoteAddress; // set by Nginx
        hits.set(ip, (hits.get(ip) || 0) + 1);
        if (hits.get(ip) > limit) throw new Fail(429, 'Too many requests');
        if (!/^application\/json/.test(req.headers['content-type'] || '')) throw new Fail(415, 'Send JSON');
        let raw = '';
        for await (const c of req) { raw += c; if (raw.length > 5000) throw new Fail(413, 'Request too large'); }
        let body; try { body = JSON.parse(raw); } catch { throw new Fail(400, 'Bad JSON'); }
        return m ? send(200, store.submitUtr(+m[1], req.headers['x-order-token'], body?.utr)) : send(201, store.create(body));
      }
      send(404, { error: 'Not found' });
    } catch (e) {
      if (!(e instanceof Fail)) console.error(e);
      send(e instanceof Fail ? e.code : 500, { error: e instanceof Fail ? e.message : 'Server error' });
    }
  });
}
module.exports = { app };
if (require.main === module) app(open(process.env.DB_FILE)).listen(process.env.PORT || 3000, '127.0.0.1', () => console.log('DUMORA API on 127.0.0.1'));
