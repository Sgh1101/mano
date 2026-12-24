# 플레이 스토어 출시 체크리스트

✅ = 준비 끝(저장소·서버에 반영됨) · 👤 = 사장님이 직접 해야 함

## 0. 먼저 결정할 것
- 👤 **정책 위험 확인**: `accessibility-declaration.md` 맨 위를 읽고 제출 여부를 정하세요. 반려 가능성이 높아요.
- 👤 **운영자 이름·연락 이메일**: Play는 개발자 연락처와 개인정보처리방침의 연락처를 요구해요. 정해 주시면 서버의
  `OPERATOR_NAME`, `CONTACT_EMAIL` 값으로 넣어 개인정보처리방침·약관에 자동 표시돼요.
  **저장소 파일에는 적지 말고** Cloudflare → Workers & Pages → `mano` → Settings → Variables에 넣으세요 (배포해도 유지돼요).

## 1. 앱 (✅ 준비 끝)
- ✅ 패키지 이름 `io.github.sgh1101.mano` (출시 후엔 못 바꿈)
- ✅ targetSdk 36 (Android 16) — 2026-08-31부터 필수
- ✅ 접근성 '눈에 띄는 고지 + 동의' 화면, 동의 전엔 서비스가 동작하지 않음
- ✅ 앱 안에 개인정보처리방침·이용약관·계정 삭제 링크
- ✅ CI가 릴리스용 **AAB**(`mano.aab`)와 APK를 만듦 (GitHub Actions → android → 아티팩트 `mano-app`)
- 👤 **업로드 키 등록**: 따로 받은 `mano-signing-secrets.txt`의 값 4개를 GitHub 저장소 Secrets에 넣기.
  넣은 뒤 빌드 로그의 "Signing key"가 `Release signing key found`로 바뀌면 성공 (안 넣으면 디버그 키로 서명돼서 Play가 거절)

## 2. 서버·웹 (✅ 준비 끝)
- ✅ 개인정보처리방침 https://mano.slgdj1228.workers.dev/privacy
- ✅ 이용약관 https://mano.slgdj1228.workers.dev/terms
- ✅ 계정 삭제 https://mano.slgdj1228.workers.dev/account/delete (로그인 없이 아이디·비밀번호로)
- ✅ 가입 시 약관·개인정보 동의(만 14세 이상) 필수

## 3. Play Console 계정 (👤)
1. https://play.google.com/console 개발자 등록 (등록비 25달러, 신분 확인)
2. **개인 계정**이면: 프로덕션 출시 전에 **테스터 12명 이상이 14일 연속** 비공개 테스트에 참여해야 해요.
   **조직(사업자) 계정**은 이 조건이 없어요.

## 4. 앱 만들기 (👤, 아래 파일 내용 복사)
1. 앱 만들기 → 이름 `마노: AI가 대신 누르는 공기계`, 기본 언어 한국어, 앱, 무료
2. 스토어 등록정보: `listing-ko.md`(기본), `listing-en.md`(영어 번역 추가)
3. 그래픽: `graphics/` 폴더
   - 앱 아이콘 512×512: `icon-512.png`
   - 그래픽 이미지 1024×500: `feature-graphic.png`
   - 휴대전화 스크린샷: `screenshot-1.png` ~ `screenshot-4.png`
4. 앱 콘텐츠: `data-safety.md`, `content-rating.md`, `app-access.md`, `accessibility-declaration.md`
5. 개인정보처리방침 URL: https://mano.slgdj1228.workers.dev/privacy

## 5. 테스트 → 출시 (👤)
1. 테스트 → 비공개 테스트 → 트랙 만들기 → `mano.aab` 업로드 (Play 앱 서명 사용 '예')
2. 테스터 이메일 12명 이상 추가 → 테스트 링크 공유 → 14일 유지 (개인 계정만)
3. 프로덕션 액세스 신청 → 프로덕션 트랙에 같은 AAB로 출시 → 심사(보통 며칠, 민감 권한은 더 걸림)

## 6. 출시 후
- 새 버전: `v0.2.1`처럼 태그를 올리면 CI가 AAB/APK를 만들어 GitHub 릴리스에 붙여요 → Play Console에 AAB 업로드
- 서버 업데이트는 앱 심사와 무관하게 바로 배포돼요.

## 7. 앱 파일(APK)을 서버에서 바로 받게 하기 (👤 처음 한 번)
저장소가 비공개라 GitHub 릴리스의 APK는 다른 사람이 받을 수 없어요. 스토어 출시 전까지는 서버가 APK를 직접 나눠 주게 해요.
1. Cloudflare → 오른쪽 위 프로필 → **My Profile → API Tokens → Create Token** → 템플릿 **Edit Cloudflare Workers** → 만들기 → 토큰 복사
2. Cloudflare → **Workers & Pages** 화면 오른쪽의 **Account ID** 복사
3. GitHub 저장소 → Settings → Secrets and variables → Actions → **New repository secret**
   - `CLOUDFLARE_API_TOKEN` = 1번 토큰, `CLOUDFLARE_ACCOUNT_ID` = 2번 값
4. GitHub → **Actions → deploy → Run workflow** (Worker 이름 기본값 `mano` = `mano.<계정>.workers.dev`)
   → 앱 빌드 → 서버 테스트 → 배포까지 자동으로 해요. 끝나면 `https://<서버>/mano.apk`와 `/download`에서 바로 받을 수 있어요.
- 업로드 키 시크릿(1번 섹션)이 있으면 같은 키로 서명돼서, 다음 배포 때 받은 APK가 기존 앱 위에 덮어 설치돼요.
- 대시보드에서 정한 변수(`--keep-vars`)와 시크릿(`SIGNUP_CODE`)은 그대로 유지돼요.
- 플레이 스토어에 올라가면 서버 변수 `PLAY_URL`에 스토어 주소를 넣어요. 연결 페이지와 `/download`가 스토어 버튼을 먼저 보여 줘요.
