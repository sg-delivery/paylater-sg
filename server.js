// PayLater SG — static server + records API (Node, no dependencies).
//
// Security lock (2026-12-17): the browser no longer talks to Supabase
// directly and never receives any Supabase key. It calls POST /api/records
// on this server; only this server talks to Supabase, using
// SUPABASE_SECRET_KEY from the Render environment when Jayson has pasted
// it there, otherwise SUPABASE_PUBLISHABLE_KEY server-side only (so the
// deploy does not break the app before the secret is pasted). Once the
// secret is set and verified, the paylater_* tables get RLS enabled with
// no public policies (SQL prepared separately, run only after Jayson's
// check) and the Publishable key can no longer read them.
//
// The API is deliberately narrow: only the collections and actions the
// app actually uses. It is not a generic database proxy.
const http = require('http');
const fs = require('fs');
const path = require('path');
const PORT = process.env.PORT || 3000;
const SUPABASE_URL = (process.env.SUPABASE_URL || 'https://odoayumfghogyxpruvzy.supabase.co').replace(/\/$/, '');

const TABLES = {
  plans: 'paylater_plans',
  orders: 'paylater_orders',
  supplier_orders: 'paylater_supplier_orders',
  singpass_profile: 'paylater_profiles',
  bnpl_agreement: 'paylater_agreements',
};
const ACTIONS = ['records.list', 'records.create', 'records.replace'];
const MAX_BODY = 1024 * 1024;

function serverKey() {
  const secret = (process.env.SUPABASE_SECRET_KEY || '').trim();
  if (secret) return { key: secret, mode: 'secret' };
  const pub = (process.env.SUPABASE_PUBLISHABLE_KEY || '').trim();
  if (pub && pub.indexOf('sb_secret_') !== 0) return { key: pub, mode: 'publishable' };
  return { key: '', mode: 'none' };
}

async function sb(pathname, method, body) {
  const { key } = serverKey();
  if (!key) throw new Error('Server database key is not set in Render yet.');
  const r = await fetch(SUPABASE_URL + '/rest/v1/' + pathname, {
    method,
    headers: {
      apikey: key,
      Authorization: 'Bearer ' + key,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) {}
  if (!r.ok) {
    const msg = (json && (json.message || json.hint)) || ('Request failed (' + r.status + ')');
    const err = new Error(msg);
    err.status = r.status;
    throw err;
  }
  return json;
}

async function handleRecords(payload) {
  const action = payload && payload.action;
  const collection = payload && payload.collection;
  if (!ACTIONS.includes(action)) throw new Error('Unsupported action: ' + action);
  const table = TABLES[collection];
  if (!table) throw new Error('Unknown collection: ' + collection);

  if (action === 'records.list') {
    const rows = await sb(table + '?select=id,data,created_at&order=created_at.desc', 'GET');
    return { records: rows.map((x) => ({ id: x.id, value: x.data, created_at: x.created_at })) };
  }
  const value = payload.value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('A record value object is required.');
  }
  if (action === 'records.create') {
    const created = await sb(table, 'POST', { data: value });
    const c = created[0];
    return { id: c.id, value: c.data, created_at: c.created_at };
  }
  // records.replace
  const id = String(payload.id || '');
  if (!/^[0-9a-fA-F-]{36}$/.test(id)) throw new Error('A valid record id is required.');
  const upd = await sb(table + '?id=eq.' + encodeURIComponent(id), 'PATCH', { data: value });
  if (!upd || !upd[0]) throw new Error('Record not found.');
  const u = upd[0];
  return { id: u.id, value: u.data, created_at: u.created_at };
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  let pathname = '/';
  try { pathname = new URL(req.url, 'http://localhost').pathname; } catch (e) {}

  if (pathname === '/api/health') {
    sendJson(res, 200, { ok: true, service: 'paylater-sg', keyMode: serverKey().mode });
    return;
  }
  // Kept for old cached pages: the browser no longer needs any key.
  if (pathname === '/api/getsupabasesettings') {
    sendJson(res, 200, { supabaseKey: '' });
    return;
  }
  if (pathname === '/api/records') {
    if (req.method !== 'POST') { sendJson(res, 405, { error: 'POST only' }); return; }
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', async () => {
      try {
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        sendJson(res, 200, await handleRecords(payload));
      } catch (e) {
        sendJson(res, e.status && e.status < 500 ? 502 : 500, { error: e.message || 'Request failed' });
      }
    });
    req.on('error', () => { try { sendJson(res, 400, { error: 'Bad request' }); } catch (e) {} });
    return;
  }
  if (pathname.startsWith('/api/')) { sendJson(res, 404, { error: 'Not found' }); return; }

  const file = pathname === '/' ? 'index.html' : pathname.slice(1);
  const full = path.join(__dirname, file);
  if (!full.startsWith(__dirname) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
    return;
  }
  const ext = path.extname(full);
  const type = ext === '.html' ? 'text/html' : ext === '.js' ? 'text/javascript' : ext === '.css' ? 'text/css' : ext === '.json' ? 'application/json' : 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': type });
  fs.createReadStream(full).pipe(res);
});

server.listen(PORT, () => console.log('[paylater-sg] listening on ' + PORT + ' (key mode: ' + serverKey().mode + ')'));
