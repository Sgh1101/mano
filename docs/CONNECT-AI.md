# AI 비서 연결하기

관리 페이지(`https://<내서버>/app`)의 **AI 연결** 칸에서 비밀 주소를 복사해요.

```
https://sonbal.<계정>.workers.dev/mcp/<비밀토큰>
```

이 주소 하나로 MCP(대부분의 AI 앱)와 REST(그 밖의 모든 것)를 다 쓸 수 있어요. **비밀번호처럼** 다루고,
새었으면 관리 페이지에서 *주소 새로 만들기*를 누르세요.

## Claude (웹·데스크톱·모바일)

설정 → **커넥터** → *커스텀 커넥터 추가* → 이름 `마노`, URL에 주소 붙여넣기 → 추가.
대화창의 도구 메뉴에서 마노가 켜져 있는지 확인하세요.

## ChatGPT

설정 → **앱 및 커넥터** → 고급 설정 → **개발자 모드** 켜기 → *커넥터 만들기* →
MCP 서버 URL에 주소, 인증은 *없음* → 만들기. 새 대화에서 개발자 모드 도구로 마노를 고르세요.

## Claude Code · Cursor · 기타 MCP 클라이언트

```sh
claude mcp add --transport http sonbal "https://sonbal.<계정>.workers.dev/mcp/<비밀토큰>"
```

`Authorization: Bearer <비밀토큰>` 헤더를 쓰는 클라이언트라면 주소는 `…/mcp`, 토큰은 헤더로 넣어도 돼요.

마노 서버는 MCP 2024-11-05 ~ 2025-11-25(초기화 핸드셰이크)와 2026-07-28(무상태, `server/discover`)을 모두 지원해요.

## 피클 (커넥터 메뉴가 없는 비서) — 채팅으로 연결

피클처럼 설정에 커넥터 메뉴가 없는 비서는 **채팅으로** 연결해요. 비서가 HTTPS 요청을 직접 보낼 수 있으면 돼요.

1. 관리 페이지 → **피클 연결** → **안내문 복사** → 피클 채팅창에 붙여넣기.
   안내문에는 API 주소와 규칙만 있고 토큰은 없어요.
2. 피클이 토큰을 물어보면 **토큰 복사** → 붙여넣기.
3. 피클이 `GET /api/v1/guide`(사용 설명, 토큰 없이 열림)를 읽고, `GET /api/v1/health`로 연결을 확인한 뒤
   공기계 배터리와 지금 화면의 앱을 알려 주면 끝이에요.

이후엔 "공기계로 쿠팡에서 물티슈 찾아 줘"처럼 말하면 돼요. 스크린샷은 응답에 링크(`data.image.url`, 같은 토큰으로 GET)로 와요.

## MCP를 지원하지 않는 비서 — REST API

```sh
TOKEN=<비밀토큰>
curl -s https://sonbal.<계정>.workers.dev/api/v1/tools -H "Authorization: Bearer $TOKEN"          # 도구 목록
curl -s https://sonbal.<계정>.workers.dev/api/v1/tools/phone_screen \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{"screenshot":false}'
curl -s https://sonbal.<계정>.workers.dev/api/v1/tools/phone_tap \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{"element":3}'
```

응답은 `{ "ok": true, "text": "...AI가 읽을 설명...", "data": { ... } }` 형태예요.
OpenAPI 3.1 문서는 `https://<내서버>/openapi.json` — GPTs의 *작업(Actions)* 처럼 OpenAPI를 받는 곳에 그대로 넣을 수 있어요
(인증: API 키, Bearer).

## 잘 쓰는 요령 (프롬프트 예시)

- "마노로 쿠팡 열어서 '물티슈 100매' 검색하고, 로켓배송 중 100매당 가격이 제일 싼 걸 장바구니에 담아 줘. 결제는 내가 승인할게."
- "배민에서 지난번 시킨 가게 다시 주문 화면까지만 가 줘. 결제 직전에 멈춰."
- "네이버 지도에서 집 근처 문 연 약국 찾아서 전화번호만 알려 줘."

AI는 보통 이렇게 움직여요: `phone_screen` → 목록 번호로 `phone_tap` / `phone_type` → 결과 목록 확인 → 반복.
결제 버튼에서는 `⏸ APPROVAL REQUIRED`를 받고 `wait_for_owner`로 주인의 승인을 기다려요.
AI가 헷갈리면 "phone_screen으로 화면부터 봐"라고 말해 주세요.

## 도구 목록

| 도구 | 인자 | 설명 |
| --- | --- | --- |
| `phone_status` | – | 온라인·배터리·현재 앱·일시정지 |
| `phone_screen` | `screenshot` (기본 true) | 번호 붙은 요소 목록 + 스크린샷 |
| `phone_tap` | `element` 또는 `x`,`y`, `long_press` | 누르기 |
| `phone_type` | `text`, `element`, `append`, `submit` | 입력 (submit=엔터) |
| `phone_scroll` | `direction` (up/down/left/right), `element` | 스크롤 |
| `phone_swipe` | `x1`,`y1`,`x2`,`y2`, `duration_ms` | 밀기 |
| `phone_key` | `key` (back/home/recents/notifications/enter) | 키 |
| `phone_open` | `app` 또는 `url` | 앱·링크 열기 |
| `phone_list_apps` | `query` | 설치된 앱 |
| `phone_wait` | `seconds` (0.5–10), `screenshot` | 기다린 뒤 화면 |
| `ask_owner` | `question`, `options` (≤6) | 주인에게 질문 (푸시 알림) |
| `wait_for_owner` | `request_id`, `timeout_seconds` (≤25) | 승인·답 기다리기 |

좌표는 `phone_screen`이 알려 주는 `Screen: 576x1280` 공간(스크린샷 픽셀)이에요.
