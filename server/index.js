// Servidor do multiplayer: serve o jogo (pasta dist/) e o WebSocket em /ws.
//   npm run build && npm run server        (porta 8080; mude com PORT=3000)
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, extname, normalize, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { Accounts } from './accounts.js';
import { verifyTicket, buildReport, postReport } from './portal.js';
import { Lobby } from './lobby.js';

const __dir = dirname(fileURLToPath(import.meta.url));
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.glb': 'model/gltf-binary', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.wasm': 'application/wasm', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ktx2': 'image/ktx2', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg' };

export function createServer({ port = 8080, staticDir = resolve(__dir, '../dist'), dataFile = resolve(__dir, 'data/users.json'), lobbyOpts = {}, portal = {}, allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean) } = {}) {
  // Ponte com o Portal (opcional): sem segredo/URL, tudo funciona como antes.
  const secret = portal.secret ?? process.env.MP_SHARED_SECRET ?? '';
  const reportUrl = portal.reportUrl ?? process.env.PORTAL_MATCH_URL ?? '';
  const sent = [];
  const onMatchOver = secret && reportUrl ? (room, race, reason) => {
    const report = buildReport(room, race, reason);
    if (!report.humans.some((h) => /^[0-9a-f]{16}$/.test(h.id))) return; // sem nenhum piloto vinculado ao portal: nada a enviar
    postReport(report, { url: reportUrl, secret, fetchImpl: portal.fetchImpl, retries: portal.retries, baseDelayMs: portal.baseDelayMs, onFail: (r) => console.error('[portal] relatório não entregue', r.matchId) }).then((x) => sent.push({ matchId: report.matchId, ...x }));
  } : null;

  const accounts = new Accounts(dataFile);
  const sockets = new Map(); // userId -> ws
  const lobby = new Lobby((uid, msg) => { const w = sockets.get(uid); if (w && w.readyState === 1) w.send(JSON.stringify(msg)); }, { onMatchOver, ...lobbyOpts });

  const server = http.createServer(async (req, res) => {
    try {
      let p = decodeURIComponent((req.url || '/').split('?')[0]);
      if (p === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, rooms: lobby.rooms.size, online: lobby.online.size })); return; }
      if (p.endsWith('/')) p += 'index.html';
      const file = normalize(join(staticDir, p));
      if (!file.startsWith(staticDir)) { res.writeHead(403); res.end(); return; }
      const st = await stat(file).catch(() => null);
      if (!st || !st.isFile()) { res.writeHead(404); res.end('Não encontrado'); return; }
      const data = await readFile(file);
      res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream', 'cache-control': extname(file) === '.html' ? 'no-cache' : 'public, max-age=3600' });
      res.end(data);
    } catch { res.writeHead(500); res.end('Erro'); }
  });

  // Com ALLOWED_ORIGINS definido, só páginas desses sites (ex.: https://portal.exemplo.com) abrem o WebSocket. Clientes sem Origin (testes, apps) seguem permitidos.
  const originOk = (o) => !allowedOrigins.length || !o || allowedOrigins.includes(o);
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024, verifyClient: (info) => originOk(info.origin) });
  const attempts = new Map(); // ip -> { n, t }
  const throttled = (ip) => { const a = attempts.get(ip); const now = Date.now(); if (!a || now - a.t > 60000) { attempts.set(ip, { n: 1, t: now }); return false; } a.n++; return a.n > 12; };

  wss.on('connection', (ws, req) => {
    const ip = req.socket.remoteAddress || '?';
    let user = null, token = null, alive = true, count = 0, windowStart = Date.now();
    ws.on('pong', () => { alive = true; });
    const reply = (rid, o) => ws.send(JSON.stringify({ t: 'res', rid, ...o }));
    const authed = (u, tk) => {
      const old = sockets.get(u.id);
      if (old && old !== ws) { try { old.send(JSON.stringify({ t: 'kicked', msg: 'Sua conta entrou em outro lugar.' })); old.close(); } catch {} }
      user = u; token = tk; sockets.set(u.id, ws); lobby.connect(u);
    };

    ws.on('message', (raw) => {
      // limite de mensagens por segundo (estados a 20 Hz ficam folgados)
      const now = Date.now();
      if (now - windowStart > 1000) { windowStart = now; count = 0; }
      if (++count > 80) return;
      let m; try { m = JSON.parse(raw); } catch { return; }
      if (!m || typeof m.t !== 'string') return;
      const rid = m.rid;
      if (!user) {
        if (m.t === 'register' || m.t === 'login') {
          if (throttled(ip)) return reply(rid, { ok: false, error: 'Muitas tentativas. Aguarde um minuto.' });
          const r = m.t === 'register' ? accounts.register(m.user, m.pass) : accounts.login(m.user, m.pass);
          if (r.ok) authed(r.user, r.token);
          return reply(rid, r.ok ? { ok: true, user: r.user, token: r.token, rooms: lobby.list() } : r);
        }
        if (m.t === 'ticket') { // login por ticket assinado pelo portal (identidade única)
          const v = verifyTicket(m.ticket, secret);
          if (!v.ok) return reply(rid, { ok: false, error: 'Ticket do portal inválido ou expirado.' });
          authed(v.user, null);
          return reply(rid, { ok: true, user: v.user, token: null, rooms: lobby.list(), room: lobby.roomOf(v.user.id) ? lobby.roomInfo(lobby.roomOf(v.user.id)) : null });
        }
        if (m.t === 'resume') {
          const r = accounts.resume(m.token);
          if (r.ok) authed(r.user, r.token);
          return reply(rid, r.ok ? { ok: true, user: r.user, token: r.token, rooms: lobby.list(), room: lobby.roomOf(r.user.id) ? lobby.roomInfo(lobby.roomOf(r.user.id)) : null } : r);
        }
        return reply(rid, { ok: false, error: 'Faça login primeiro.' });
      }
      switch (m.t) {
        case 'rooms': return reply(rid, { ok: true, rooms: lobby.list() });
        case 'create': return reply(rid, lobby.create(user, m));
        case 'join': return reply(rid, lobby.join(user, String(m.id)));
        case 'leave': return reply(rid, lobby.leave(user.id));
        case 'settings': return reply(rid, lobby.settings(user.id, m));
        case 'start': return reply(rid, lobby.start(user.id));
        case 'ready': return lobby.ready(user.id);
        case 'st': case 'bt': if (Array.isArray(m.d) && m.d.length <= 6 * 24) lobby.relay(user.id, m.t, m.d); return;
        case 'fin': return lobby.finish(user.id, m);
        case 'logout': accounts.logout(token); return reply(rid, { ok: true });
        default: return;
      }
    });
    ws.on('close', () => { if (user && sockets.get(user.id) === ws) { sockets.delete(user.id); lobby.disconnect(user.id); } });
    ws.on('error', () => {});
  });
  const hb = setInterval(() => { for (const ws of wss.clients) { if (ws._dead) { ws.terminate(); continue; } ws._dead = true; ws.ping(); ws.once('pong', () => { ws._dead = false; }); } }, 20000);
  wss.on('close', () => clearInterval(hb));

  return {
    server, wss, lobby, accounts, portalSent: sent,
    // se a porta estiver ocupada, tenta as seguintes (até +20); port 0 = qualquer porta livre
    listen: () => new Promise((ok, fail) => {
      let p = port, tries = 0;
      const onErr = (e) => {
        if (e.code === 'EADDRINUSE' && port !== 0 && tries++ < 20) { console.log(`Porta ${p} ocupada, tentando ${p + 1}…`); p++; server.listen(p); }
        else fail(e);
      };
      server.on('error', onErr);
      server.on('listening', () => { server.off('error', onErr); ok(server.address().port); });
      server.listen(p);
    }),
    close: () => new Promise((ok) => { accounts.flush(); for (const w of wss.clients) w.terminate(); wss.close(); server.close(() => ok()); }),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = +process.env.PORT || 8080;
  const s = createServer({ port });
  s.wss.on('error', () => {}); // erros de listen são tratados em listen()
  s.listen().catch((e) => { console.error('Não foi possível iniciar o servidor:', e.message); process.exit(1); }).then((p) => {
    console.log(`Maximus Off-Road multiplayer em http://localhost:${p}  (WebSocket em /ws)`);
    if (!existsSync(resolve(__dir, '../dist/index.html'))) console.log('Aviso: pasta dist/ não encontrada — rode "npm run build" para servir o jogo por aqui.');
  });
}
