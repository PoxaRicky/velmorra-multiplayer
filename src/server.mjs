// Servidor realtime autoritativo do Velmorra.
// - Servidores/mundos PÚBLICOS (lista visível): campanha pública persistente
//   para até 20 jogadores (com fila), co-op público e arena X1 pública
//   (pareamento automático). O mundo é recriado ao acordar no Render free;
//   contas/nicks/amigos ficam no store (disco efêmero no free: ver README).
// - Sala privada por código/link de convite (expira em 30 min, limite 2).
// - Conta do jogador com nick único, amigos, presença, convites, conquistas
//   e vincular Google/GitHub (OIDC/OAuth) quando configurado por env.
//   Nenhuma senha é pedida ou guardada.
import { createServer } from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { Store, StoreError } from './store.mjs';
import { createRoomState, addPlayer, applyInput, tickAI, publicState, TICK_HZ, BIOMES } from './sim.mjs';
import { acceptKey, WSConnection } from './ws.mjs';

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const roomCode = () => 'VEL-' + [...randomBytes(8)].map(b => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('').replace(/(.{4})(.{4})/, '$1-$2');
const MODES = { coop: { max: 2 }, x1: { max: 2 }, invasion: { max: 2 }, world: { max: 20 } };
const ROOM_TTL_MS = 30 * 60 * 1000;
export const WORLDS = [
  { id: 'campanha-publica', name: 'Campanha Pública — Vale das Cinzas', mode: 'world', capacity: 20,
    region: 'Global (beta)', description: 'Mundo aberto da campanha: entre direto, veja outros jogadores e viaje entre biomas.' },
  { id: 'coop-publico', name: 'Co-op Público — Enseada do Sal', mode: 'coop', capacity: 2,
    region: 'Global (beta)', description: 'Pareamento automático para jogar a campanha a dois.' },
  { id: 'arena-x1', name: 'Arena X1 — Círculo do Sal', mode: 'x1', capacity: 2,
    region: 'Global (beta)', description: 'Duelo 1×1 com pareamento automático.' },
];

const PROVIDERS = {
  google: { label: 'Google', clientId: () => process.env.GOOGLE_CLIENT_ID, secret: () => process.env.GOOGLE_CLIENT_SECRET,
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth', tokenUrl: 'https://oauth2.googleapis.com/token',
    userUrl: 'https://openidconnect.googleapis.com/v1/userinfo', scope: 'openid profile' },
  github: { label: 'GitHub', clientId: () => process.env.GITHUB_CLIENT_ID, secret: () => process.env.GITHUB_CLIENT_SECRET,
    authUrl: 'https://github.com/login/oauth/authorize', tokenUrl: 'https://github.com/login/oauth/access_token',
    userUrl: 'https://api.github.com/user', scope: 'read:user' },
};
export const providerConfigured = id => Boolean(PROVIDERS[id]?.clientId() && PROVIDERS[id]?.secret());

export function createGameServer({ store = new Store() } = {}) {
  const rooms = new Map();
  const presence = new Map(); // accountId -> lastSeen ms
  const queue = []; // fila da campanha pública: [{accountId, at, reservedUntil}]
  const rate = new Map();
  const touch = id => { if (id) presence.set(id, Date.now()); };
  const isOnline = id => Date.now() - (presence.get(id) || 0) < 45000;

  function rateLimited(req, bucket, limit, windowMs = 60000) {
    const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress || '?';
    const key = bucket + ':' + ip;
    const now = Date.now();
    const hits = (rate.get(key) || []).filter(t => now - t < windowMs);
    hits.push(now); rate.set(key, hits);
    return hits.length > limit;
  }

  // Mundo público persistente (enquanto o servidor estiver acordado).
  const worldRoom = { code: roomCode(), mode: 'world', worldId: 'campanha-publica', hostId: null,
    clients: new Map(), state: createRoomState('world', []), timer: null,
    defenderSnapshot: null, createdAt: Date.now(), persistent: true, capacity: 20 };
  rooms.set(worldRoom.code, worldRoom);

  function broadcast(room, msg) { for (const c of room.clients.values()) c.send(msg); }
  function startTick(room) {
    if (room.timer) return;
    room.timer = setInterval(() => {
      if (!room.state || room.state.finished) { clearInterval(room.timer); room.timer = null; return; }
      room.state.tick++;
      const events = tickAI(room.state);
      broadcast(room, { type: 'state', state: publicState(room.state), events });
    }, 1000 / TICK_HZ);
    room.timer.unref?.();
  }
  startTick(worldRoom);
  function maybeStart(room) {
    const need = room.mode === 'invasion' ? 1 : 2;
    if (room.mode !== 'world' && room.clients.size >= need && !room.state) {
      const players = [...room.clients.values()].map(c => ({ id: c.accountId, name: c.name, avatar: c.avatar, team: room.mode === 'invasion' ? 1 : undefined }));
      if (room.mode === 'invasion') {
        const snap = room.defenderSnapshot;
        players.push({ id: 'ai-defender', name: snap ? 'Eco defensor (IA)' : 'Guarda da base (IA)', team: 0, isAI: true });
      }
      room.state = createRoomState(room.mode, players);
      for (const c of room.clients.values()) store.bumpStat(c.accountId, 'matches');
      broadcast(room, { type: 'started', mode: room.mode, state: publicState(room.state) });
      startTick(room);
    }
  }
  function worldList() {
    return WORLDS.map(w => {
      let online = 0, waiting = 0;
      if (w.mode === 'world') online = worldRoom.clients.size;
      else for (const r of rooms.values()) if (r.worldId === w.id) { online += r.clients.size; if (!r.state) waiting += r.clients.size; }
      return { ...w, online, waiting, queue: w.mode === 'world' ? queue.length : 0,
        status: w.mode === 'world' && online >= w.capacity ? 'cheio (fila aberta)' : 'aberto' };
    });
  }
  function promoteQueue() {
    while (queue.length && worldRoom.clients.size + queue.filter(q => q.reservedUntil > Date.now()).length < worldRoom.capacity) {
      const next = queue.find(q => !(q.reservedUntil > Date.now()));
      if (!next) break;
      next.reservedUntil = Date.now() + 30000;
    }
    for (let i = queue.length - 1; i >= 0; i--)
      if (queue[i].reservedUntil && queue[i].reservedUntil < Date.now() - 30000) queue.splice(i, 1);
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end(JSON.stringify(obj)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type,authorization', 'access-control-allow-methods': 'GET,POST' }); return res.end(); }
    if (url.pathname === '/health') return json(200, { ok: true, version: 2, rooms: rooms.size, tickHz: TICK_HZ,
      worlds: worldList().map(w => ({ id: w.id, online: w.online, capacity: w.capacity })),
      features: { accounts: true, nickUnico: true, amigos: true, convites: true, campanhaPublica20: true,
        provedores: Object.fromEntries(Object.keys(PROVIDERS).map(id => [id, providerConfigured(id)])) } });
    if (url.pathname === '/worlds' && req.method === 'GET') return json(200, { worlds: worldList(), biomes: BIOMES });
    if (url.pathname === '/auth/providers' && req.method === 'GET')
      return json(200, { providers: Object.entries(PROVIDERS).map(([id, p]) => ({ id, label: p.label, configured: providerConfigured(id) })) });

    // Callback OIDC/OAuth: troca code por identidade no provedor e vincula.
    const cb = url.pathname.match(/^\/auth\/(google|github)\/callback$/);
    if (cb && req.method === 'GET') {
      const game = process.env.GAME_URL || 'https://poxaricky.github.io/velmorra/';
      const fail = why => { res.writeHead(302, { location: `${game}?mp=1&linkError=${encodeURIComponent(why)}` }); res.end(); };
      try {
        const provider = PROVIDERS[cb[1]];
        if (!providerConfigured(cb[1])) return fail('provedor-nao-configurado');
        const stateHash = createHash('sha256').update(url.searchParams.get('state') || '').digest('hex');
        const pending = store.data.oauthStates[stateHash];
        delete store.data.oauthStates[stateHash];
        if (!pending || pending.provider !== cb[1] || pending.expiresAt < Date.now()) return fail('estado-expirado');
        const redirectUri = `${process.env.PUBLIC_SERVER_URL || 'https://velmorra-multiplayer.onrender.com'}/auth/${cb[1]}/callback`;
        const tokenRes = await fetch(provider.tokenUrl, { method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body: new URLSearchParams({ code: url.searchParams.get('code') || '', client_id: provider.clientId(),
            client_secret: provider.secret(), redirect_uri: redirectUri, grant_type: 'authorization_code' }) });
        const tokenData = await tokenRes.json().catch(() => ({}));
        if (!tokenRes.ok || !tokenData.access_token) return fail('troca-de-codigo-falhou');
        const userRes = await fetch(provider.userUrl, { headers: { authorization: `Bearer ${tokenData.access_token}`, 'user-agent': 'velmorra' } });
        const user = await userRes.json().catch(() => ({}));
        const externalId = String(user.sub || user.id || '');
        if (!externalId) return fail('identidade-nao-recebida');
        const clash = Object.values(store.data.accounts).find(a => a.linkedProviders?.[cb[1]] === externalId && a.id !== pending.accountId);
        if (clash) return fail('conta-ja-vinculada-a-outro-jogador');
        const account = store.data.accounts[pending.accountId];
        if (!account) return fail('conta-nao-encontrada');
        account.linkedProviders = { ...(account.linkedProviders || {}), [cb[1]]: externalId };
        store.save();
        res.writeHead(302, { location: `${game}?mp=1&linked=${cb[1]}` }); return res.end();
      } catch { return fail('erro-inesperado'); }
    }

    let body = {};
    if (req.method === 'POST') {
      const chunks = []; let size = 0;
      for await (const ch of req) { size += ch.length; if (size > 65536) return json(413, { error: 'too_large', message: 'Pedido grande demais.' }); chunks.push(ch); }
      try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { return json(400, { error: 'bad_json', message: 'Pedido inválido.' }); }
    }
    const auth = () => {
      const account = store.auth(body.accountId, (req.headers.authorization || '').replace('Bearer ', '') || body.token);
      if (account) touch(account.id);
      return account;
    };
    const needAuth = () => { const a = auth(); if (!a) json(401, { error: 'unauthorized', message: 'Sua sessão expirou. Entre de novo na conta.' }); return a; };
    try {
      if (url.pathname === '/guest' && req.method === 'POST') {
        if (rateLimited(req, 'guest', 30)) return json(429, { error: 'rate_limit', message: 'Muitas tentativas. Espere um minuto.' });
        return json(201, store.createGuest(body.displayName));
      }
      if (url.pathname === '/nick/check' && req.method === 'POST') {
        if (rateLimited(req, 'nick', 60)) return json(429, { error: 'rate_limit', message: 'Muitas consultas. Espere um minuto.' });
        return json(200, store.checkNick(body.nick));
      }
      if (url.pathname === '/account/create' && req.method === 'POST') {
        if (rateLimited(req, 'account', 40)) return json(429, { error: 'rate_limit', message: 'Muitas contas criadas daqui. Espere um minuto.' });
        const created = store.createAccount({ nick: body.nick, avatar: body.avatar });
        touch(created.accountId);
        return json(201, created);
      }
      if (url.pathname === '/account/recover' && req.method === 'POST') {
        if (rateLimited(req, 'recover', 10)) return json(429, { error: 'rate_limit', message: 'Muitas tentativas. Espere um minuto.' });
        const recovered = store.recoverAccount({ nick: body.nick, recoveryCode: body.recoveryCode });
        touch(recovered.accountId);
        return json(200, recovered);
      }
      if (url.pathname === '/profile' && req.method === 'POST') {
        const account = needAuth(); if (!account) return;
        return json(200, { profile: store.publicProfile(account, { self: true, online: true }),
          friends: (account.friends ?? []).map(id => store.publicProfile(store.data.accounts[id], { online: isOnline(id) })).filter(Boolean),
          invites: store.listInvites(account.id) });
      }
      if (url.pathname === '/profile/update' && req.method === 'POST') {
        const account = needAuth(); if (!account) return;
        return json(200, { profile: store.updateProfile(account.id, body) });
      }
      if (url.pathname === '/friends/add' && req.method === 'POST') {
        const account = needAuth(); if (!account) return;
        if (rateLimited(req, 'friends', 30)) return json(429, { error: 'rate_limit', message: 'Muitas tentativas. Espere um minuto.' });
        const friend = store.addFriend(account.id, body.codeOrNick);
        return json(200, { friend: store.publicProfile(friend, { online: isOnline(friend.id) }) });
      }
      if (url.pathname === '/friends/remove' && req.method === 'POST') {
        const account = needAuth(); if (!account) return;
        store.removeFriend(account.id, body.friendId);
        return json(200, { ok: true });
      }
      if (url.pathname === '/friends/list' && req.method === 'POST') {
        const account = needAuth(); if (!account) return;
        return json(200, { friends: (account.friends ?? []).map(id => store.publicProfile(store.data.accounts[id], { online: isOnline(id) })).filter(Boolean),
          invites: store.listInvites(account.id) });
      }
      if (url.pathname === '/invites/create' && req.method === 'POST') {
        const account = needAuth(); if (!account) return;
        return json(201, { invite: store.createInvite(account.id, body) });
      }
      if (url.pathname === '/invites/respond' && req.method === 'POST') {
        const account = needAuth(); if (!account) return;
        return json(200, { invite: store.respondInvite(account.id, body.inviteId, Boolean(body.accept)) });
      }
      if (url.pathname === '/auth/link/start' && req.method === 'POST') {
        const account = needAuth(); if (!account) return;
        const provider = PROVIDERS[body.provider];
        if (!provider) return json(400, { error: 'provedor_invalido', message: 'Provedor desconhecido.' });
        if (!providerConfigured(body.provider))
          return json(503, { error: 'provedor_nao_configurado', configured: false,
            message: `${provider.label} ainda não foi configurado pelo dono do jogo. Sua conta e seu nick já estão salvos; vincular entra assim que ele autorizar o provedor.` });
        const state = randomBytes(24).toString('base64url');
        store.data.oauthStates[createHash('sha256').update(state).digest('hex')] =
          { accountId: account.id, provider: body.provider, expiresAt: Date.now() + 10 * 60 * 1000 };
        store.save();
        const redirectUri = `${process.env.PUBLIC_SERVER_URL || 'https://velmorra-multiplayer.onrender.com'}/auth/${body.provider}/callback`;
        const params = new URLSearchParams({ client_id: provider.clientId(), redirect_uri: redirectUri,
          response_type: 'code', scope: provider.scope, state });
        return json(200, { url: `${provider.authUrl}?${params}` });
      }
      if (url.pathname === '/worlds' && req.method === 'POST') { auth(); return json(200, { worlds: worldList(), biomes: BIOMES }); }
      if (url.pathname === '/worlds/join' && req.method === 'POST') {
        const account = needAuth(); if (!account) return;
        const world = WORLDS.find(w => w.id === body.worldId);
        if (!world) return json(404, { error: 'mundo_nao_encontrado', message: 'Esse servidor público não existe mais. Atualize a lista.' });
        store.bumpStat(account.id, 'worldJoins');
        if (world.mode === 'world') {
          promoteQueue();
          const reserved = queue.find(q => q.accountId === account.id && q.reservedUntil > Date.now());
          if (worldRoom.clients.has(account.id) || reserved || worldRoom.clients.size < worldRoom.capacity) {
            const qi = queue.findIndex(q => q.accountId === account.id);
            if (qi >= 0) queue.splice(qi, 1);
            return json(200, { code: worldRoom.code, world, mode: 'world', capacity: worldRoom.capacity });
          }
          if (!queue.some(q => q.accountId === account.id)) queue.push({ accountId: account.id, at: Date.now(), reservedUntil: 0 });
          return json(202, { queued: true, position: queue.findIndex(q => q.accountId === account.id) + 1, world,
            message: 'Campanha pública cheia (20 jogadores). Você entrou na fila.' });
        }
        // Pareamento: entra na instância esperando ou abre uma nova.
        let room = [...rooms.values()].find(r => r.worldId === world.id && !r.state && r.clients.size === 1
          && !r.clients.has(account.id) && Date.now() - r.createdAt < ROOM_TTL_MS);
        if (!room) {
          const code = roomCode();
          room = { code, mode: world.mode, worldId: world.id, hostId: account.id, clients: new Map(), state: null,
            timer: null, defenderSnapshot: null, createdAt: Date.now(), capacity: world.capacity };
          rooms.set(code, room);
        }
        return json(200, { code: room.code, world, mode: world.mode, capacity: world.capacity });
      }
      if (url.pathname === '/rooms/check' && req.method === 'POST') {
        const account = needAuth(); if (!account) return;
        const code = String(body.code || '').trim().toUpperCase();
        const room = rooms.get(code);
        if (!room) return json(404, { error: 'sala_nao_encontrada', message: 'Não achei essa sala. Confira o código ou peça um convite novo (salas privadas expiram em 30 min).' });
        const capacity = room.capacity || MODES[room.mode].max;
        const expired = !room.persistent && Date.now() - room.createdAt > ROOM_TTL_MS;
        if (expired) return json(410, { error: 'sala_expirada', message: 'Essa sala expirou. Peça um link novo ao seu amigo.' });
        if (room.clients.size >= capacity && !room.clients.has(account.id))
          return json(409, { error: 'sala_cheia', message: `Essa sala já está cheia (${capacity} jogadores).` });
        const host = room.hostId ? store.data.accounts[room.hostId] : null;
        return json(200, { ok: true, code, mode: room.mode, worldId: room.worldId || null,
          players: room.clients.size, capacity, hostNick: host?.nick || host?.displayName || null,
          expiresInSec: room.persistent ? null : Math.max(0, Math.round((ROOM_TTL_MS - (Date.now() - room.createdAt)) / 1000)) });
      }
      if (url.pathname === '/rooms' && req.method === 'POST') {
        const account = needAuth(); if (!account) return;
        if (!MODES[body.mode] || body.mode === 'world') return json(400, { error: 'bad_mode', message: 'Modo inválido.' });
        let defenderSnapshot = null;
        if (body.mode === 'invasion') {
          const defender = store.data.accounts[body.defenderId] || store.findByFriendCode(body.defenderId);
          if (!defender?.consents.invasion) return json(403, { error: 'defender_not_opted_in', message: 'O defensor ainda não autorizou invasões.' });
          defenderSnapshot = store.getSnapshot(defender.id);
          body.defenderId = defender.id;
        }
        const code = roomCode();
        rooms.set(code, { code, mode: body.mode, hostId: account.id, clients: new Map(), state: null, timer: null,
          defenderSnapshot, createdAt: Date.now(), capacity: MODES[body.mode].max });
        store.bumpStat(account.id, 'roomsCreated');
        return json(201, { code, mode: body.mode, capacity: MODES[body.mode].max,
          expiresAt: Date.now() + ROOM_TTL_MS, invitePath: `?mp=1&join=${code}` });
      }
      if (url.pathname === '/base' && req.method === 'POST') {
        const account = needAuth(); if (!account) return;
        return json(200, { base: store.saveBase(account.id, body.base) });
      }
      if (url.pathname === '/consent' && req.method === 'POST') {
        const account = needAuth(); if (!account) return;
        return json(200, { consents: store.setConsent(account.id, body.key, body.value) });
      }
      if (url.pathname === '/snapshot' && req.method === 'POST') {
        const account = needAuth(); if (!account) return;
        const snap = store.saveSnapshot(account.id, body.snapshot);
        return snap ? json(200, { snapshot: snap }) : json(403, { error: 'echo_consent_required', message: 'Autorize o eco defensor primeiro.' });
      }
      if (url.pathname === '/guilds' && req.method === 'POST') {
        const account = needAuth(); if (!account) return;
        return json(201, { guild: store.createGuild(account.id, body.name) });
      }
      if (url.pathname === '/guilds/action' && req.method === 'POST') {
        const account = needAuth(); if (!account) return;
        return json(200, store.guildAction(body.guildId, account.id, body.action, body.targetId));
      }
      return json(404, { error: 'not_found', message: 'Caminho não encontrado.' });
    } catch (e) {
      if (e instanceof StoreError) return json(e.status, { error: e.code, message: e.message });
      return json(500, { error: 'internal', message: 'Algo falhou no servidor. Tente de novo em instantes.' });
    }
  });

  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url, 'http://localhost');
    const code = url.searchParams.get('code');
    const room = rooms.get(code);
    const account = store.auth(url.searchParams.get('accountId'), url.searchParams.get('token'));
    const capacity = room ? (room.capacity || MODES[room.mode].max) : 0;
    const stateHumans = room?.state ? Object.values(room.state.players).filter(p => !p.isAI) : [];
    const expired = room && !room.persistent && Date.now() - room.createdAt > ROOM_TTL_MS;
    if (url.pathname !== '/ws' || !room || !account || expired
        || (room.clients.size >= capacity && !room.clients.has(account.id))
        || (room.mode !== 'world' && room.state && !room.state.players[account.id] && stateHumans.length >= capacity)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return;
    }
    // Reconexão do mesmo jogador substitui a conexão antiga (aba duplicada,
    // rede que caiu) em vez de recusar com erro genérico de WebSocket.
    const previous = room.clients.get(account.id);
    if (previous) { previous.replaced = true; try { previous.conn?.close(); } catch {} room.clients.delete(account.id); }
    socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(req.headers['sec-websocket-key'])}`, '', ''].join('\r\n'));
    touch(account.id);
    const client = { accountId: account.id, name: account.nick || account.displayName,
      avatar: account.avatar || 'espadachim', send: null, conn: null, replaced: false };
    const conn = new WSConnection(socket, msg => {
      touch(account.id);
      if (msg?.type === 'input' && room.state) {
        const events = applyInput(room.state, account.id, msg.input);
        if (events.length) broadcast(room, { type: 'events', events });
        if (room.state.finished && !room.recorded) {
          room.recorded = true;
          store.recordResult({ mode: room.mode, code, winnerId: room.state.winnerId });
          if (store.data.accounts[room.state.winnerId]) store.bumpStat(room.state.winnerId, 'wins');
        }
      } else if (msg?.type === 'ping') conn.send({ type: 'pong', at: Date.now() });
    }, () => {
      if (client.replaced) return;
      if (room.clients.get(account.id) === client) room.clients.delete(account.id);
      if (room.mode === 'world' && room.state) delete room.state.players[account.id];
      broadcast(room, { type: 'left', accountId: account.id });
      if (room.mode === 'world') promoteQueue();
      if (!room.persistent && room.clients.size === 0) { clearInterval(room.timer); rooms.delete(code); }
    });
    client.conn = conn;
    client.send = obj => conn.send(obj);
    room.clients.set(account.id, client);
    conn.send({ type: 'joined', code, mode: room.mode, worldId: room.worldId || null,
      accountId: account.id, players: [...room.clients.keys()], capacity });
    if (room.state) {
      addPlayer(room.state, { id: account.id, name: client.name, avatar: client.avatar,
        team: room.mode === 'invasion' ? 1 : undefined });
      conn.send({ type: 'started', mode: room.mode, state: publicState(room.state) });
      broadcast(room, { type: 'state', state: publicState(room.state), events: [] });
    }
    broadcast(room, { type: 'players', players: [...room.clients.keys()] });
    maybeStart(room);
  });

  return { server, rooms, store, worldRoom, queue };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT || 8787);
  createGameServer().server.listen(port, () => console.log(`Velmorra multiplayer em http://localhost:${port} (health: /health)`));
}
