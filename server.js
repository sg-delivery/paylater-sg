// PayLater SG — tiny static server (Node, no dependencies).
// Serves index.html and GET /api/getsupabasesettings, which returns the
// Supabase Publishable key from the SUPABASE_PUBLISHABLE_KEY env var so
// nobody has to paste a key into the app. A Secret / service_role key is
// never served, even if one is ever set by mistake.
const http = require('http');
const fs = require('fs');
const path = require('path');
const PORT = process.env.PORT || 3000;

function publishableKey() {
  const k = (process.env.SUPABASE_PUBLISHABLE_KEY || '').trim();
  if (!k) return '';
  if (k.indexOf('sb_secret_') === 0) return ''; // never serve a Secret key
  return k;
}

const server = http.createServer((req, res) => {
  let pathname = '/';
  try { pathname = new URL(req.url, 'http://localhost').pathname; } catch (e) {}
  if (pathname === '/api/getsupabasesettings') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ supabaseKey: publishableKey() }));
    return;
  }
  if (pathname === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'paylater-sg' }));
    return;
  }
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

server.listen(PORT, () => console.log('[paylater-sg] listening on ' + PORT));
