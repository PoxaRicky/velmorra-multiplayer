import assert from 'node:assert/strict';

const base = process.env.MP_SERVER || 'https://velmorra-multiplayer.onrender.com';
const wait = ms => new Promise(r => setTimeout(r, ms));
async function post(path, body = {}, token = '') {
  const r = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  return { status: r.status, data };
}
async function guest(name) {
  const r = await post('/guest', { displayName: name });
  assert.equal(r.status, 201, `guest ${name}: ${JSON.stringify(r.data)}`);
  return r.data;
}
function connect(code, account) {
  const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws?code=${encodeURIComponent(code)}&accountId=${account.accountId}&token=${account.token}`);
  const messages = [];
  ws.onmessage = ev => messages.push(JSON.parse(ev.data));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout websocket')), 20000);
    ws.onopen = () => { clearTimeout(timer); resolve({ ws, messages }); };
    ws.onerror = e => { clearTimeout(timer); reject(e); };
  });
}
async function waitFor(fn, label, ms = 15000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const value = fn();
    if (value) return value;
    await wait(50);
  }
  throw new Error(`timeout: ${label}`);
}
async function room(mode, host, extra = {}) {
  const r = await post('/rooms', { mode, accountId: host.accountId, ...extra }, host.token);
  assert.equal(r.status, 201, `${mode} room: ${JSON.stringify(r.data)}`);
  assert.match(r.data.code, /^VEL-/);
  return r.data.code;
}
function input(client, seq, move = { x: 1, z: 0 }, action = null) {
  client.ws.send(JSON.stringify({ type: 'input', input: { seq, move, action } }));
}

const health = await fetch(base + '/health').then(r => r.json());
assert.equal(health.ok, true);
console.log('health', health);

const a = await guest('Teste Henrique');
const b = await guest('Teste Amigo');
const defender = await guest('Teste Defensor');

// Co-op + movimento autoritativo + reconexão do segundo cliente.
{
  const code = await room('coop', a);
  const ca = await connect(code, a);
  let cb = await connect(code, b);
  const started = await waitFor(() => ca.messages.find(m => m.type === 'started'), 'coop started');
  const before = started.state.players.find(p => p.id === a.accountId).x;
  for (let i = 1; i <= 10; i++) input(ca, i);
  await waitFor(() => ca.messages.some(m => m.type === 'state' && m.state.players.find(p => p.id === a.accountId).x > before), 'coop movement');
  cb.ws.close();
  await waitFor(() => ca.messages.some(m => m.type === 'left' && m.accountId === b.accountId), 'coop left');
  await wait(250);
  cb = await connect(code, b);
  await waitFor(() => cb.messages.some(m => m.type === 'joined'), 'coop reconnect joined');
  await waitFor(() => cb.messages.some(m => m.type === 'state' && m.state.players.length === 2), 'coop reconnect state');
  console.log('coop+reconnect ok', code);
  ca.ws.close(); cb.ws.close(); await wait(250);
}

// X1 com dois clientes.
{
  const code = await room('x1', a);
  const ca = await connect(code, a);
  const cb = await connect(code, b);
  const started = await waitFor(() => cb.messages.find(m => m.type === 'started'), 'x1 started');
  assert.equal(started.state.mode, 'x1');
  assert.equal(started.state.players.length, 2);
  for (let i = 1; i <= 5; i++) { input(ca, 100 + i); input(cb, 100 + i, { x: -1, z: 0 }); }
  await waitFor(() => ca.messages.some(m => m.type === 'state' && m.state.tick > started.state.tick), 'x1 state');
  console.log('x1 ok', code);
  ca.ws.close(); cb.ws.close(); await wait(250);
}

// Invasão em dupla contra IA defensora consentida.
{
  let r = await post('/consent', { accountId: defender.accountId, key: 'invasion', value: true }, defender.token);
  assert.equal(r.status, 200);
  r = await post('/consent', { accountId: defender.accountId, key: 'echo', value: true }, defender.token);
  assert.equal(r.status, 200);
  r = await post('/snapshot', { accountId: defender.accountId, snapshot: { level: 12, skills: [{ id: 'golpe', level: 3 }] } }, defender.token);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const code = await room('invasion', a, { defenderId: defender.accountId });
  const ca = await connect(code, a);
  const cb = await connect(code, b);
  const started = await waitFor(() => ca.messages.find(m => m.type === 'started'), 'invasion started');
  assert.equal(started.state.mode, 'invasion');
  assert.ok(started.state.players.some(p => p.isAI && /IA/.test(p.name)), 'IA defensora rotulada');
  assert.equal(started.state.players.filter(p => !p.isAI).length, 2);
  for (let i = 1; i <= 5; i++) input(ca, 200 + i, { x: 0, z: 1 });
  await waitFor(() => cb.messages.some(m => m.type === 'state' && m.state.tick > started.state.tick), 'invasion state');
  console.log('invasion ok', code);
  ca.ws.close(); cb.ws.close(); await wait(250);
}

console.log('REMOTE_MP_TESTS_OK');
