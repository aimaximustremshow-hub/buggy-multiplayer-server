// Ponte com o Portal Maximus: identidade (ticket assinado pelo portal) e relatório assinado da partida.
// Segredo compartilhado: MP_SHARED_SECRET (nunca no cliente). Sem ele, o servidor continua no modo antigo (contas próprias, sem relatório).
import { createHmac, timingSafeEqual, randomUUID } from 'node:crypto';

const b64u = (b) => Buffer.from(b).toString('base64url');
const mac = (secret, label, data) => createHmac('sha256', secret).update(`${label}.${data}`).digest();
const eq = (a, b) => a.length === b.length && timingSafeEqual(a, b);

/** Ticket de login emitido pelo portal: `base64url(json).base64url(hmac)`. Retorna { ok, user } ou { ok:false }. */
export function verifyTicket(ticket, secret, now = Date.now()) {
  if (!secret || typeof ticket !== 'string' || ticket.length > 1024) return { ok: false };
  const [p, s] = ticket.split('.');
  if (!p || !s) return { ok: false };
  let sig; try { sig = Buffer.from(s, 'base64url'); } catch { return { ok: false }; }
  if (!eq(sig, mac(secret, 'ticket', p))) return { ok: false };
  let d; try { d = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')); } catch { return { ok: false }; }
  if (d?.v !== 1 || typeof d.sub !== 'string' || !/^[0-9a-f]{16}$/.test(d.sub) || typeof d.name !== 'string' || !(d.exp * 1000 > now)) return { ok: false };
  return { ok: true, user: { id: d.sub, name: d.name.slice(0, 24) } };
}

/** Assinatura do relatório: HMAC-SHA256(secret, `${timestamp}.${corpo}`) em hexadecimal. */
export const signBody = (secret, timestamp, body) => createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');

/** Monta o relatório da partida (formato `maximus-offroad/match@1`). Só dados medidos pelo servidor + o que cada cliente informou. */
export function buildReport(room, race, reason, now = Date.now()) {
  const humans = race.humans.map((h) => {
    const f = race.finishes.get(h.id);
    const t = race.tele.get(h.id);
    return {
      id: h.id, name: h.name, seat: h.seat,
      status: f ? 'finished' : race.left.has(h.id) ? 'left' : 'dnf',
      arrival: f ? f.place : null,
      reportedTime: f ? f.time : null, bestLap: f ? f.bestLap : null, serverElapsed: f ? f.serverElapsed : null,
      telemetry: t ? { samples: t.n, distance: +t.dist.toFixed(1), lap: t.lap, maxSpeed: +t.maxSpeed.toFixed(2), maxJump: +t.maxJump.toFixed(2), regress: t.regress, ghost: t.ghost } : null,
    };
  });
  return {
    schema: 'maximus-offroad/match@1', matchId: randomUUID(), endedReason: reason, endedAt: new Date(now).toISOString(),
    settings: { laps: room.laps, weather: room.weather, difficulty: room.difficulty, seed: race.seed },
    serverRaceSeconds: race.beganAt ? +((now - race.beganAt) / 1000).toFixed(3) : null,
    bots: race.entrants.filter((e) => e.kind === 'bot').map((e) => ({ seat: e.seat, persona: e.persona })),
    humans,
  };
}

/** Envia o relatório ao portal, com tentativas (backoff). Falhas definitivas vão para `onFail` (o jogo segue normal). */
export async function postReport(report, { url, secret, fetchImpl = fetch, retries = 5, baseDelayMs = 2000, onFail = () => {} }) {
  const body = JSON.stringify(report);
  for (let i = 0; i <= retries; i++) {
    const ts = String(Date.now());
    try {
      const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-mp-timestamp': ts, 'x-mp-signature': signBody(secret, ts, body) }, body });
      if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429)) return { ok: res.ok, status: res.status };
    } catch { /* tenta de novo */ }
    if (i < retries) await new Promise((r) => setTimeout(r, baseDelayMs * 2 ** i));
  }
  onFail(report);
  return { ok: false, status: 0 };
}
