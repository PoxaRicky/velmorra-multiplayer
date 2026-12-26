// Persistência simples e atômica (JSON). Produção: trocar por Postgres/SQLite
// mantendo esta interface. Nenhuma senha é guardada aqui: login futuro é OIDC,
// e esta camada guarda só o id externo do provedor + perfil mínimo.
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID, createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const empty = () => ({ version: 2, accounts: {}, bases: {}, guilds: {}, snapshots: {}, results: [], invites: [], oauthStates: {} });

export const AVATARS = ['espadachim', 'arqueiro', 'mago', 'guardia'];
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const randCode = n => [...randomBytes(n)].map(b => CODE_CHARS[b % CODE_CHARS.length]).join('');
const hash = v => createHash('sha256').update(String(v)).digest('hex');

// Nick único: normaliza maiúsculas, acentos e espaços repetidos/underscore.
// "Henrique", "HENRIQUE", "Hénrique" e " henrique " são o MESMO nick.
export function normalizeNick(nick) {
  return String(nick ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[\s_]+/g, ' ').trim();
}
export function validateNick(nick) {
  const display = String(nick ?? '').replace(/\s+/g, ' ').trim();
  if (display.length < 3 || display.length > 16) return { ok: false, error: 'nick_tamanho', message: 'O nick precisa ter de 3 a 16 caracteres.' };
  if (!/^[\p{L}\p{N}][\p{L}\p{N} _.-]*$/u.test(display)) return { ok: false, error: 'nick_caracteres', message: 'Use só letras, números, espaço, ponto, hífen ou underscore.' };
  if (/^(admin|velmorra|suporte|moderador|sistema)$/i.test(normalizeNick(display))) return { ok: false, error: 'nick_reservado', message: 'Esse nick é reservado.' };
  return { ok: true, display, key: normalizeNick(display) };
}
export class StoreError extends Error { constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; } }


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

  nickTaken(key, exceptId) {
    return Object.values(this.data.accounts).some(a => a.nickKey === key && a.id !== exceptId);
  }
  checkNick(nick) {
    const v = validateNick(nick);
    if (!v.ok) return { available: false, ...v };
    const taken = this.nickTaken(v.key);
    return { available: !taken, display: v.display, error: taken ? 'nick_em_uso' : null,
      message: taken ? 'Esse nick já é de outro jogador. Escolha outro.' : 'Nick livre!' };
  }
  newSession(account) {
    const token = randomBytes(32).toString('base64url');
    account.tokenHash = hash(token);
    account.lastSeenAt = Date.now();
    return token;
  }
  newRecovery(account) {
    const code = `${randCode(4)}-${randCode(4)}-${randCode(4)}`;
    account.recoverySalt = randomBytes(8).toString('hex');
    account.recoveryHash = hash(account.recoverySalt + code.replace(/-/g, ''));
    return code;
  }
  // Conta do jogador SEM senha: nick único reservado + código de recuperação
  // mostrado uma vez (guardado só como hash) + sessão por token (hash).
  // Vincular Google/GitHub (OIDC/OAuth) depois vira a forma principal de voltar.
  createAccount({ nick, avatar } = {}) {
    const check = this.checkNick(nick);
    if (!check.available) throw new StoreError(check.error || 'nick_invalido', check.message, check.error === 'nick_em_uso' ? 409 : 400);
    const id = `player-${randomUUID()}`;
    let friendCode;
    do { friendCode = 'VELM-' + randCode(6); }
    while (Object.values(this.data.accounts).some(a => a.friendCode === friendCode));
    const account = {
      id, displayName: check.display, nick: check.display, nickKey: normalizeNick(check.display),
      friendCode, avatar: AVATARS.includes(avatar) ? avatar : 'espadachim',
      provider: 'velmorra', linkedProviders: {}, friends: [],
      privacy: { showOnline: true, showProfile: true },
      stats: { roomsCreated: 0, matches: 0, wins: 0, worldJoins: 0, friendsAdded: 0 },
      createdAt: Date.now(), lastSeenAt: Date.now(), guildId: null,
      consents: { presence: true, invasion: false, echo: false },
    };
    const token = this.newSession(account);
    const recoveryCode = this.newRecovery(account);
    this.data.accounts[id] = account;
    this.save();
    return { accountId: id, token, recoveryCode, profile: this.publicProfile(account, { self: true, online: true }) };
  }
  recoverAccount({ nick, recoveryCode } = {}) {
    const key = normalizeNick(nick);
    const account = Object.values(this.data.accounts).find(a => a.nickKey === key);
    const clean = String(recoveryCode ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!account?.recoveryHash || clean.length !== 12) throw new StoreError('recuperacao_invalida', 'Nick ou código de recuperação não confere.', 401);
    const got = Buffer.from(hash(account.recoverySalt + clean));
    const want = Buffer.from(account.recoveryHash);
    if (got.length !== want.length || !timingSafeEqual(got, want))
      throw new StoreError('recuperacao_invalida', 'Nick ou código de recuperação não confere.', 401);
    // Recuperação rotaciona sessão E código: o código usado nunca serve de novo.
    const token = this.newSession(account);
    const fresh = this.newRecovery(account);
    this.save();
    return { accountId: account.id, token, recoveryCode: fresh, profile: this.publicProfile(account, { self: true, online: true }) };
  }
  updateProfile(accountId, { avatar, privacy } = {}) {
    const a = this.data.accounts[accountId]; if (!a) return null;
    if (AVATARS.includes(avatar)) a.avatar = avatar;
    if (privacy && typeof privacy === 'object') {
      if (typeof privacy.showOnline === 'boolean') a.privacy.showOnline = privacy.showOnline;
      if (typeof privacy.showProfile === 'boolean') a.privacy.showProfile = privacy.showProfile;
    }
    this.save(); return this.publicProfile(a);
  }
  findByFriendCode(code) {
    const clean = String(code ?? '').toUpperCase().trim();
    return Object.values(this.data.accounts).find(a => a.friendCode === clean || a.nickKey === normalizeNick(code)) || null;
  }
  addFriend(accountId, codeOrNick) {
    const me = this.data.accounts[accountId];
    const other = this.findByFriendCode(codeOrNick);
    if (!me) throw new StoreError('unauthorized', 'Entre na sua conta primeiro.', 401);
    if (!other?.nick) throw new StoreError('amigo_nao_encontrado', 'Nenhum jogador com esse código ou nick.', 404);
    if (other.id === me.id) throw new StoreError('amigo_voce', 'Esse código é o seu.', 400);
    me.friends ??= []; other.friends ??= [];
    if (!me.friends.includes(other.id)) {
      me.friends.push(other.id); other.friends.push(me.id);
      me.stats.friendsAdded = (me.stats.friendsAdded || 0) + 1;
      this.save();
    }
    return other;
  }
  removeFriend(accountId, friendId) {
    const me = this.data.accounts[accountId]; const other = this.data.accounts[friendId];
    if (me) me.friends = (me.friends ?? []).filter(id => id !== friendId);
    if (other) other.friends = (other.friends ?? []).filter(id => id !== accountId);
    this.save(); return true;
  }
  achievements(account) {
    const s = account.stats ?? {};
    const defs = [
      ['conta-criada', 'Nome nas Cinzas', 'Criou a conta e reservou o nick', Boolean(account.nick)],
      ['primeiro-amigo', 'Aliança Formada', 'Adicionou o primeiro amigo', (account.friends?.length ?? 0) >= 1],
      ['cinco-amigos', 'Círculo da Tríade', 'Tem 5 amigos', (account.friends?.length ?? 0) >= 5],
      ['mundo-publico', 'Pé na Campanha Pública', 'Entrou num servidor público', (s.worldJoins ?? 0) >= 1],
      ['anfitriao', 'Anfitrião', 'Criou uma sala privada para convidar', (s.roomsCreated ?? 0) >= 1],
      ['primeira-partida', 'Primeiro Sangue', 'Jogou uma partida multiplayer', (s.matches ?? 0) >= 1],
      ['primeira-vitoria', 'Selo da Vitória', 'Venceu uma partida', (s.wins ?? 0) >= 1],
      ['conta-vinculada', 'Conta Selada', 'Vinculou Google ou GitHub', Object.keys(account.linkedProviders ?? {}).length >= 1],
    ];
    return defs.map(([id, name, description, unlocked]) => ({ id, name, description, unlocked }));
  }
  publicProfile(account, { online = false, self = false } = {}) {
    if (!account) return null;
    const show = self || account.privacy?.showProfile !== false;
    return {
      accountId: account.id, nick: account.nick ?? account.displayName,
      avatar: account.avatar ?? 'espadachim',
      friendCode: self ? account.friendCode ?? null : undefined,
      online: account.privacy?.showOnline === false && !self ? false : online,
      createdAt: account.createdAt,
      linkedProviders: Object.keys(account.linkedProviders ?? {}),
      privacy: self ? account.privacy : undefined,
      stats: show ? account.stats ?? null : null,
      achievements: show ? this.achievements(account) : [],
      friendsCount: account.friends?.length ?? 0,
      guildId: account.guildId ?? null,
      hasBase: Boolean(this.data.bases[account.id]),
    };
  }
  bumpStat(accountId, key, by = 1) {
    const a = this.data.accounts[accountId]; if (!a) return;
    a.stats ??= {}; a.stats[key] = (a.stats[key] || 0) + by; this.save();
  }
  createInvite(fromId, { to, mode, code, worldId } = {}) {
    const me = this.data.accounts[fromId];
    const other = this.data.accounts[to] || this.findByFriendCode(to);
    if (!me || !other) throw new StoreError('amigo_nao_encontrado', 'Amigo não encontrado.', 404);
    if (!(me.friends ?? []).includes(other.id)) throw new StoreError('nao_e_amigo', 'Só dá para convidar quem está na sua lista de amigos.', 403);
    const invite = { id: randomUUID(), fromId, toId: other.id, fromNick: me.nick ?? me.displayName,
      mode: mode || 'coop', code: code || null, worldId: worldId || null,
      status: 'pending', createdAt: Date.now(), expiresAt: Date.now() + 30 * 60 * 1000 };
    this.data.invites = [...(this.data.invites ?? []).filter(i => i.expiresAt > Date.now()), invite].slice(-200);
    this.save(); return invite;
  }
  listInvites(accountId) {
    return (this.data.invites ?? []).filter(i => i.toId === accountId && i.status === 'pending' && i.expiresAt > Date.now());
  }
  respondInvite(accountId, inviteId, accept) {
    const invite = (this.data.invites ?? []).find(i => i.id === inviteId && i.toId === accountId);
    if (!invite || invite.expiresAt <= Date.now()) throw new StoreError('convite_expirado', 'Esse convite expirou. Peça outro ao seu amigo.', 410);
    invite.status = accept ? 'accepted' : 'declined'; this.save(); return invite;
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
