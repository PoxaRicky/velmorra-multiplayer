// Servidor realtime autoritativo do Velmorra.
// Modos: coop (2 na campanha), x1 (1x1), invasion (até 2 invasores contra
// base + IA defensora de snapshot consentido). Salas por código de convite.
import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { Store } from './store.mjs';
import { createRoomState, addPlayer, applyInput, tickAI, publicState, TICK_HZ } from './sim.mjs';
import { acceptKey, WSConnection } from './ws.mjs';

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const roomCode = () => 'VEL-' + [...randomBytes(8)].map(b => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('').replace(/(.{4})(.{4})/, '$1-$2');
const MODES = { coop: { max: 2 }, x1: { max: 2 }, invasion: { max: 2 } }; // invasão: 2 invasores; defesa é IA/base
const ROOM_TTL_MS = 30 * 60 * 1000;

export function createGameServer({ store = new Store() } = {}) {
  const rooms = new Map();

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
  function maybeStart(room) {
    const need = room.mode === 'invasion' ? 1 : 2;
    if (room.clients.size >= need && !room.state) {
      const players = [...room.clients.values()].map(c => ({ id: c.accountId, name: c.name, team: room.mode === 'invasion' ? 1 : undefined }));
      if (room.mode === 'invasion') {
        const snap = room.defenderSnapshot;
        players.push({ id: 'ai-defender', name: snap ? `Eco defensor (IA)` : 'Guarda da base (IA)', team: 0, isAI: true });
      }
      room.state = createRoomState(room.mode, players);
      broadcast(room, { type: 'started', mode: room.mode, state: publicState(room.state) });
      startTick(room);
    }
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end(JSON.stringify(obj)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type,authorization', 'access-control-allow-methods': 'GET,POST' }); return res.end(); }
    if (url.pathname === '/health') return json(200, { ok: true, rooms: rooms.size, tickHz: TICK_HZ });
    let body = {};
    if (req.method === 'POST') {
      const chunks = []; let size = 0;
      for await (const ch of req) { size += ch.length; if (size > 65536) return json(413, { error: 'too_large' }); chunks.push(ch); }
      try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { return json(400, { error: 'bad_json' }); }
    }
    const auth = () => store.auth(body.accountId, (req.headers.authorization || '').replace('Bearer ', '') || body.token);
    try {
      if (url.pathname === '/guest' && req.method === 'POST') return json(201, store.createGuest(body.displayName));
      if (url.pathname === '/rooms' && req.method === 'POST') {
        const account = auth(); if (!account) return json(401, { error: 'unauthorized' });
        if (!MODES[body.mode]) return json(400, { error: 'bad_mode' });
        let defenderSnapshot = null;
        if (body.mode === 'invasion') {
          const defender = store.data.accounts[body.defenderId];
          if (!defender?.consents.invasion) return json(403, { error: 'defender_not_opted_in' });
          defenderSnapshot = store.getSnapshot(body.defenderId);
        }
        const code = roomCode();
        rooms.set(code, { code, mode: body.mode, hostId: account.id, clients: new Map(), state: null, timer: null, defenderSnapshot, createdAt: Date.now() });
        return json(201, { code, mode: body.mode, ws: `/ws?code=${code}` });
      }
      if (url.pathname === '/base' && req.method === 'POST') {
        const account = auth(); if (!account) return json(401, { error: 'unauthorized' });
        return json(200, { base: store.saveBase(account.id, body.base) });
      }
      if (url.pathname === '/consent' && req.method === 'POST') {
        const account = auth(); if (!account) return json(401, { error: 'unauthorized' });
        return json(200, { consents: store.setConsent(account.id, body.key, body.value) });
      }
      if (url.pathname === '/snapshot' && req.method === 'POST') {
        const account = auth(); if (!account) return json(401, { error: 'unauthorized' });
        const snap = store.saveSnapshot(account.id, body.snapshot);
        return snap ? json(200, { snapshot: snap }) : json(403, { error: 'echo_consent_required' });
      }
      if (url.pathname === '/guilds' && req.method === 'POST') {
        const account = auth(); if (!account) return json(401, { error: 'unauthorized' });
        return json(201, { guild: store.createGuild(account.id, body.name) });
      }
      if (url.pathname === '/guilds/action' && req.method === 'POST') {
        const account = auth(); if (!account) return json(401, { error: 'unauthorized' });
        return json(200, store.guildAction(body.guildId, account.id, body.action, body.targetId));
      }
      return json(404, { error: 'not_found' });
    } catch (e) { return json(500, { error: 'internal' }); }
  });

  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url, 'http://localhost');
    const code = url.searchParams.get('code');
    const room = rooms.get(code);
    const account = store.auth(url.searchParams.get('accountId'), url.searchParams.get('token'));
    const stateHumans = room?.state ? Object.values(room.state.players).filter(p => !p.isAI) : [];
    if (url.pathname !== '/ws' || !room || !account || Date.now() - room.createdAt > ROOM_TTL_MS
        || room.clients.size >= MODES[room.mode].max || room.clients.has(account.id)
        || (room.state && !room.state.players[account.id] && stateHumans.length >= MODES[room.mode].max)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return;
    }
    socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(req.headers['sec-websocket-key'])}`, '', ''].join('\r\n'));
    const client = { accountId: account.id, name: account.displayName, send: null };
    const conn = new WSConnection(socket, msg => {
      if (msg?.type === 'input' && room.state) {
        const events = applyInput(room.state, account.id, msg.input);
        if (events.length) broadcast(room, { type: 'events', events });
        if (room.state.finished) store.recordResult({ mode: room.mode, code, winnerId: room.state.winnerId });
      } else if (msg?.type === 'ping') conn.send({ type: 'pong', at: Date.now() });
    }, () => {
      room.clients.delete(account.id);
      broadcast(room, { type: 'left', accountId: account.id });
      if (room.clients.size === 0) { clearInterval(room.timer); rooms.delete(code); }
    });
    client.send = obj => conn.send(obj);
    room.clients.set(account.id, client);
    conn.send({ type: 'joined', code, mode: room.mode, accountId: account.id, players: [...room.clients.keys()] });
    if (room.state) {
      // Invasão começa com 1 invasor; o segundo entra na simulação ao chegar.
      // Reconexão reaproveita o personagem já existente no estado.
      addPlayer(room.state, { id: account.id, name: account.displayName, team: room.mode === 'invasion' ? 1 : undefined });
      conn.send({ type: 'started', mode: room.mode, state: publicState(room.state) });
      broadcast(room, { type: 'state', state: publicState(room.state), events: [] });
    }
    broadcast(room, { type: 'players', players: [...room.clients.keys()] });
    maybeStart(room);
  });

  return { server, rooms, store };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT || 8787);
  createGameServer().server.listen(port, () => console.log(`Velmorra multiplayer em http://localhost:${port} (health: /health)`));
}
