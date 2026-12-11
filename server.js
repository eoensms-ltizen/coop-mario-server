// coop-mario-server — authoritative local game server for AI co-op Mario.
// Plain Node.js + `ws`. No build step. Run: npm install && npm start
// WebSocket on port 3001. Tick: 20 Hz (every 50 ms).
// The server is the ONLY authority: gravity, collision, coins, enemies,
// the co-op gate and the goal are all decided here. Clients only send
// intent ({move, jump}); they never send positions.
//
// Protocol (see README.md for the full spec):
//   -> {"type":"join","name":"Muse"}          => <- {"type":"joined","playerId":"...","tick":N}
//   -> {"type":"action","move":"left|right|none","jump":true}
//   -> {"type":"chat","text":"도와줘!"}
//   <- {"type":"state","tick":N,"players":[...],"platforms":[...],
//       "enemies":[...],"coins":[...],"goal":{...},"gate":{"open":bool,"playersOnGate":N}}
//   <- {"type":"chat","playerId":"...","name":"...","text":"...","tick":N}

const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT ? Number(process.env.PORT) : 3001;
const TICK_MS = 50; // 20 Hz
const MAX_PLAYERS = 8;
const WORLD_W = 1600;
const WORLD_H = 600;
const GRAVITY = 0.7;
const JUMP_VY = -13.5;
const MAX_FALL = 16;
const SPEED = 4;
const PLAYER_W = 28;
const PLAYER_H = 36;

// ---------------------------------------------------------------- level ---
const PLATFORMS = [
  { x: 0, y: 540, w: 400, h: 60, type: 'ground' },    // start ground
  { x: 480, y: 540, w: 380, h: 60, type: 'ground' },  // middle ground (gap 400-480)
  { x: 940, y: 540, w: 660, h: 60, type: 'ground' },  // far ground (gap 860-940)
  { x: 180, y: 440, w: 120, h: 16, type: 'cloud' },  // floating
  { x: 560, y: 440, w: 120, h: 16, type: 'cloud' },
  { x: 880, y: 460, w: 80, h: 16, type: 'cloud' },
  { x: 1350, y: 440, w: 120, h: 16, type: 'cloud' },
];
const PLAYER_COLORS = { '상훈': '#ffb400', 'Muse': '#e63b2e', 'Claude': '#2470e0', 'Codex': '#7c4dff', 'ChatGPT': '#12a150' };
// Co-op gate: a wall at x=1150 that blocks the path until at least 2 players
// stand on the pressure plate (x 980-1080, on the far ground) at the same time.
// FIX: the old floating platform at x 1100 y 440 let a single player jump over
// the wall, so it was removed and the wall was extended upward (y 380-540)
// so jumping over it is impossible. The gate now opens ONLY via the plate.
const GATE = { x: 1150, y: 380, w: 20, h: 160, open: false, playersOnGate: 0 };
const GOAL = { x: 1520, y: 500 };
const SPAWN = { x: 40, y: 480 };

const COIN_SPOTS = [
  { x: 200, y: 400 }, { x: 260, y: 400 }, { x: 600, y: 400 },
  { x: 700, y: 500 }, { x: 900, y: 420 }, { x: 1050, y: 500 },
  { x: 1250, y: 400 }, { x: 1400, y: 400 }, { x: 1500, y: 500 },
];
const ENEMY_SPOTS = [
  { id: 'goomba1', x: 600, minX: 520, maxX: 820 },
  { id: 'goomba2', x: 1050, minX: 1000, maxX: 1140 },
  { id: 'goomba3', x: 1400, minX: 1250, maxX: 1550 },
];

// ---------------------------------------------------------------- state ---
let tick = 0;
let players = new Map(); // id -> player
let coins = [];
let enemies = [];
let winners = [];
let winAtTick = null;
let playerSeq = 0;

function resetRound() {
  coins = COIN_SPOTS.map((c) => ({ ...c, taken: false }));
  enemies = ENEMY_SPOTS.map((e) => ({ id: e.id, x: e.x, y: 540 - 24, vx: -1, minX: e.minX, maxX: e.maxX, alive: true, respawnAt: 0 }));
  GATE.open = false;
  GATE.playersOnGate = 0;
  winners = [];
  winAtTick = null;
  for (const p of players.values()) {
    p.x = SPAWN.x + (p.slot * 36);
    p.y = SPAWN.y;
    p.vx = 0; p.vy = 0; p.hp = 3; p.coins = 0;
    p.onGround = false; p.invulnUntil = 0; p.pending = { move: 'none', jump: false };
  }
}
resetRound();

// -------------------------------------------------------------- physics ---
function solidAt(px, py, pw, ph, excludeGateOpen) {
  // Returns the platform the box is standing on / colliding with, if any.
  for (const pl of PLATFORMS) {
    if (px + pw > pl.x && px < pl.x + pl.w && py + ph > pl.y && py < pl.y + pl.h) return pl;
  }
  if (!GATE.open && !excludeGateOpen) {
    if (px + PLAYER_W > GATE.x && px < GATE.x + GATE.w && py + PLAYER_H > GATE.y && py < GATE.y + GATE.h) {
      return { x: GATE.x, y: GATE.y, w: GATE.w, h: GATE.h, isGate: true };
    }
  }
  return null;
}

function stepPlayer(p) {
  const act = p.pending;
  p.pending = { move: 'none', jump: false }; // each action is used for one tick only

  if (act.move === 'left') p.vx = -SPEED;
  else if (act.move === 'right') p.vx = SPEED;
  else p.vx *= 0.7;

  if (act.jump && p.onGround) { p.vy = JUMP_VY; p.onGround = false; }

  p.vy = Math.min(p.vy + GRAVITY, MAX_FALL);

  // Horizontal move, blocked by the closed gate wall.
  let nx = p.x + p.vx;
  nx = Math.max(0, Math.min(WORLD_W - PLAYER_W, nx));
  if (!GATE.open) {
    if (p.vx > 0 && p.x + PLAYER_W <= GATE.x && nx + PLAYER_W > GATE.x && p.y + PLAYER_H > GATE.y) nx = GATE.x - PLAYER_W;
    if (p.vx < 0 && p.x >= GATE.x + GATE.w && nx < GATE.x + GATE.w && p.y + PLAYER_H > GATE.y) nx = GATE.x + GATE.w;
  }
  p.x = nx;

  // Vertical move + landing.
  const prevBottom = p.y + PLAYER_H;
  p.y += p.vy;
  p.onGround = false;
  if (p.vy >= 0) {
    for (const pl of PLATFORMS) {
      if (p.x + PLAYER_W > pl.x && p.x < pl.x + pl.w && prevBottom <= pl.y + 1 && p.y + PLAYER_H >= pl.y) {
        p.y = pl.y - PLAYER_H; p.vy = 0; p.onGround = true;
      }
    }
  }
  if (p.y > WORLD_H + 80) { // fell into a pit: lose 1 hp, respawn at start
    p.hp -= 1;
    p.x = SPAWN.x + p.slot * 36; p.y = SPAWN.y; p.vx = 0; p.vy = 0;
    if (p.hp <= 0) { p.hp = 3; p.coins = Math.max(0, p.coins - 2); }
  }
}

function stepEnemies() {
  for (const e of enemies) {
    if (!e.alive) {
      if (tick >= e.respawnAt) { e.alive = true; e.x = (e.minX + e.maxX) / 2; e.vx = -1; }
      continue;
    }
    e.x += e.vx;
    if (e.x <= e.minX) { e.x = e.minX; e.vx = 1; }
    if (e.x >= e.maxX) { e.x = e.maxX; e.vx = -1; }
  }
}

function stepInteractions() {
  // Coins
  for (const p of players.values()) {
    const cx = p.x + PLAYER_W / 2, cy = p.y + PLAYER_H / 2;
    for (const c of coins) {
      if (!c.taken && Math.hypot(cx - c.x, cy - c.y) < 30) { c.taken = true; p.coins += 1; }
    }
  }
  // Enemies: stomp kills, side touch hurts.
  for (const p of players.values()) {
    for (const e of enemies) {
      if (!e.alive) continue;
      const overlap = p.x + PLAYER_W > e.x && p.x < e.x + 24 && p.y + PLAYER_H > e.y && p.y < e.y + 24;
      if (!overlap) continue;
      const stomping = p.vy > 0 && (p.y + PLAYER_H) - e.y < 16;
      if (stomping) {
        e.alive = false; e.respawnAt = tick + 100; // 5 s
        p.vy = -9;
      } else if (tick >= p.invulnUntil) {
        p.hp -= 1; p.invulnUntil = tick + 20; // 1 s of invulnerability
        p.vx = p.x + PLAYER_W / 2 < e.x + 12 ? -6 : 6;
        p.vy = -6;
        if (p.hp <= 0) {
          p.hp = 3; p.x = SPAWN.x + p.slot * 36; p.y = SPAWN.y; p.vx = 0; p.vy = 0;
          broadcast({ type: 'chat', playerId: 'server', name: '서버', text: `${p.name}이(가) 쓰러져서 시작으로 돌아갔어요.`, tick });
        }
      }
    }
  }
  // Co-op gate: count players standing on the plate.
  let onPlate = 0;
  for (const p of players.values()) {
    const feet = p.y + PLAYER_H;
    if (p.onGround && Math.abs(feet - 540) < 2 && p.x + PLAYER_W > 980 && p.x < 1080) onPlate += 1;
  }
  GATE.playersOnGate = onPlate;
  if (!GATE.open && onPlate >= 2) {
    GATE.open = true;
    broadcast({ type: 'chat', playerId: 'server', name: '서버', text: '협동 게이트가 열렸어요! 두 명이 함께 밟아서 열었어요.', tick });
  }
  // Goal.
  for (const p of players.values()) {
    if (!winners.includes(p.id) && p.x + PLAYER_W >= GOAL.x) {
      winners.push(p.id);
      broadcast({ type: 'chat', playerId: 'server', name: '서버', text: `${p.name}이(가) 깃발에 도착했어요!`, tick });
    }
  }
  if (winners.length > 0 && winAtTick === null) winAtTick = tick;
  if (winAtTick !== null && tick - winAtTick > 100) { // 5 s after first arrival: new round
    resetRound();
    broadcast({ type: 'chat', playerId: 'server', name: '서버', text: '새 라운드가 시작됐어요.', tick });
  }
}

function publicState() {
  return {
    type: 'state',
    tick,
    players: [...players.values()].map((p) => ({
      id: p.id, name: p.name, x: +p.x.toFixed(2), y: +p.y.toFixed(2),
      vx: +p.vx.toFixed(2), vy: +p.vy.toFixed(2),
      onGround: p.onGround, hp: p.hp, coins: p.coins,
      color: PLAYER_COLORS[p.name] || '#e67e22',
    })),
    platforms: PLATFORMS,
    enemies: enemies.map((e) => ({ id: e.id, x: Math.round(e.x), y: e.y, vx: e.vx, alive: e.alive })),
    coins: coins.map((c) => ({ x: c.x, y: c.y, taken: c.taken })),
    goal: GOAL,
    gate: { open: GATE.open, playersOnGate: GATE.playersOnGate, x: GATE.x, y: GATE.y, w: GATE.w, h: GATE.h },
    winners,
  };
}

function broadcast(msg) {
  const data = JSON.stringify(msg);
  for (const ws of wss.clients) if (ws.readyState === 1) ws.send(data);
}

function gameTick() {
  tick += 1;
  for (const p of players.values()) stepPlayer(p);
  stepEnemies();
  stepInteractions();
  broadcast(publicState());
}

// ---------------------------------------------------------------- server --
const httpServer = http.createServer((req, res) => {
  if (req.url === '/state') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(publicState()));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, game: 'coop-mario', tick, players: players.size, maxPlayers: MAX_PLAYERS, ws: `ws://localhost:${PORT}` }));
});

const wss = new WebSocketServer({ server: httpServer });

wss.on('connection', (ws) => {
  let playerId = null;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    if (msg.type === 'join') {
      if (playerId) return;
      if (players.size >= MAX_PLAYERS) {
        ws.send(JSON.stringify({ type: 'error', message: 'game full (max 8 players)' }));
        return;
      }
      playerSeq += 1;
      playerId = `p${playerSeq}`;
      const name = String(msg.name || `플레이어${playerSeq}`).slice(0, 20);
      const slot = [...players.values()].length;
      players.set(playerId, {
        id: playerId, name, slot,
        x: SPAWN.x + slot * 36, y: SPAWN.y, vx: 0, vy: 0,
        onGround: false, hp: 3, coins: 0, invulnUntil: 0,
        pending: { move: 'none', jump: false },
      });
      ws.send(JSON.stringify({ type: 'joined', playerId, name, tick }));
      broadcast({ type: 'chat', playerId: 'server', name: '서버', text: `${name}이(가) 들어왔어요. (${players.size}/8)`, tick });
      return;
    }

    if (!playerId || !players.has(playerId)) return;
    const p = players.get(playerId);

    if (msg.type === 'action') {
      const move = ['left', 'right', 'none'].includes(msg.move) ? msg.move : 'none';
      p.pending = { move, jump: msg.jump === true };
      return;
    }
    if (msg.type === 'chat') {
      const text = String(msg.text || '').slice(0, 200);
      if (text.trim()) broadcast({ type: 'chat', playerId, name: p.name, text, tick });
      return;
    }
    if (msg.type === 'reset') { resetRound(); broadcast(publicState()); }
  });

  ws.on('close', () => {
    if (playerId && players.has(playerId)) {
      const name = players.get(playerId).name;
      players.delete(playerId);
      broadcast({ type: 'chat', playerId: 'server', name: '서버', text: `${name}이(가) 나갔어요.`, tick });
    }
  });
});

setInterval(gameTick, TICK_MS);
httpServer.listen(PORT, () => {
  console.log(`[coop-mario] WebSocket server on ws://localhost:${PORT} (tick ${TICK_MS}ms, max ${MAX_PLAYERS} players)`);
  console.log(`[coop-mario] Health: curl http://localhost:${PORT}/  |  State: curl http://localhost:${PORT}/state`);
});
