// jump_test.js — clean jump measurement for the 2x speed pass.
// A single bot stands still on flat ground, holds jump for 18 ticks
// (full jump), and reports the apex height and round-trip airtime.
// Physics: JUMP_VY=-20, GRAVITY=1.4 -> apex = 20^2/(2*1.4) ≈ 143px,
// rise ≈ 14 ticks, round trip ≈ 28 ticks (≈1.4s).
// Run: node jump_test.js   (server must already be running on :3001)
const WebSocket = require('ws');

const SERVER_URL = process.env.SERVER_URL || 'ws://localhost:3001';
const ws = new WebSocket(SERVER_URL);
let playerId = null;
let started = false;
let jumping = false;
let jumpTicks = 0;
let minY = Infinity;
let takeoffTick = null;
let landTick = null;
let maxSpeedBeforeJump = 0;

ws.on('open', () => ws.send(JSON.stringify({ type: 'join', name: 'JumpBot' })));
ws.on('message', (raw) => {
  const msg = JSON.parse(raw.toString());
  if (msg.type === 'joined') {
    playerId = msg.playerId;
    ws.send(JSON.stringify({ type: 'ready' }));
    return;
  }
  if (msg.type !== 'state') return;
  const me = msg.players.find((p) => p.id === playerId);
  if (!me || msg.phase !== 'playing') { ws.send(JSON.stringify({ type: 'action', move: 'none', jump: false })); return; }
  if (!started) {
    // Wait until settled on the ground, then jump once.
    if (me.onGround && Math.abs(me.vx) < 0.5) { started = true; jumping = true; }
    ws.send(JSON.stringify({ type: 'action', move: 'none', jump: false }));
    return;
  }
  if (jumping) {
    jumpTicks += 1;
    minY = Math.min(minY, me.y);
    if (takeoffTick === null && me.y < 500) takeoffTick = msg.tick;
    // Hold jump for 18 ticks (full jump), then release and wait to land.
    const hold = jumpTicks <= 18;
    ws.send(JSON.stringify({ type: 'action', move: 'none', jump: hold }));
    if (takeoffTick !== null && me.onGround && me.y >= 503 && jumpTicks > 20) {
      landTick = msg.tick;
      jumping = false;
      const apex = 504 - minY;
      const airtime = landTick - takeoffTick;
      console.log('--- jump test result ---');
      console.log(`apex height : ${apex.toFixed(1)}px (expect ~143px: 20^2/(2*1.4))`);
      console.log(`airtime     : ${airtime} ticks = ${(airtime * 0.05).toFixed(2)}s (expect ~28 ticks / ~1.4s)`);
      console.log(`rise time   : ~${(20 / 1.4).toFixed(1)} ticks (was ~20 ticks at v=-14, g=0.7)`);
      const ok = apex > 125 && apex < 165 && airtime >= 22 && airtime <= 34;
      console.log(ok ? 'PASS' : 'FAIL');
      ws.close();
      process.exit(ok ? 0 : 1);
    }
    return;
  }
  ws.send(JSON.stringify({ type: 'action', move: 'none', jump: false }));
});
ws.on('error', (e) => { console.error('FAIL: ws error', e.message); process.exit(1); });
setTimeout(() => { console.error('TIMEOUT: jump never completed'); process.exit(1); }, 15000);
