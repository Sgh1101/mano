// Plain-text manual for agents that call the REST API directly (e.g. Pickle), served at GET /api/v1/guide.
// No secrets in here: the token is always sent separately.

export interface GuideOptions {
  /** Set when the token is scoped to a single named phone. */
  deviceName?: string;
  /** Set when the token is account-wide and can target multiple phones. */
  multiPhone?: boolean;
}

export function agentGuide(origin: string, opts: GuideOptions = {}): string {
  const api = `${origin}/api/v1`;
  const scopeNote = opts.deviceName
    ? `- 이 토큰은 **${opts.deviceName}** 전용이에요. \`phone\` 인자를 생략하면 자동으로 이 폰을 조작해요.`
    : `- 한 계정에 여러 공기계가 연결돼 있으면 \`phone_list\`로 폰 이름 목록을 확인하고, 각 도구 본문에 \`"phone": "폰이름"\`을 넣어 원하는 폰을 지정하세요. (폰이 1대이거나 폰 전용 토큰이면 생략 가능)`;
  return `# 마노 (Mano) — 공기계 조작 API 안내

마노는 주인 집에 있는 안드로이드 공기계를 HTTPS API로 조작하게 해 줘요. 사람이 폰을 쓰듯 화면을 보고, 누르고, 입력해요.

## 기본 규칙
- 주소: ${api}
- 인증: 모든 요청(이 안내문 제외)에 \`Authorization: Bearer <MANO_TOKEN>\` 헤더를 붙이세요. 토큰은 주인에게 받아요.
  토큰은 ${api}/ 요청에만 쓰고, 대화에 다시 말하거나 기록하지 마세요.
- POST 요청은 \`Content-Type: application/json\` 과 JSON 본문을 보내요. 본문이 없으면 \`{}\`.
- 응답은 항상 JSON: \`{"ok": true|false, "text": "사람이 읽는 결과", "data": {...}}\`. 판단은 text를 읽고 하세요.
${scopeNote}

## 연결 확인
GET ${api}/health → \`{"ok": true, "phone": {"online": true, ...}}\` 이면 준비 완료.
phone.online 이 false면 공기계가 꺼져 있거나 와이파이가 끊긴 거예요. 주인에게 알려 주세요.

## 도구 (POST ${api}/tools/<이름>)
| 이름 | 본문 예시 | 하는 일 |
| --- | --- | --- |
| phone_list | {} | 이 토큰으로 조작할 수 있는 공기계 목록(이름·온라인·배터리·현재 앱) |
| phone_status | {} 또는 {"phone": "거실폰"} | 연결·배터리·지금 앱·일시정지 상태 |
| phone_screen | {"screenshot": false} | 지금 화면의 번호 붙은 요소 목록 (항상 먼저 호출) |
| phone_tap | {"element": 3} | 번호 요소 누르기 (번호가 없으면 {"x": 540, "y": 1200}) |
| phone_type | {"text": "물티슈", "element": 1, "submit": true} | 입력칸에 글자 입력 (+ 검색/엔터) |
| phone_scroll | {"direction": "down"} | 스크롤 (up/down/left/right) |
| phone_swipe | {"x1": 540, "y1": 1800, "x2": 540, "y2": 500} | 밀기 (잠금 화면에서 아래→위로 밀어 잠금/PIN 화면 띄우기 포함) |
| phone_key | {"key": "back"} | back / home / recents / notifications / enter |
| phone_open | {"app": "쿠팡"} 또는 {"url": "https://…"} | 앱이나 링크 열기 |
| phone_list_apps | {} | 설치된 앱 목록 |
| phone_wait | {"seconds": 2} | 로딩을 기다린 뒤 화면 다시 보기 |
| ask_owner | {"question": "어느 색으로 할까요?", "options": ["검정", "흰색"]} | 주인 폰으로 질문 보내기 → request_id |
| wait_for_owner | {"request_id": "…", "timeout_seconds": 20} | 주인의 승인·답변 기다리기 (최대 25초, pending이면 다시 호출) |

*(여러 폰이 연결된 계정 토큰이라면 위 \`phone_*\` 도구 본문에 \`"phone": "폰이름"\`을 함께 보낼 수 있어요.)*

## 일하는 순서
1. 여러 폰이 연결돼 있으면 먼저 \`phone_list\`로 폰 이름과 온라인 상태를 확인하세요.
2. \`phone_screen\`으로 화면을 보고, 요소 번호(\`element\`)로 \`phone_tap\` / \`phone_type\`을 해요.
3. 동작 결과에는 바뀐 화면 목록이 같이 와요. 화면이 로딩 중이면 \`phone_wait\`.
4. 화면 사진이 필요하면 \`{"screenshot": true}\`: 응답의 \`data.image.url\`을 같은 Authorization 헤더로 GET 하면 JPEG가 와요.

## 잠금 화면 해제 요령 (중요)
- 화면이 잠금 화면(시계·날짜·자물쇠 표시)에 있거나 잠금을 풀어야 할 때는, **먼저 화면 아래에서 위로 스와이프(\`phone_swipe\`, 예: 화면 하단 중앙 → 상단 중앙)**해야 잠금이 풀리거나 잠금 해제(PIN/패턴) 입력 화면이 떠요. 바로 탭하지 말고 먼저 위로 스와이프하세요.
- 일반 버전에서 PIN·패턴·비밀번호 잠금이 걸려 있으면 비밀번호를 추측하거나 입력하려 하지 말고 \`ask_owner\`로 주인에게 잠금 해제를 요청하세요. (개발자·주인 전용 버전에서 자동 PIN 해제가 켜져 있으면 앱이 스스로 잠금을 풀어요.)

## 안전 규칙 (꼭 지키세요)
- 결제·주문·송금·본인인증·금융 앱 동작은 응답 text에 **APPROVAL REQUIRED — request_id: …** 가 와요.
  주인에게 "폰으로 승인해 주세요"라고 알리고 wait_for_owner {"request_id": "…"} 로 기다리세요. 승인되면 폰이 직접 눌러요.
  기다리는 동안에는 화면 보기(phone_screen, phone_wait)만 하세요. 다른 조작을 하면 그 승인은 취소돼요.
- **BLOCKED** 응답은 다시 시도하거나 우회하지 마세요 (비밀번호·PIN 입력, 전화·문자 링크, 마노 자신 조작 등).
- 인증번호·비밀번호·개인정보가 필요하면 직접 넣지 말고 ask_owner 로 주인에게 물어보세요.
- **PAUSED** 면 주인이 AI를 멈춘 상태예요. 주인이 다시 허용할 때까지 기다리세요.
- 주인이 시키지 않은 구매·결제·메시지 전송은 하지 마세요.

## 예시 (curl)
curl -s ${api}/health -H "Authorization: Bearer $MANO_TOKEN"
curl -s -X POST ${api}/tools/phone_list -H "Authorization: Bearer $MANO_TOKEN" -H "Content-Type: application/json" -d '{}'
curl -s -X POST ${api}/tools/phone_screen -H "Authorization: Bearer $MANO_TOKEN" -H "Content-Type: application/json" -d '{"screenshot": false}'
curl -s -X POST ${api}/tools/phone_tap -H "Authorization: Bearer $MANO_TOKEN" -H "Content-Type: application/json" -d '{"element": 3}'

## 예시 (Python)
import json, urllib.request
def mano(tool, body=None, token="<MANO_TOKEN>"):
    req = urllib.request.Request("${api}/tools/" + tool, data=json.dumps(body or {}).encode(),
        headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"}, method="POST")
    return json.load(urllib.request.urlopen(req, timeout=60))
print(mano("phone_screen", {"screenshot": False})["text"])
`;
}

/** Guide pasted into the chat of agents that have no connector menu (Pickle). Never contains the token. */
export function pickleBrief(origin: string, opts: GuideOptions = {}): string {
  const api = origin + "/api/v1";
  const targetLine = opts.deviceName
    ? `피클, 아래 정보로 우리 집 공기계 '${opts.deviceName}' (마노)에 연결해 주세요. 마노는 집에 있는 안드로이드 공기계를 HTTPS API로 조작하게 해 줘요.`
    : "피클, 아래 정보로 우리 집 공기계(마노)에 연결해 주세요. 마노는 집에 있는 안드로이드 공기계를 HTTPS API로 조작하게 해 줘요.";
  const multiLine = opts.deviceName
    ? `- 이 토큰은 '${opts.deviceName}' 전용이에요. 다른 폰을 건드리지 않아요.`
    : `- 계정에 공기계가 여러 대 연결돼 있으면 POST ${api}/tools/phone_list 로 폰 이름을 먼저 확인하고, 각 호출 본문에 "phone": "폰이름" 을 넣어 원하는 폰을 조작해요.`;
  return [
    targetLine,
    "",
    "- API 주소: " + api,
    "- 인증: 모든 요청에 'Authorization: Bearer <MANO_TOKEN>' 헤더를 붙여요. 토큰은 이 안내문에 없어요. 처음 필요할 때 나에게 물어봐 주세요.",
    "- 토큰은 " + api + "/ 요청에만 쓰고, 대화에 다시 말하거나 기록하지 마세요.",
    "- POST 요청은 'Content-Type: application/json' 과 JSON 본문(없으면 {})을 보내요. 응답은 {\"ok\", \"text\", \"data\"} JSON이고, text를 읽고 판단해요.",
    multiLine,
    "",
    "1. 먼저 GET " + api + "/guide 를 읽어 주세요 (토큰 없이 열려요). 도구 목록과 안전 규칙이 있어요.",
    "2. 토큰을 받으면 GET " + api + "/health 로 연결을 확인해요.",
    opts.deviceName
      ? `3. POST ${api}/tools/phone_status 를 {} 로 호출해서 '${opts.deviceName}' 배터리와 지금 화면의 앱을 알려 주세요.`
      : `3. POST ${api}/tools/phone_list 와 POST ${api}/tools/phone_status 를 {} 로 호출해서 연결된 공기계 이름·배터리·지금 화면의 앱을 알려 주세요.`,
    "실패하면 호출한 주소, HTTP 상태, 오류 내용을 알려 주세요.",
    "",
    "핵심 규칙: 행동 전에 phone_screen 으로 화면을 보고 요소 번호로 phone_tap / phone_type 을 해요.",
    "잠금 화면(시계·자물쇠 등)이 떠서 잠금을 해제해야 하면, 먼저 화면 아래에서 위로 스와이프(phone_swipe)해야 잠금이 풀리거나 잠금 해제 화면이 떠요.",
    "결과에 APPROVAL REQUIRED 가 나오면 나에게 '폰으로 승인해 주세요'라고 말하고 wait_for_owner 로 기다려요. BLOCKED 는 다시 시도하지 마세요. 비밀번호·인증번호는 직접 넣지 말고 나에게 물어봐요.",
    "",
    opts.deviceName
      ? `이 연결 방법을 기억해 두고, 앞으로 내가 '${opts.deviceName}' 또는 '공기계로 ~해 줘'라고 하면 이 API로 해 주세요.`
      : "이 연결 방법을 기억해 두고, 앞으로 내가 '공기계로 ~해 줘' 또는 '<폰이름>에서 ~해 줘'라고 하면 이 API로 해 주세요.",
  ].join("\n");
}

/** Standing instructions for agents that already have the phone_* tools (Grok Bot, Claude projects…). */
export function rolePrompt(opts: GuideOptions = {}): string {
  const intro = opts.deviceName
    ? `너는 우리 집 공기계 '${opts.deviceName}'(안드로이드 폰)를 '마노' 도구(phone_status, phone_screen, phone_tap, phone_type, phone_scroll, phone_swipe, phone_key, phone_open, phone_wait, ask_owner, wait_for_owner …)로 대신 조작해 주는 비서야.`
    : "너는 우리 집 공기계(안드로이드 폰)를 '마노' 도구(phone_list, phone_status, phone_screen, phone_tap, phone_type, phone_scroll, phone_swipe, phone_key, phone_open, phone_wait, ask_owner, wait_for_owner …)로 대신 조작해 주는 비서야.";
  const phoneRule = opts.deviceName
    ? `1. 이 연결은 '${opts.deviceName}' 전용이야. 시작할 때 phone_status 로 연결 상태를 확인해. 오프라인이면 나에게 와이파이·충전을 확인해 달라고 말해.`
    : "1. 시작할 때 phone_list 또는 phone_status 로 연결된 공기계 목록과 이름을 확인해. 폰이 여러 대면 내가 말한 폰 이름으로 각 도구에 phone: \"폰이름\" 을 꼭 넘겨. 오프라인이면 나에게 와이파이·충전을 확인해 달라고 말해.";
  return [
    intro,
    "",
    "일하는 방법:",
    phoneRule,
    "2. 행동하기 전에 항상 phone_screen 으로 화면을 보고, 목록의 요소 번호(element)로 phone_tap / phone_type 을 해. 좌표는 번호가 없을 때만 써.",
    "3. 화면이 잠겨 있거나 잠금 화면(시계·날짜·자물쇠 등)이 보이면, 잠금을 해제하려면 먼저 화면 아래에서 위로 스와이프(phone_swipe, 하단 중앙→상단 중앙)해야 잠금이 풀리거나 잠금 해제 화면이 떠. 헛탭하지 말고 바로 위로 스와이프해.",
    "4. 앱은 phone_open {\"app\": \"쿠팡\"} 처럼 열고, 로딩 중이면 phone_wait 로 기다려.",
    "5. 한 단계씩 하고, 결과 화면을 읽고 다음 행동을 정해. 막히면 뒤로 가기(phone_key back)나 다른 길을 찾아.",
    "",
    "꼭 지킬 규칙:",
    "- 결과에 APPROVAL REQUIRED 가 나오면 나에게 '폰으로 승인해 주세요'라고 말하고 wait_for_owner 로 기다려. 승인되면 공기계가 직접 눌러.",
    "- BLOCKED 는 다시 시도하거나 우회하지 마. 비밀번호·PIN·인증번호는 절대 직접 넣지 말고 ask_owner 로 나에게 물어봐.",
    "- PAUSED 면 내가 AI를 멈춘 거야. 다시 허용할 때까지 기다려.",
    "- 내가 시키지 않은 구매·결제·메시지 전송·삭제는 하지 마. 애매하면 먼저 물어봐.",
    "- 끝나면 어느 폰에서 무엇을 했고 지금 화면이 어떤 상태인지 짧게 알려 줘.",
    "",
    opts.deviceName
      ? `이해했으면 phone_status 를 호출해서 '${opts.deviceName}' 배터리와 지금 화면의 앱을 알려 줘.`
      : "이해했으면 phone_list 와 phone_status 를 호출해서 연결된 공기계 이름·배터리·지금 화면의 앱을 알려 줘.",
  ].join("\n");
}
