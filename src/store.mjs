// Persistência simples e atômica (JSON). Produção: trocar por Postgres/SQLite
// mantendo esta interface. Nenhuma senha é guardada aqui: login futuro é OIDC,
// e esta camada guarda só o id externo do provedor + perfil mínimo.
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';

const empty = () => ({ version: 1, accounts: {}, bases: {}, guilds: {}, snapshots: {}, results: [] });

export class Store {
  constructor(path = process.env.VELMORRA_DATA || 'data/velmorra.json') {
    this.path = path;
    this.data = empty();
    if (path !== ':memory:' && existsSync(path)) {
      try { this.data = { ...empty(), ...JSON.parse(readFileSync(path, 'utf8')) }; } catch { this.data = empty(); }
    }
  }
  save() {
    if (this.path === ':memory:') return;
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    renameSync(tmp, this.path);
  }
  // Conta convidada para teste fechado. Conta real: OIDC (Google) depois;
  // o token aqui é só sessão de teste, guardado como hash.
  createGuest(displayName) {
    const id = `guest-${randomUUID()}`;
    const token = randomUUID() + randomUUID();
    this.data.accounts[id] = {
      id, displayName: String(displayName || 'Guerreiro').slice(0, 32),
      provider: 'guest-test', tokenHash: createHash('sha256').update(token).digest('hex'),
      createdAt: Date.now(), guildId: null, consents: { presence: false, invasion: false, echo: false },
    };
    this.save();
    return { accountId: id, token };
  }
  auth(accountId, token) {
    const a = this.data.accounts[accountId];
    if (!a || !token) return null;
    const h = createHash('sha256').update(String(token)).digest('hex');
    return h === a.tokenHash ? a : null;
  }
  setConsent(accountId, key, value) {
    const a = this.data.accounts[accountId]; if (!a) return null;
    a.consents[key] = Boolean(value);
    if (key === 'echo' && !value) delete this.data.snapshots[accountId]; // revogar apaga
    this.save(); return a.consents;
  }
  saveBase(accountId, base) {
    // Servidor limita o que aceita: sem estoque infinito vindo do cliente.
    const clean = structuredClone(base ?? {});
    clean.ownerId = accountId;
    clean.resources = Object.fromEntries(Object.entries(clean.resources ?? {})
      .map(([k, v]) => [k, Math.max(0, Math.min(100000, Math.floor(Number(v) || 0)))]));
    clean.army = Object.fromEntries(Object.entries(clean.army ?? {})
      .map(([k, v]) => [k, Math.max(0, Math.min(500, Math.floor(Number(v) || 0)))]));
    clean.updatedAt = Date.now();
    this.data.bases[accountId] = clean; this.save(); return clean;
  }
  getBase(accountId) { return this.data.bases[accountId] ?? null; }
  saveSnapshot(accountId, snapshot) {
    const a = this.data.accounts[accountId];
    if (!a?.consents.echo) return null; // sem consentimento, sem eco
    const skills = (Array.isArray(snapshot?.skills) ? snapshot.skills : []).slice(0, 6)
      .map(s => ({ id: String(s.id).slice(0, 40), level: Math.min(10, Math.max(1, Math.floor(s.level) || 1)) }));
    this.data.snapshots[accountId] = { accountId, skills, level: Math.min(999, Math.max(1, Math.floor(snapshot?.level) || 1)), expiresAt: Date.now() + 30 * 864e5 };
    this.save(); return this.data.snapshots[accountId];
  }
  getSnapshot(accountId) {
    const s = this.data.snapshots[accountId];
    if (!s || s.expiresAt < Date.now()) return null;
    return s;
  }
  createGuild(ownerId, name) {
    const id = `guild-${randomUUID()}`;
    this.data.guilds[id] = { id, name: String(name).slice(0, 40), ownerId, members: { [ownerId]: 'leader' }, createdAt: Date.now() };
    const a = this.data.accounts[ownerId]; if (a) a.guildId = id;
    this.save(); return this.data.guilds[id];
  }
  guildAction(guildId, actorId, action, targetId) {
    const g = this.data.guilds[guildId]; if (!g) return { ok: false, error: 'guild_not_found' };
    const role = g.members[actorId];
    const can = { invite: ['leader', 'officer'], kick: ['leader', 'officer'], promote: ['leader'], dissolve: ['leader'] }[action] ?? [];
    if (!can.includes(role)) return { ok: false, error: 'forbidden' };
    if (action === 'invite') { g.members[targetId] = 'member'; const a = this.data.accounts[targetId]; if (a) a.guildId = guildId; }
    if (action === 'kick' && targetId !== g.ownerId) { delete g.members[targetId]; const a = this.data.accounts[targetId]; if (a) a.guildId = null; }
    if (action === 'promote') g.members[targetId] = 'officer';
    if (action === 'dissolve') { for (const m of Object.keys(g.members)) { const a = this.data.accounts[m]; if (a) a.guildId = null; } delete this.data.guilds[guildId]; }
    this.save(); return { ok: true, guild: this.data.guilds[guildId] ?? null };
  }
  recordResult(result) { this.data.results.push({ ...result, at: Date.now() }); this.data.results = this.data.results.slice(-500); this.save(); }
}
