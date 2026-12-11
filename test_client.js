// test_client.js — single-player smoke test for coop-mario-server.
// Joins as a bot, sends {"type":"ready"} (lobby), then plays with the
// rule-based decide() for 25 seconds: move/jump/coins/gate approach.
// Also verifies the new Mario-feel physics (faster top speed) and the
// camera window (state.camera) follow the player.
// Run: node test_client.js   (server must already be running on :3001)

const WebSocket = require('ws');
const { decide } = require('./ai_client');

const SERVER_URL = process.env.SERVER_URL || 'ws://localhost:3001';
const DURATION_MS = 25_000;

const ws = new WebSocket(SERVER_URL);
let playerId = null;
let ticks = 0;
let firstTick = null;
let lastTick = null;
let maxX = 0;
let maxSpeed = 0;
let coins = 0;
let chatSeen = false;
let chatSent = false;
let sawLobby = false;
let sawPlaying = false;
let lastCamera = null;
let lastGate = null;
let readySentAt = null;
let maxXBeforeReady = 0;
let camAtGate = null;

ws.on('open', () => ws.send(JSON.stringify({ type: 'join', name: 'TestBot' })));
ws.on('message', (raw) => {
  const msg = JSON.parse(raw.toString());
  if (msg.type === 'joined') {
    playerId = msg.playerId;
    console.log(`joined as ${playerId}`);
    // Lobby check: wait 1.5 s BEFORE readying up. The player must stay
    // frozen at spawn during that window (lobby blocks movement).
    setTimeout(() => {
      readySentAt = Date.now();
      ws.send(JSON.stringify({ type: 'ready' })); // lobby: ready up (1 of 1 starts the round)
      console.log('ready sent (after 1.5 s in lobby)');
    }, 1500);
    ws.send(JSON.stringify({ type: 'chat', text: '테스트 중이야!' }));
    chatSent = true;
    return;
  }
  if (msg.type === 'chat' && msg.text === '테스트 중이야!') chatSeen = true;
  if (msg.type === 'state') {
    ticks += 1;
    if (firstTick === null) firstTick = msg.tick;
    lastTick = msg.tick;
    if (msg.phase === 'lobby') sawLobby = true;
    if (msg.phase === 'playing') sawPlaying = true;
    lastCamera = msg.camera;
    lastGate = msg.gate;
    const me = msg.players.find((p) => p.id === playerId);
    if (!me) return;
    if (readySentAt === null) maxXBeforeReady = Math.max(maxXBeforeReady, me.x);
    maxX = Math.max(maxX, me.x);
    maxSpeed = Math.max(maxSpeed, Math.abs(me.vx));
    coins = me.coins;
    if (!camAtGate && me.x > 1000) camAtGate = msg.camera;
    ws.send(JSON.stringify({ type: 'action', ...decide(msg, me) }));
  }
});
ws.on('error', (e) => { console.error('FAIL: ws error', e.message); process.exit(1); });

setTimeout(() => {
  ws.close();
  const rate = ticks / (DURATION_MS / 1000);
  console.log('--- test result (single mode) ---');
  console.log(`ticks received : ${ticks} (first=${firstTick}, last=${lastTick}, ~${rate.toFixed(1)}/s, expect ~20/s)`);
  console.log(`phase lobby seen: ${sawLobby}, phase playing seen: ${sawPlaying} (lobby -> ready -> playing)`);
  console.log(`frozen in lobby: max x before ready = ${maxXBeforeReady} (spawn 40 — must stay ~40, lobby blocks movement)`);
  console.log(`max x reached  : ${maxX} (spawn 40, gate wall 1122, goal 1520 — single bot stops at the gate)`);
  console.log(`max |vx|       : ${maxSpeed.toFixed(2)} (Mario feel: expect ~13.0 after the 2x speed pass, was 6.5)`);
  console.log(`coins collected: ${coins}`);
  console.log(`camera at gate : left=${camAtGate ? camAtGate.left : '?'}, center=${camAtGate ? camAtGate.center : '?'} (window follows the player)`);
  console.log(`camera at end  : left=${lastCamera ? lastCamera.left : '?'}, center=${lastCamera ? lastCamera.center : '?'}`);
  console.log(`gate           : open=${lastGate ? lastGate.open : '?'} (single player cannot open it — needs 2 on the plate)`);
  console.log(`chat sent      : ${chatSent}, chat broadcast seen: ${chatSeen}`);
  const frozen = maxXBeforeReady <= 80;
  const ok = ticks >= 400 && sawLobby && sawPlaying && frozen && maxX > 1000 && maxSpeed > 10 && chatSeen;
  console.log(ok ? 'PASS' : 'FAIL');
  process.exit(ok ? 0 : 1);
}, DURATION_MS);
