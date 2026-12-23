package io.github.sgh1101.sonbal.policy

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SafetyPolicyTest {
    private val policy = SafetyPolicy()
    private val shop = ScreenContext("com.coupang.mobile", "쿠팡", listOf("주문/결제", "배송지", "최종 결제금액 12,900원"))
    private val plain = ScreenContext("com.coupang.mobile", "쿠팡", listOf("검색", "장바구니", "로켓배송"))

    private fun btn(label: String, kind: Kind = Kind.BUTTON) = Target(label = label, kind = kind)
    private fun tap(label: String, screen: ScreenContext = plain, kind: Kind = Kind.BUTTON) =
        policy.evaluate(Action.Tap(btn(label, kind)), screen)

    private fun assertApproval(v: Verdict, category: Category) {
        assertTrue("expected approval ($category) but was $v", v is Verdict.NeedsApproval)
        assertEquals(category, (v as Verdict.NeedsApproval).category)
    }

    private fun assertBlocked(v: Verdict) = assertTrue("expected blocked but was $v", v is Verdict.Blocked)
    private fun assertAllowed(v: Verdict) = assertEquals(Verdict.Allow, v)

    // ------------------------------------------------------------------ payment

    @Test
    fun paymentButtonsNeedApproval() {
        for (label in listOf(
            "결제하기", "12,900원 결제하기", "결제 하기", "주문하기", "구매확정", "송금하기", "이체", "충전하기",
            "네이버페이 결제", "바로 주문", "총 30,000원 구매하기", "₩9,900 결제", "동의하고 결제하기",
            "Pay now", "Place order", "Buy now", "PAY", "Pay ₩12,900", "선물하기",
        )) {
            assertApproval(tap(label, shop), Category.PAYMENT)
        }
    }

    @Test
    fun nonPaymentButtonsAreAllowed() {
        for (label in listOf(
            "장바구니 담기", "결제수단 변경", "결제 내역", "구매하기", "바로구매", "상품 더보기", "간편결제", "카드결제",
            "결제 방법 선택", "Payment methods", "Purchase history", "쿠폰 받기", "",
        )) {
            assertAllowed(tap(label, shop))
        }
    }

    @Test
    fun pickingPaymentOptionsIsNotPaying() {
        assertAllowed(tap("네이버페이 결제", shop, Kind.RADIO))
        assertAllowed(tap("위 내용을 확인했으며 결제에 동의합니다", shop, Kind.CHECKBOX))
    }

    @Test
    fun confirmInPaymentDialogNeedsApproval() {
        val dialog = ScreenContext("com.nhn.android.search", "네이버", listOf("12,900원을 결제하시겠습니까?", "취소", "확인"))
        assertApproval(tap("확인", dialog), Category.PAYMENT)
        assertAllowed(tap("취소", dialog))
        // The same "확인" elsewhere is fine.
        assertAllowed(tap("확인", plain))
    }

    @Test
    fun coordinateTapOnCheckoutScreenNeedsApproval() {
        val checkout = ScreenContext("com.coupang.mobile", "쿠팡", listOf("배송지", "12,900원 결제하기"))
        assertApproval(policy.evaluate(Action.Tap(null), checkout), Category.PAYMENT)
        assertAllowed(policy.evaluate(Action.Tap(null), plain))
    }

    @Test
    fun slideToPayNeedsApproval() {
        assertApproval(policy.evaluate(Action.Swipe(btn("밀어서 결제하기")), plain), Category.PAYMENT)
        assertAllowed(policy.evaluate(Action.Swipe(btn("배너")), plain))
    }

    @Test
    fun scrollingAndNavigationAreAlwaysAllowed() {
        assertAllowed(policy.evaluate(Action.Scroll(null), shop))
        for (key in listOf("back", "home", "recents", "notifications")) {
            assertAllowed(policy.evaluate(Action.PressKey(key), shop))
        }
    }

    // ------------------------------------------------------------------ identity

    private val idScreen = ScreenContext(
        "com.coupang.mobile", "쿠팡",
        listOf("휴대폰 본인인증", "통신사 선택", "SKT", "KT", "LG U+", "휴대폰 번호", "인증요청", "취소"),
    )

    @Test
    fun identityStepsNeedApproval() {
        assertApproval(tap("인증요청", idScreen), Category.IDENTITY)
        assertApproval(tap("다음", idScreen), Category.IDENTITY)
        assertApproval(tap("본인인증하기", plain), Category.IDENTITY)
        assertApproval(tap("인증번호 받기", plain), Category.IDENTITY)
        assertAllowed(tap("취소", idScreen))
        assertAllowed(tap("SKT", idScreen, Kind.RADIO))
    }

    @Test
    fun typingOnIdentityScreensNeedsApproval() {
        val field = Target(label = "", hint = "휴대폰 번호 입력", kind = Kind.INPUT)
        assertApproval(policy.evaluate(Action.TypeText(field, "01012345678"), idScreen), Category.IDENTITY)
        val codeField = Target(hint = "인증번호 6자리", kind = Kind.INPUT)
        assertApproval(policy.evaluate(Action.TypeText(codeField, "123456"), plain), Category.IDENTITY)
        val cardField = Target(hint = "카드번호", kind = Kind.INPUT)
        assertApproval(policy.evaluate(Action.TypeText(cardField, "1234"), plain), Category.IDENTITY)
    }

    @Test
    fun typingSensitiveNumbersNeedsApproval() {
        val search = Target(hint = "검색어를 입력하세요", kind = Kind.INPUT)
        assertApproval(policy.evaluate(Action.TypeText(search, "900101-1234567"), plain), Category.IDENTITY)
        assertApproval(policy.evaluate(Action.TypeText(search, "4111 1111 1111 1111"), plain), Category.IDENTITY)
        assertAllowed(policy.evaluate(Action.TypeText(search, "물티슈 100매"), plain))
        assertAllowed(policy.evaluate(Action.TypeText(search, "010-1234-5678"), plain))
    }

    @Test
    fun enterOnIdentityScreenNeedsApproval() {
        assertApproval(policy.evaluate(Action.PressKey("enter"), idScreen), Category.IDENTITY)
        assertAllowed(policy.evaluate(Action.PressKey("enter"), plain))
    }

    // ------------------------------------------------------------------ passwords

    @Test
    fun passwordsAreNeverTyped() {
        val pw = Target(hint = "비밀번호", kind = Kind.INPUT, isPassword = true)
        assertBlocked(policy.evaluate(Action.TypeText(pw, "hunter2"), plain))
        val pin = Target(label = "PIN", kind = Kind.INPUT)
        assertBlocked(policy.evaluate(Action.TypeText(pin, "1234"), plain))
        val english = Target(hint = "Password", kind = Kind.INPUT)
        assertBlocked(policy.evaluate(Action.TypeText(english, "x"), plain))
    }

    @Test
    fun passwordKeypadDigitsAreBlocked() {
        val keypad = ScreenContext("com.coupang.mobile", "쿠팡", listOf("결제 비밀번호 6자리를 입력해주세요", "1", "2", "3", "재배열"))
        assertBlocked(tap("1", keypad))
        assertBlocked(tap("7", keypad))
        assertAllowed(tap("재배열", keypad))
        // A secure keypad with no readable keys: raw taps go to the owner.
        assertApproval(policy.evaluate(Action.Tap(null), keypad), Category.IDENTITY)
        // Digits on a normal screen (quantity picker) are fine.
        assertAllowed(tap("2", plain))
    }

    // ------------------------------------------------------------------ apps & links

    @Test
    fun sensitiveAppsNeedApproval() {
        for (pkg in listOf("viva.republica.toss", "com.kbstar.kbbank", "com.sktelecom.tauth", "com.kakaopay.app", "com.example.mybank")) {
            assertTrue(pkg, policy.isSensitivePackage(pkg))
            assertApproval(policy.evaluate(Action.OpenApp(pkg), plain), Category.SENSITIVE_APP)
        }
        for (pkg in listOf("com.coupang.mobile", "com.nhn.android.search", "com.kakao.talk", "com.sampleapp", "com.android.chrome")) {
            assertFalse(pkg, policy.isSensitivePackage(pkg))
            assertAllowed(policy.evaluate(Action.OpenApp(pkg), plain))
        }
        val inBank = ScreenContext("com.kbstar.kbbank", "KB스타뱅킹", listOf("계좌 조회"))
        assertApproval(tap("계좌 조회", inBank), Category.SENSITIVE_APP)
        val relaxed = SafetyPolicy(PolicyConfig(sensitiveApps = false))
        assertAllowed(relaxed.evaluate(Action.OpenApp("viva.republica.toss"), plain))
        // Payment rules still apply with sensitive apps switched off.
        assertApproval(relaxed.evaluate(Action.Tap(btn("송금하기")), inBank), Category.PAYMENT)
    }

    @Test
    fun dangerousLinksAreBlocked() {
        for (url in listOf("tel:01012345678", "sms:010", "intent://scan/#Intent;scheme=zxing;end", "javascript:alert(1)",
            "file:///sdcard/a", "content://x", "sonbal://pair?s=https://evil.example&c=abc", "not a url")) {
            assertBlocked(policy.evaluate(Action.OpenUrl(url), plain))
        }
        assertAllowed(policy.evaluate(Action.OpenUrl("https://www.coupang.com/vp/products/1"), plain))
        assertAllowed(policy.evaluate(Action.OpenUrl("coupang://search?q=x", "com.coupang.mobile"), plain))
        assertApproval(policy.evaluate(Action.OpenUrl("supertoss://send", "viva.republica.toss"), plain), Category.SENSITIVE_APP)
    }

    @Test
    fun sonbalProtectsItself() {
        val own = ScreenContext("io.github.sgh1101.sonbal", "마노", listOf("AI 일시정지"))
        assertBlocked(tap("AI 일시정지", own))
        assertAllowed(policy.evaluate(Action.PressKey("home"), own))
        assertBlocked(policy.evaluate(Action.OpenApp("io.github.sgh1101.sonbal"), plain))
        val a11y = ScreenContext("com.android.settings", "설정", listOf("접근성", "설치된 앱", "마노", "사용 안 함"))
        assertBlocked(tap("마노", a11y))
        val wifi = ScreenContext("com.android.settings", "설정", listOf("Wi-Fi", "블루투스"))
        assertAllowed(tap("Wi-Fi", wifi))
    }

    // ------------------------------------------------------------------ destructive & custom

    @Test
    fun destructiveActionsNeedApproval() {
        assertApproval(tap("회원탈퇴"), Category.DESTRUCTIVE)
        assertApproval(tap("멤버십 해지하기"), Category.DESTRUCTIVE)
        assertApproval(tap("확인", ScreenContext("com.coupang.mobile", "", listOf("정말 탈퇴하시겠습니까?"))), Category.DESTRUCTIVE)
        assertAllowed(tap("필터 초기화"))
        assertAllowed(SafetyPolicy(PolicyConfig(destructive = false)).evaluate(Action.Tap(btn("회원탈퇴")), plain))
    }

    @Test
    fun customKeywordsNeedApproval() {
        val p = SafetyPolicy(PolicyConfig(customKeywords = listOf("예약", "reserve")))
        assertApproval(p.evaluate(Action.Tap(btn("예약하기")), plain), Category.CUSTOM)
        assertApproval(p.evaluate(Action.Tap(btn("Reserve a table")), plain), Category.CUSTOM)
        assertAllowed(p.evaluate(Action.Tap(btn("검색")), plain))
    }

    // ------------------------------------------------------------------ ways around the button rules

    private val payDialog = ScreenContext("com.coupang.mobile", "쿠팡", listOf("12,900원을 결제하시겠습니까?", "취소", "확인"))
    private val pinPad = ScreenContext("com.coupang.mobile", "쿠팡", listOf("결제 비밀번호 6자리를 입력해주세요", "재배열"))

    @Test
    fun swipeThatIsReallyATapFollowsTapRules() {
        fun swipe(t: Target?, s: ScreenContext) = policy.evaluate(Action.Swipe(t, tapLike = true), s)
        assertBlocked(swipe(btn("1"), pinPad))
        assertApproval(swipe(btn("확인"), payDialog), Category.PAYMENT)
        assertApproval(swipe(btn("다음"), idScreen), Category.IDENTITY)
        assertApproval(swipe(btn("회원탈퇴"), plain), Category.DESTRUCTIVE)
        assertApproval(swipe(null, pinPad), Category.IDENTITY)
        assertAllowed(swipe(btn("장바구니 담기"), plain))
        // A real swipe away from the element does not click it (e.g. swiping up on a lock screen).
        assertAllowed(policy.evaluate(Action.Swipe(btn("다음")), idScreen))
        assertAllowed(policy.evaluate(Action.Swipe(null), idScreen))
    }

    @Test
    fun tapLikeSwipeGeometry() {
        assertTrue(isTapLikeSwipe(100f, 100f, 100f, 100f, 48f))
        assertTrue(isTapLikeSwipe(100f, 100f, 130f, 100f, 48f))
        assertFalse(isTapLikeSwipe(100f, 100f, 400f, 100f, 48f))
        // Long, but it never leaves the wide button it started on.
        assertTrue(isTapLikeSwipe(100f, 100f, 400f, 100f, 48f, 50, 80, 450, 160))
        assertFalse(isTapLikeSwipe(100f, 100f, 100f, 900f, 48f, 50, 80, 450, 160))
    }

    @Test
    fun unlabelledSliderOnCheckoutNeedsApproval() {
        val slide = ScreenContext("com.coupang.mobile", "쿠팡", listOf("밀어서 결제하기"))
        assertApproval(policy.evaluate(Action.Swipe(btn("", Kind.IMAGE)), slide), Category.PAYMENT)
        assertAllowed(policy.evaluate(Action.Swipe(btn("", Kind.IMAGE)), plain))
    }

    @Test
    fun unlabelledButtonsAreJudgedByTheScreen() {
        assertApproval(tap("", pinPad, Kind.IMAGE), Category.IDENTITY)
        assertApproval(tap("", payDialog), Category.PAYMENT)
        assertApproval(tap("", idScreen), Category.IDENTITY)
        assertAllowed(tap("", plain))
        assertAllowed(tap("", idScreen, Kind.INPUT)) // focusing a field sends nothing
        assertAllowed(tap("", idScreen, Kind.CHECKBOX))
    }

    @Test
    fun paymentButtonInsideALongLabelNeedsApproval() {
        val info = "로켓배송 내일 도착 예정 상품 3개 배송비 무료 쿠폰 할인 적용 포인트 적립 예정 배송지 우리집 문 앞에 놓아 주세요 부재 시 경비실에 맡겨 주세요 일회용 포장 최소화 부탁드려요 주문 정보를 다시 한번 꼼꼼하게 확인해 주세요"
        assertTrue(Text.compact(info).length > 80)
        assertApproval(tap("$info 결제하기"), Category.PAYMENT)
        assertApproval(tap("결제하기 $info"), Category.PAYMENT)
        assertAllowed(tap(info))
        assertAllowed(tap("$info 결제하기", plain, Kind.TEXT))
    }

    @Test
    fun enterOnCheckoutNeedsApproval() {
        val checkout = ScreenContext("com.coupang.mobile", "쿠팡", listOf("배송 메모", "총 12,900원 결제하기"))
        assertApproval(policy.evaluate(Action.PressKey("enter"), checkout), Category.PAYMENT)
        val memo = Target(hint = "배송 메모", kind = Kind.INPUT)
        assertApproval(policy.evaluate(Action.TypeText(memo, "문 앞", submit = true), checkout), Category.PAYMENT)
        assertAllowed(policy.evaluate(Action.TypeText(memo, "문 앞"), checkout))
        // Searching stays free where payment words are only navigation or promotion.
        val home = ScreenContext("com.coupang.mobile", "쿠팡", listOf("검색", "주문", "결제 내역", "30,000원 이상 구매 시 무료배송", "선물하기"))
        assertAllowed(policy.evaluate(Action.PressKey("enter"), home))
    }

    @Test
    fun appStorePurchaseButtonsNeedApproval() {
        val play = ScreenContext("com.android.vending", "Google Play 스토어", listOf("프리미엄", "월 9,900원"))
        for (label in listOf("구매", "구독", "원탭 구매", "1-탭 구매", "Buy", "Subscribe", "1-tap buy", "₩5,500", "5,500원")) {
            assertApproval(tap(label, play), Category.PAYMENT)
        }
        for (label in listOf("설치", "업데이트", "열기", "검색")) assertAllowed(tap(label, play))
        // Following a channel elsewhere is not a purchase.
        assertAllowed(tap("구독", ScreenContext("com.google.android.youtube", "YouTube", listOf("구독"))))
    }

    @Test
    fun freeTrialsNeedApproval() {
        assertApproval(tap("무료 체험 시작하기"), Category.PAYMENT)
        assertApproval(tap("Start free trial"), Category.PAYMENT)
    }

    @Test
    fun strictestVerdictWins() {
        // A payment button inside a bank app is reported as payment, the more specific reason.
        val inBank = ScreenContext("com.kbstar.kbbank", "KB스타뱅킹", emptyList())
        assertApproval(policy.evaluate(Action.Tap(btn("이체하기")), inBank), Category.PAYMENT)
    }
}
