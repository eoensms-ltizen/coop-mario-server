// coop-mario-server — authoritative local game server for AI co-op Mario.
// Plain Node.js + `ws`. No build step. Run: npm install && npm start
// WebSocket on port 3001. Tick: 20 Hz (every 50 ms).
// The server is the ONLY authority: gravity, collision, coins, enemies,
// the co-op gate and the goal are all decided here. Clients only send
// intent ({move, jump}); they never send positions.
//
// Game flow:
//   LOBBY — every joined player must send {"type":"ready"}. When ALL
//   connected players are ready, the round starts. A single player can
//   start alone (1 of 1 ready). After a round is won, everyone goes back
//   to the lobby and must ready up again.
//   CAMERA WALL — the 960px-wide screen is itself a wall. Each tick the
//   server takes the midpoint of the leftmost/rightmost players and clamps
//   every player inside that window. Nobody can run ahead alone: the
//   group only advances right together.
//   SUPER MARIO CAMERA — the window's anchor (the midpoint) sits at 40%
//   of the screen width, and once the camera moves right it NEVER moves
//   back left; it stops at the level end (left = 640). A trailing player
//   is clamped to the window's left edge, so after the camera advances
//   they cannot walk back left past it.
//   MARIO FEEL — acceleration/deceleration, variable jump height (hold
//   space = high jump, release early = low jump), coyote time (~100ms),
//   jump buffer (~150ms), landing squash.
//   PLAYER STACKING — players can stand on each other's heads. The rider
//   is carried when the bottom player moves, so two players can build a
//   tower to reach high places.
//
// Protocol (see README.md for the full spec):
//   -> {"type":"join","name":"Muse"}          => <- {"type":"joined","playerId":"...","tick":N}
//   -> {"type":"ready"} / {"type":"unready"}  => ready up / cancel (lobby)
//   -> {"type":"action","move":"left|right|none","jump":true}
//   -> {"type":"chat","text":"도와줘!"}
//   <- {"type":"state","tick":N,"phase":"lobby|playing","camera":{left,center},
//       "readyCount":N,"readyTotal":N,
//       "players":[{...,"ready":bool,"squash":0..1,"facing":1|-1,"supportId":id|null}],
//       "platforms":[...],"enemies":[...],"coins":[...],
//       "goal":{...},"gate":{"open":bool,"playersOnGate":N}}
//   <- {"type":"chat","playerId":"...","name":"...","text":"...","tick":N}

const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT ? Number(process.env.PORT) : 3001;
const TICK_MS = 50; // 20 Hz
const MAX_PLAYERS = 8;
const WORLD_W = 1600;
const WORLD_H = 600;

// --- Mario-feel tuning (per 50 ms tick) ---
// 2x SPEED PASS (2026-12-11): everything roughly doubled from the
// 2026-12-10 values, keeping jump HEIGHT the same. Jump height is
// v^2/(2g): 20^2/(2*1.4) ≈ 143px, same as 14^2/(2*0.7) ≈ 140px — but
// the rise is now ~14 ticks instead of ~20, and the fall is faster too.
const GRAVITY = 1.4;
const JUMP_VY = -20.0;      // full jump: ~143px high (same height, faster)
const JUMP_CUT_VY = -8.0;   // releasing jump early caps the rise -> low jump
const JUMP_CUT_GRACE_TICKS = 3; // no cut for the first ~150ms after takeoff:
  // AI clients send jump as a 1-tick pulse, and a human tap is ~2 ticks —
  // cutting on tick 1 would clip every bot jump to a ~40px hop.
const MAX_FALL = 30;
const MAX_SPEED = 13.0;     // was 6.5 — doubled
const ACCEL_GROUND = 2.2;   // acceleration on the ground (was 0.9; a bit
  // over 2x so the first step bites immediately)
const ACCEL_AIR = 1.1;      // air control (weaker than ground)
const DECEL_GROUND = 5.0;   // no input on the ground: fixed deceleration
  // toward 0, px/tick^2 (Mario-like stop). The old multiplicative
  // friction (vx *= 0.65) took ~11 ticks (550 ms) and ~35 px of slide
  // to stop from 13 px/tick — that long, slippery slide is what felt
  // dull. A fixed 5/tick stops from full speed in 3 ticks (~150 ms)
  // and ~24 px of slide, while low speeds stop in a single tick.
const FRICTION_AIR = 0.90;  // no input in air: keep most momentum
const COYOTE_TICKS = 2;     // ~100 ms grace after walking off an edge
const BUFFER_TICKS = 3;     // ~150 ms jump input buffer before landing

// --- Camera wall: the 960px screen is a wall ---
const CAM_W = 960;
const CAM_FOCUS = 0.4; // the midpoint anchor sits 40% across the screen (Mario)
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
// The old floating platform at x 1100 y 440 let a single player jump over
// the wall, so it was removed and the wall was extended upward (y 380-540).
// The gate now opens ONLY via the plate.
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
// GOOMBA HITBOX = DRAWN BODY (sync fix): the client draws a goomba 40px
// wide (body ellipse rx 20, centred at e.x+12) and 34px tall (top e.y-4,
// feet bottom e.y+30) — but the server collided on a 24x24 box, so the
// player got hurt by "empty air" 8px outside the visible body and could
// walk through the visible head/feet. The hitbox below IS the drawn body:
// x: e.x-8 .. e.x+32, y: e.y-4 .. e.y+30. Spawn y is 540-30=510 so the
// drawn feet (bottom e.y+30) sit exactly on the ground top (540).
const ENEMY_W = 40, ENEMY_H = 34, ENEMY_OX = -8, ENEMY_OY = -4;

// ---------------------------------------------------------------- state ---
let tick = 0;
let players = new Map(); // id -> player
let coins = [];
let enemies = [];
let winners = [];
let winAtTick = null;
let playerSeq = 0;
let phase = 'lobby'; // 'lobby' | 'playing'
let camera = { left: 0, center: CAM_W / 2 };

function resetRound() {
  // New round: the camera goes back to the start (the only time it moves left).
  camera = { left: 0, center: CAM_W / 2 };
  coins = COIN_SPOTS.map((c) => ({ ...c, taken: false }));
  enemies = ENEMY_SPOTS.map((e) => ({ id: e.id, x: e.x, y: 540 - 30, vx: -1, minX: e.minX, maxX: e.maxX, alive: true, respawnAt: 0 }));
  GATE.open = false;
  GATE.playersOnGate = 0;
  winners = [];
  winAtTick = null;
  for (const p of players.values()) {
    p.x = SPAWN.x + (p.slot * 36);
    p.y = SPAWN.y;
    p.vx = 0; p.vy = 0; p.hp = 3; p.coins = 0;
    p.onGround = false; p.invulnUntil = 0; p.pending = { move: 'none', jump: false };
    p.coyoteUntil = -1; p.jumpBufferUntil = -1; p.justLanded = false;
    p.prevJump = false; p.jumpQueued = false; p.squash = 0; p.supportId = null; p.facing = 1;
    p.prevX = p.x; p.prevY = p.y; p.dx = 0; p.jumpTick = -100;
  }
  updateCamera();
}
resetRound();

// -------------------------------------------------------------- camera ----
// Super Mario camera: window = 960px wide. The anchor is the midpoint
// between the leftmost and rightmost player (so the group only advances
// right together), placed at 40% of the screen width. Once the camera
// moves right it NEVER moves back left (Math.max against the previous
// left); it stops at the level end (left = WORLD_W - CAM_W = 640).
// A trailing player is clamped to the window's left edge by stepPlayer,
// so after the camera advances they cannot walk back left past it.
function updateCamera() {
  if (players.size === 0) { camera = { left: 0, center: CAM_W / 2 }; return; }
  let minX = Infinity, maxX = -Infinity;
  for (const p of players.values()) {
    minX = Math.min(minX, p.x);
    maxX = Math.max(maxX, p.x + PLAYER_W);
  }
  const anchor = (minX + maxX) / 2;
  const desired = Math.max(0, Math.min(WORLD_W - CAM_W, anchor - CAM_W * CAM_FOCUS));
  const left = Math.max(camera.left, desired); // Mario: never scrolls back
  camera = { left, center: left + CAM_W / 2 };
}

function readyCounts() {
  let ready = 0;
  for (const p of players.values()) if (p.ready) ready += 1;
  return { ready, total: players.size };
}

function checkStart() {
  if (phase !== 'lobby' || players.size === 0) return;
  const { ready, total } = readyCounts();
  if (ready === total) {
    phase = 'playing';
    resetRound();
    broadcast({ type: 'chat', playerId: 'server', name: '서버', text: `모두 준비완료! (${ready}/${total}) 시작합니다!`, tick });
  }
}

// -------------------------------------------------------------- physics ---
function stepPlayer(p) {
  // Frozen unless the round is playing AND this player is ready.
  if (phase !== 'playing' || !p.ready) {
    p.pending = { move: 'none', jump: false };
    p.jumpQueued = false; p.jumpBufferUntil = -1;
    return;
  }
  // HELD INPUT (input-lag fix): the client now sends its CURRENT intent
  // on every key change and every animation frame, and the server HOLDS
  // the last received action until a new one arrives. The old code reset
  // pending to 'none' every tick, so whenever the client's 50 ms send
  // loop and the server's 50 ms tick loop drifted apart, a tick got NO
  // input at all — only friction — and the character stuttered. Holding
  // the last action makes input continuous. (Jump taps shorter than one
  // tick are a separate problem: the press AND the release can both land
  // between two ticks, so the held level never shows jump=true — that
  // is what the jumpQueued latch in the message handler is for.)
  const act = p.pending;

  // --- jump input: edge detection + buffer + tap latch ---
  // jumpHeld is the physical button level. jumpQueued is a latch set at
  // MESSAGE-RECEIPT time when a jump=true arrives whose previous message
  // was jump=false: a tap shorter than one 50 ms tick would otherwise
  // never be seen at all — both the press and the release land between
  // two ticks and the server only ever stores the final jump=false.
  // The latch (via the buffer below) makes any tap count as a press.
  const jumpHeld = act.jump === true;
  const edge = jumpHeld && !p.prevJump;
  const queued = p.jumpQueued;
  p.jumpQueued = false;
  p.prevJump = jumpHeld;
  if (edge || queued) p.jumpBufferUntil = tick + BUFFER_TICKS;
  // Buffered intent: holding the button, OR a press (held or latched tap)
  // within the last ~150 ms. A tap just before landing still jumps.
  const wantJump = jumpHeld || tick <= p.jumpBufferUntil;

  // --- horizontal: acceleration / deceleration (Mario feel) ---
  const accel = p.onGround ? ACCEL_GROUND : ACCEL_AIR;
  if (act.move === 'left') {
    p.vx -= (p.vx > 0 ? accel * 1.6 : accel); // turning around is snappier
    p.facing = -1;
  } else if (act.move === 'right') {
    p.vx += (p.vx < 0 ? accel * 1.6 : accel);
    p.facing = 1;
  } else {
    // No input: on the ground, brake HARD with a fixed deceleration
    // (Mario-like: release the key and the character stops almost at
    // once). In the air, only gentle drag — momentum is preserved,
    // so jumps still carry. Direction-change skid (the 1.6x accel
    // above) is untouched.
    if (p.onGround) {
      const s = Math.sign(p.vx);
      p.vx -= s * Math.min(Math.abs(p.vx), DECEL_GROUND);
    } else {
      p.vx *= FRICTION_AIR;
    }
    if (Math.abs(p.vx) < 0.15) p.vx = 0;
  }
  p.vx = Math.max(-MAX_SPEED, Math.min(MAX_SPEED, p.vx));

  // --- jump: ground, coyote time, or buffered input; hold = high jump ---
  const canJump = p.onGround || tick <= p.coyoteUntil;
  if (wantJump && canJump) {
    p.vy = JUMP_VY;
    p.onGround = false;
    p.coyoteUntil = -1;
    p.jumpBufferUntil = -1;
    p.justLanded = false;
    p.supportId = null; // jumping off a teammate's head
    p.jumpTick = tick;
  }
  p.justLanded = false;
  // Variable jump height: releasing the button early cuts the rise —
  // but not during the first ~150ms, so a 1-tick pulse/tap still jumps.
  if (!jumpHeld && p.vy < JUMP_CUT_VY && tick - p.jumpTick >= JUMP_CUT_GRACE_TICKS) p.vy = JUMP_CUT_VY;

  p.vy = Math.min(p.vy + GRAVITY, MAX_FALL);

  // --- horizontal move, blocked by the closed gate wall and the camera ---
  p.prevX = p.x; p.prevY = p.y; p.prevBottom = p.y + PLAYER_H;
  const wasOnGround = p.onGround;
  let nx = p.x + p.vx;
  nx = Math.max(0, Math.min(WORLD_W - PLAYER_W, nx));
  // GATE WALL (bypass fix): while the gate is closed, x=1150 is a hard
  // wall at ANY height — the old condition `p.y + PLAYER_H > GATE.y`
  // let a player jump over it from a teammate's head (rider's feet reach
  // ~361 at the jump apex, above GATE.y=380), so stacking could bypass
  // the co-op gate entirely. The gate opens ONLY via the plate now.
  if (!GATE.open) {
    if (p.vx > 0 && p.x + PLAYER_W <= GATE.x && nx + PLAYER_W > GATE.x) nx = GATE.x - PLAYER_W;
    if (p.vx < 0 && p.x >= GATE.x + GATE.w && nx < GATE.x + GATE.w) nx = GATE.x + GATE.w;
  }
  // Camera wall: nobody leaves the shared 960px window.
  nx = Math.max(camera.left, Math.min(camera.left + CAM_W - PLAYER_W, nx));
  p.dx = nx - p.x;
  p.x = nx;

  // --- vertical move + landing (platforms) ---
  p.y += p.vy;
  p.onGround = false;
  if (p.vy >= 0) {
    for (const pl of PLATFORMS) {
      if (p.x + PLAYER_W > pl.x && p.x < pl.x + pl.w && p.prevBottom <= pl.y + 1 && p.y + PLAYER_H >= pl.y) {
        const impact = p.vy;
        p.y = pl.y - PLAYER_H; p.vy = 0; p.onGround = true;
        p.justLanded = !wasOnGround;
        // Landing squash: harder landing = stronger squash (decays in client).
        // (Thresholds scaled for the 2x pass: landing vy now reaches ~20.)
        p.squash = impact > 16 ? 1 : impact > 10 ? 0.6 : 0.3;
      }
    }
  }
  p.squash *= 0.65; // decay
  // Coyote time: walked off an edge (didn't jump) -> short grace window.
  if (!p.onGround && wasOnGround && p.vy >= 0) p.coyoteUntil = tick + COYOTE_TICKS;
  if (p.onGround) p.coyoteUntil = tick;

  if (p.y > WORLD_H + 80) { // fell into a pit: lose 1 hp, respawn
    // Respawn at the start — but never left of the camera window, or the
    // player would sit off-screen for a tick (camera never scrolls back).
    p.hp -= 1;
    p.x = Math.max(SPAWN.x + p.slot * 36, camera.left); p.y = SPAWN.y; p.vx = 0; p.vy = 0;
    p.supportId = null; p.squash = 0;
    if (p.hp <= 0) { p.hp = 3; p.coins = Math.max(0, p.coins - 2); }
  }
}

// --- player stacking: land on a teammate's head, ride them around ---
function resolveStacking() {
  const list = [...players.values()];
  for (const a of list) {
    if (a.onGround || a.vy < 0) continue; // only falling players land on heads
    for (const b of list) {
      if (a === b) continue;
      const overlap = a.x + PLAYER_W > b.x + 2 && a.x < b.x + PLAYER_W - 2;
      if (!overlap) continue;
      if (a.prevBottom <= b.y + 2 && a.y + PLAYER_H >= b.y) {
        const impact = a.vy;
        a.y = b.y - PLAYER_H; a.vy = 0; a.onGround = true;
        a.justLanded = true; a.supportId = b.id;
        a.squash = impact > 16 ? 1 : impact > 10 ? 0.6 : 0.3;
      }
    }
  }
}

function carryRiders() {
  // Bottom first (larger y = lower on screen) so a tower propagates up.
  const riders = [...players.values()]
    .filter((p) => p.supportId && players.has(p.supportId))
    .sort((a, b) => b.y - a.y);
  for (const a of riders) {
    const b = players.get(a.supportId);
    const overlap = a.x + PLAYER_W > b.x && a.x < b.x + PLAYER_W;
    if (!overlap) { a.supportId = null; a.onGround = false; continue; }
    a.x = Math.max(camera.left, Math.min(camera.left + CAM_W - PLAYER_W, a.x + b.dx));
    a.y = b.y - PLAYER_H; // ride the bottom player, even when they jump/fall
    a.onGround = true;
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
  // Enemies: stomp kills, side touch hurts. Hitbox = drawn body
  // (ENEMY_OX/OY/W/H): the stomp window is measured from the VISIBLE
  // top of the goomba (e.y + ENEMY_OY), not from its anchor y.
  for (const p of players.values()) {
    for (const e of enemies) {
      if (!e.alive) continue;
      const overlap = p.x + PLAYER_W > e.x + ENEMY_OX && p.x < e.x + ENEMY_OX + ENEMY_W
        && p.y + PLAYER_H > e.y + ENEMY_OY && p.y < e.y + ENEMY_OY + ENEMY_H;
      if (!overlap) continue;
      const stomping = p.vy > 0 && (p.y + PLAYER_H) - (e.y + ENEMY_OY) < 16;
      if (stomping) {
        e.alive = false; e.respawnAt = tick + 100; // 5 s
        p.vy = -13; // stomp bounce, scaled for g=1.4 (same ~60px bounce)
      } else if (tick >= p.invulnUntil) {
        p.hp -= 1; p.invulnUntil = tick + 20; // 1 s of invulnerability
        p.vx = p.x + PLAYER_W / 2 < e.x + 12 ? -8 : 8;
        p.vy = -9;
        if (p.hp <= 0) {
          p.hp = 3; p.x = Math.max(SPAWN.x + p.slot * 36, camera.left); p.y = SPAWN.y; p.vx = 0; p.vy = 0;
          p.supportId = null;
          broadcast({ type: 'chat', playerId: 'server', name: '서버', text: `${p.name}이(가) 쓰러져서 시작으로 돌아갔어요.`, tick });
        }
      }
    }
  }
  // Co-op gate: count players standing on the plate.
  // (Standing on a teammate's head above the plate does NOT count —
  //  feet must be on the plate itself.)
  let onPlate = 0;
  for (const p of players.values()) {
    const feet = p.y + PLAYER_H;
    if (p.onGround && !p.supportId && Math.abs(feet - 540) < 2 && p.x + PLAYER_W > 980 && p.x < 1080) onPlate += 1;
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
  if (winAtTick !== null && tick - winAtTick > 100) { // 5 s after first arrival: back to lobby
    resetRound();
    phase = 'lobby';
    for (const p of players.values()) p.ready = false;
    broadcast({ type: 'chat', playerId: 'server', name: '서버', text: '라운드 종료! 다음 라운드는 모두 준비완료를 눌러야 시작해요.', tick });
  }
}

function publicState() {
  const { ready, total } = readyCounts();
  return {
    type: 'state',
    tick,
    phase,
    camera: { left: +camera.left.toFixed(2), center: +camera.center.toFixed(2) },
    readyCount: ready,
    readyTotal: total,
    players: [...players.values()].map((p) => ({
      id: p.id, name: p.name, x: +p.x.toFixed(2), y: +p.y.toFixed(2),
      vx: +p.vx.toFixed(2), vy: +p.vy.toFixed(2),
      onGround: p.onGround, hp: p.hp, coins: p.coins,
      color: PLAYER_COLORS[p.name] || '#e67e22',
      ready: !!p.ready, squash: +p.squash.toFixed(2), facing: p.facing,
      supportId: p.supportId,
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
  updateCamera(); // window for THIS tick's movement clamp
  for (const p of players.values()) stepPlayer(p);
  resolveStacking();
  carryRiders();
  stepEnemies();
  stepInteractions();
  updateCamera(); // window for the broadcast state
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
  res.end(JSON.stringify({ ok: true, game: 'coop-mario', tick, phase, players: players.size, maxPlayers: MAX_PLAYERS, ws: `ws://localhost:${PORT}` }));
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
        ready: false, coyoteUntil: -1, jumpBufferUntil: -1, justLanded: false,
        prevJump: false, jumpQueued: false, squash: 0, supportId: null, facing: 1,
        prevX: SPAWN.x + slot * 36, prevY: SPAWN.y, dx: 0, jumpTick: -100,
      });
      ws.send(JSON.stringify({ type: 'joined', playerId, name, tick }));
      broadcast({ type: 'chat', playerId: 'server', name: '서버', text: `${name}이(가) 들어왔어요. (${players.size}/8) — 준비완료를 눌러주세요.`, tick });
      return;
    }

    if (!playerId || !players.has(playerId)) return;
    const p = players.get(playerId);

    if (msg.type === 'ready') {
      if (!p.ready) {
        p.ready = true;
        const { ready, total } = readyCounts();
        broadcast({ type: 'chat', playerId: 'server', name: '서버', text: `${p.name} 준비완료! (${ready}/${total})`, tick });
        checkStart();
      }
      return;
    }
    if (msg.type === 'unready') {
      p.ready = false;
      const { ready, total } = readyCounts();
      broadcast({ type: 'chat', playerId: 'server', name: '서버', text: `${p.name} 준비 취소 (${ready}/${total})`, tick });
      return;
    }
    if (msg.type === 'action') {
      const move = ['left', 'right', 'none'].includes(msg.move) ? msg.move : 'none';
      // TAP LATCH: a jump press is an EVENT, not a level. Latch the
      // rising edge here, at receipt time — if the press and the release
      // both arrive between two 50 ms ticks, the held `pending` alone
      // would only ever show jump=false and the tap would vanish.
      if (msg.jump === true && p.pending.jump !== true) p.jumpQueued = true;
      p.pending = { move, jump: msg.jump === true };
      return;
    }
    if (msg.type === 'chat') {
      const text = String(msg.text || '').slice(0, 200);
      if (text.trim()) broadcast({ type: 'chat', playerId, name: p.name, text, tick });
      return;
    }
    if (msg.type === 'reset') {
      resetRound();
      phase = 'lobby';
      for (const pl of players.values()) pl.ready = false;
      broadcast(publicState());
    }
  });

  ws.on('close', () => {
    if (playerId && players.has(playerId)) {
      const name = players.get(playerId).name;
      players.delete(playerId);
      broadcast({ type: 'chat', playerId: 'server', name: '서버', text: `${name}이(가) 나갔어요.`, tick });
      // Nobody left: back to the lobby so the next group must ready up.
      if (players.size === 0) {
        phase = 'lobby';
        resetRound();
      }
      checkStart();
    }
  });
});

setInterval(gameTick, TICK_MS);
httpServer.listen(PORT, () => {
  console.log(`[coop-mario] WebSocket server on ws://localhost:${PORT} (tick ${TICK_MS}ms, max ${MAX_PLAYERS} players)`);
  console.log(`[coop-mario] Health: curl http://localhost:${PORT}/  |  State: curl http://localhost:${PORT}/state`);
});
