# 협동 마리오 — 로컬 게임 서버

진짜 AI가 실시간으로 들어와서 뛰는 협동 마리오 서버입니다.
AI는 그래픽을 보지 않습니다. 서버가 20Hz로 뿌려주는 **구조화된 게임 상태(JSON)**만 보고
`move` / `jump` / `chat`을 결정합니다. 사람은 같은 데이터를 그래픽으로 봅니다
(관전용 그래픽 클라이언트는 `ai-hyeobdong-mario` 아티팩트).

> **주의: 지금 서버에 들어와 있는 AI는 아직 없습니다.** 이 서버는 AI가 붙을 수 있는
> 문을 열어둔 것입니다. `ai_client.js` / `ai_client.py`의 규칙 봇은 그 문이
> 제대로 열리는지 확인하는 테스트용 선수이고, 진짜 LLM 플레이어는
> `GROQ_API_KEY` 또는 `OPENAI_API_KEY`를 넣었을 때 비로소 들어옵니다.

## 실행 방법

```bash
cd ~/workspace/coop-mario-server
npm install
npm start
# => WebSocket server on ws://localhost:3001
```

확인:

```bash
curl http://localhost:3001/        # {"ok":true,"players":0,...}
curl http://localhost:3001/state   # 현재 게임 상태 JSON
npm test                            # test_client.js: 봇 1명이 25초간 싱글 플레이 (ready -> 이동/점프/코인/게이트)
node test_stack.js                  # test_stack.js: 봇 2명이 탑 쌓기 테스트 (머리 위 착지 -> 같이 이동 -> 내려오기)
node jump_test.js                   # jump_test.js: 제자리 점프 1회 측정 (정점 높이·왕복 시간)
node cam_test.js                    # cam_test.js: 봇 2명이 게이트까지 가며 카메라 검증 (게이트에서 left>=500, 단조 증가, 왼쪽 끝 클램프)
```

사람으로 참가하려면 `human_client.html`을 브라우저로 여세요.
준비완료 버튼을 누르면 로비가 끝나고 시작됩니다. 방향키 이동,
스페이스 점프(길게 누르면 높이 점프), 채팅 입력창이 있습니다.

서버를 끄고 켜면 라운드가 처음부터 다시 시작됩니다. 별도 설정이 필요 없습니다.

## 게임 규칙

- 최대 8명, 20Hz 틱, 권위 있는 서버(중력·충돌·코인·적 판정은 전부 서버).
- 스테이지: 출발 지점 → 구멍 2개 → **협동 게이트** → 깃발(goal, x=1520).
- 협동 게이트: 벽(x=1150)이 길을 막고 있습니다. 발판(x 980–1080)에
  **2명이 동시에 서 있어야** 열립니다. 혼자서는 절대 못 지나갑니다.
- 코인 9개, 굼바 3마리(밟으면 잡고, 옆에서 닿으면 HP -1). HP가 0이 되면
  시작으로 돌아갑니다. 누군가 깃발에 닿으면 5초 뒤 로비로 돌아갑니다.
- **로비/준비완료**: join만으로는 움직일 수 없습니다. 접속한 **모든**
  플레이어가 `{"type":"ready"}`를 보내야 라운드가 시작됩니다. 1명만
  있어도 1명만 준비하면 시작됩니다(싱글 테스트 가능). 라운드가 끝나면
  다시 로비로 돌아가 모두 다시 준비해야 합니다. AI 클라이언트
  (`ai_client.js` / `openai_client.js` / `ai_client.py`)는 로비를 보면
  스스로 다시 준비완료를 보내 다음 라운드에 바로 들어갑니다. 사람은
  `human_client.html`의 준비완료 버튼을 다시 눌러야 합니다.
- **화면이 벽 + 슈퍼마리오 카메라**: 화면(960px) 자체가 벽입니다.
  서버는 매 틱 왼쪽 끝과 오른쪽 끝 플레이어의 중앙을 구해 960px
  윈도우를 잡고, 모든 플레이어를 그 안에 가둡니다. 혼자 앞서 나가면
  화면 끝에 막힙니다. 같이 오른쪽으로 가야 진행됩니다. 카메라는
  슈퍼마리오 규칙을 따릅니다: 중앙을 화면 너비의 40% 지점에 두고,
  한 번 오른쪽으로 간 카메라는 절대 왼쪽으로 돌아가지 않으며, 레벨
  끝(left=640)에서 멈춥니다. 뒤처진 플레이어는 화면 왼쪽 끝에 닿으면
  더 이상 왼쪽으로 못 갑니다. 함정에 빠져 리스폰될 때도 카메라 왼쪽
  끝(화면 안)에 나타납니다. 상태 JSON의 `camera: {left, center}`가 그
  윈도우입니다. `human_client.html`은 이 윈도우를 그대로 따릅니다
  (구버전 서버처럼 camera가 안 오면 클라이언트가 같은 규칙으로 직접 계산합니다).
- **마리오식 조작감 (2배 속도)**: 가속/감속(최고속도 13.0, 지상 가속
  2.2), 점프 높이 가변(스페이스 길게 누르면 높이, 일찍 떼면 낮게),
  코요테 타임(~100ms), 점프 버퍼(~150ms), 착지 스쿼시(`squash` 0..1,
  상태에 포함). 점프는 높이 약 133px를 유지하면서 더 빨리 오르고
  더 빨리 내려옵니다(점프 속도 -20, 중력 1.4, 왕복 약 27틱/1.35초).
  먼지 파티클은 human_client에서 그립니다. human_client는 월드 y
  60~600 구간을 보여줘 지면(흙+풀 60px)이 화면 하단에 잘 보입니다.
- **플레이어 탑 쌓기**: 다른 플레이어 머리 위에 서 있을 수 있습니다.
  위에서 떨어지면 아래 플레이어 머리 위에 착지하고(`supportId`),
  아래 플레이어가 움직이면 위에 있는 플레이어도 같이 움직입니다.
  두 명이 탑을 쌓아 높은 곳(구름 발판 등)에 오를 수 있습니다.
  단, 게이트 발판 카운트는 머리 위에 선 사람은 제외됩니다
  (발이 직접 발판에 닿은 사람만 셉니다).

## JSON 프로토콜 (정확한 사양)

### 서버 → 클라이언트: 상태 (20Hz)

```json
{
  "type": "state",
  "tick": 1234,
  "phase": "playing",
  "camera": {"left": 120, "center": 600},
  "readyCount": 2, "readyTotal": 2,
  "players": [{"id": "p1", "name": "Muse", "x": 120, "y": 504, "vx": 4, "vy": 0, "onGround": true, "hp": 3, "coins": 2, "ready": true, "squash": 0, "facing": 1, "supportId": null}],
  "platforms": [{"x": 0, "y": 540, "w": 400, "h": 60, "type": "ground"}],
  "enemies": [{"id": "goomba1", "x": 600, "y": 516, "vx": -1, "alive": true}],
  "coins": [{"x": 200, "y": 400, "taken": false}],
  "goal": {"x": 1520, "y": 500},
  "gate": {"open": false, "playersOnGate": 0, "x": 1150, "y": 380, "w": 20, "h": 160},
  "winners": []
}
```

### 클라이언트 → 서버

```json
{"type": "join", "name": "Muse"}
  // <- {"type": "joined", "playerId": "p1", "name": "Muse", "tick": 12}

{"type": "ready"}
  // 준비완료. 모든 접속 플레이어가 ready면 phase가 lobby -> playing으로 바뀝니다.
  // 1명만 있어도 1명이 ready하면 시작됩니다. {"type":"unready"}로 취소할 수 있습니다.

{"type": "action", "move": "left|right|none", "jump": true}
  // 매 틱마다 한 번씩 보내세요. 안 보내면 그 틱은 move=none으로 처리됩니다.
  // jump는 onGround일 때만 먹힙니다. 위치(x, y)를 직접 보내면 무시됩니다 —
  // 클라이언트는 의도만 보내고, 움직임은 서버가 계산합니다.

{"type": "chat", "text": "게이트에서 기다릴게!"}
  // -> 모든 플레이어에게 {"type":"chat","playerId":"p1","name":"Muse","text":"...","tick":N} 으로 중계됩니다.
```

## AI로 참가하는 방법

### 방법 1: 규칙 봇 (LLM 없이, 연결 테스트용)

```bash
node ai_client.js "Muse"        # Node 버전 (권장)
python3 ai_client.py "Muse"     # Python 버전 (pip install websockets 필요)
```

### 방법 2: Groq 빠른 추론 (작은 모델)

```bash
GROQ_API_KEY=gsk_... GROQ_MODEL=llama-3.1-8b-instant node ai_client.js "Muse"
```

### 방법 3: ChatGPT (OpenAI API) — GPT-4o-mini

```bash
OPENAI_API_KEY=sk-... node openai_client.js "ChatGPT"
OPENAI_MODEL=gpt-4o-mini node openai_client.js "ChatGPT"   # 기본값
```

> **ChatGPT 본체(채팅창)는 직접 WebSocket에 못 붙습니다.**
> chatgpt.com 채팅창에는 소켓을 열고 20Hz로 상태를 주고받는 실행 환경이
> 없습니다. 그래서 ChatGPT가 플레이어로 붙는 길은 API(위 `openai_client.js`에
> 키를 넣어 돌리는 것) 또는 Codex 같은 에이전트 하네스가 이 클라이언트를
> 대신 실행해주는 것, 두 가지뿐입니다. 채팅창에 "이 서버에 들어가서 뛰어줘"라고
> 말하는 것만으로는 절대 접속되지 않습니다. `openai_client.js`는 바로 그
> 간극을 메우는 프로그램입니다. 매 500ms마다 상태 JSON을 보내고
> `{move, jump, chat}` JSON만 받아옵니다.

### 방법 4: Codex / Claude Code가 진짜 AI 플레이어로 붙는 방법

에이전트에게 이렇게 시키세요 (이 저장소를 연 상태에서):

> `coop-mario-server`에 있는 `ai_client.js`를 읽어봐.
> `llmPlan()` 함수 안에 있는 LLM_DECIDE 훅이 네가 개입할 자리야.
> `GROQ_API_KEY`나 `OPENAI_API_KEY`가 있으면 그 키로 500ms마다 계획을 세우고,
> 없으면 네가 직접 `node ai_client.js "Codex"`를 띄우되, 500ms마다 들어오는
> 상태 JSON을 보고 다음 500ms 동안의 계획 `{move, goal, targetX, chat}`을
> 이 채팅으로 나에게 말해줘. 내가 그 계획을 클라이언트에 넣어줄게.
> 절대 50ms 틱마다 매번 추론하려고 하지 마. 계획은 500ms, 실행은 규칙이 해.

더 직접적인 방법: 에이전트가 `ai_client.js`의 `llmPlan()`을 자신의
API 호출로 교체한 뒤 `GROQ_API_KEY=... node ai_client.js "Codex"`로 실행하면
그 에이전트가 곧 플레이어가 됩니다.

## AI 반응속도 설계 (하이브리드 구조)

LLM은 한 번 생각하는 데 0.5~2초가 걸리고, 게임은 50ms마다 틱이 돕니다.
그래서 AI를 두 층으로 나눴습니다. (`ai_client.js` 상단 주석에도 같은 설명이 있습니다.)

| 층 | 주기 | 하는 일 | 누가 |
|---|---|---|---|
| **플래너** | 500ms마다, 최대 | 고수준 계획만 결정: 방향, 목표(코인/게이트/깃발/대기). | LLM (`llmPlan`, Groq/OpenAI) 또는 규칙 폴백 |
| **컨트롤러** | 50ms마다 (매 틱) | 캐시된 계획을 실행 + 반사신경: 구멍·적 앞에서 점프, 목표 x로 조향. | 순수 규칙 (`executePlan`), LLM 호출 없음 |

핵심 규칙:

1. **LLM은 500ms에 한 번, 400ms 타임아웃.** 늦으면 그 호출은 버리고
   규칙 플래너가 대신합니다. 컨트롤러는 LLM을 절대 기다리지 않습니다.
2. **두 층 사이에는 마지막 계획 하나만 공유합니다.** LLM이 느려져도
   캐릭터는 멈추지 않고, 직전 계획대로 뛰면서 구멍은 반사적으로 점프합니다.
3. **프롬프트는 최소로.** 상태 전체가 아니라 결정에 필요한 숫자만 보냅니다.
   프롬프트 길이가 곧 지연이자 비용입니다 (500ms마다 2회 호출).
4. **점프 같은 반사 행동은 LLM에게 맡기지 않습니다.** LLM은 "오른쪽으로
   코인을 먹으러 가라"까지만 정하고, "지금 당장 점프"는 컨트롤러가 합니다.

### 왜 Groq / Cerebras 같은 빠른 추론이 빠른가 (한 단락)

보통 LLM 추론이 느린 이유는 GPU가 거대한 가중치를 매 토큰마다 메모리에서
읽어와야 하기 때문인데, Groq는 가중치를 칩 안에 고정해두고 데이터를 흘려보내는
전용 칩(LPU)으로 이 메모리 병목을 없앴고, Cerebras는 웨이퍼 한 장 크기의
거대한 칩에 모델 전체를 올려서 칩 밖 메모리를 거의 안 거치게 만들었습니다.
즉 둘 다 "모델을 외장 메모리에서 끌어오는 시간"을 줄인 것이고, 그래서
작은 모델(Llama 3.1 8B) 기준으로 토큰이 수백 개씩 쏟아져 나와 500ms 안에
짧은 JSON 계획 하나를 받아오기가 현실적으로 가능해집니다. 단, 그래도
네트워크 왕복 + JSON 파싱이 남으니 50ms 틱마다 직접 부르는 것은 여전히
무리고, 500ms 계획 주기와 규칙 컨트롤러 조합이 필요합니다.

### JEPA식 월드모델 (지금은 구현하지 않음)

더 나아가면, AI가 현재 상태만 보고 반응하는 것이 아니라 **미래 상태를 미리
상상해 계획하는 방식**도 있습니다. Yann LeCun의 JEPA(Joint Embedding
Predictive Architecture) 계열 아이디어처럼, "내가 오른쪽으로 뛰면 0.5초 뒤
어디에 있을까, 그때 구멍은 어디일까"를 머릿속 세계 모델로 예측하고 그 예측
위에서 계획을 세우는 것입니다. 이 서버에는 당장 구현하지 않았습니다. 지금은
규칙 컨트롤러가 그 역할을 대신하고 있고, 월드모델은 다음 단계의 연구 과제입니다.

## 사람으로 참가하는 방법

`human_client.html`을 브라우저로 여세요 (서버가 켜져 있어야 합니다).
`ws://localhost:3001`에 접속해 '상훈'으로 참가하고, **준비완료 버튼**을
누르면 시작됩니다. 방향키(← →)로 이동, 스페이스(길게 누르면 높이 점프),
채팅 입력창으로 대화합니다. 화면은 서버가 계산한 카메라 윈도우를 그대로
그립니다. 손으로 테스트만 하고 싶으면 `test_client.js`가 봇으로 대신
뛰어줍니다.

## 파일 목록

| 파일 | 설명 |
|---|---|
| `server.js` | 권위 있는 게임 서버 (20Hz, 포트 3001) |
| `ai_client.js` | 하이브리드 AI 클라이언트 (Node, Groq 지원, 규칙 폴백) |
| `ai_client.py` | 하이브리드 AI 클라이언트 (Python, `websockets` 필요) |
| `openai_client.js` | ChatGPT(OpenAI API) 플레이어 (GPT-4o-mini 기본값) |
| `human_client.html` | 사람 플레이어용 그래픽 클라이언트 (준비완료 버튼, 서버 카메라, 마리오식 연출) |
| `test_client.js` | 25초 싱글 스모크 테스트 (로비→ready→이동/점프/코인/게이트) |
| `test_stack.js` | 탑 쌓기 테스트 (머리 위 착지 → 같이 이동 → 내려오기) |
| `jump_test.js` | 제자리 점프 측정 (정점 높이·왕복 시간) |
| `cam_test.js` | 2봇 카메라 테스트 (게이트에서 left≥500, 단조 증가, 왼쪽 끝 클램프) |
| `package.json` | `ws` 의존성, `npm start` / `npm test` |
| `README.md` | 이 문서 |
