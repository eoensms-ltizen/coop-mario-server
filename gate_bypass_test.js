// gate_bypass_test.js — stacking must NOT bypass the closed co-op gate.
// Two bots build a tower at the gate wall; the rider jumps (straight up
// and with rightward drift). While the gate is closed the rider's x must
// never pass the wall (GATE.x - 28 = 1122). Before the fix the rider's
// feet reached y~361 at the jump apex, above GATE.y=380, so the old
// height check (`p.y + 36 > GATE.y`) let the rider cross.
// Run: node gate_bypass_test.js   (server must already be running on :3001)
const WebSocket = require('ws');
const SERVER_URL = process.env.SERVER_URL || 'ws://localhost:3001';
const DURATION_MS = 60_000;

function makeBot(name) {
  const ws = new WebSocket(SERVER_URL);
  const bot = { name, ws, id: null, me: null, state: null };
  ws.on('open', () => ws.send(JSON.stringify({ type: 'join', name })));
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === 'joined') {
      bot.id = msg.playerId;
      ws.send(JSON.stringify({ type: 'ready' }));
      return;
    }
    if (msg.type === 'state') {
      bot.state = msg;
      bot.me = msg.players.find((p) => p.id === bot.id) || null;
    }
  });
  ws.on('error', (e) => { console.error(`[${name}] ws error`, e.message); process.exit(1); });
  return bot;
}

const base = makeBot('Base');
const rider = makeBot('Rider');

let phase = 'approach'; // approach -> mount -> carry -> jumpTest -> done
let phaseAt = Date.now();
let mountedAt = null;
let maxRiderX = 0;
let minRiderFeetY = Infinity; // lowest feet y = highest jump apex
let gateOpened = false;
let jumpTestStart = 0;

function send(bot, action) {
  if (bot.ws.readyState === 1) bot.ws.send(JSON.stringify({ type: 'action', ...action }));
}

let lastDebug = 0;
const loop = setInterval(() => {
  const now = Date.now();
  const b = base.me, r = rider.me;
  if (!b || !r || !base.state || base.state.phase !== 'playing') {
    send(base, { move: 'none', jump: false });
    send(rider, { move: 'none', jump: false });
    return;
  }
  if (base.state.gate.open) gateOpened = true;
  maxRiderX = Math.max(maxRiderX, r.x);
  minRiderFeetY = Math.min(minRiderFeetY, r.y + 36);
  if (now - lastDebug > 2000) {
    lastDebug = now;
    console.log(`[dbg] phase=${phase} base x=${b.x.toFixed(1)} | rider x=${r.x.toFixed(1)} y=${r.y} support=${r.supportId} gate=${base.state.gate.open ? 'open' : 'closed'}`);
  }

  if (phase === 'approach') {
    send(base, { move: 'none', jump: false });
    const dx = b.x - r.x;
    if (Math.abs(dx) > 30) {
      send(rider, { move: dx > 0 ? 'right' : 'left', jump: false });
    } else if (r.onGround && Math.abs(r.vx) < 0.5 && Math.abs(dx) <= 26) {
      send(rider, { move: 'none', jump: true });
    } else {
      send(rider, { move: 'none', jump: false });
    }
    if (r.supportId === b.id) {
      phase = 'mount';
      mountedAt = now;
      console.log(`[stack] mounted at x=${r.x.toFixed(1)}`);
    }
  } else if (phase === 'mount') {
    send(base, { move: 'none', jump: false });
    send(rider, { move: 'none', jump: false });
    if (now - mountedAt > 1000) { phase = 'carry'; phaseAt = now; }
  } else if (phase === 'carry') {
    // Base walks right to the gate wall; the rider rides along.
    // Base jumps over goombas / gaps on the way, otherwise a hit would
    // knock the tower apart mid-carry (rider re-mounts are not retried).
    const st = base.state;
    const probeX = b.x + 34;
    const feetY = b.y + 36;
    const gapAhead = b.onGround && !st.platforms.some((pl) => probeX > pl.x && probeX < pl.x + pl.w && pl.y >= feetY && pl.y - feetY < 140);
    const enemyNear = st.enemies.some((e) => e.alive && Math.abs(e.x - b.x) < 70 && Math.abs(e.y - b.y) < 40);
    send(base, { move: 'right', jump: b.onGround && (gapAhead || enemyNear) });
    send(rider, { move: 'none', jump: false });
    if (b.x >= 1115) {
      console.log(`[carry] tower at the gate wall: base x=${b.x.toFixed(1)}, rider x=${r.x.toFixed(1)}`);
      phase = 'jumpTest';
      jumpTestStart = now;
      phaseAt = now;
    }
  } else if (phase === 'jumpTest') {
    // Rider jumps off the head, straight up and drifting right, for 6 s.
    // The tower is at the wall: any rightward crossing while the gate is
    // closed is a bypass. Base stays still.
    send(base, { move: 'none', jump: false });
    const t = now - jumpTestStart;
    const move = t % 2000 < 1000 ? 'right' : 'none'; // alternate drift / straight up
    send(rider, { move, jump: true }); // hold jump: repeated full jumps
    if (now - phaseAt > 6000) phase = 'done';
  } else {
    send(base, { move: 'none', jump: false });
    send(rider, { move: 'none', jump: false });
  }
}, 50);

setTimeout(() => {
  clearInterval(loop);
  base.ws.close();
  rider.ws.close();
  console.log('--- gate bypass test result ---');
  console.log(`max rider x   : ${maxRiderX.toFixed(1)} (wall is 1122 = GATE.x - 28; must never pass it while closed)`);
  console.log(`rider apex    : feet reached y=${minRiderFeetY.toFixed(1)} (above GATE.y=380 — the old height check would have let this cross)`);
  console.log(`gate opened   : ${gateOpened} (must stay false — only 1 player, and the tower is past the plate)`);
  const ok = maxRiderX <= 1123 && !gateOpened;
  console.log(ok ? 'PASS' : 'FAIL');
  process.exit(ok ? 0 : 1);
}, DURATION_MS);
