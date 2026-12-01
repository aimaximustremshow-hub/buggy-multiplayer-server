// Contas de jogadores: registro e login com senha protegida (scrypt + sal) e sessões por token.
// Persistência simples em arquivo JSON (server/data/users.json) — suficiente para centenas de contas.
import { scryptSync, randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';

const NAME_RE = /^[A-Za-z0-9_-]{3,14}$/;
const hashToken = (t) => createHash('sha256').update(t).digest('hex');

export class Accounts {
  /** @param {string|null} file caminho do JSON (null = apenas memória, usado nos testes) */
  constructor(file = null) {
    this.file = file;
    this.users = {};   // id -> { name, salt, hash, created }
    this.tokens = {};  // sha256(token) -> id
    this._timer = null;
    if (file && existsSync(file)) {
      try { const d = JSON.parse(readFileSync(file, 'utf8')); this.users = d.users || {}; this.tokens = d.tokens || {}; }
      catch (e) { console.warn('[contas] arquivo ilegível, começando vazio:', e.message); }
    }
  }

  _save() {
    if (!this.file) return;
    clearTimeout(this._timer);
    this._timer = setTimeout(() => {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = this.file + '.tmp';
      writeFileSync(tmp, JSON.stringify({ users: this.users, tokens: this.tokens }));
      renameSync(tmp, this.file);
    }, 200);
  }
  flush() { if (this._timer) { clearTimeout(this._timer); this._timer = null; if (this.file) { mkdirSync(dirname(this.file), { recursive: true }); writeFileSync(this.file, JSON.stringify({ users: this.users, tokens: this.tokens })); } } }

  static validName(n) { return typeof n === 'string' && NAME_RE.test(n); }

  register(name, pass) {
    if (!Accounts.validName(name)) return { ok: false, error: 'Nome de 3 a 14 caracteres (letras, números, _ ou -).' };
    if (typeof pass !== 'string' || pass.length < 6 || pass.length > 64) return { ok: false, error: 'A senha precisa ter de 6 a 64 caracteres.' };
    const id = name.toLowerCase();
    if (this.users[id]) return { ok: false, error: 'Este nome de jogador já está em uso.' };
    const salt = randomBytes(16).toString('hex');
    this.users[id] = { name, salt, hash: scryptSync(pass, salt, 32).toString('hex'), created: Date.now() };
    return this._session(id);
  }

  login(name, pass) {
    const id = String(name || '').toLowerCase();
    const u = this.users[id];
    const bad = { ok: false, error: 'Usuário ou senha incorretos.' };
    if (!u || typeof pass !== 'string' || pass.length > 64) return bad;
    const a = Buffer.from(scryptSync(pass, u.salt, 32).toString('hex')), b = Buffer.from(u.hash);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return bad;
    return this._session(id);
  }

  resume(token) {
    if (typeof token !== 'string' || token.length < 20) return { ok: false, error: 'Sessão expirada.' };
    const id = this.tokens[hashToken(token)];
    if (!id || !this.users[id]) return { ok: false, error: 'Sessão expirada.' };
    return { ok: true, user: { id, name: this.users[id].name }, token };
  }

  logout(token) { delete this.tokens[hashToken(token || '')]; this._save(); }

  _session(id) {
    const token = randomBytes(24).toString('hex');
    this.tokens[hashToken(token)] = id;
    this._save();
    return { ok: true, user: { id, name: this.users[id].name }, token };
  }
}
