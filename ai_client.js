// ai_client.js — AI player for coop-mario-server.
//
// THE LOOP (this is the whole point of this file):
//   receive state (structured JSON only — NO pixels, NO screenshots)
//     -> decide an action from that JSON
//     -> send {"type":"action", ...}
//
// ============================================================================
// HYBRID REACTION-SPEED DESIGN  (반응속도 설계)
// ----------------------------------------------------------------------------
// A real LLM thinks in ~0.5-2 s. The game ticks every 50 ms. So the AI is
// split into TWO layers, like a human player:
//
//   1. PLANNER (slow, smart) — every 500 ms at most.
//      Decides the HIGH-LEVEL plan only: which direction, which target
//      ("go for the coin at x=600", "wait on the gate plate", "head for
//      the flag"). This is the only place an LLM is allowed to run.
//      Implemented by `decidePlan()` (rule fallback) and `llmPlan()`
//      (the LLM_DECIDE hook — see below).
//
//   2. CONTROLLER (fast, dumb) — every 50 ms, i.e. on every game tick.
//      Executes the cached plan with pure reflexes: jump when a gap or a
//      goomba is right ahead, steer toward the plan's target x, stop when
//      the plan says "wait". No LLM call happens here, ever.
//      Implemented by `executePlan()`.
//
// Between planner runs the controller just re-uses the last plan
// (`this.plan`), so a slow LLM can never freeze the character: worst case
// the AI keeps running right and jumping gaps on reflexes while the next
// plan is still being thought up.
//
// Latency rule (hard rule, do not relax it):
//   - LLM calls: at most once per 500 ms, with a 400 ms timeout.
//     A timed-out / failed call is dropped silently and the rule planner
//     fills in — the controller never waits for the LLM.
//   - Controller: runs on every state message (20 Hz), pure rules, <1 ms.
// ============================================================================

const WebSocket = require('ws');

const SERVER_URL = process.env.SERVER_URL || 'ws://localhost:3001';
const PLAYER_NAME = process.env.PLAYER_NAME || process.argv[2] || 'Muse';
const GROQ_API_KEY = process.env.GROQ_API_KEY || '';
const GROQ_MODEL = process.env.GROQ_MODEL || 'llama-3.1-8b-instant';
const PLAN_INTERVAL_MS = 500;   // LLM / planner cadence
const LLM_TIMEOUT_MS = 400;     // drop the LLM call if it is slower than this

// ---------------------------------------------------------------------------
// LLM_DECIDE hook — plug a real LLM in HERE and nowhere else.
// ---------------------------------------------------------------------------
// Replace the body of llmPlan() with a call to your LLM of choice.
// Contract:
//   input : (state, me) — the exact JSON the server broadcast.
//   output: a plan object { move: 'left'|'right'|'none',
//                           goal: 'coin'|'gate'|'goal'|'wait',
//                           targetX?: number, chat?: string }
//           or null (means "I don't know / call failed" -> rule planner runs).
// Rules for any implementation:
//   - NEVER call this more often than PLAN_INTERVAL_MS (the caller enforces it).
//   - NEVER await it from the 50 ms controller path.
//   - Keep the prompt tiny: only the numbers the decision needs, not the
//     whole state dump. A long prompt is the #1 cause of slow decisions.
//
// Default implementation below: Groq (OpenAI-compatible API) with a small
// model. Set GROQ_API_KEY to enable it; without a key the rule planner
// in decidePlan() is used instead, so the client works with no LLM at all.
async function llmPlan(state, me) {
  if (!GROQ_API_KEY) return null;
  const others = state.players.filter((p) => p.id !== me.id);
  const coins = state.coins.filter((c) => !c.taken);
  const prompt = [
    'You are a Mario-style co-op platformer AI. Reply with JSON only, no other text.',
    `Me: x=${me.x} y=${me.y} onGround=${me.onGround} hp=${me.hp} coins=${me.coins}.`,
    `Gate open=${state.gate.open}, players on gate plate=${state.gate.playersOnGate}. Goal x=${state.goal.x}.`,
    `Nearest coin: ${coins.length ? JSON.stringify(coins[0]) : 'none'}.`,
    `Other players: ${JSON.stringify(others.map((p) => ({ name: p.name, x: p.x, y: p.y })))}`,
    'Choose: {"move":"left|right|none","goal":"coin|gate|goal|wait","targetX":number,"chat":"short message or empty"}',
    'If the gate is closed and you are on the plate, wait. If a teammate is near the plate, go to the plate.',
  ].join('\n');
  try {
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GROQ_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: GROQ_MODEL,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.2,
        max_tokens: 120,
      }),
      signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const text = data.choices?.[0]?.message?.content || '';
    const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
    const plan = JSON.parse(json);
    if (!['left', 'right', 'none'].includes(plan.move)) return null;
    return { move: plan.move, goal: plan.goal || 'goal', targetX: plan.targetX, chat: plan.chat || '' };
  } catch {
    return null; // timeout / network error: rule planner covers for us
  }
}

// ---------------------------------------------------------------------------
// Layer 1 — PLANNER (<= every 500 ms). Rule-based fallback; LLM overrides it.
// ---------------------------------------------------------------------------
function decidePlan(state, me) {
  const coins = state.coins.filter((c) => !c.taken);
  // 1. Gate closed and I am already on the plate -> wait for a teammate.
  const onPlate = me.onGround && Math.abs(me.y + 36 - 540) < 2 && me.x + 28 > 980 && me.x < 1080;
  if (!state.gate.open && onPlate) {
    return { move: 'none', goal: 'wait', targetX: me.x, chat: '게이트에서 기다릴게! 같이 밟아줘!' };
  }
  // 1b. Gate closed and I already ran past the plate to the wall ->
  //     walk BACK to the plate and wait there. Otherwise the first bot
  //     waits at the wall while the second waits on the plate and the
  //     gate never sees 2 players at once.
  if (!state.gate.open && me.x >= 1080) {
    return { move: 'left', goal: 'gate', targetX: 1030, chat: '게이트 앞에서 기다릴게, 같이 밟아줘!' };
  }
  // 2. Gate closed and a teammate is already on/near the plate -> go help.
  const mateOnPlate = state.players.some(
    (p) => p.id !== me.id && p.x + 28 > 940 && p.x < 1100 && p.y > 400,
  );
  if (!state.gate.open && mateOnPlate && me.x < 980) {
    return { move: 'right', goal: 'gate', targetX: 1030, chat: '게이트 도우러 갈게!' };
  }
  // 3. Nearest coin ahead of me -> go get it.
  const ahead = coins.filter((c) => c.x > me.x - 20).sort((a, b) => a.x - b.x)[0];
  if (ahead && ahead.x < state.gate.x) {
    return { move: 'right', goal: 'coin', targetX: ahead.x, chat: '' };
  }
  // 4. Otherwise head for the goal (through the gate if it is open).
  return { move: 'right', goal: 'goal', targetX: state.goal.x, chat: '' };
}

// ---------------------------------------------------------------------------
// Layer 2 — CONTROLLER (every 50 ms tick). Pure reflexes, no LLM.
// ---------------------------------------------------------------------------
function groundAhead(state, me, aheadX) {
  // Is there a platform to LAND on under the point aheadX?
  // Any platform at or below the feet, within a 140px fall, counts — so
  // walking off a floating platform onto the ground below does NOT
  // trigger a jump (the old check only looked at feet level, so bots
  // jumped off every floating platform and overshot into the pits).
  // A real pit has no platform below at all, so the bot still jumps.
  const feetY = me.y + 36;
  return state.platforms.some(
    (pl) => aheadX > pl.x && aheadX < pl.x + pl.w && pl.y >= feetY && pl.y - feetY < 140,
  );
}

// Jump latch: this client sends jump as a 1-tick pulse, but the server's
// variable-jump cut would clip a 1-tick pulse to a ~40px hop. Hold the
// button for the full rise (~14 ticks at the 2x physics, latched to 18
// to be safe) so a bot jump is a full jump, like a human holding space.
// (openai_client.js shares this function.)
let jumpLatch = 0;

function executePlan(state, me, plan) {
  const action = { move: plan.move || 'none', jump: false };

  // Reflex 1: gap ahead while running -> jump (before we fall in).
  const probeX = me.x + (action.move === 'left' ? -10 : 34);
  if (me.onGround && action.move !== 'none' && !groundAhead(state, me, probeX)) {
    action.jump = true;
  }
  // Reflex 2: enemy close ahead on the ground -> jump (stomp or clear it).
  // Range 70px (was 55): top speed doubled to 13 px/tick, so the bot
  // closes on enemies ~2x faster and needs the earlier warning.
  const enemyNear = state.enemies.some(
    (e) => e.alive && Math.abs(e.x - me.x) < 70 && Math.abs(e.y - me.y) < 40,
  );
  if (me.onGround && enemyNear) action.jump = true;

  // Steer toward the plan's target when the plan has one.
  // NOTE: steer by the player's CENTER (me.x + 14), not the left edge —
  // the coin jump below also checks the center, and mixing the two
  // reference points created a dead zone where the bot stopped under a
  // coin but never jumped for it.
  const centerX = me.x + 14;
  if (plan.targetX !== undefined && plan.goal !== 'wait') {
    if (plan.targetX > centerX + 12) action.move = 'right';
    else if (plan.targetX < centerX - 12) action.move = 'left';
    else if (plan.goal === 'coin') action.move = 'none';
  }
  // Jump for a coin floating above me — but ONLY when (nearly) stopped
  // directly under it. Jumping at full speed from 30px away sails the bot
  // ~360px past the coin (full jump airtime ~28 ticks at 13 px/tick) —
  // straight into the next pit. The steering above already brakes to a
  // stop under the coin (move='none' within 12px of targetX); this jump
  // fires from there.
  const coinAbove = state.coins.find(
    (c) => !c.taken && Math.abs(c.x - (me.x + 14)) < 12 && c.y < me.y - 30,
  );
  if (coinAbove && me.onGround && Math.abs(me.vx) < 2) action.jump = true;

  // Apply the jump latch (see above).
  if (action.jump) jumpLatch = 18;
  else if (jumpLatch > 0) { action.jump = true; jumpLatch -= 1; }

  return action;
}

// ---------------------------------------------------------------------------
// Combined decide() — what the game loop calls once per state message.
// ---------------------------------------------------------------------------
function decide(state, me) {
  return executePlan(state, me, decidePlan(state, me));
}

class HybridAI {
  constructor() {
    this.plan = { move: 'right', goal: 'goal', targetX: 1520 };
    this.lastPlanAt = 0;
    this.planInFlight = false;
    this.lastChatAt = 0;
  }

  // Called on every state message (20 Hz). Never awaits the LLM.
  async onState(state, me, send) {
    // After a round ends the server goes back to the lobby and clears
    // everyone's ready flag — re-ready automatically so the next round
    // can start without the bot waiting forever. (Humans press the
    // button in human_client.html; bots ready themselves.)
    if (state.phase === 'lobby' && me && !me.ready) send({ type: 'ready' });
    const now = Date.now();
    // --- Layer 1: re-plan at most every 500 ms (async, non-blocking) ---
    if (now - this.lastPlanAt >= PLAN_INTERVAL_MS && !this.planInFlight) {
      this.lastPlanAt = now;
      this.planInFlight = true;
      llmPlan(state, me)
        .then((llm) => { if (llm) this.plan = llm; else this.plan = decidePlan(state, me); })
        .catch(() => { this.plan = decidePlan(state, me); })
        .finally(() => { this.planInFlight = false; });
    }
    // --- Layer 2: controller runs NOW, on the cached plan ---
    const action = executePlan(state, me, this.plan);
    send({ type: 'action', move: action.move, jump: action.jump });
    // Chat from the plan, throttled to once per 3 s.
    if (this.plan.chat && now - this.lastChatAt > 3000) {
      this.lastChatAt = now;
      send({ type: 'chat', text: this.plan.chat });
      this.plan.chat = '';
    }
  }
}

async function main() {
  const name = PLAYER_NAME;
  const ai = new HybridAI();
  const ws = new WebSocket(SERVER_URL);
  let playerId = null;
  let ticks = 0;
  let lastCoins = 0;

  ws.on('open', () => {
    console.log(`[ai] connecting as "${name}" -> ${SERVER_URL} (Groq ${GROQ_API_KEY ? `ON (${GROQ_MODEL})` : 'OFF — rule planner only'})`);
    ws.send(JSON.stringify({ type: 'join', name }));
  });
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === 'joined') {
      playerId = msg.playerId;
      console.log(`[ai] joined as ${playerId} ("${name}")`);
      ws.send(JSON.stringify({ type: 'ready' })); // lobby: ready up so the round can start
      ws.send(JSON.stringify({ type: 'chat', text: '안녕! 같이 뛰자!' }));
      return;
    }
    if (msg.type === 'chat') {
      console.log(`[chat] ${msg.name}: ${msg.text}`);
      return;
    }
    if (msg.type === 'state') {
      ticks += 1;
      const me = msg.players.find((p) => p.id === playerId);
      if (!me) return;
      if (me.coins > lastCoins) {
        console.log(`[ai] tick ${msg.tick}: coin! total=${me.coins}`);
        lastCoins = me.coins;
      }
      if (ticks % 100 === 0) {
        console.log(`[ai] tick ${msg.tick}: x=${me.x} y=${me.y} hp=${me.hp} coins=${me.coins} gate=${msg.gate.open ? 'open' : 'closed'}`);
      }
      ai.onState(msg, me, (m) => ws.send(JSON.stringify(m)));
    }
  });
  ws.on('close', () => { console.log('[ai] disconnected'); process.exit(0); });
  ws.on('error', (e) => { console.error('[ai] error:', e.message); process.exit(1); });
}

if (require.main === module) main();
module.exports = { decide, decidePlan, executePlan, llmPlan, HybridAI };
