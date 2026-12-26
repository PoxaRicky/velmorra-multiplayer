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
  } finally { server.close(); }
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
  } finally { server.close(); }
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
  } finally { server.close(); }
});
