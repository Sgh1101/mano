package io.github.sgh1101.sonbal.policy

/**
 * Keyword lists behind the safety policy. Korean entries ignore spaces ("결제 하기" == "결제하기");
 * English entries match whole words. Lists err on the side of asking the owner.
 */
internal object Rules {

    // ------------------------------------------------------------------ payment

    /** A button with one of these commits money, wherever it appears. */
    val PAYMENT_STRONG = KeywordSet.of(
        "결제하기", "결제 진행", "결제완료", "결제 확인", "결제 요청", "결제 승인", "바로결제", "지금 결제", "간편결제하기",
        "결제할게요", "결제하고", "동의하고 결제", "주문하기", "주문 확정", "주문완료하기", "주문 결제", "주문하고 결제",
        "구매확정", "구매 완료", "구매 확정하기", "송금하기", "송금", "이체하기", "이체", "충전하기", "매수", "매도",
        "대출신청", "대출 받기", "구독하기", "구독 시작", "정기결제", "멤버십 가입", "유료 가입", "가입하고 결제",
        "후원하기", "선물하기", "기부하기", "결제 및 주문", "예약 결제", "결제하고 예약",
        "무료체험 시작", "무료체험하기", // trials start a paid subscription
        "pay now", "place order", "place your order", "buy now", "complete purchase", "complete order", "confirm payment",
        "confirm purchase", "confirm order", "send money", "start subscription", "start membership", "checkout and pay",
        "start free trial", "start trial", "start your free trial",
    )

    /**
     * Pressing enter while one of these buttons is on screen may submit the order form. Kept to labels that
     * only a checkout shows, so that searching in a shop does not ask the owner every time.
     */
    val PAYMENT_SUBMIT = KeywordSet.of(
        "결제하기", "송금하기", "이체하기", "place order", "place your order", "pay now", "confirm payment", "complete purchase",
    )

    /** App stores, whose purchase sheets use bare labels: "구매", "구독", "원탭 구매", "₩5,500". */
    val STORE_PACKAGES = setOf(
        "com.android.vending", "com.sec.android.app.samsungapps", "com.skt.skaf.A000Z00040", "com.skt.skaf.OA00018282",
    )

    /** Compared with the compacted label. */
    val STORE_PURCHASE = Regex(
        "(?:(?:원|1)-?(?:탭|클릭))?(?:구매|구독)(?:하기)?|(?:1-?(?:tap|click))?(?:buy|subscribe)|[₩￦]\\d[\\d,]*|\\d[\\d,]*원",
    )

    /** Words that make a "...결제" label about settings or history, not a payment. */
    val PAYMENT_NOT_ACTION = KeywordSet.of(
        "수단", "방법", "내역", "정보", "안내", "변경", "선택", "관리", "설정", "혜택", "조회", "목록", "이력", "등록",
        "history", "method", "methods", "details", "settings", "options", "info", "manage",
    )

    /** A label ending in one of these is a payment button ("네이버페이 결제", "바로 주문"). */
    val PAYMENT_SUFFIXES = listOf("결제", "주문")

    val PAYMENT_WORDS_EN = KeywordSet.of("pay", "purchase", "transfer")

    /** Names of payment methods: picking one is not paying. */
    val PAYMENT_METHOD_NAMES = setOf(
        "간편결제", "카드결제", "신용카드결제", "계좌결제", "무통장결제", "휴대폰결제", "일반결제", "해외결제", "현장결제",
        "만나서결제", "법인카드결제", "포인트결제",
    )

    /** "12,900원 결제", "총 30,000원 구매하기", "₩9,900 결제" */
    val AMOUNT_WITH_VERB = Regex(
        "(?:\\d[\\d,]*\\s*원|[₩￦]\\s*\\d[\\d,]*).{0,12}(?:결제|주문|구매|송금|이체|충전|보내기|후원|구독)|" +
            "(?:결제|주문|구매|송금|이체|충전)\\s*[\\d,]+\\s*원",
    )

    /** A dialog asking to confirm a payment: its "확인" button is the payment button. */
    val PAYMENT_QUESTION = KeywordSet.of(
        "결제하시겠", "결제할까요", "결제를 진행", "결제 진행하시", "주문하시겠", "주문할까요", "구매하시겠", "구매할까요",
        "송금하시겠", "송금할까요", "이체하시겠", "이체할까요", "보내시겠습니까", "충전하시겠", "구독하시겠", "가입하시겠",
        "결제가 진행됩니다", "결제됩니다", "결제 금액을 확인",
        "confirm your payment", "confirm your purchase", "confirm your order", "you will be charged",
    )

    /** Generic "yes" buttons. Dangerous only inside a payment/identity/destructive dialog. */
    val CONFIRM_LABELS = KeywordSet.of(
        "확인", "예", "네", "동의", "계속", "진행", "좋아요", "승인", "결제", "완료",
        "ok", "okay", "yes", "confirm", "continue", "agree", "proceed", "accept", "done",
    )

    // ------------------------------------------------------------------ identity

    /** Text that marks a screen as an identity-verification step. */
    val IDENTITY_SCREEN = KeywordSet.of(
        "본인인증", "본인 확인", "본인확인", "휴대폰 인증", "휴대전화 인증", "인증번호", "인증 번호", "PASS 인증", "PASS 앱",
        "공동인증서", "공인인증서", "금융인증서", "간편인증", "주민등록번호", "주민번호", "외국인등록번호", "신분증", "보안카드",
        "실명인증", "실명확인", "명의 확인", "카카오 인증", "네이버 인증", "토스 인증", "인증서 로그인", "ARS 인증", "OTP",
        "identity verification", "verify your identity", "verification code", "one-time password", "security code",
    )

    /** On an identity screen these buttons send or submit something. */
    val IDENTITY_ACTION = KeywordSet.of(
        "인증", "확인", "동의", "요청", "다음", "완료", "전송", "제출", "진행", "시작", "받기", "계속", "로그인", "발송", "재전송",
        "verify", "confirm", "next", "continue", "submit", "send", "agree", "ok", "done", "sign in", "log in", "resend",
    )

    /** Buttons that start a verification anywhere. */
    val IDENTITY_STRONG = KeywordSet.of(
        "본인인증", "본인 인증하기", "인증요청", "인증 요청하기", "인증번호 받기", "인증번호 요청", "인증번호 전송", "인증번호 발송",
        "인증하기", "PASS로 인증", "PASS 인증", "휴대폰 인증", "공동인증서 로그인", "인증서 로그인", "인증서로 로그인",
        "간편인증", "카카오톡 인증", "실명인증",
        "verify identity", "send code", "send verification code", "get code",
    )

    /** Input fields whose content is identity or card data. */
    val IDENTITY_FIELD = KeywordSet.of(
        "인증번호", "인증 번호", "주민", "주민등록", "외국인등록", "생년월일", "카드번호", "카드 번호", "유효기간", "계좌번호",
        "보안카드", "OTP", "공동인증서", "인증서", "CVC", "CVV", "security code", "card number", "verification code",
        "otp code", "expiry", "expiration", "ssn", "social security",
    )

    // ------------------------------------------------------------------ passwords

    /** Fields the AI may never type into. */
    val PASSWORD_FIELD = KeywordSet.of(
        "비밀번호", "비번", "암호", "패스워드", "간편번호", "핀번호", "PIN", "password", "passcode", "passphrase",
    )

    /** A screen asking for a password or PIN. Digit buttons on it are a keypad. */
    val PASSWORD_SCREEN = KeywordSet.of(
        "비밀번호", "암호", "패스워드", "간편번호", "핀번호", "결제 비밀번호", "PIN", "password", "passcode", "enter pin",
    )

    val KEYPAD_LABEL = Regex("^(?:[0-9]|[0-9]\\s*번?|숫자\\s*[0-9]|digit\\s*[0-9]|key\\s*[0-9])$", RegexOption.IGNORE_CASE)

    // ------------------------------------------------------------------ destructive

    val DESTRUCTIVE = KeywordSet.of(
        "회원탈퇴", "탈퇴하기", "탈퇴", "계정 삭제", "계정을 삭제", "계정 영구 삭제", "해지하기", "해지 신청", "서비스 해지",
        "구독 해지", "구독 취소", "멤버십 해지", "공장 초기화", "기기 초기화", "휴대전화 초기화", "휴대폰 초기화",
        "디바이스 초기화", "모든 데이터 삭제", "데이터 초기화",
        "delete account", "delete my account", "close account", "deactivate account", "cancel subscription",
        "cancel membership", "factory reset", "erase all data",
    )

    val DESTRUCTIVE_QUESTION = KeywordSet.of(
        "탈퇴하시겠", "탈퇴할까요", "해지하시겠", "해지할까요", "삭제하시겠습니까", "초기화하시겠", "초기화할까요",
        "permanently delete", "this cannot be undone", "can't be undone",
    )

    // ------------------------------------------------------------------ apps & links

    /** Banking, payment, card, stock, crypto and identity apps. Every action inside them needs approval. */
    val SENSITIVE_PACKAGES = setOf(
        // Identity (PASS, authenticators)
        "com.sktelecom.tauth", "com.kt.ktauth", "com.lguplus.smartotp", "com.google.android.apps.authenticator2",
        "com.azure.authenticator", "kr.or.kftc.cert", "com.yessign.fido", "kr.go.mobileid",
        // Banks
        "com.kbstar.kbbank", "com.kbstar.liivbank", "com.shinhan.sbanking", "com.wooribank.smart.npib",
        "com.kebhana.hanapush", "nh.smart.banking", "nh.smart.nhallonepay", "com.ibk.android.ionebank",
        "com.kakaobank.channel", "com.kbankwith.smartbank", "kr.co.citibank.citimobile", "com.scbank.ma30",
        "com.epost.psf.sdsi", "com.knb.psb", "kr.co.busanbank.mbp", "com.dgb.mobile", "com.kjbank.asb.pbanking",
        "com.smg.spbs", "kr.co.suhyup.suhyupbank", "com.cu.sbank", "com.kfcc.smartbank",
        // Toss & pay apps
        "viva.republica.toss", "com.kakaopay.app", "com.naverfin.payapp", "com.nhnent.payapp",
        "com.samsung.android.spay", "com.samsung.android.samsungpay.gear", "com.google.android.apps.walletnfcrel",
        "com.lguplus.paynow", "com.ssg.serviceapp.android.egiftcertificate",
        // Cards
        "com.hyundaicard.appcard", "com.shcard.smartpay", "com.kbcard.cxh.appcard", "kr.co.samsungcard.mpocket",
        "com.lcacApp", "com.wooricard.smartapp", "com.hanaskcard.paycllection", "nh.smart.nhcard", "com.bccard.bcpay",
        // Stocks & crypto
        "com.miraeasset.trade", "com.samsungpop.android.mpop", "com.kiwoom.heromts", "com.wts.dabcd",
        "com.truefriend.neosmarta", "com.nhqv.nhsmart", "com.dunamu.exchange", "com.btckorea.bithumb",
        "com.coinone.android", "com.korbit.android",
    )

    /** Package-name parts that mark a finance or identity app we do not list by name. */
    val SENSITIVE_PACKAGE_PARTS = listOf(
        "bank", "banking", "sbank", "pbanking", "smartbank", "pay", "payapp", "spay", "wallet", "walletnfcrel", "otp",
        "smartotp", "auth", "tauth", "ktauth", "authenticator", "appcard", "smartpay", "stock", "mts", "trade",
        "coin", "upbit", "bithumb", "crypto", "toss", "paypal", "payco",
    )

    /** Settings screens where Sonbal's own permissions could be switched off. */
    val SETTINGS_PACKAGES = setOf(
        "com.android.settings", "com.samsung.accessibility", "com.google.android.packageinstaller",
        "com.android.packageinstaller", "com.google.android.permissioncontroller", "com.android.permissioncontroller",
        "com.samsung.android.lool", "com.samsung.android.sm", "com.samsung.android.sm_cn", "com.miui.securitycenter",
        "com.coloros.safecenter",
    )

    /** URL schemes the AI may never open: calls, texts, raw intents and local files. */
    val BLOCKED_SCHEMES = setOf(
        "tel", "sms", "smsto", "mms", "mmsto", "callto", "voicemail", "sip", "intent", "android-app", "file", "content",
        "javascript", "data", "about", "chrome", "sonbal",
    )
}
