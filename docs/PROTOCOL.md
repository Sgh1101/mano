# 프로토콜 (Protocol)

마노에는 세 개의 연결이 있어요.

```
AI ──MCP/REST──▶ relay (Worker → Durable Object "main") ◀──WebSocket── phone (AgentService)
                         ▲
owner console ──HTTPS (cookie + X-Sonbal: 1)──┘
```

가입한 계정마다 Durable Object 하나(`acct:<계정 id>`)가 그 사람의 상태(공기계 한 대, 세션, 승인 요청, 기록)를 따로 가져요 (SQLite).
계정 id는 아이디의 SHA-256에서 만든 16글자이고, 그 계정이 발급하는 모든 비밀값(세션 쿠키, AI 토큰, 기기 토큰, 연결·로그인 코드)이
이 16글자로 시작해요. Worker는 이 앞부분(또는 `/login`·`/signup`의 아이디)으로 요청을 그 계정의 Durable Object에 보내고,
Durable Object가 비밀값 전체를 해시로 다시 확인해요. 앞부분만 바꿔 끼운 값은 어느 계정에서도 통하지 않아요.

## 1. 폰 ↔ 서버 (WebSocket)

### 페어링

```
QR → https://<server>/p/<code>   (1회용, 10분)
   → sonbal://pair?s=<server>&c=<code>   (앱이 확인 창을 띄움)
POST /api/device/pair  {"code": "...", "device": {"model","manufacturer","android"}}
  ← 200 {"token": "<43자>", "deviceId": "...", "name": "sonbal", "version": "0.1.0"}
  ← 400 {"error": "invalid_or_expired_code"}
```

새 폰을 페어링하면 이전 폰의 소켓은 close code **4001**로 끊기고 토큰은 무효가 돼요.

### 연결

```
GET /device/ws   Authorization: Bearer <token>   (Upgrade: websocket)
  ← 401 토큰이 틀림 (앱은 다시 페어링하라고 안내)
```

같은 토큰으로 새 연결이 오면 이전 연결은 **4002**로 닫혀요.
폰은 25초마다 `{"t":"ping"}`을 보내고 서버는 Durable Object를 깨우지 않고 `{"t":"pong"}`으로 답해요 (WebSocket Hibernation).
70초 동안 아무것도 못 받으면 폰이 다시 연결해요 (지수 백오프 1초→60초, 네트워크가 돌아오면 즉시).

### 서버 → 폰

| 메시지 | 뜻 |
| --- | --- |
| `{"t":"welcome","paused":false,"version":"0.1.0"}` | 연결됨. `paused`는 관리 페이지의 일시정지 |
| `{"t":"cmd","id":"<uuid>","origin":"agent"\|"owner","action":"tap","args":{...}}` | 명령 실행 |
| `{"t":"approval","id":"<승인id>","approve":true}` | 주인이 보류된 행동을 승인/거절 |
| `{"t":"set","paused":true}` | 관리 페이지 일시정지 변경 |
| `{"t":"bye","reason":"unpaired"}` | 페어링 해제 (곧 4001로 닫힘) |

### 폰 → 서버

| 메시지 | 뜻 |
| --- | --- |
| `{"t":"hello","device":{model,manufacturer,android,sdk,app,screenshot},"paused","app":{pkg,label},"battery","charging","screenOn"}` | welcome 직후 |
| `{"t":"state","paused","app","battery","charging","screenOn"}` | 앱 전환, 충전, 화면 켜짐 변화 |
| `{"t":"res","id":"<cmd id>","ok":true,"data":{...}}` | 명령 결과 |
| `{"t":"res","id":"...","ok":false,"code":"BLOCKED","error":"..."}` | 실패 |
| `{"t":"res","id":"...","ok":false,"code":"APPROVAL_REQUIRED","error":"...","approval":{"id","category","reason","title"},"data":{"screen":{...,"shot":"<jpeg base64>"}}}` | 승인 필요 (보류됨) |
| `{"t":"approval_done","id":"<승인id>","ok":true,"message":"Tapped ‘결제하기’."}` | 승인된 행동의 결과. 요청 뒤 AI가 다른 조작을 했으면 실행하지 않고 `ok:false` |

오류 코드: `BLOCKED`, `PAUSED`, `LOCKED`, `STALE`(화면이 바뀌어 번호가 무효), `NOT_FOUND`, `NOT_INPUT`, `NO_FOCUS`,
`INVALID`, `UNSUPPORTED`, `FAILED`, `TIMEOUT`. 서버가 만드는 것: `OFFLINE`, `TIMEOUT`, `PAUSED`.

승인 카테고리: `payment`, `identity`, `destructive`, `sensitive_app`, `custom`.

### 명령 (`action` / `args`)

| action | args | data |
| --- | --- | --- |
| `status` | – | `battery, charging, screenOn, locked, secureLock, app, paused, consolePaused, screenshots, android, sdk, model, appVersion` |
| `screen` | `screenshot` | 화면 (아래) |
| `wait` | `ms`, `screenshot` | 화면 |
| `tap` | `element` 또는 `x`,`y`, `long` | `message`, `screen` |
| `type` | `text`, `element`, `append`, `submit` | `message`, `screen` |
| `scroll` | `direction`, `element` | `message`, `screen` |
| `swipe` | `x1`,`y1`,`x2`,`y2`, `duration` | `message`, `screen` |
| `key` | `key` | `message`, `screen` |
| `open` | `app` 또는 `url` | `message`, `screen` |
| `apps` | `query` | `apps: [{label, pkg}]` |

`origin: "owner"`(관리 페이지의 원격 조작)는 안전 정책을 거치지 않아요. 주인 본인이니까요.
요소 번호는 origin별로 따로 기억해서, 관리 페이지가 화면을 새로고침해도 AI가 받은 번호가 바뀌지 않아요.

### 화면 (`screen`)

```json
{
  "app": {"pkg": "com.coupang.mobile", "label": "쿠팡"},
  "w": 576, "h": 1280, "kb": false,
  "els": [
    {"i": 1, "k": "in", "t": "", "h": "쿠팡에서 검색하세요!", "x": 270, "y": 60, "f": "F"},
    {"i": 2, "k": "btn", "t": "12,900원 결제하기", "x": 288, "y": 1210},
    {"i": 3, "k": "scroll", "x": 288, "y": 640, "w": 576, "hh": 1000}
  ],
  "more": 0,
  "shot": "<jpeg base64, w×h>",
  "shotErr": "screenshots need Android 11 or newer"
}
```

- 좌표계: 실제 화면을 긴 변 1280px 이하로 줄인 공간. 스크린샷도 같은 크기라 이미지에서 읽은 좌표를 그대로 쓸 수 있어요.
- `k`: `btn in chk sw radio img item scroll text`. `f`: `F`포커스 `C`체크 `S`선택 `D`비활성 `P`비밀번호 `L`길게 누르기만.
- 버튼 안의 글자는 버튼 라벨로 합쳐요. 화면 절반보다 큰 터치 영역은 합치지 않아요. 최대 250개 (버튼 우선).
- `note`: 읽을 요소가 없거나(게임·영상), 앱이 바빠서 화면을 다 읽지 못했을 때 AI에게 스크린샷을 보라고 알려 줘요.
  화면 읽기는 2.5초·6000노드까지만 하고, 막 전환된 화면이라 일부만 읽혔으면 0.6초 뒤 한 번 더 읽어요.

## 2. AI ↔ 서버

- MCP: `POST /mcp/<토큰>` 또는 `POST /mcp` + `Authorization: Bearer <토큰>`. JSON 응답 (SSE 없음).
  - 레거시(2024-11-05 ~ 2025-11-25): `initialize` → `tools/list` → `tools/call`.
  - 2026-07-28: 무상태, 요청마다 `_meta`의 `io.modelcontextprotocol/protocolVersion` 등 + `MCP-Protocol-Version`/`Mcp-Method`/`Mcp-Name` 헤더, `server/discover` 지원.
- REST: `GET /api/v1/tools`, `POST /api/v1/tools/<name>` → `{ok, text, data}`. `GET /openapi.json`.

## 3. 관리 페이지 ↔ 서버

`/owner/api/*` — 세션 쿠키 `__Host-sonbal` + 모든 POST에 `X-Sonbal: 1` 헤더.
`state`의 `ai: {firstSeen, lastSeen}`은 올바른 AI 토큰으로 MCP·REST 요청이 처음/마지막으로 들어온 시각이에요
(도구를 아직 안 써도 커넥터를 추가하는 순간 기록돼요, 1분에 한 번만 저장). 관리 페이지는 이걸로 "AI 연결됨"을 보여 줘요.
`state`, `requests/<id>` (승인·거절·답변), `requests/<id>/shot`, `pause`, `pair`, `unpair`, `control` (원격 조작),
`agent-token` (AI 주소 재발급), `push/*`, `ntfy`, `login-link`, `logout-all`.

## 4. 앱 받기

- `GET /mano.apk` — 서버에 같이 올린 APK(`server/public/mano.apk`, deploy 워크플로가 넣음)가 있으면 그 파일,
  없으면 `APK_URL`이 실제로 열릴 때만(10분 캐시) 그 주소로 302, 둘 다 아니면 `/download` 안내 페이지를 404로.
- `GET /download` — 공기계용 앱 받기 페이지. `PLAY_URL`이 있으면 스토어 버튼을 먼저 보여 줘요.
- `GET /api/info` → `apkUrl`(항상 `<서버>/mano.apk`), `playUrl`.
