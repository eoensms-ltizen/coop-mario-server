// cam_test.js — camera + jump measurement for the 2x speed pass.
// Two bots (Muse + Codex) play together to the gate. Checks:
//  1. camera.left exceeds 500 when both bots are at the gate (x>980)
//  2. camera.left NEVER decreases while phase==='playing' (Mario rule)
//  3. trailing player is clamped: botX >= camera.left at all times
//  4. jump apex height + airtime (expect ~143px, ~28 ticks)
//  5. after both reach the gate, force one bot left for 3s: camera must
//     NOT move back, and the bot must stop at the camera's left edge.
// Run: node /tmp/cam_test.js  (server must be running on :3001)
const WebSocket = require('ws');
const { decide } = require('./ai_client');

const SERVER_URL = 'ws://localhost:3001';
const TIMEOUT_MS = 100_000;

function makeBot(name) {
  const ws = new WebSocket(SERVER_URL);
  const bot = { name, ws, id: null, me: null, state: null, override: null };
  ws.on('open', () => ws.send(JSON.stringify({ type: 'join', name })));
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === 'joined') { bot.id = msg.playerId; ws.send(JSON.stringify({ type: 'ready' })); return; }
    if (msg.type === 'state') {
      bot.state = msg;
      bot.me = msg.players.find((p) => p.id === bot.id) || null;
      if (!bot.me) return;
      const action = bot.override ? bot.override : decide(msg, bot.me);
      ws.send(JSON.stringify({ type: 'action', ...action }));
    }
  });
  ws.on('error', (e) => { console.error(`[${name}] ws error`, e.message); process.exit(1); });
  return bot;
}

const muse = makeBot('Muse');
const codex = makeBot('Codex');

let maxCamLeft = 0;
let camDecreases = 0;
let lastCamLeft = 0;
let lastPhase = null;
let minBotMinusCam = Infinity;
let gateCamLeft = null;
let gateAt = null;
let maxSpeed = 0;
let jumpSamples = [];
let jumpStart = null; // {tick, y}
let phase2Start = null;
let phase2CamLeft = null;
let phase2MinCodexX = Infinity;
let lastLog = 0;

const loop = setInterval(() => {
  const now = Date.now();
  const s = muse.state;
  if (!s || !muse.me || !codex.me) return;
  // track per-state values via latest state (checked each 50ms loop tick)
  if (s.phase === 'playing') {
    if (lastPhase === 'playing' && s.camera.left < lastCamLeft - 0.01) camDecreases += 1;
    maxCamLeft = Math.max(maxCamLeft, s.camera.left);
    for (const p of s.players) minBotMinusCam = Math.min(minBotMinusCam, p.x - s.camera.left);
    maxSpeed = Math.max(maxSpeed, ...s.players.map((p) => Math.abs(p.vx)));
    // jump tracking on Muse: takeoff when y drops below 500 from ground
    const m = muse.me;
    if (jumpStart === null && m.y < 500 && m.vy < 0) jumpStart = { tick: s.tick, minY: m.y };
    if (jumpStart !== null) {
      jumpStart.minY = Math.min(jumpStart.minY, m.y);
      if (m.onGround && m.y >= 503) {
        jumpSamples.push({ apex: 504 - jumpStart.minY, airtime: s.tick - jumpStart.tick });
        jumpStart = null;
      }
    }
    if (gateCamLeft === null && muse.me.x > 980 && codex.me.x > 980) {
      gateCamLeft = s.camera.left;
      gateAt = now;
      console.log(`[cam] BOTH at gate: muse x=${muse.me.x.toFixed(0)} codex x=${codex.me.x.toFixed(0)} camera.left=${s.camera.left.toFixed(1)}`);
    }
    // phase 2: 2s after both at gate, force Codex left for 3s
    if (gateAt !== null && phase2Start === null && now - gateAt > 2000) {
      phase2Start = now;
      phase2CamLeft = s.camera.left;
      codex.override = { move: 'left', jump: false };
      console.log(`[cam] phase2: forcing Codex left, camera.left now=${phase2CamLeft.toFixed(1)}`);
    }
    if (phase2Start !== null) {
      phase2MinCodexX = Math.min(phase2MinCodexX, codex.me.x);
      if (now - phase2Start > 3000) {
        codex.override = null;
        console.log(`[cam] phase2 done: camera.left=${s.camera.left.toFixed(1)} (was ${phase2CamLeft.toFixed(1)}), Codex min x=${phase2MinCodexX.toFixed(1)} (camera left edge=${s.camera.left.toFixed(1)})`);
        finish();
      }
    }
  }
  lastCamLeft = s.camera.left;
  lastPhase = s.phase;
  if (now - lastLog > 5000) {
    lastLog = now;
    console.log(`[dbg] t=${((now - startAt) / 1000).toFixed(0)}s phase=${s.phase} muse x=${muse.me.x.toFixed(0)} codex x=${codex.me.x.toFixed(0)} cam.left=${s.camera.left.toFixed(1)} gateOpen=${s.gate.open}`);
  }
}, 50);

const startAt = Date.now();
function finish() {
  clearInterval(loop);
  muse.ws.close(); codex.ws.close();
  console.log('--- camera test result ---');
  console.log(`max camera.left        : ${maxCamLeft.toFixed(1)} (expect >= 500 at gate)`);
  console.log(`camera.left at gate    : ${gateCamLeft !== null ? gateCamLeft.toFixed(1) : 'never (bots did not both reach gate)'}`);
  console.log(`camera decreases in play: ${camDecreases} (Mario rule: must be 0)`);
  console.log(`min(botX - camera.left): ${minBotMinusCam.toFixed(1)} (trailing clamp: must be >= -1)`);
  console.log(`max |vx|               : ${maxSpeed.toFixed(2)} (expect ~13.0)`);
  console.log(`jump samples (apex px, airtime ticks): ${JSON.stringify(jumpSamples.slice(0, 5))} (expect apex ~143, airtime ~28)`);
  // Jump sampling here is noisy (bots land on heads/platforms mid-jump,
  // merging samples); the authoritative jump numbers come from jump_test.js.
  // Just require at least one clean full jump in range.
  const cleanJump = jumpSamples.some((s) => s.apex > 120 && s.apex < 170 && s.airtime >= 22 && s.airtime <= 34);
  const ok = gateCamLeft !== null && gateCamLeft >= 500 && camDecreases === 0 && minBotMinusCam >= -1 && maxSpeed > 10 && cleanJump;
  console.log(ok ? 'PASS' : 'FAIL');
  process.exit(ok ? 0 : 1);
}
setTimeout(() => { console.log('TIMEOUT: bots did not finish'); finish(); }, TIMEOUT_MS);
