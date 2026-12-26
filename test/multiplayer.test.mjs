import test from 'node:test';
import assert from 'node:assert/strict';
import { createGameServer } from '../src/server.mjs';
import { Store } from '../src/store.mjs';
import { createRoomState, applyInput } from '../src/sim.mjs';

async function boot() {
  const { server, store } = createGameServer({ store: new Store(':memory:') });
  await new Promise(r => server.listen(0, r));
  return { server, store, base: `http://127.0.0.1:${server.address().port}` };
}
async function post(base, path, body, token) {
  const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token ?? ''}` }, body: JSON.stringify(body) });
  return { status: r.status, data: await r.json() };
}
function connect(base, code, account) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?code=${code}&accountId=${account.accountId}&token=${account.token}`);
  const messages = [];
  ws.onmessage = ev => messages.push(JSON.parse(ev.data));
  return new Promise((resolve, reject) => { ws.onopen = () => resolve({ ws, messages }); ws.onerror = reject; });
}
const waitFor = async (fn, ms = 3000) => { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await new Promise(r => setTimeout(r, 25)); } return false; };

test('dois clientes entram por código, co-op começa e servidor move', async () => {
  const { server, base } = await boot();
  try {
    const a = (await post(base, '/guest', { displayName: 'Henrique' })).data;
    const b = (await post(base, '/guest', { displayName: 'Amigo' })).data;
    const room = (await post(base, '/rooms', { mode: 'coop', accountId: a.accountId }, a.token)).data;
    assert.match(room.code, /^VEL-/);
    const ca = await connect(base, room.code, a);
    const cb = await connect(base, room.code, b);
    assert.equal(await waitFor(() => ca.messages.some(m => m.type === 'started')), true);
    const before = ca.messages.find(m => m.type === 'started').state.players.find(p => p.id === a.accountId).x;
    for (let i = 1; i <= 10; i++) ca.ws.send(JSON.stringify({ type: 'input', input: { seq: i, move: { x: 1, z: 0 } } }));
    assert.equal(await waitFor(() => ca.messages.some(m => m.type === 'state' && m.state.players.find(p => p.id === a.accountId).x > before)), true);
    ca.ws.close(); cb.ws.close();
  } finally { server.closeAllConnections?.(); server.close(); }
});

test('anti-cheat: cliente não teleporta nem forja dano', () => {
  const state = createRoomState('x1', [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }]);
  state.players.a.x = 0; state.players.b.x = 50;
  applyInput(state, 'a', { seq: 1, move: { x: 999, z: 0 }, x: 50, damage: 9999, action: 'attack' });
  assert.ok(state.players.a.x < 1, 'movimento limitado pelo servidor');
  assert.equal(state.players.b.hp, 100, 'sem dano fora de alcance');
});

test('invasão exige opt-in do defensor e IA defensora é rotulada', async () => {
  const { server, base, store } = await boot();
  try {
    const invader = (await post(base, '/guest', { displayName: 'Invasor' })).data;
    const defender = (await post(base, '/guest', { displayName: 'Defensor' })).data;
    const denied = await post(base, '/rooms', { mode: 'invasion', accountId: invader.accountId, defenderId: defender.accountId }, invader.token);
    assert.equal(denied.status, 403);
    await post(base, '/consent', { accountId: defender.accountId, key: 'invasion', value: true }, defender.token);
    await post(base, '/consent', { accountId: defender.accountId, key: 'echo', value: true }, defender.token);
    await post(base, '/snapshot', { accountId: defender.accountId, snapshot: { level: 20, skills: [{ id: 'golpe', level: 99 }] } }, defender.token);
    const room = (await post(base, '/rooms', { mode: 'invasion', accountId: invader.accountId, defenderId: defender.accountId }, invader.token)).data;
    const c = await connect(base, room.code, invader);
    assert.equal(await waitFor(() => c.messages.some(m => m.type === 'started')), true);
    const ai = c.messages.find(m => m.type === 'started').state.players.find(p => p.isAI);
    assert.ok(ai && /IA/.test(ai.name));
    // Segundo invasor chega depois do início e entra na simulação.
    const second = (await post(base, '/guest', { displayName: 'Segundo invasor' })).data;
    const c2 = await connect(base, room.code, second);
    assert.equal(await waitFor(() => c2.messages.some(m => m.type === 'started'
      && m.state.players.filter(p => !p.isAI).length === 2)), true);
    // Revogar eco apaga snapshot.
    store.setConsent(defender.accountId, 'echo', false);
    assert.equal(store.getSnapshot(defender.accountId), null);
    c.ws.close(); c2.ws.close();
  } finally { server.closeAllConnections?.(); server.close(); }
});

test('base, exército e guilda persistem com permissões', async () => {
  const { server, base } = await boot();
  try {
    const a = (await post(base, '/guest', { displayName: 'Líder' })).data;
    const b = (await post(base, '/guest', { displayName: 'Membro' })).data;
    const saved = await post(base, '/base', { accountId: a.accountId, base: { resources: { ouro: 999999999 }, army: { lanceiro: 99999 } } }, a.token);
    assert.equal(saved.data.base.resources.ouro, 100000);
    assert.equal(saved.data.base.army.lanceiro, 500);
    const guild = (await post(base, '/guilds', { accountId: a.accountId, name: 'Guilda do Sal' }, a.token)).data.guild;
    const forbidden = await post(base, '/guilds/action', { accountId: b.accountId, guildId: guild.id, action: 'dissolve' }, b.token);
    assert.equal(forbidden.data.ok, false);
    const invited = await post(base, '/guilds/action', { accountId: a.accountId, guildId: guild.id, action: 'invite', targetId: b.accountId }, a.token);
    assert.equal(invited.data.ok, true);
  } finally { server.closeAllConnections?.(); server.close(); }
});

test('conta com nick único: duplicado (acento/caixa/espaço) e inválido recusados', async () => {
  const { server, base } = await boot();
  try {
    const a = await post(base, '/account/create', { nick: 'Hénrique', avatar: 'mago' });
    assert.equal(a.status, 201);
    assert.match(a.data.profile.friendCode, /^VELM-/);
    assert.ok(a.data.recoveryCode);
    for (const nick of ['henrique', 'HENRIQUE', ' henrique ', 'Hénrique']) {
      const dup = await post(base, '/account/create', { nick });
      assert.equal(dup.status, 409, nick);
      assert.equal(dup.data.error, 'nick_em_uso');
    }
    assert.equal((await post(base, '/account/create', { nick: 'ab' })).status, 400);
    assert.equal((await post(base, '/account/create', { nick: 'nick!!!' })).status, 400);
    const check = await post(base, '/nick/check', { nick: 'OutroNick' });
    assert.equal(check.data.available, true);
    // Recuperação rotaciona: código usado não serve de novo.
    const rec = await post(base, '/account/recover', { nick: 'HENRIQUE', recoveryCode: a.data.recoveryCode });
    assert.equal(rec.status, 200);
    assert.notEqual(rec.data.recoveryCode, a.data.recoveryCode);
    assert.equal((await post(base, '/account/recover', { nick: 'henrique', recoveryCode: a.data.recoveryCode })).status, 401);
    // Provedor não configurado: honesto, sem fingir login.
    const link = await post(base, '/auth/link/start', { accountId: rec.data.accountId, provider: 'google' }, rec.data.token);
    assert.equal(link.status, 503);
    assert.equal(link.data.configured, false);
  } finally { server.closeAllConnections?.(); server.close(); }
});

test('amigos, presença, convite e perfil com conquistas entre dois clientes', async () => {
  const { server, base } = await boot();
  try {
    const a = (await post(base, '/account/create', { nick: 'AliceVelm' })).data;
    const b = (await post(base, '/account/create', { nick: 'BetoVelm' })).data;
    const added = await post(base, '/friends/add', { accountId: a.accountId, codeOrNick: b.profile.friendCode }, a.token);
    assert.equal(added.status, 200);
    assert.equal(added.data.friend.nick, 'BetoVelm');
    const listB = await post(base, '/friends/list', { accountId: b.accountId }, b.token);
    assert.equal(listB.data.friends[0].nick, 'AliceVelm');
    assert.equal(listB.data.friends[0].online, true);
    const room = (await post(base, '/rooms', { mode: 'coop', accountId: a.accountId }, a.token)).data;
    assert.match(room.invitePath, /join=VEL-/);
    const invite = await post(base, '/invites/create', { accountId: a.accountId, to: b.accountId, mode: 'coop', code: room.code }, a.token);
    assert.equal(invite.status, 201);
    const profileB = await post(base, '/profile', { accountId: b.accountId }, b.token);
    assert.equal(profileB.data.invites.length, 1);
    assert.ok(profileB.data.profile.achievements.some(x => x.id === 'primeiro-amigo' && x.unlocked));
    const accepted = await post(base, '/invites/respond', { accountId: b.accountId, inviteId: invite.data.invite.id, accept: true }, b.token);
    assert.equal(accepted.data.invite.code, room.code);
    // Link de convite: checagem valida sala, limite e anfitrião.
    const ca = await connect(base, room.code, a);
    const check = await post(base, '/rooms/check', { accountId: b.accountId, code: room.code }, b.token);
    assert.equal(check.data.ok, true);
    assert.equal(check.data.hostNick, 'AliceVelm');
    const cb = await connect(base, room.code, b);
    assert.equal(await waitFor(() => cb.messages.some(m => m.type === 'started'
      && m.state.players.some(p => p.name === 'AliceVelm'))), true);
    const full = await post(base, '/rooms/check', { accountId: (await post(base, '/guest', { displayName: 'Terceiro' })).data.accountId, code: room.code },
      (await post(base, '/guest', { displayName: 'X' })).data.token);
    assert.ok([401, 409].includes(full.status));
    ca.ws.close(); cb.ws.close();
  } finally { server.closeAllConnections?.(); server.close(); }
});

test('campanha pública: lista, 20 jogadores, fila do 21º, presença e bioma', async () => {
  const { server, base } = await boot();
  try {
    const worlds = await fetch(base + '/worlds').then(r => r.json());
    const campaign = worlds.worlds.find(w => w.id === 'campanha-publica');
    assert.equal(campaign.capacity, 20);
    assert.ok(worlds.biomes.length >= 5);
    const clients = [];
    for (let i = 0; i < 20; i++) {
      const acc = (await post(base, '/account/create', { nick: `Jogador${i}` })).data;
      const join = await post(base, '/worlds/join', { accountId: acc.accountId, worldId: 'campanha-publica' }, acc.token);
      assert.equal(join.status, 200, `join ${i}`);
      clients.push({ acc, conn: await connect(base, join.data.code, acc) });
    }
    const first = clients[0].conn;
    assert.equal(await waitFor(() => first.messages.some(m => m.type === 'state' && m.state.players.length === 20
      && m.state.players.every(p => p.biome))), true);
    const extra = (await post(base, '/account/create', { nick: 'JogadorFila' })).data;
    const queued = await post(base, '/worlds/join', { accountId: extra.accountId, worldId: 'campanha-publica' }, extra.token);
    assert.equal(queued.status, 202);
    assert.equal(queued.data.position, 1);
    const list2 = await fetch(base + '/worlds').then(r => r.json());
    assert.equal(list2.worlds.find(w => w.id === 'campanha-publica').online, 20);
    // Movimento autoritativo no mundo.
    const before = first.messages.filter(m => m.type === 'state').at(-1).state.players.find(p => p.id === clients[0].acc.accountId).x;
    for (let i = 1; i <= 10; i++) first.ws.send(JSON.stringify({ type: 'input', input: { seq: i, move: { x: 1, z: 0 } } }));
    assert.equal(await waitFor(() => first.messages.some(m => m.type === 'state'
      && m.state.players.find(p => p.id === clients[0].acc.accountId).x > before)), true);
    for (const c of clients) c.conn.ws.close();
  } finally { server.closeAllConnections?.(); server.close(); }
});

test('pareamento público co-op junta dois clientes no mesmo servidor', async () => {
  const { server, base } = await boot();
  try {
    const a = (await post(base, '/account/create', { nick: 'PareiaUm' })).data;
    const b = (await post(base, '/account/create', { nick: 'PareiaDois' })).data;
    const ja = (await post(base, '/worlds/join', { accountId: a.accountId, worldId: 'coop-publico' }, a.token)).data;
    const ca = await connect(base, ja.code, a);
    const jb = (await post(base, '/worlds/join', { accountId: b.accountId, worldId: 'coop-publico' }, b.token)).data;
    assert.equal(jb.code, ja.code);
    const cb = await connect(base, jb.code, b);
    assert.equal(await waitFor(() => ca.messages.some(m => m.type === 'started')), true);
    ca.ws.close(); cb.ws.close();
  } finally { server.closeAllConnections?.(); server.close(); }
});
