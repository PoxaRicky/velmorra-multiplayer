// Simulação autoritativa da sala. Cliente manda intenção; servidor decide
// posição, stamina, dano, morte e vitória. Valores vindos do cliente
// (dano, vida, teleporte) são ignorados por desenho.
export const TICK_HZ = 20;
export const LIMITS = { speed: 6, arena: 60, worldArena: 240, attackRange: 2.6, attackCooldownMs: 550, attackStamina: 18, rollStamina: 22, damage: 14, heavyDamage: 24, heavyCooldownMs: 1100 };

export function sanitizeLook(look) {
  const body = look?.body === 'mulher' ? 'mulher' : 'homem';
  const raw = String(look?.lineage || '').toLowerCase();
  const lineage = raw.includes('elf') ? 'elfo' : (raw.includes('cin') ? 'cinéreo' : 'humana');
  return { body, lineage };
}

export function createRoomState(mode, players) {
  return {
    mode, tick: 0, startedAt: Date.now(), finished: false, winnerId: null,
    players: Object.fromEntries(players.map((p, i) => [p.id, {
      id: p.id, name: p.name, team: p.team ?? (mode === 'x1' ? i : 0),
      x: mode === 'world' ? (i % 5 - 2) * 3 : i % 2 ? 6 : -6, z: mode === 'world' ? Math.floor(i / 5) * 3 : Math.floor(i / 2) * 4, dir: 0,
      hp: 100, stamina: 100, alive: true, isAI: Boolean(p.isAI), avatar: p.avatar || 'espadachim', look: sanitizeLook(p.look),
      lastAttackAt: 0, lastSeq: -1, violations: 0,
    }])),
    objective: mode === 'invasion' ? { kind: 'base-core', hp: 300, x: 0, z: 14 } : mode === 'coop' ? { kind: 'boss', hp: 600, x: 0, z: 16 } : null,
  };
}

export function addPlayer(state, player) {
  if (state.players[player.id]) { const p = state.players[player.id]; p.lastSeq = -1; if (player.look) p.look = sanitizeLook(player.look); return p; }
  const i = Object.keys(state.players).length;
  state.players[player.id] = {
    id: player.id, name: player.name,
    team: player.team ?? (state.mode === 'x1' ? i : 0),
    x: state.mode === 'world' ? (i % 5 - 2) * 3 : i % 2 ? 6 : -6, z: state.mode === 'world' ? Math.floor(i / 5) * 3 : Math.floor(i / 2) * 4, dir: 0,
    hp: 100, stamina: 100, alive: true, isAI: Boolean(player.isAI), avatar: player.avatar || 'espadachim', look: sanitizeLook(player.look),
    lastAttackAt: 0, lastSeq: -1, violations: 0,
  };
  return state.players[player.id];
}

const clamp = (v, a, b) => Math.min(b, Math.max(a, Number(v) || 0));

// Aplica um input validado. Retorna eventos oficiais.
export function applyInput(state, playerId, input, now = Date.now()) {
  const p = state.players[playerId];
  const events = [];
  if (!p || !p.alive || state.finished) return events;
  if (typeof input?.seq === 'number') {
    if (input.seq <= p.lastSeq) { p.violations++; return events; }
    p.lastSeq = input.seq;
  }
  if (input?.look) p.look = sanitizeLook(input.look);
  const dt = 1 / TICK_HZ;
  const bound = state.mode === 'world' ? LIMITS.worldArena : LIMITS.arena;
  let mx = clamp(input?.move?.x, -1, 1), mz = clamp(input?.move?.z, -1, 1);
  const len = Math.hypot(mx, mz);
  if (len > 1) { mx /= len; mz /= len; }
  const sprint = input?.sprint && p.stamina > 0;
  const speed = LIMITS.speed * (sprint ? 1.55 : 1);
  p.x = clamp(p.x + mx * speed * dt, -bound, bound);
  p.z = clamp(p.z + mz * speed * dt, -bound, bound);
  if (len > 0.1) p.dir = Math.atan2(mx, mz);
  p.stamina = clamp(p.stamina + (sprint && len > 0.1 ? -14 : 16) * dt, 0, 100);

  const action = input?.action;
  if (action === 'roll' && p.stamina >= LIMITS.rollStamina) {
    p.stamina -= LIMITS.rollStamina;
    p.x = clamp(p.x + Math.sin(p.dir) * 2.2, -bound, bound);
    p.z = clamp(p.z + Math.cos(p.dir) * 2.2, -bound, bound);
    events.push({ type: 'roll', playerId });
  }
  if ((action === 'attack' || action === 'heavy')) {
    const heavy = action === 'heavy';
    const cooldown = heavy ? LIMITS.heavyCooldownMs : LIMITS.attackCooldownMs;
    if (now - p.lastAttackAt < cooldown || p.stamina < LIMITS.attackStamina) {
      p.violations++; return events; // spam de ataque não vira dano
    }
    p.lastAttackAt = now; p.stamina -= LIMITS.attackStamina;
    const damage = heavy ? LIMITS.heavyDamage : LIMITS.damage;
    // Alvo: inimigo mais próximo no alcance (servidor escolhe, não o cliente).
    let target = null, best = LIMITS.attackRange;
    for (const q of Object.values(state.players)) {
      if (q.id === p.id || !q.alive) continue;
      if (state.mode !== 'x1' && q.team === p.team) continue;
      const d = Math.hypot(q.x - p.x, q.z - p.z);
      if (d <= best) { best = d; target = q; }
    }
    if (target) {
      target.hp = clamp(target.hp - damage, 0, 100);
      events.push({ type: 'damage', from: p.id, to: target.id, amount: damage, hp: target.hp });
      if (target.hp <= 0) { target.alive = false; events.push({ type: 'death', playerId: target.id }); }
    } else if (state.objective && Math.hypot(state.objective.x - p.x, state.objective.z - p.z) <= LIMITS.attackRange + 1) {
      state.objective.hp = clamp(state.objective.hp - damage, 0, 10000);
      events.push({ type: 'objective_damage', from: p.id, amount: damage, hp: state.objective.hp });
    } else events.push({ type: 'swing', playerId, heavy });
  }
  checkEnd(state, events);
  return events;
}

function checkEnd(state, events) {
  if (state.finished) return;
  if (state.objective && state.objective.hp <= 0) {
    state.finished = true; state.winnerId = 'attackers';
    events.push({ type: 'finish', winnerId: state.winnerId });
    return;
  }
  const alive = Object.values(state.players).filter(p => p.alive);
  if (state.mode === 'x1' && alive.length === 1) {
    state.finished = true; state.winnerId = alive[0].id;
    events.push({ type: 'finish', winnerId: state.winnerId });
  }
  if (state.mode === 'invasion' && alive.filter(p => p.team === 1).length === 0) {
    state.finished = true; state.winnerId = 'defenders';
    events.push({ type: 'finish', winnerId: state.winnerId });
  }
}

// IA defensora a partir de snapshot limitado: persegue invasor mais próximo
// e ataca no cooldown. Rotulada isAI, nunca fingida como humano.
export function tickAI(state, now = Date.now()) {
  const events = [];
  for (const p of Object.values(state.players)) {
    if (!p.isAI || !p.alive) continue;
    const foes = Object.values(state.players).filter(q => q.alive && q.team !== p.team);
    if (!foes.length) continue;
    const target = foes.sort((a, b) => Math.hypot(a.x - p.x, a.z - p.z) - Math.hypot(b.x - p.x, b.z - p.z))[0];
    const dx = target.x - p.x, dz = target.z - p.z, d = Math.hypot(dx, dz) || 1;
    events.push(...applyInput(state, p.id, {
      seq: p.lastSeq + 1,
      move: d > 2 ? { x: dx / d, z: dz / d } : { x: 0, z: 0 },
      action: d <= LIMITS.attackRange ? 'attack' : null,
    }, now));
  }
  return events;
}

export function publicState(state) {
  return {
    tick: state.tick, mode: state.mode, finished: state.finished, winnerId: state.winnerId,
    objective: state.objective,
    players: Object.values(state.players).map(({ lastSeq, lastAttackAt, violations, ...p }) => ({ ...p, biome: biomeFor(p.x, p.z) })),
  };
}

// Fundação do mapa tipo MMO (beta, 20 jogadores): um mundo autoritativo com
// zonas/biomas por região do mapa. Presença é por área: o cliente só desenha
// quem está perto; o servidor continua dono da posição de todos.
export const BIOMES = [
  { id: 'vale-das-cinzas', name: 'Vale das Cinzas', x: 0, z: 0 },
  { id: 'enseada-do-sal', name: 'Enseada do Sal', x: 160, z: 0 },
  { id: 'floresta-velada', name: 'Floresta Velada', x: -160, z: 0 },
  { id: 'picos-do-exilio', name: 'Picos do Exílio', x: 0, z: 160 },
  { id: 'cripta-funda', name: 'Cripta Funda', x: 0, z: -160 },
];
export function biomeFor(x, z) {
  let best = BIOMES[0], bd = Infinity;
  for (const b of BIOMES) { const d = Math.hypot(x - b.x, z - b.z); if (d < bd) { bd = d; best = b; } }
  return best.id;
}
