// openai_client.js — ChatGPT (OpenAI API) player for coop-mario-server.
//
// IMPORTANT — read this first:
//   ChatGPT 본체(채팅창, chatgpt.com)는 직접 WebSocket에 붙을 수 없습니다.
//   채팅창에는 소켓을 열고 20Hz로 상태를 주고받는 실행 환경이 없습니다.
//   그래서 ChatGPT가 플레이어로 붙는 경로는 두 가지뿐입니다:
//     1. API 경로 (이 파일): OPENAI_API_KEY로 GPT-4o-mini 같은 빠른 모델을
//        호출해서, 500ms마다 상태 JSON을 보내고 {move, jump, chat} JSON만
//        받아오는 클라이언트를 돌립니다. 모델이 곧 플레이어입니다.
//     2. 에이전트 하네스 경로: Codex / Claude Code 같은 에이전트가 이 파일
//        (또는 ai_client.js)을 실행해서 대신 접속합니다. 에이전트 본체가
//        소켓을 직접 여는 것이 아니라, 이 클라이언트 프로그램을 돌리는
//        방식으로 참여합니다.
//
// 반응속도 설계는 ai_client.js와 같은 하이브리드 구조입니다:
//   - PLANNER (500ms마다, OpenAI API): {move, jump, goal, chat} JSON을 받음.
//   - CONTROLLER (50ms마다, 규칙): 구멍/적 앞에서는 플래너와 무관하게 점프.
//   LLM이 느려져도 캐릭터가 멈추지 않습니다. (자세한 설명은 ai_client.js
//   상단 주석과 README.md의 "AI 반응속도 설계" 참조)
//
// Run:
//   OPENAI_API_KEY=sk-... node openai_client.js "ChatGPT"
//   OPENAI_MODEL=gpt-4o-mini  (default) — 빠르고 저렴한 모델을 쓰세요.
//   GPT-4o 같은 큰 모델은 생각은 깊지만 한 번 호출에 1초 이상 걸려서
//   500ms 계획 주기를 지키기 어렵습니다.

const WebSocket = require('ws');
const { executePlan } = require('./ai_client');

const SERVER_URL = process.env.SERVER_URL || 'ws://localhost:3001';
const PLAYER_NAME = process.env.PLAYER_NAME || process.argv[2] || 'ChatGPT';
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';
const PLAN_INTERVAL_MS = 500;
const LLM_TIMEOUT_MS = 400;

// Rule-based fallback plan (used when there is no API key or a call fails).
function fallbackPlan(state, me) {
  const { decidePlan } = require('./ai_client');
  return decidePlan(state, me);
}

// --- LLM_DECIDE (OpenAI) ---------------------------------------------------
// Sends the compact state JSON, receives ONLY {"move","jump","goal","chat"}.
// The prompt is deliberately tiny: prompt length is the main cost driver
// for both latency and price at 2 calls/second.
async function openaiPlan(state, me) {
  if (!OPENAI_API_KEY) return null;
  const coins = state.coins.filter((c) => !c.taken);
  const prompt = [
    'You are a Mario-style co-op platformer AI. Reply with JSON only, no other text.',
    `Me: x=${me.x} y=${me.y} onGround=${me.onGround} hp=${me.hp} coins=${me.coins}.`,
    `Gate open=${state.gate.open}, players on plate=${state.gate.playersOnGate}. Goal x=${state.goal.x}.`,
    `Nearest coin: ${coins.length ? JSON.stringify(coins[0]) : 'none'}.`,
    `Others: ${JSON.stringify(state.players.filter((p) => p.id !== me.id).map((p) => ({ name: p.name, x: p.x, y: p.y })))}`,
    'Return: {"move":"left|right|none","jump":true|false,"goal":"coin|gate|goal|wait","targetX":number,"chat":"short or empty"}',
    'If the gate is closed and you are on the plate (x 980-1080, y~504), wait for a teammate.',
  ].join('\n');
  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: OPENAI_MODEL,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.2,
        max_tokens: 120,
        response_format: { type: 'json_object' },
      }),
      signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
    });
    if (!res.ok) { console.error('[openai] API error:', res.status); return null; }
    const data = await res.json();
    const plan = JSON.parse(data.choices?.[0]?.message?.content || '{}');
    if (!['left', 'right', 'none'].includes(plan.move)) return null;
    return { move: plan.move, jump: plan.jump === true, goal: plan.goal || 'goal', targetX: plan.targetX, chat: plan.chat || '' };
  } catch (e) {
    return null; // timeout / network error: fallback planner covers for us
  }
}

async function main() {
  if (!OPENAI_API_KEY) {
    console.log('[openai] WARNING: OPENAI_API_KEY is not set — running with the rule fallback planner.');
    console.log('[openai] Set it to let GPT-4o-mini (or your OPENAI_MODEL) actually decide the plans.');
  }
  const ws = new WebSocket(SERVER_URL);
  let playerId = null;
  let plan = { move: 'right', goal: 'goal', targetX: 1520, jump: false };
  let lastPlanAt = 0;
  let planInFlight = false;
  let lastChatAt = 0;
  let ticks = 0;

  ws.on('open', () => {
    console.log(`[openai] connecting as "${PLAYER_NAME}" -> ${SERVER_URL} (model ${OPENAI_MODEL})`);
    ws.send(JSON.stringify({ type: 'join', name: PLAYER_NAME }));
  });
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === 'joined') {
      playerId = msg.playerId;
      console.log(`[openai] joined as ${playerId}`);
      ws.send(JSON.stringify({ type: 'ready' })); // lobby: ready up so the round can start
      ws.send(JSON.stringify({ type: 'chat', text: '안녕! ChatGPT야, 같이 뛰자!' }));
      return;
    }
    if (msg.type === 'chat') { console.log(`[chat] ${msg.name}: ${msg.text}`); return; }
    if (msg.type !== 'state') return;
    ticks += 1;
    const me = msg.players.find((p) => p.id === playerId);
    if (!me) return;
    // After a round ends the server goes back to the lobby — re-ready
    // automatically so the next round can start.
    if (msg.phase === 'lobby' && !me.ready) ws.send(JSON.stringify({ type: 'ready' }));
    const now = Date.now();
    // Layer 1 (500 ms): re-plan via OpenAI, async, never blocking.
    if (now - lastPlanAt >= PLAN_INTERVAL_MS && !planInFlight) {
      lastPlanAt = now;
      planInFlight = true;
      openaiPlan(msg, me)
        .then((p) => { if (p) plan = p; else plan = fallbackPlan(msg, me); })
        .catch(() => { plan = fallbackPlan(msg, me); })
        .finally(() => { planInFlight = false; });
    }
    // Layer 2 (50 ms): controller executes the cached plan; the LLM's
    // jump hint is OR-ed with the reflex jumps inside executePlan.
    const action = executePlan(msg, me, plan);
    ws.send(JSON.stringify({ type: 'action', move: action.move, jump: action.jump || plan.jump === true }));
    if (plan.chat && now - lastChatAt > 3000) {
      lastChatAt = now;
      ws.send(JSON.stringify({ type: 'chat', text: plan.chat }));
      plan.chat = '';
    }
    if (ticks % 200 === 0) console.log(`[openai] tick ${msg.tick}: x=${me.x} y=${me.y} coins=${me.coins} gate=${msg.gate.open ? 'open' : 'closed'}`);
  });
  ws.on('close', () => { console.log('[openai] disconnected'); process.exit(0); });
  ws.on('error', (e) => { console.error('[openai] error:', e.message); process.exit(1); });
}

if (require.main === module) main();
module.exports = { openaiPlan };
