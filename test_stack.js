// test_stack.js — player-stacking test for coop-mario-server.
// Two bots: "Base" stands still, "Rider" walks over and jumps onto Base's
// head, then Base walks right and the Rider must be carried along.
// Verifies: (1) landing on a head sets supportId + onGround,
//           (2) the rider's x follows the base's x while carried,
//           (3) the rider can jump off again.
// Run: node test_stack.js   (server must already be running on :3001)

const WebSocket = require('ws');

const SERVER_URL = process.env.SERVER_URL || 'ws://localhost:3001';
const DURATION_MS = 30_000;

function makeBot(name) {
  const ws = new WebSocket(SERVER_URL);
  const bot = { name, ws, id: null, ready: false, me: null, state: null };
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

let phase = 'approach'; // approach -> mount -> carry -> dismount -> done
let phaseAt = Date.now();
let mountedAt = null;
let carryStartX = null;
let carryEndX = null;
let carryRiderStartX = null;
let carryRiderEndX = null;
let maxRiderY = null; // rider standing on head: y should be base.y - 36

function send(bot, action) {
  if (bot.ws.readyState === 1) bot.ws.send(JSON.stringify({ type: 'action', ...action }));
}

let lastDebug = 0;
const loop = setInterval(() => {
  const now = Date.now();
  const b = base.me, r = rider.me;
  if (b && r && now - lastDebug > 2000) {
    lastDebug = now;
    console.log(`[dbg] phase=${phase} base x=${b.x.toFixed(1)} y=${b.y} | rider x=${r.x.toFixed(1)} y=${r.y} vx=${r.vx} onGround=${r.onGround} support=${r.supportId} serverPhase=${base.state.phase}`);
  }
  if (!b || !r || !base.state || base.state.phase !== 'playing') {
    send(base, { move: 'none', jump: false });
    send(rider, { move: 'none', jump: false });
    return;
  }
  if (phase === 'approach') {
    // Walk toward Base until close, brake to a stop, then jump straight up
    // so the Rider falls back down onto Base's head. Jumping at full speed
    // would fly straight over the head (airtime ~28 ticks at 13 px/tick).
    send(base, { move: 'none', jump: false });
    const dx = b.x - r.x; // >0: Base is right of Rider
    if (Math.abs(dx) > 30) {
      send(rider, { move: dx > 0 ? 'right' : 'left', jump: false });
    } else if (r.onGround && Math.abs(r.vx) < 0.5 && Math.abs(dx) <= 26) {
      send(rider, { move: 'none', jump: true }); // stopped & aligned: straight-up jump
    } else {
      send(rider, { move: 'none', jump: false }); // brake / falling: let it land
    }
    if (r.supportId === b.id) {
      phase = 'mount';
      mountedAt = now;
      console.log(`[stack] mounted: rider y=${r.y}, base y=${b.y} (rider should be base.y-36=${b.y - 36})`);
    }
  } else if (phase === 'mount') {
    // Settle for 1s, then Base starts walking right.
    send(base, { move: 'none', jump: false });
    send(rider, { move: 'none', jump: false });
    if (r.supportId === b.id) maxRiderY = r.y;
    if (now - mountedAt > 1000) {
      phase = 'carry';
      phaseAt = now;
      carryStartX = b.x;
      carryRiderStartX = r.x;
      console.log(`[stack] carry start: base x=${b.x}, rider x=${r.x}`);
    }
  } else if (phase === 'carry') {
    // Base walks right, jumping gaps and goombas on the way — without
    // the jump the base walks off the first gap (x 400-480) and falls
    // into the pit, dragging the rider down with it. (The old input-drop
    // bug made the base run at ~half speed, so it never reached the gap
    // in 2.5 s and the test passed by accident.)
    const st = base.state;
    const probeX = b.x + 34;
    const feetY = b.y + 36;
    const gapAhead = b.onGround && !st.platforms.some((pl) => probeX > pl.x && probeX < pl.x + pl.w && pl.y >= feetY && pl.y - feetY < 140);
    const enemyNear = st.enemies.some((e) => e.alive && Math.abs(e.x - b.x) < 70 && Math.abs(e.y - b.y) < 40);
    send(base, { move: 'right', jump: b.onGround && (gapAhead || enemyNear) });
    send(rider, { move: 'none', jump: false });
    if (now - phaseAt > 2500) {
      carryEndX = b.x;
      carryRiderEndX = r.x;
      console.log(`[stack] carry end: base x=${b.x} (moved ${(b.x - carryStartX).toFixed(1)}), rider x=${r.x} (moved ${(r.x - carryRiderStartX).toFixed(1)}), rider supportId=${r.supportId}`);
      phase = 'dismount';
      phaseAt = now;
    }
  } else if (phase === 'dismount') {
    // Rider jumps off sideways so it lands on the GROUND (not back on the head).
    send(base, { move: 'none', jump: false });
    if (r.supportId !== null) send(rider, { move: 'right', jump: true });
    else send(rider, { move: 'none', jump: false });
    if (r.supportId === null && r.onGround && r.y > 490 && now - phaseAt > 500) {
      console.log(`[stack] dismounted: rider on ground at x=${r.x} y=${r.y}, supportId=${r.supportId}`);
      phase = 'done';
    }
  } else {
    send(base, { move: 'none', jump: false });
    send(rider, { move: 'none', jump: false });
  }
}, 50);

setTimeout(() => {
  clearInterval(loop);
  base.ws.close();
  rider.ws.close();
  const baseMoved = carryEndX !== null ? carryEndX - carryStartX : 0;
  const riderMoved = carryRiderEndX !== null ? carryRiderEndX - carryRiderStartX : 0;
  const mounted = mountedAt !== null;
  const carried = mounted && baseMoved > 50 && Math.abs(riderMoved - baseMoved) < 15;
  const dismounted = phase === 'done';
  console.log('--- test result (stacking) ---');
  console.log(`mounted on head : ${mounted} (rider y on head was ${maxRiderY})`);
  console.log(`base moved      : ${baseMoved.toFixed(1)}px right during carry`);
  console.log(`rider moved     : ${riderMoved.toFixed(1)}px (should track base within 15px)`);
  console.log(`carried together: ${carried}`);
  console.log(`jumped off      : ${dismounted}`);
  const ok = mounted && carried && dismounted;
  console.log(ok ? 'PASS' : 'FAIL');
  process.exit(ok ? 0 : 1);
}, DURATION_MS);
