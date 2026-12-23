package io.github.sgh1101.sonbal.policy

import kotlin.math.hypot

/** What kind of on-screen element an action targets. */
enum class Kind { BUTTON, INPUT, CHECKBOX, SWITCH, RADIO, IMAGE, ITEM, SCROLL, TEXT, NONE }

/** The element an action is aimed at, as the policy sees it. */
data class Target(
    val label: String = "",
    val hint: String = "",
    val viewId: String = "",
    val kind: Kind = Kind.NONE,
    val isPassword: Boolean = false,
)

/** What is on screen right now. */
data class ScreenContext(
    val packageName: String = "",
    val appLabel: String = "",
    /** Every visible text on screen: labels, plain text, dialog titles. */
    val texts: List<String> = emptyList(),
)

/** An action the AI asked for, before it runs. */
sealed interface Action {
    /** [target] is null when the AI tapped raw coordinates that hit no known element. */
    data class Tap(val target: Target?, val longPress: Boolean = false) : Action
    data class TypeText(val target: Target?, val text: String, val submit: Boolean = false) : Action
    data class PressKey(val key: String) : Action
    /**
     * [target] is the element under the swipe's starting point. [tapLike] marks a swipe that ends where it
     * began (see [isTapLikeSwipe]): Android delivers those as a click, so they are judged as a tap.
     */
    data class Swipe(val target: Target?, val tapLike: Boolean = false) : Action
    data class Scroll(val target: Target?) : Action
    data class OpenApp(val packageName: String, val label: String = "") : Action
    /** [handlerPackage] is the app that would open the link, if known. */
    data class OpenUrl(val url: String, val handlerPackage: String? = null, val handlerLabel: String = "") : Action
}

/**
 * True when a swipe from (x1,y1) to (x2,y2) reaches the app as a click: it hardly moves, or it never leaves
 * the pressable element it started on ([left]..[bottom], if any). [slop] is how far outside still counts.
 */
fun isTapLikeSwipe(
    x1: Float, y1: Float, x2: Float, y2: Float, slop: Float,
    left: Int? = null, top: Int = 0, right: Int = 0, bottom: Int = 0,
): Boolean {
    if (hypot(x2 - x1, y2 - y1) <= slop) return true
    if (left == null) return false
    return x2 >= left - slop && x2 <= right + slop && y2 >= top - slop && y2 <= bottom + slop
}

enum class Category(val wire: String, val korean: String) {
    PAYMENT("payment", "결제"),
    IDENTITY("identity", "본인인증"),
    DESTRUCTIVE("destructive", "탈퇴·해지"),
    SENSITIVE_APP("sensitive_app", "금융·인증 앱"),
    CUSTOM("custom", "내 규칙"),
}

sealed interface Verdict {
    data object Allow : Verdict

    /** Pause and ask the owner. [reason] is Korean and shown to the owner and the AI. */
    data class NeedsApproval(val category: Category, val reason: String) : Verdict

    /** Never allowed, even with approval. [reason] is shown to the AI. */
    data class Blocked(val reason: String) : Verdict
}

data class PolicyConfig(
    /** Ask before any action inside banking, pay, card, stock and identity apps. */
    val sensitiveApps: Boolean = true,
    /** Ask before account deletion, cancellation and factory resets. */
    val destructive: Boolean = true,
    /** Owner's own words: any button containing one needs approval. */
    val customKeywords: List<String> = emptyList(),
    /** Extra packages the owner marked as sensitive. */
    val extraSensitivePackages: Set<String> = emptySet(),
    val ownPackage: String = "io.github.sgh1101.sonbal",
    val ownLabel: String = "마노",
)

/**
 * Decides whether an AI action may run, must wait for the owner, or is never allowed.
 * Payment, identity verification and password protection cannot be switched off.
 * Pure Kotlin so it can be unit-tested without Android.
 */
class SafetyPolicy(val config: PolicyConfig = PolicyConfig()) {
    private val custom = KeywordSet(config.customKeywords)

    fun evaluate(action: Action, screen: ScreenContext): Verdict {
        val verdicts = mutableListOf<Verdict>()
        selfProtection(action, screen)?.let { return it }
        when (action) {
            is Action.PressKey -> keyRules(action, screen, verdicts)
            is Action.Scroll -> Unit
            is Action.Tap -> tapRules(action.target, screen, verdicts)
            is Action.Swipe -> swipeRules(action, screen, verdicts)
            is Action.TypeText -> typeRules(action, screen, verdicts)
            is Action.OpenApp -> openAppRules(action, verdicts)
            is Action.OpenUrl -> openUrlRules(action, verdicts)
        }
        return strictest(verdicts)
    }

    fun isSensitivePackage(pkg: String): Boolean {
        if (pkg.isEmpty()) return false
        if (pkg in Rules.SENSITIVE_PACKAGES || pkg in config.extraSensitivePackages) return true
        val parts = pkg.lowercase().split('.', '_')
        return parts.any { seg ->
            Rules.SENSITIVE_PACKAGE_PARTS.any { p -> seg == p || (p.length >= 4 && (seg.startsWith(p) || seg.endsWith(p))) }
        }
    }

    // ------------------------------------------------------------------ rules

    private fun selfProtection(action: Action, screen: ScreenContext): Verdict? {
        when (action) {
            is Action.OpenApp ->
                if (action.packageName == config.ownPackage) return Verdict.Blocked("The AI may not open or change the Mano app.")
            is Action.OpenUrl -> {
                if (action.handlerPackage == config.ownPackage || schemeOf(action.url) == "sonbal") {
                    return Verdict.Blocked("Mano links (pairing) can only be opened by the owner.")
                }
            }
            is Action.PressKey -> return null
            is Action.Scroll -> return null
            else -> {
                if (screen.packageName == config.ownPackage) {
                    return Verdict.Blocked("The AI may not operate the Mano app itself. Press home or open another app.")
                }
                if (screen.packageName in Rules.SETTINGS_PACKAGES &&
                    screen.texts.any { Text.compact(it).contains(Text.compact(config.ownLabel)) }
                ) {
                    return Verdict.Blocked("This settings screen controls Mano itself; only the owner may change it.")
                }
            }
        }
        return null
    }

    private fun keyRules(action: Action.PressKey, screen: ScreenContext, out: MutableList<Verdict>) {
        if (action.key != "enter") return // back, home, recents and notifications are always allowed
        submitRules(screen, out)
    }

    /** Pressing enter / submit on a sensitive screen is like tapping its main button. */
    private fun submitRules(screen: ScreenContext, out: MutableList<Verdict>) {
        sensitiveAppRule(screen, out)
        Rules.PAYMENT_QUESTION.findIn(screen.texts)?.let {
            out += Verdict.NeedsApproval(Category.PAYMENT, "결제 확인 화면에서 엔터(제출)를 누르려고 해요")
        }
        screen.texts.firstOrNull { Text.compact(it).length <= 30 && Rules.PAYMENT_SUBMIT.matches(it) }?.let {
            out += Verdict.NeedsApproval(Category.PAYMENT, "결제 버튼(‘${Text.clip(Text.tidy(it), 40)}’)이 있는 화면에서 엔터(제출)를 누르려고 해요")
        }
        Rules.IDENTITY_SCREEN.findIn(screen.texts)?.let { kw ->
            out += Verdict.NeedsApproval(Category.IDENTITY, "본인인증 화면(‘$kw’)에서 엔터(제출)를 누르려고 해요")
        }
    }

    private fun tapRules(target: Target?, screen: ScreenContext, out: MutableList<Verdict>) {
        sensitiveAppRule(screen, out)
        val label = target?.label.orEmpty()

        // Password keypads: digits are never pressed by the AI.
        val passwordScreen = Rules.PASSWORD_SCREEN.findIn(screen.texts)
        if (passwordScreen != null && target != null && Rules.KEYPAD_LABEL.matches(Text.tidy(label))) {
            out += Verdict.Blocked("This is a password/PIN keypad (‘$passwordScreen’). The AI never enters passwords or PINs; the owner must do it.")
            return
        }

        if (target == null) {
            // Raw coordinates that hit no known element: judge by what the screen is about.
            screen.texts.firstOrNull { isPaymentLabel(it, Kind.BUTTON) }?.let {
                out += Verdict.NeedsApproval(Category.PAYMENT, "결제 버튼(‘${Text.clip(Text.tidy(it), 40)}’)이 있는 화면에서 위치로 누르려고 해요")
            }
            Rules.PAYMENT_QUESTION.findIn(screen.texts)?.let {
                out += Verdict.NeedsApproval(Category.PAYMENT, "결제 확인 창에서 위치로 누르려고 해요")
            }
            Rules.IDENTITY_SCREEN.findIn(screen.texts)?.let { kw ->
                out += Verdict.NeedsApproval(Category.IDENTITY, "본인인증 화면(‘$kw’)에서 위치로 누르려고 해요")
            }
            if (passwordScreen != null) {
                out += Verdict.NeedsApproval(Category.IDENTITY, "비밀번호 입력 화면에서 위치로 누르려고 해요")
            }
            return
        }

        if (label.isBlank() && target.hint.isBlank() && isPressKind(target.kind)) unlabelledRules(passwordScreen, screen, out)

        val shown = Text.clip(Text.tidy(label), 60)
        val confirmLike = isConfirmLabel(label)

        if (isPaymentLabel(label, target.kind) || isLongPaymentLabel(label, target.kind) || isStorePurchase(label, target.kind, screen)) {
            out += Verdict.NeedsApproval(Category.PAYMENT, "결제 버튼이에요: ‘$shown’")
        } else if (confirmLike && Rules.PAYMENT_QUESTION.findIn(screen.texts) != null) {
            out += Verdict.NeedsApproval(Category.PAYMENT, "결제 확인 창의 ‘$shown’ 버튼이에요")
        }

        if (Rules.IDENTITY_STRONG.matches(label)) {
            out += Verdict.NeedsApproval(Category.IDENTITY, "본인인증 버튼이에요: ‘$shown’")
        } else {
            val idScreen = Rules.IDENTITY_SCREEN.findIn(screen.texts)
            if (idScreen != null && isActionKind(target.kind) && Rules.IDENTITY_ACTION.matches(label)) {
                out += Verdict.NeedsApproval(Category.IDENTITY, "본인인증 화면(‘$idScreen’)의 ‘$shown’ 버튼이에요")
            }
        }

        if (config.destructive) {
            if (Rules.DESTRUCTIVE.matches(label)) {
                out += Verdict.NeedsApproval(Category.DESTRUCTIVE, "탈퇴·해지·초기화 버튼이에요: ‘$shown’")
            } else if (confirmLike && Rules.DESTRUCTIVE_QUESTION.findIn(screen.texts) != null) {
                out += Verdict.NeedsApproval(Category.DESTRUCTIVE, "탈퇴·해지 확인 창의 ‘$shown’ 버튼이에요")
            }
        }

        customRule(label, out)
    }

    /**
     * A button with no readable text: secure PIN keypads and picture-only "yes" buttons look like this.
     * Judged by what the screen asks. (A checkout page alone is not enough: its back and +/- icons are often
     * unlabelled too.)
     */
    private fun unlabelledRules(passwordScreen: String?, screen: ScreenContext, out: MutableList<Verdict>) {
        if (Rules.PAYMENT_QUESTION.findIn(screen.texts) != null) {
            out += Verdict.NeedsApproval(Category.PAYMENT, "결제 확인 창에서 글자 없는 버튼을 누르려고 해요")
        }
        Rules.IDENTITY_SCREEN.findIn(screen.texts)?.let { kw ->
            out += Verdict.NeedsApproval(Category.IDENTITY, "본인인증 화면(‘$kw’)에서 글자 없는 버튼을 누르려고 해요")
        }
        if (passwordScreen != null) {
            out += Verdict.NeedsApproval(Category.IDENTITY, "비밀번호 입력 화면에서 글자 없는 버튼을 누르려고 해요")
        }
    }

    private fun swipeRules(action: Action.Swipe, screen: ScreenContext, out: MutableList<Verdict>) {
        val target = action.target
        if (action.tapLike) tapRules(target, screen, out) else sensitiveAppRule(screen, out)
        if (target != null && target.label.isNotBlank()) {
            val label = target.label
            val shown = Text.clip(Text.tidy(label), 60)
            if (isPaymentLabel(label, Kind.BUTTON)) out += Verdict.NeedsApproval(Category.PAYMENT, "밀어서 결제하는 버튼이에요: ‘$shown’")
            if (Rules.IDENTITY_STRONG.matches(label)) out += Verdict.NeedsApproval(Category.IDENTITY, "밀어서 인증하는 버튼이에요: ‘$shown’")
            customRule(label, out)
        } else if (screen.texts.any { isPaymentLabel(it, Kind.BUTTON) } || Rules.PAYMENT_QUESTION.findIn(screen.texts) != null) {
            out += Verdict.NeedsApproval(Category.PAYMENT, "결제 화면에서 화면을 밀려고 해요")
        }
    }

    private fun typeRules(action: Action.TypeText, screen: ScreenContext, out: MutableList<Verdict>) {
        val t = action.target
        val fieldText = listOfNotNull(t?.label, t?.hint, t?.viewId?.substringAfterLast('/')).joinToString(" ")
        if (t?.isPassword == true || Rules.PASSWORD_FIELD.matches(fieldText)) {
            out += Verdict.Blocked("This is a password/PIN field. The AI never types passwords; the owner must enter it on the phone.")
            return
        }
        sensitiveAppRule(screen, out)
        Rules.IDENTITY_FIELD.find(fieldText)?.let { kw ->
            out += Verdict.NeedsApproval(Category.IDENTITY, "인증·카드 정보 입력칸(‘$kw’)에 입력하려고 해요")
        }
        if (Redactor.containsSensitiveNumber(action.text)) {
            out += Verdict.NeedsApproval(Category.IDENTITY, "주민등록번호나 카드번호로 보이는 값을 입력하려고 해요")
        }
        Rules.IDENTITY_SCREEN.findIn(screen.texts)?.let { kw ->
            out += Verdict.NeedsApproval(Category.IDENTITY, "본인인증 화면(‘$kw’)에서 정보를 입력하려고 해요")
        }
        if (action.submit) submitRules(screen, out)
        customRule(fieldText, out)
    }

    private fun openAppRules(action: Action.OpenApp, out: MutableList<Verdict>) {
        if (config.sensitiveApps && isSensitivePackage(action.packageName)) {
            val name = action.label.ifBlank { action.packageName }
            out += Verdict.NeedsApproval(Category.SENSITIVE_APP, "금융·인증 앱을 열려고 해요: $name")
        }
    }

    private fun openUrlRules(action: Action.OpenUrl, out: MutableList<Verdict>) {
        val scheme = schemeOf(action.url)
        if (scheme.isEmpty()) {
            out += Verdict.Blocked("Not a valid URL. Use https://… or an app link.")
            return
        }
        if (scheme in Rules.BLOCKED_SCHEMES) {
            out += Verdict.Blocked("‘$scheme:’ links are not allowed (calls, texts, raw intents and local files are off-limits).")
            return
        }
        val handler = action.handlerPackage
        if (config.sensitiveApps && handler != null && isSensitivePackage(handler)) {
            val name = action.handlerLabel.ifBlank { handler }
            out += Verdict.NeedsApproval(Category.SENSITIVE_APP, "금융·인증 앱($name)으로 연결되는 링크예요")
        }
    }

    private fun sensitiveAppRule(screen: ScreenContext, out: MutableList<Verdict>) {
        if (config.sensitiveApps && isSensitivePackage(screen.packageName)) {
            val name = screen.appLabel.ifBlank { screen.packageName }
            out += Verdict.NeedsApproval(Category.SENSITIVE_APP, "금융·인증 앱($name) 안에서의 조작이에요")
        }
    }

    private fun customRule(label: String, out: MutableList<Verdict>) {
        if (custom.isEmpty) return
        custom.find(label)?.let { kw -> out += Verdict.NeedsApproval(Category.CUSTOM, "내 규칙 단어 ‘$kw’가 들어간 버튼이에요") }
    }

    // ------------------------------------------------------------------ helpers

    /** True for buttons that commit money: "결제하기", "12,900원 결제", "주문하기", "Place order"… */
    fun isPaymentLabel(label: String, kind: Kind): Boolean {
        if (label.isBlank()) return false
        // Ticking a checkbox or picking a payment method is not paying.
        if (kind == Kind.CHECKBOX || kind == Kind.SWITCH || kind == Kind.RADIO || kind == Kind.INPUT || kind == Kind.SCROLL) return false
        val c = Text.compact(label)
        if (c.length > 80) return false // a paragraph of text, not a button
        if (Rules.PAYMENT_STRONG.matches(label)) return true
        if (Rules.AMOUNT_WITH_VERB.containsMatchIn(Text.tidy(label))) return true
        if (c in Rules.PAYMENT_METHOD_NAMES) return false
        if (Rules.PAYMENT_NOT_ACTION.matches(label)) return false
        if (Rules.PAYMENT_SUFFIXES.any { c.endsWith(it) }) return true
        if (c.length <= 30 && Rules.PAYMENT_WORDS_EN.matches(label)) return true
        return false
    }

    /**
     * Text merged from a whole card can be too long for [isPaymentLabel]; the button's own words then sit at
     * either end. Only unmistakable payment words count here.
     */
    private fun isLongPaymentLabel(label: String, kind: Kind): Boolean {
        if (!isPressKind(kind)) return false
        val c = Text.compact(label)
        if (c.length <= 80) return false
        return Rules.PAYMENT_STRONG.matches(Text.tidy(label).take(30)) || Rules.PAYMENT_STRONG.matches(Text.tidy(label).takeLast(30))
    }

    private fun isStorePurchase(label: String, kind: Kind, screen: ScreenContext): Boolean =
        screen.packageName in Rules.STORE_PACKAGES && isPressKind(kind) && Rules.STORE_PURCHASE.matches(Text.compact(label))

    private fun isConfirmLabel(label: String): Boolean {
        val c = Text.compact(label)
        return c.isNotEmpty() && c.length <= 14 && Rules.CONFIRM_LABELS.matches(label)
    }

    private fun isActionKind(kind: Kind) =
        kind == Kind.BUTTON || kind == Kind.IMAGE || kind == Kind.ITEM || kind == Kind.TEXT || kind == Kind.NONE

    /** Things that do something when pressed, unlike fields, toggles and plain text. */
    private fun isPressKind(kind: Kind) = kind == Kind.BUTTON || kind == Kind.IMAGE || kind == Kind.ITEM

    private fun schemeOf(url: String): String {
        val m = Regex("^([A-Za-z][A-Za-z0-9+.-]*):").find(url.trim()) ?: return ""
        return m.groupValues[1].lowercase()
    }

    private fun strictest(verdicts: List<Verdict>): Verdict {
        verdicts.firstOrNull { it is Verdict.Blocked }?.let { return it }
        val approvals = verdicts.filterIsInstance<Verdict.NeedsApproval>()
        if (approvals.isEmpty()) return Verdict.Allow
        return approvals.minBy { it.category.ordinal }
    }
}
