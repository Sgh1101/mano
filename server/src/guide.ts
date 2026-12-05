// Plain-text manual for agents that call the REST API directly (e.g. Pickle), served at GET /api/v1/guide.
// No secrets in here: the token is always sent separately.

export function agentGuide(origin: string): string {
  const api = `${origin}/api/v1`;
  return `# 마노 (Mano) — 공기계 조작 API 안내

마노는 주인 집에 있는 안드로이드 공기계를 HTTPS API로 조작하게 해 줘요. 사람이 폰을 쓰듯 화면을 보고, 누르고, 입력해요.

## 기본 규칙
- 주소: ${api}
- 인증: 모든 요청(이 안내문 제외)에 \`Authorization: Bearer <MANO_TOKEN>\` 헤더를 붙이세요. 토큰은 주인에게 받아요.
  토큰은 ${api}/ 요청에만 쓰고, 대화에 다시 말하거나 기록하지 마세요.
- POST 요청은 \`Content-Type: application/json\` 과 JSON 본문을 보내요. 본문이 없으면 \`{}\`.
- 응답은 항상 JSON: \`{"ok": true|false, "text": "사람이 읽는 결과", "data": {...}}\`. 판단은 text를 읽고 하세요.

## 연결 확인
GET ${api}/health → \`{"ok": true, "phone": {"online": true, ...}}\` 이면 준비 완료.
phone.online 이 false면 공기계가 꺼져 있거나 와이파이가 끊긴 거예요. 주인에게 알려 주세요.

## 도구 (POST ${api}/tools/<이름>)
| 이름 | 본문 예시 | 하는 일 |
| --- | --- | --- |
| phone_status | {} | 연결·배터리·지금 앱·일시정지 상태 |
| phone_screen | {"screenshot": false} | 지금 화면의 번호 붙은 요소 목록 (항상 먼저 호출) |
| phone_tap | {"element": 3} | 번호 요소 누르기 (번호가 없으면 {"x": 540, "y": 1200}) |
| phone_type | {"text": "물티슈", "element": 1, "submit": true} | 입력칸에 글자 입력 (+ 검색/엔터) |
| phone_scroll | {"direction": "down"} | 스크롤 (up/down/left/right) |
| phone_swipe | {"x1": 900, "y1": 1200, "x2": 100, "y2": 1200} | 밀기 |
| phone_key | {"key": "back"} | back / home / recents / notifications / enter |
| phone_open | {"app": "쿠팡"} 또는 {"url": "https://…"} | 앱이나 링크 열기 |
| phone_list_apps | {} | 설치된 앱 목록 |
| phone_wait | {"seconds": 2} | 로딩을 기다린 뒤 화면 다시 보기 |
| ask_owner | {"question": "어느 색으로 할까요?", "options": ["검정", "흰색"]} | 주인 폰으로 질문 보내기 → request_id |
| wait_for_owner | {"request_id": "…", "timeout_seconds": 20} | 주인의 승인·답변 기다리기 (최대 25초, pending이면 다시 호출) |

## 일하는 순서
1. phone_screen 으로 화면을 보고, 요소 번호(element)로 phone_tap / phone_type 을 해요.
2. 동작 결과에는 바뀐 화면 목록이 같이 와요. 화면이 로딩 중이면 phone_wait.
3. 화면 사진이 필요하면 {"screenshot": true}: 응답의 data.image.url 을 같은 Authorization 헤더로 GET 하면 JPEG가 와요.

## 안전 규칙 (꼭 지키세요)
- 결제·주문·송금·본인인증·금융 앱 동작은 응답 text에 **APPROVAL REQUIRED — request_id: …** 가 와요.
  주인에게 "폰으로 승인해 주세요"라고 알리고 wait_for_owner {"request_id": "…"} 로 기다리세요. 승인되면 폰이 직접 눌러요.
- **BLOCKED** 응답은 다시 시도하거나 우회하지 마세요 (비밀번호·PIN 입력, 전화·문자 링크, 마노 자신 조작 등).
- 인증번호·비밀번호·개인정보가 필요하면 직접 넣지 말고 ask_owner 로 주인에게 물어보세요.
- **PAUSED** 면 주인이 AI를 멈춘 상태예요. 주인이 다시 허용할 때까지 기다리세요.
- 주인이 시키지 않은 구매·결제·메시지 전송은 하지 마세요.

## 예시 (curl)
curl -s ${api}/health -H "Authorization: Bearer $MANO_TOKEN"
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
