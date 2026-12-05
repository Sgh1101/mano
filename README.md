# 마노 (Mano)

**집에 노는 안드로이드 공기계를 AI 비서의 손발로.**

AI 비서한테 "쿠팡에서 물티슈 주문해 줘"라고 하면, 앱 전용 화면이나 로그인 때문에 자주 막혀요.
마노는 AI가 **집에 있는 공기계를 직접 보고 누르게** 해 줘요. 사람이 폰을 쓰듯이요.

- 🛑 **결제·본인인증 직전에 멈춰요.** 주인이 자기 폰에서 승인해야만 진행돼요.
- 🔑 **비밀번호·PIN은 AI가 절대 입력하지 않아요.** 계정 정보는 폰과 내 서버 밖으로 안 나가요.
- 💸 **서버 비용 0원.** 내 Cloudflare 계정의 무료 요금제로 돌아가요.
- ⏱️ **처음 한 번 3~5분 설정.** 클라우드 1클릭 배포 → APK 설치 → QR 연결.
- 🧩 **어느 AI든 연결 가능.** MCP를 지원하는 비서(Claude, ChatGPT, Claude Code, Cursor…)는 주소만 붙여넣으면 되고, 나머지는 REST API(OpenAPI)로 연결해요.

```
 AI 비서 (Claude, ChatGPT …)
      │  MCP / REST  (비밀 주소)
      ▼
 내 Cloudflare 서버 (무료, Worker + Durable Object)
      │  WebSocket                        │  웹 푸시 / ntfy
      ▼                                   ▼
 집 공기계 (마노 앱)                 주인 폰 (승인·거절)
  화면 읽기 · 탭 · 입력 · 스크롤       관리 페이지
```

## 무엇을 할 수 있나요

AI가 쓸 수 있는 도구 (MCP tools / REST):

| 도구 | 하는 일 |
| --- | --- |
| `phone_screen` | 지금 화면: 번호 붙은 버튼·입력칸 목록 + 스크린샷 |
| `phone_tap` | 번호(element) 또는 좌표로 누르기, 길게 누르기 |
| `phone_type` | 입력칸에 글자 입력 (+ 엔터) |
| `phone_scroll` / `phone_swipe` | 스크롤, 밀기 |
| `phone_key` | 뒤로·홈·최근 앱·알림·엔터 |
| `phone_open` | 앱 열기("쿠팡", "배민") 또는 링크 열기 |
| `phone_list_apps` | 설치된 앱 목록 |
| `phone_wait` | 잠깐 기다렸다가 화면 다시 보기 |
| `phone_status` | 연결·배터리·화면·일시정지 상태 |
| `ask_owner` / `wait_for_owner` | 주인에게 물어보기, 승인·답변 기다리기 |

예: *"쿠팡에서 물티슈 100매 제일 싼 거 장바구니에 담고 결제 직전까지 해 줘"* → AI가 공기계로 검색·비교·담기를 하고,
**결제하기** 버튼에서 멈춰서 주인 폰으로 "마노: 결제 승인이 필요해요" 알림을 보내요. 승인하면 그때 눌러요.

## 안전 장치

| 상황 | 동작 |
| --- | --- |
| 결제하기·주문하기·송금·이체·구매확정·"12,900원 결제" 같은 버튼, 결제 확인 창의 "확인" | ⏸ 주인 승인 (끌 수 없음) |
| 본인인증 화면(휴대폰 인증, PASS, 인증번호, 공동인증서…)의 인증·확인·다음 버튼, 인증번호·카드번호 입력 | ⏸ 주인 승인 (끌 수 없음) |
| 비밀번호·PIN 입력칸, 비밀번호 화면의 숫자 키패드 | 🚫 차단 (끌 수 없음) |
| 은행·페이·카드·증권·코인·PASS 앱 안의 모든 조작 | ⏸ 주인 승인 (끌 수 있음) |
| 회원탈퇴·해지·기기 초기화 | ⏸ 주인 승인 (끌 수 있음) |
| 내가 정한 단어가 들어간 버튼 (예: "예약하기") | ⏸ 주인 승인 |
| `tel:`·`sms:`·`intent:` 링크, 마노 앱 자신·마노 권한 설정 화면 | 🚫 차단 |

- 판단은 **공기계 안에서** 해요. 서버나 AI가 속여도 폰이 거절해요.
- 승인되면 폰이 **화면을 다시 확인**하고 같은 버튼이 그대로 있을 때만 눌러요. 화면이 바뀌었으면 아무것도 안 해요.
- 주민등록번호·카드번호는 가린 뒤 보내고, 비밀번호 칸은 스크린샷에서 검게 칠해요.
- 주인은 관리 페이지나 공기계 알림의 **AI 일시정지** 버튼으로 언제든 멈출 수 있어요.

자세한 내용은 [docs/SECURITY.md](docs/SECURITY.md)를 보세요.

## 설치 (처음 한 번, 3~5분)

### 1. 내 서버 만들기 — 무료 클라우드 1클릭

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Sgh1101/sonbal/tree/main/server)

1. 버튼을 누르고 Cloudflare에 가입·로그인해요 (무료, 카드 등록 없음).
2. `SIGNUP_CODE`(가입 코드)는 선택이에요. 정하면 그 코드를 아는 사람만 가입할 수 있고, 비우면 누구나 가입해요.
3. 배포가 끝나면 `https://sonbal.<내계정>.workers.dev/app` 에서 **가입하기** → 아이디·비밀번호를 정해요. 주인 폰 홈 화면에 추가해 두세요.

> 서버 하나를 여러 사람이 같이 써도 돼요. 가입한 사람마다 공기계·AI 주소·승인 요청·기록이 완전히 따로예요.

<details>
<summary>버튼 대신 터미널로 배포하기</summary>

```sh
git clone https://github.com/Sgh1101/sonbal && cd sonbal/server
npm ci
npx wrangler login
npx wrangler deploy
npx wrangler secret put SIGNUP_CODE      # (선택) 가입 코드: 이걸 아는 사람만 가입
```
</details>

### 2. 공기계 연결 — APK 설치 + QR

1. 관리 페이지 → **공기계 연결 QR 만들기**.
2. 공기계 카메라로 QR을 찍고, 열린 페이지에서 **APK 내려받기** → 설치.
   ("출처를 알 수 없는 앱" 안내가 나오면 *이 출처 허용*.)
3. 같은 페이지에서 **마노 앱에서 연결하기** → 앱에서 *연결*.
4. 앱의 준비 체크리스트를 따라 **접근성 서비스**를 켜요.
   회색으로 막혀 있으면: *앱 정보 → ⋮ → 제한된 설정 허용* 을 먼저 눌러요 (안드로이드 13 이상).
5. 권장: 충전기에 꽂아 두기, 배터리 최적화 제외, 화면 잠금은 *없음* 또는 *스와이프*.

> 공기계는 **안드로이드 7.0 이상**이면 돼요. 스크린샷은 **안드로이드 11 이상**에서만 보내고, 그 아래는 화면 글자 목록만 보내요.

### 3. AI 연결

관리 페이지의 **AI 연결** 칸에 있는 비밀 주소(`https://…/mcp/…`)를 AI에 추가해요.
이 주소는 **비밀번호처럼** 다루세요.

- **Claude** (웹·데스크톱·모바일): 설정 → 커넥터 → *커스텀 커넥터 추가* → 주소 붙여넣기
- **ChatGPT**: 설정 → 앱 및 커넥터 → 고급 → *개발자 모드* → 커넥터 만들기 → 주소, 인증 없음
- **Claude Code**: `claude mcp add --transport http mano <주소>`
- **피클처럼 커넥터 메뉴가 없는 비서**: 관리 페이지 → **피클 연결** → 안내문을 채팅에 붙여넣고, 물어보면 토큰을 붙여넣기
- **MCP를 아직 지원하지 않는 비서**: REST API — `POST /api/v1/tools/<도구이름>` (설명: `/openapi.json`)

자세한 방법과 예시 프롬프트는 [docs/CONNECT-AI.md](docs/CONNECT-AI.md).

### 4. 승인 알림 받기

관리 페이지 → **알림 켜기**. 아이폰은 Safari에서 *공유 → 홈 화면에 추가* 한 뒤 그 아이콘으로 열어야 알림이 와요.
웹 푸시가 안 되면 [ntfy](https://ntfy.sh) 앱으로도 받을 수 있어요 (관리 페이지에서 설정).

## 비용

Cloudflare Workers **무료 요금제**로 충분해요 (하루 10만 요청, SQLite Durable Object 무료 포함).
AI 한 번 조작이 요청 몇 개라서, 하루 수천 번 써도 0원이에요. APK와 소스는 무료(MIT)예요.

## 자주 막히는 곳

| 증상 | 해결 |
| --- | --- |
| 접근성에서 마노가 회색 | 앱 정보 → ⋮ → **제한된 설정 허용** 후 다시 켜기 |
| "Play 프로텍트" 경고 | *세부정보 → 무시하고 설치* (소스가 공개된 앱이에요) |
| 관리 페이지에 "오프라인" | 공기계 Wi-Fi·충전 확인, 마노 앱 열어서 상태 확인, 접근성 껐다 켜기 |
| "SCREEN LOCKED" | 공기계 화면 잠금을 *없음/스와이프*로 (PIN 잠금은 AI가 풀 수 없고, 풀면 안 돼요) |
| 몇 시간 뒤 연결이 끊김 | 배터리 최적화 제외 + (삼성) 설정 → 배터리 → *절전 예외 앱*에 마노 추가 |
| 은행 앱이 "접근성 앱 감지" 경고 | 정상이에요. 금융 앱은 공기계에 설치하지 않는 걸 권장해요 |

## 개발

```
server/    Cloudflare Worker + Durable Object (TypeScript): MCP, REST, 관리 페이지, 웹 푸시
android/   마노 앱 (Kotlin, AndroidX 없이): 접근성 서비스, 안전 정책, 페어링
  e2e/     에뮬레이터 종단 테스트 (서버 + 앱 + 가짜 쇼핑 앱)
docs/      보안, AI 연결, 프로토콜
```

```sh
# 서버
cd server && npm ci && npm run typecheck && npm test   # wrangler dev + 가짜 폰으로 15개 시나리오

# 앱 (JDK 17, Android SDK)
cd android && ./gradlew :app:testDebugUnitTest :app:assembleRelease

# 에뮬레이터에서 전체 흐름 (adb에 에뮬레이터 1대, server에서 npm ci 먼저)
cd android && ./gradlew :app:assembleDebug :fixture:assembleDebug && cd .. && node android/e2e/run.mjs   # SONBAL_APK=… 로 다른 APK
```

GitHub Actions가 서버·앱 코드가 바뀔 때마다 서버 테스트, APK 빌드(단위 테스트·lint), 에뮬레이터 종단 테스트를 돌려요.
종단 테스트는 진짜 안드로이드 14 에뮬레이터에서 페어링 → 화면 읽기 → 결제 버튼 승인/거절 → 비밀번호·전화 링크 차단 →
일시정지 → 마노 자신 조작 차단까지 확인해요.
`v*` 태그를 푸시하면 릴리스에 `mano.apk`(직접 설치용)와 `mano.aab`(플레이 스토어용)가 올라가요. 업데이트가 덮어 설치되려면 같은 서명 키가 필요하니,
저장소 시크릿 `SIGNING_KEYSTORE_BASE64`, `SIGNING_STORE_PASSWORD`, `SIGNING_KEY_ALIAS`, `SIGNING_KEY_PASSWORD`를 설정하세요
(없으면 매번 다른 임시 키로 서명돼요).

프로토콜은 [docs/PROTOCOL.md](docs/PROTOCOL.md)에 있어요.

## 라이선스

MIT. 쿠팡·네이버 등 각 서비스의 이용약관은 사용자가 확인해 주세요. 마노는 사람이 폰을 쓰는 것처럼 화면을 누를 뿐,
서비스의 보안 장치를 우회하지 않아요.
