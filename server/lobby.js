// Salas e partidas (lógica pura, sem sockets): até 4 jogadores por sala; vagas vazias viram bots.
// A rede entrega mensagens por `send(userId, msg)`. Os clientes simulam a própria física; o servidor
// organiza salas, largada sincronizada, retransmissão de estados, chegadas e saída de jogadores.
export const MAX_PLAYERS = 4;
export const MIN_TO_START = 2;
const BOT_ORDER = ['agressivo', 'tecnico', 'estrategico'];
const WEATHERS = ['ensolarado', 'nublado', 'entardecer', 'chuvaLeve', 'chuvaForte', 'nevoa'];
const DIFFS = ['iniciante', 'intermediario', 'avancado', 'profissional'];
const LAPS = [1, 2, 3, 5];

export class Lobby {
  constructor(send, opts = {}) {
    this.send = send;
    this.rooms = new Map();
    this.byUser = new Map();           // userId -> room
    this.online = new Map();           // userId -> name (autenticados)
    this.readyTimeoutMs = opts.readyTimeoutMs ?? 15000;
    this.raceCapMs = opts.raceCapMs ?? 25 * 60 * 1000;
    this.afterFirstFinishMs = opts.afterFirstFinishMs ?? 90000;
    this.onMatchOver = opts.onMatchOver ?? null; // (room, race, motivo) => void — relatório para o portal
    this.now = opts.now ?? (() => Date.now());
    this._n = 0;
  }

  // ---------- presença ----------
  connect(user) { this.online.set(user.id, user.name); }
  disconnect(userId) { this.leave(userId); this.online.delete(userId); }

  // ---------- consulta ----------
  roomInfo(r) {
    return {
      id: r.id, name: r.name, host: r.host, status: r.status, laps: r.laps, weather: r.weather, difficulty: r.difficulty, max: MAX_PLAYERS,
      players: r.players.map((p) => ({ id: p.id, name: p.name, seat: p.seat })),
    };
  }
  list() { return [...this.rooms.values()].map((r) => this.roomInfo(r)); }
  roomOf(userId) { return this.byUser.get(userId) || null; }

  _push(room, msg, except = null) { for (const p of room.players) if (p.id !== except) this.send(p.id, msg); }
  _pushRoom(room) { this._push(room, { t: 'room', room: this.roomInfo(room) }); this._pushList(); }
  _pushList() { const rooms = this.list(); for (const id of this.online.keys()) if (!this.byUser.has(id)) this.send(id, { t: 'rooms', rooms }); }

  // ---------- salas ----------
  create(user, o = {}) {
    if (this.byUser.has(user.id)) return { ok: false, error: 'Você já está em uma sala.' };
    const name = String(o.name || '').trim().slice(0, 24) || `Sala de ${user.name}`;
    const id = String(++this._n).padStart(3, '0') + Math.floor(Math.random() * 10);
    const room = { id, name, host: user.id, status: 'waiting', laps: LAPS.includes(+o.laps) ? +o.laps : 2, weather: WEATHERS.includes(o.weather) ? o.weather : 'ensolarado', difficulty: DIFFS.includes(o.difficulty) ? o.difficulty : 'intermediario', players: [], race: null };
    this.rooms.set(id, room);
    this._add(room, user);
    this._pushRoom(room);
    return { ok: true, room: this.roomInfo(room) };
  }

  _add(room, user) {
    const used = new Set(room.players.map((p) => p.seat));
    let seat = 0; while (used.has(seat)) seat++;
    room.players.push({ id: user.id, name: user.name, seat });
    room.players.sort((a, b) => a.seat - b.seat);
    this.byUser.set(user.id, room);
  }

  join(user, id) {
    if (this.byUser.has(user.id)) return { ok: false, error: 'Você já está em uma sala.' };
    const room = this.rooms.get(id);
    if (!room) return { ok: false, error: 'Sala não encontrada.' };
    if (room.status !== 'waiting') return { ok: false, error: 'A corrida desta sala já começou.' };
    if (room.players.length >= MAX_PLAYERS) return { ok: false, error: 'Sala cheia (4 jogadores).' };
    this._add(room, user);
    this._pushRoom(room);
    return { ok: true, room: this.roomInfo(room) };
  }

  leave(userId) {
    const room = this.byUser.get(userId);
    if (!room) return { ok: true };
    this.byUser.delete(userId);
    room.players = room.players.filter((p) => p.id !== userId);
    if (room.race) { room.race.ready.delete(userId); room.race.left.add(userId); this._push(room, { t: 'race:left', userId }); }
    if (!room.players.length) { this._close(room); this._pushList(); return { ok: true }; }
    if (room.host === userId) { room.host = room.players[0].id; this._push(room, { t: 'host', userId: room.host }); }
    if (room.race) this._checkReady(room), this._checkOver(room);
    this._pushRoom(room);
    return { ok: true };
  }

  _close(room) { clearTimeout(room.readyTimer); clearTimeout(room.capTimer); clearTimeout(room.overTimer); this.rooms.delete(room.id); }

  settings(userId, o = {}) {
    const room = this.byUser.get(userId);
    if (!room || room.host !== userId) return { ok: false, error: 'Só o anfitrião muda as regras.' };
    if (room.status !== 'waiting') return { ok: false, error: 'A corrida já começou.' };
    if (LAPS.includes(+o.laps)) room.laps = +o.laps;
    if (WEATHERS.includes(o.weather)) room.weather = o.weather;
    if (DIFFS.includes(o.difficulty)) room.difficulty = o.difficulty;
    this._pushRoom(room);
    return { ok: true };
  }

  // ---------- partida ----------
  start(userId) {
    const room = this.byUser.get(userId);
    if (!room || room.host !== userId) return { ok: false, error: 'Só o anfitrião inicia a partida.' };
    if (room.status !== 'waiting') return { ok: false, error: 'A corrida já começou.' };
    if (room.players.length < MIN_TO_START) return { ok: false, error: 'São necessários pelo menos 2 jogadores.' };
    const bySeat = new Map(room.players.map((p) => [p.seat, p]));
    let b = 0;
    const entrants = [];
    for (let seat = 0; seat < MAX_PLAYERS; seat++) {
      const p = bySeat.get(seat);
      entrants.push(p ? { seat, kind: 'human', id: p.id, name: p.name } : { seat, kind: 'bot', persona: BOT_ORDER[b++ % BOT_ORDER.length] });
    }
    room.status = 'racing';
    room.race = { entrants, ready: new Set(), begun: false, beganAt: null, finishes: new Map(), seed: Math.floor(Math.random() * 1e6), humans: room.players.map((p) => ({ id: p.id, name: p.name, seat: p.seat })), left: new Set(), tele: new Map() };
    room.readyTimer = setTimeout(() => this._begin(room), this.readyTimeoutMs);
    room.capTimer = setTimeout(() => this._over(room, 'time_cap'), this.raceCapMs);
    this._push(room, { t: 'race:start', entrants, laps: room.laps, weather: room.weather, difficulty: room.difficulty, seed: room.race.seed, host: room.host });
    this._pushList();
    return { ok: true };
  }

  ready(userId) {
    const room = this.byUser.get(userId);
    if (!room?.race || room.race.begun) return;
    room.race.ready.add(userId);
    this._checkReady(room);
  }
  _checkReady(room) { if (room.race && !room.race.begun && room.players.every((p) => room.race.ready.has(p.id))) this._begin(room); }
  _begin(room) {
    if (!room.race || room.race.begun) return;
    clearTimeout(room.readyTimer);
    room.race.begun = true; room.race.beganAt = this.now();
    this._push(room, { t: 'race:begin' });
  }

  /** Retransmite estado (carro do jogador 'st' ou dos bots 'bt') aos demais da sala. */
  relay(userId, kind, d) {
    const room = this.byUser.get(userId);
    if (!room?.race) return;
    if (kind === 'bt' && room.host !== userId) return; // só o anfitrião conduz os bots
    if (kind === 'st' && room.race.begun) this._track(room.race, userId, d);
    this._push(room, { t: kind, from: userId, d }, userId);
  }

  finish(userId, data) {
    const room = this.byUser.get(userId);
    if (!room?.race || room.race.finishes.has(userId)) return;
    const time = Number(data?.time), bestLap = Number(data?.bestLap);
    if (!(time > 5 && time < 3600)) return;
    const rec = { userId, time, bestLap: bestLap > 0 ? bestLap : null, place: room.race.finishes.size + 1, serverElapsed: room.race.beganAt ? +((this.now() - room.race.beganAt) / 1000).toFixed(3) : null };
    room.race.finishes.set(userId, rec);
    this._push(room, { t: 'fin', userId: rec.userId, time: rec.time, bestLap: rec.bestLap, place: rec.place }); // o cliente não recebe serverElapsed
    if (room.race.finishes.size === 1 && room.players.length > 1) room.overTimer = setTimeout(() => this._over(room, 'after_first_finish'), this.afterFirstFinishMs);
    this._checkOver(room);
  }
  /** Resumo de telemetria por jogador a partir do estado que ele envia (20 Hz). Usado só como sinal de plausibilidade no portal. */
  _track(race, userId, d) {
    if (!Array.isArray(d) || d.length < 17 || d.slice(0, 17).some((v) => !Number.isFinite(v))) return;
    const now = this.now();
    let s = race.tele.get(userId);
    const [, x, y, z] = d; const speed = Math.hypot(d[8], d[9], d[10]); const dist = d[15], lap = d[16];
    if (!s) { s = { n: 0, dist: 0, lap: 0, maxSpeed: 0, maxJump: 0, regress: 0, ghost: 0, last: null }; race.tele.set(userId, s); }
    if (s.last) {
      const dt = Math.max(0.001, (now - s.last.t) / 1000);
      s.maxJump = Math.max(s.maxJump, Math.hypot(x - s.last.x, y - s.last.y, z - s.last.z) / dt); // m/s implícitos entre amostras
      if (dist < s.last.dist - 5 && lap <= s.last.lap) s.regress++; // distância andou para trás sem mudar de volta
    }
    s.n++; s.maxSpeed = Math.max(s.maxSpeed, speed); s.dist = Math.max(s.dist, dist); s.lap = Math.max(s.lap, lap); if (d[14]) s.ghost++;
    s.last = { x, y, z, dist, lap, t: now };
  }
  _checkOver(room) { if (room.race && room.players.length && room.players.every((p) => room.race.finishes.has(p.id))) this._over(room); }
  _over(room, reason = 'all_finished') {
    if (!room.race) return;
    clearTimeout(room.capTimer); clearTimeout(room.overTimer); clearTimeout(room.readyTimer);
    const finishes = [...room.race.finishes.values()].map(({ userId, time, bestLap, place }) => ({ userId, time, bestLap, place }));
    const race = room.race;
    if (this.onMatchOver && race.begun) { try { this.onMatchOver(room, race, reason); } catch { /* o jogo segue mesmo se o relatório falhar */ } }
    room.race = null; room.status = 'waiting';
    this._push(room, { t: 'race:over', finishes });
    this._pushRoom(room);
  }
}
