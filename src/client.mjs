// Cliente browser do multiplayer. Uso:
// const mp = new VelmorraMP('https://servidor.exemplo');
// await mp.guest('Henrique'); const { code } = await mp.createRoom('coop');
// amigo: await mp2.guest('Amigo'); mp2.join(code); mp.join(code);
// mp.sendInput({ move: { x: 1, z: 0 }, action: 'attack' });
export class VelmorraMP {
  constructor(baseUrl) { this.base = baseUrl.replace(/\/$/, ''); this.seq = 0; this.listeners = {}; this.lastState = null; }
  on(type, fn) { (this.listeners[type] ??= []).push(fn); }
  emit(type, data) { for (const fn of this.listeners[type] ?? []) fn(data); }
  async post(path, body = {}) {
    const r = await fetch(this.base + path, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token ?? ''}` }, body: JSON.stringify({ accountId: this.accountId, ...body }) });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || r.status);
    return data;
  }
  async guest(displayName) { const d = await this.post('/guest', { displayName }); this.accountId = d.accountId; this.token = d.token; return d; }
  createRoom(mode, extra = {}) { return this.post('/rooms', { mode, ...extra }); }
  join(code) {
    const wsBase = this.base.replace(/^http/, 'ws');
    this.ws = new WebSocket(`${wsBase}/ws?code=${encodeURIComponent(code)}&accountId=${this.accountId}&token=${this.token}`);
    this.ws.onmessage = ev => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'state') this.lastState = msg.state;
      this.emit(msg.type, msg); this.emit('*', msg);
    };
    return new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
  }
  sendInput(input) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'input', input: { ...input, seq: ++this.seq } }));
  }
  close() { this.ws?.close(); }
}
