#!/usr/bin/env python3
"""ai_client.py — AI player for coop-mario-server (Python version).

Same hybrid reaction-speed design as ai_client.js:
  * PLANNER (<= every 500 ms): high-level plan only (direction, target).
    `decide_plan()` is the rule fallback; `llm_plan()` is the LLM_DECIDE
    hook (Groq, small model, 400 ms timeout). The planner NEVER blocks
    the controller.
  * CONTROLLER (every 50 ms tick): pure reflexes on the cached plan —
    jump for gaps / enemies, steer to the plan's target. No LLM here.

Requires:  pip install websockets
Run:      GROQ_API_KEY=... python3 ai_client.py "Muse"
          (without GROQ_API_KEY it plays with the rule planner only)
"""
import asyncio
import json
import os
import sys
import time
import urllib.request

SERVER_URL = os.environ.get("SERVER_URL", "ws://localhost:3001")
PLAYER_NAME = os.environ.get("PLAYER_NAME", sys.argv[1] if len(sys.argv) > 1 else "Muse")
GROQ_API_KEY = os.environ.get("GROQ_API_KEY", "")
GROQ_MODEL = os.environ.get("GROQ_MODEL", "llama-3.1-8b-instant")
PLAN_INTERVAL = 0.5   # seconds — LLM / planner cadence
LLM_TIMEOUT = 0.4     # seconds — drop the LLM call if slower than this

try:
    import websockets
except ImportError:  # pragma: no cover
    print("ERROR: pip install websockets   (then run this file again)")
    raise SystemExit(1)


# ---------------------------------------------------------------- LLM hook --
async def llm_plan(state, me):
    """LLM_DECIDE hook. Returns a plan dict or None (=> rule planner).

    Contract: input is the server's state JSON; output is
    {"move": "left|right|none", "goal": "coin|gate|goal|wait",
     "targetX": int, "chat": str}. Keep the prompt tiny — prompt length
    is the #1 cause of slow decisions.
    """
    if not GROQ_API_KEY:
        return None
    coins = [c for c in state["coins"] if not c["taken"]]
    prompt = (
        "You are a Mario-style co-op platformer AI. Reply with JSON only.\n"
        f"Me: x={me['x']} y={me['y']} onGround={me['onGround']} hp={me['hp']} coins={me['coins']}.\n"
        f"Gate open={state['gate']['open']}, on plate={state['gate']['playersOnGate']}. Goal x={state['goal']['x']}.\n"
        f"Nearest coin: {coins[0] if coins else 'none'}.\n"
        'Choose: {"move":"left|right|none","goal":"coin|gate|goal|wait","targetX":number,"chat":"short or empty"}'
    )
    body = json.dumps({
        "model": GROQ_MODEL,
        "messages": [{"role": "user", "content": prompt}],
        "temperature": 0.2, "max_tokens": 120,
    }).encode()
    req = urllib.request.Request(
        "https://api.groq.com/openai/v1/chat/completions", data=body,
        headers={"Authorization": f"Bearer {GROQ_API_KEY}", "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=LLM_TIMEOUT) as res:
            data = json.loads(res.read())
        text = data["choices"][0]["message"]["content"]
        plan = json.loads(text[text.index("{"): text.rindex("}") + 1])
        if plan.get("move") not in ("left", "right", "none"):
            return None
        return plan
    except Exception:
        return None  # timeout / error: rule planner covers for us


# ------------------------------------------------------------- rule planner --
def decide_plan(state, me):
    coins = [c for c in state["coins"] if not c["taken"]]
    on_plate = me["onGround"] and abs(me["y"] + 36 - 540) < 2 and 980 < me["x"] + 28 and me["x"] < 1080
    if not state["gate"]["open"] and on_plate:
        return {"move": "none", "goal": "wait", "targetX": me["x"],
                "chat": "게이트에서 기다릴게! 같이 밟아줘!"}
    if not state["gate"]["open"] and me["x"] >= 1080:
        # Ran past the plate to the wall: walk BACK and wait on the plate,
        # or the gate never sees 2 players at once.
        return {"move": "left", "goal": "gate", "targetX": 1030,
                "chat": "게이트 앞에서 기다릴게, 같이 밟아줘!"}
    mate_on_plate = any(p["id"] != me["id"] and 940 < p["x"] < 1100 and p["y"] > 400
                        for p in state["players"])
    if not state["gate"]["open"] and mate_on_plate and me["x"] < 980:
        return {"move": "right", "goal": "gate", "targetX": 1030, "chat": "게이트 도우러 갈게!"}
    ahead = sorted([c for c in coins if c["x"] > me["x"] - 20], key=lambda c: c["x"])
    if ahead and ahead[0]["x"] < state["gate"]["x"]:
        return {"move": "right", "goal": "coin", "targetX": ahead[0]["x"], "chat": ""}
    return {"move": "right", "goal": "goal", "targetX": state["goal"]["x"], "chat": ""}


def decide(state, me):
    """Legacy combined decide: plan + execute in one call (for tests)."""
    return execute_plan(state, me, decide_plan(state, me))


# --------------------------------------------------------------- controller --
def _ground_ahead(state, me, ahead_x):
    # A platform to land on: at/below the feet, within a 140px fall.
    # Walking off a floating platform onto the ground below must NOT
    # trigger a jump (see ai_client.js for the full explanation).
    feet_y = me["y"] + 36
    return any(pl["x"] < ahead_x < pl["x"] + pl["w"] and feet_y <= pl["y"] < feet_y + 140
               for pl in state["platforms"])


# Jump latch: this client sends jump as a 1-tick pulse, but the server's
# variable-jump cut would clip it to a ~40px hop. Hold the button for the
# full rise (~18 ticks) so a bot jump is a full jump. (Mirrors ai_client.js.)
_jump_latch = [0]


def execute_plan(state, me, plan):
    action = {"move": plan.get("move", "none"), "jump": False}
    probe_x = me["x"] - 10 if action["move"] == "left" else me["x"] + 34
    if me["onGround"] and action["move"] != "none" and not _ground_ahead(state, me, probe_x):
        action["jump"] = True
    enemy_near = any(e["alive"] and abs(e["x"] - me["x"]) < 55 and abs(e["y"] - me["y"]) < 40
                     for e in state["enemies"])
    if me["onGround"] and enemy_near:
        action["jump"] = True
    # Steer by the player's CENTER (same reference as the coin jump below).
    center_x = me["x"] + 14
    if plan.get("targetX") is not None and plan.get("goal") != "wait":
        if plan["targetX"] > center_x + 12:
            action["move"] = "right"
        elif plan["targetX"] < center_x - 12:
            action["move"] = "left"
        elif plan.get("goal") == "coin":
            action["move"] = "none"
    # Jump for a coin above only when (nearly) stopped directly under it;
    # jumping at full speed from 30px away sails ~260px past the coin.
    coin_above = next((c for c in state["coins"] if not c["taken"]
                       and abs(c["x"] - (me["x"] + 14)) < 12 and c["y"] < me["y"] - 30), None)
    if coin_above and me["onGround"] and abs(me["vx"]) < 2:
        action["jump"] = True
    if action["jump"]:
        _jump_latch[0] = 18
    elif _jump_latch[0] > 0:
        action["jump"] = True
        _jump_latch[0] -= 1
    return action


class HybridAI:
    def __init__(self):
        self.plan = {"move": "right", "goal": "goal", "targetX": 1520}
        self.last_plan_at = 0.0
        self.plan_task = None
        self.last_chat_at = 0.0

    async def on_state(self, state, me, ws):
        # After a round ends the server goes back to the lobby — re-ready
        # automatically so the next round can start.
        if state.get("phase") == "lobby" and me and not me.get("ready"):
            await ws.send(json.dumps({"type": "ready"}))
        now = time.time()
        if now - self.last_plan_at >= PLAN_INTERVAL and (self.plan_task is None or self.plan_task.done()):
            self.last_plan_at = now

            async def _replan():
                llm = await llm_plan(state, me)
                self.plan = llm if llm else decide_plan(state, me)

            self.plan_task = asyncio.create_task(_replan())
        action = execute_plan(state, me, self.plan)
        await ws.send(json.dumps({"type": "action", **action}))
        if self.plan.get("chat") and now - self.last_chat_at > 3:
            self.last_chat_at = now
            await ws.send(json.dumps({"type": "chat", "text": self.plan["chat"]}))
            self.plan["chat"] = ""


async def main():
    ai = HybridAI()
    player_id = None
    ticks = 0
    async with websockets.connect(SERVER_URL) as ws:
        await ws.send(json.dumps({"type": "join", "name": PLAYER_NAME}))
        print(f"[ai] joined as \"{PLAYER_NAME}\" (Groq {'ON ' + GROQ_MODEL if GROQ_API_KEY else 'OFF'})")
        async for raw in ws:
            msg = json.loads(raw)
            if msg["type"] == "joined":
                player_id = msg["playerId"]
                await ws.send(json.dumps({"type": "ready"}))  # lobby: ready up so the round can start
                await ws.send(json.dumps({"type": "chat", "text": "안녕! 같이 뛰자!"}))
            elif msg["type"] == "chat":
                print(f"[chat] {msg['name']}: {msg['text']}")
            elif msg["type"] == "state":
                ticks += 1
                me = next((p for p in msg["players"] if p["id"] == player_id), None)
                if me:
                    await ai.on_state(msg, me, ws)


if __name__ == "__main__":
    asyncio.run(main())
