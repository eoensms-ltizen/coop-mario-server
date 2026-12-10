// test_client.js — smoke test for coop-mario-server.
// Joins as a bot, plays with the rule-based decide() for 10 seconds,
// prints ticks received / coins collected, sends one chat message,
// and checks that the chat comes back (broadcast works).
// Run: node test_client.js   (server must already be running on :3001)

const WebSocket = require('ws');
const { decide } = require('./ai_client');

const SERVER_URL = process.env.SERVER_URL || 'ws://localhost:3001';
const DURATION_MS = 10_000;

const ws = new WebSocket(SERVER_URL);
let playerId = null;
let ticks = 0;
let firstTick = null;
let lastTick = null;
let maxX = 0;
let coins = 0;
let chatSeen = false;
let chatSent = false;

ws.on('open', () => ws.send(JSON.stringify({ type: 'join', name: 'TestBot' })));
ws.on('message', (raw) => {
  const msg = JSON.parse(raw.toString());
  if (msg.type === 'joined') {
    playerId = msg.playerId;
    console.log(`joined as ${playerId}`);
    ws.send(JSON.stringify({ type: 'chat', text: '테스트 중이야!' }));
    chatSent = true;
    return;
  }
  if (msg.type === 'chat' && msg.text === '테스트 중이야!') chatSeen = true;
  if (msg.type === 'state') {
    ticks += 1;
    if (firstTick === null) firstTick = msg.tick;
    lastTick = msg.tick;
    const me = msg.players.find((p) => p.id === playerId);
    if (!me) return;
    maxX = Math.max(maxX, me.x);
    coins = me.coins;
    ws.send(JSON.stringify({ type: 'action', ...decide(msg, me) }));
  }
});
ws.on('error', (e) => { console.error('FAIL: ws error', e.message); process.exit(1); });

setTimeout(() => {
  ws.close();
  const rate = ticks / (DURATION_MS / 1000);
  console.log('--- test result ---');
  console.log(`ticks received : ${ticks} (first=${firstTick}, last=${lastTick}, ~${rate.toFixed(1)}/s, expect ~20/s)`);
  console.log(`max x reached  : ${maxX} (spawn 40, goal 1520 — moving right = bot works)`);
  console.log(`coins collected: ${coins}`);
  console.log(`chat sent      : ${chatSent}, chat broadcast seen: ${chatSeen}`);
  const ok = ticks >= 150 && maxX > 200 && chatSeen;
  console.log(ok ? 'PASS' : 'FAIL');
  process.exit(ok ? 0 : 1);
}, DURATION_MS);
