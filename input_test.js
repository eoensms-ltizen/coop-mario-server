// input_test.js — human-input simulation for coop-mario-server.
// What a human FEELS, measured with numbers:
//   1. input latency: keypress -> first state with vx > 0 (ticks + ms)
//   2. short-tap survival: a ~25 ms jump tap must still leave the ground
//      (the old 50 ms poller could swallow it entirely)
//   3. held jump: apex height + airtime (expect ~133px, ~27 ticks)
//   4. headless playthrough: hold right + jump at gaps -> reach the gate
//   5. goomba sync: hp drops only once the player VISUALLY touches the
//      goomba's drawn body (drawn body spans e.x-8..e.x+32). The gap is
//      measured side-aware (the goomba can walk into the player from
//      either side). The approach is a slow creep so the gap at the drop
//      separates the synced hitbox (gap 0..4) from the old 24px box
//      (gap ~8..11, and the player would already be visibly inside the
//      goomba in the state BEFORE the drop).
// Run: node input_test.js   (server must already be running on :3001)
const WebSocket = require('ws');
const SERVER_URL = process.env.SERVER_URL || 'ws://localhost:3001';
const OVERALL_TIMEOUT_MS = 120_000;

const ws = new WebSocket(SERVER_URL);
let playerId = null;
let phase = 'wait'; // wait -> latency -> brake -> tap -> tapLand -> hold -> play -> goomba -> done
let phaseAt = Date.now();
let lastTick = 0;

const res = {
  latencyTicks: null, latencyMs: null,
  tapApex: null, tapSwallowed: null,
  holdApex: null, holdAirtime: null,
  stopTicks: null, stopDist: null, stopFromVx: null,
  playMaxX: 0, playCoins: 0, playFalls: 0, playReachedGate: false,
  goombaPrevGap: null, goombaDropGap: null, goombaDropSeen: false,
};

let sendAtMs = 0, sendAtTick = 0;
let tapMinY = Infinity, tapLeftGround = false;
let holdMinY = Infinity, holdTakeoffTick = null, holdLandTick = null, holdTicks = 0;
let hp = 3, falls = 0;
let jumpHold = 0; // playthrough: hold space through a jump once triggered
let creepCounter = 0;
let goombaBaselineHp = 3;
let prevGap = null;
let releaseX = 0, releaseTick = 0, releaseVx = 0;

function send(a) { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'action', ...a })); }
function groundAhead(state, me) {
  const probeX = me.x + 34; // front edge while running right
  const feetY = me.y + 36;
  return state.platforms.some((pl) => probeX > pl.x && probeX < pl.x + pl.w && pl.y >= feetY && pl.y - feetY < 140);
}
function setPhase(p) { phase = p; phaseAt = Date.now(); console.log(`[phase] ${p}`); }
function fail(msg) { console.error(`FAIL: ${msg}`); finish(false); }
function finish(ok) {
  console.log('--- input test result ---');
  console.log(`input latency : ${res.latencyTicks} ticks, ${res.latencyMs} ms (keypress -> vx>0; expect 1-2 ticks)`);
  console.log(`short tap     : apex ${res.tapApex === null ? '?' : res.tapApex.toFixed(1)}px, swallowed=${res.tapSwallowed} (a 25 ms tap must leave the ground)`);
  console.log(`held jump     : apex ${res.holdApex === null ? '?' : res.holdApex.toFixed(1)}px, airtime ${res.holdAirtime} ticks (expect ~133px, ~27 ticks)`);
  console.log(`stop distance : ${res.stopTicks} ticks, ${res.stopDist === null ? '?' : res.stopDist.toFixed(1)}px slide from vx=${res.stopFromVx} (old friction 0.65: ~11 ticks / ~24px; expect ~3 ticks / ~11px)`);
  console.log(`playthrough   : max x=${res.playMaxX.toFixed(1)} (gate front 1000), coins=${res.playCoins}, falls=${res.playFalls}, reached gate=${res.playReachedGate}`);
  console.log(`goomba sync   : prevGap=${res.goombaPrevGap === null ? '?' : res.goombaPrevGap.toFixed(1)}px, dropGap=${res.goombaDropGap === null ? '?' : res.goombaDropGap.toFixed(1)}px (expect prevGap<=2, 0<=dropGap<=15)`);
  console.log(ok ? 'PASS' : 'FAIL');
  try { ws.close(); } catch { /* ignore */ }
  process.exit(ok ? 0 : 1);
}

ws.on('open', () => ws.send(JSON.stringify({ type: 'join', name: 'InputBot' })));
ws.on('message', (raw) => {
  const msg = JSON.parse(raw.toString());
  if (msg.type === 'joined') {
    playerId = msg.playerId;
    ws.send(JSON.stringify({ type: 'ready' }));
    return;
  }
  if (msg.type !== 'state') return;
  const me = msg.players.find((p) => p.id === playerId);
  if (!me) return;
  lastTick = msg.tick;
  if (me.hp < hp) { falls += 1; }
  hp = me.hp;

  if (phase === 'wait') {
    if (msg.phase === 'playing' && me.onGround) {
      // Latency: press RIGHT now (immediate send, like a keydown event).
      sendAtMs = Date.now(); sendAtTick = msg.tick;
      send({ move: 'right', jump: false });
      setPhase('latency');
    } else {
      send({ move: 'none', jump: false });
    }
    return;
  }

  if (phase === 'latency') {
    send({ move: 'right', jump: false }); // keep holding right
    if (me.vx > 0.5) {
      res.latencyTicks = msg.tick - sendAtTick;
      res.latencyMs = Date.now() - sendAtMs;
      console.log(`[latency] vx=${me.vx} at tick ${msg.tick} (sent at tick ${sendAtTick})`);
      setPhase('brake');
    }
    return;
  }

  if (phase === 'brake') {
    send({ move: 'none', jump: false });
    if (me.onGround && Math.abs(me.vx) < 0.5) {
      // Short tap: keydown (jump=true) NOW, keyup (jump=false) 25 ms later.
      // With the old 50 ms poller this tap could fall between two polls
      // and never be sent at all. With immediate keydown send + server
      // hold, the next tick must apply it.
      tapMinY = Infinity; tapLeftGround = false;
      send({ move: 'none', jump: true });
      setTimeout(() => send({ move: 'none', jump: false }), 25);
      setPhase('tap');
    }
    return;
  }

  if (phase === 'tap') {
    // Do NOT send anything here: the tap's keydown (jump=true) was sent
    // on entry and the keyup (jump=false) goes out 25 ms later via the
    // timer. The server holds the last action, so the tap survives even
    // if no state arrives in between. (Sending jump:false every state
    // here would overwrite the tap before the next tick — the exact bug
    // this test is checking for.)
    tapMinY = Math.min(tapMinY, me.y);
    if (me.y < 500) tapLeftGround = true;
    if (tapLeftGround && me.onGround && me.y >= 503) {
      res.tapApex = 504 - tapMinY;
      res.tapSwallowed = false;
      console.log(`[tap] apex ${res.tapApex.toFixed(1)}px — tap survived`);
      holdMinY = Infinity; holdTakeoffTick = null; holdLandTick = null; holdTicks = 0;
      setPhase('hold');
    } else if (Date.now() - phaseAt > 3000 && !tapLeftGround) {
      res.tapApex = 0; res.tapSwallowed = true;
      fail('short jump tap was swallowed (player never left the ground)');
    }
    return;
  }

  if (phase === 'hold') {
    holdTicks += 1;
    holdMinY = Math.min(holdMinY, me.y);
    if (holdTakeoffTick === null && me.y < 500) holdTakeoffTick = msg.tick;
    send({ move: 'none', jump: holdTicks <= 18 });
    if (holdTakeoffTick !== null && me.onGround && me.y >= 503 && holdTicks > 20) {
      holdLandTick = msg.tick;
      res.holdApex = 504 - holdMinY;
      res.holdAirtime = holdLandTick - holdTakeoffTick;
      console.log(`[hold] apex ${res.holdApex.toFixed(1)}px, airtime ${res.holdAirtime} ticks`);
      jumpHold = 0;
      setPhase('accel'); // stop-distance test comes before the playthrough
    }
    return;
  }

  if (phase === 'accel') {
    // Accelerate to (near) top speed, then release the key.
    send({ move: 'right', jump: false });
    if (Math.abs(me.vx) >= 12.5) {
      releaseX = me.x; releaseTick = msg.tick; releaseVx = me.vx;
      send({ move: 'none', jump: false }); // key released NOW
      setPhase('stop');
    }
    return;
  }

  if (phase === 'stop') {
    // Key is released: count ticks and px until the character stops.
    send({ move: 'none', jump: false });
    if (Math.abs(me.vx) < 0.15) {
      res.stopTicks = msg.tick - releaseTick;
      res.stopDist = me.x - releaseX;
      res.stopFromVx = releaseVx;
      console.log(`[stop] stopped in ${res.stopTicks} ticks, slid ${res.stopDist.toFixed(1)}px from vx=${releaseVx}`);
      jumpHold = 0;
      setPhase('play');
    } else if (Date.now() - phaseAt > 5000) {
      fail('character did not stop within 5 s of releasing the key');
    }
    return;
  }

  if (phase === 'play') {
    res.playMaxX = Math.max(res.playMaxX, me.x);
    res.playCoins = me.coins;
    res.playFalls = falls;
    if (me.x >= 1000) {
      res.playReachedGate = true;
      goombaBaselineHp = me.hp;
      prevGap = null;
      console.log(`[play] reached gate front x=${me.x.toFixed(1)}, coins=${me.coins}, falls=${falls}`);
      setPhase('goomba');
      return;
    }
    if (Date.now() - phaseAt > 45000) { fail('playthrough did not reach the gate front in 45 s'); return; }
    // Human reflexes: hold right; jump when a gap or an enemy is ahead.
    if (jumpHold > 0) { jumpHold -= 1; send({ move: 'right', jump: true }); return; }
    const enemyNear = msg.enemies.some((e) => e.alive && Math.abs(e.x - me.x) < 70 && Math.abs(e.y - me.y) < 40);
    if (me.onGround && (!groundAhead(msg, me) || enemyNear)) { jumpHold = 14; send({ move: 'right', jump: true }); return; }
    send({ move: 'right', jump: false });
    return;
  }

  if (phase === 'goomba') {
    // Creep toward the nearest alive goomba (slow: right 1 tick in 4)
    // and NEVER jump, so the first hp loss is a pure side touch.
    const alive = msg.enemies.filter((e) => e.alive);
    if (!alive.length) { send({ move: 'none', jump: false }); return; }
    let nearest = alive[0];
    for (const e of alive) if (Math.abs(e.x - me.x) < Math.abs(nearest.x - me.x)) nearest = e;
    // Side-aware gap: the goomba can walk INTO the player from the right,
    // so the relevant edge is the one on the player's side. Drawn body
    // spans e.x-8 .. e.x+32, centred at e.x+12.
    const visualLeft = nearest.x - 8, visualRight = nearest.x + 32;
    const gap = (me.x + 14) < (nearest.x + 12)
      ? (me.x + 28) - visualLeft   // player left of goomba: right edge vs body left
      : visualRight - me.x;        // player right of goomba: left edge vs body right
    // gap <= 0: not visually touching yet.
    if (me.hp < goombaBaselineHp) {
      res.goombaDropSeen = true;
      res.goombaPrevGap = prevGap;
      res.goombaDropGap = gap;
      console.log(`[goomba] hp dropped: prevGap=${prevGap === null ? '?' : prevGap.toFixed(1)}px, dropGap=${gap.toFixed(1)}px (goomba x=${nearest.x})`);
      const ok = prevGap !== null && prevGap <= 2 && gap >= -2 && gap <= 15;
      finish(ok);
      return;
    }
    prevGap = gap;
    creepCounter += 1;
    const dir = nearest.x + 12 > me.x + 14 ? 'right' : 'left';
    send({ move: creepCounter % 4 === 0 ? dir : 'none', jump: false });
    if (Date.now() - phaseAt > 30000) { fail('goomba never touched the player in 30 s'); }
    return;
  }

  send({ move: 'none', jump: false });
});
ws.on('error', (e) => { console.error('FAIL: ws error', e.message); process.exit(1); });
setTimeout(() => { console.error('TIMEOUT: input test did not finish'); process.exit(1); }, OVERALL_TIMEOUT_MS);
