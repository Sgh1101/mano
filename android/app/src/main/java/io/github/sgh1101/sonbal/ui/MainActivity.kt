package io.github.sgh1101.sonbal.ui

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.app.KeyguardManager
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Typeface
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings as AndroidSettings
import android.view.Gravity
import android.view.View
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Switch
import android.widget.TextView
import android.widget.Toast
import io.github.sgh1101.sonbal.BuildConfig
import io.github.sgh1101.sonbal.R
import io.github.sgh1101.sonbal.agent.AgentService
import io.github.sgh1101.sonbal.core.ActivityLog
import io.github.sgh1101.sonbal.core.AgentState
import io.github.sgh1101.sonbal.core.AgentState.Link
import io.github.sgh1101.sonbal.core.PairLink
import io.github.sgh1101.sonbal.core.Settings
import io.github.sgh1101.sonbal.net.PairingClient
import kotlinx.coroutines.Job
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * The only screen: pair with the relay, walk through the one-time phone setup,
 * choose safety rules and see what the AI did.
 */
class MainActivity : Activity() {
    private val ui = MainScope()
    private val watchers = mutableListOf<Job>()
    private lateinit var settings: Settings

    private lateinit var statusDot: View
    private lateinit var statusTitle: TextView
    private lateinit var statusDetail: TextView
    private lateinit var lastAction: TextView
    private lateinit var nextStep: android.widget.Button
    private lateinit var pauseSwitch: Switch
    private lateinit var screen: LinearLayout
    private lateinit var statusCard: LinearLayout
    private var syncingSwitch = false
    private lateinit var pairingBox: LinearLayout
    private lateinit var aiBox: LinearLayout
    private var ownerUnlockBox: LinearLayout? = null
    private var agentInfo: io.github.sgh1101.sonbal.net.AgentInfoClient.Info? = null
    private lateinit var checklist: LinearLayout
    private lateinit var logText: TextView
    private var pairing = false
    /** The link waiting in the confirm dialog; kept across rotation so the dialog comes back. */
    private var pendingLink: PairLink? = null
    private var pairDialog: AlertDialog? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        settings = Settings.get(this)
        ActivityLog.load(this)
        Palette.apply(this)
        styleSystemBars()
        setContentView(buildScreen())
        if (savedInstanceState == null) {
            handleIntent(intent)
        } else {
            val server = savedInstanceState.getString(STATE_SERVER)
            val code = savedInstanceState.getString(STATE_CODE)
            if (server != null && code != null) confirmPair(PairLink(server, code))
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        pendingLink?.let {
            outState.putString(STATE_SERVER, it.server)
            outState.putString(STATE_CODE, it.code)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntent(intent)
    }

    override fun onStart() {
        super.onStart()
        watchers += ui.launch { AgentState.status.collect { renderStatus() } }
        watchers += ui.launch { ActivityLog.entries.collect { renderLog(it) } }
    }

    override fun onResume() {
        super.onResume()
        renderStatus()
        renderPairing()
        renderChecklist()
        renderAi()
        renderOwnerUnlock()
        arrange()
        // Accessibility switched on in system settings without reading the disclosure first: ask now.
        if (!settings.accessibilityConsent && isServiceEnabled() && disclosureDialog == null && pairDialog == null) {
            showAccessibilityDisclosure(openSettingsAfter = false)
        }
    }

    // ------------------------------------------------------------------ accessibility disclosure

    private var disclosureDialog: AlertDialog? = null

    /**
     * Prominent disclosure for the AccessibilityService API (Google Play User Data policy): what is read,
     * why, where it goes, and an explicit "동의". Shown before the owner is sent to accessibility settings.
     */
    private fun showAccessibilityDisclosure(openSettingsAfter: Boolean) {
        if (disclosureDialog?.isShowing == true) return
        disclosureDialog = AlertDialog.Builder(this)
            .setTitle(getString(R.string.disclosure_title))
            .setMessage(getString(R.string.disclosure_body))
            .setCancelable(false)
            .setPositiveButton(getString(R.string.disclosure_agree)) { _, _ ->
                settings.accessibilityConsent = true
                ActivityLog.add(this, "주인", "접근성 사용 안내에 동의")
                AgentService.instance?.onPairingChanged()
                renderChecklist()
                renderStatus()
                if (openSettingsAfter && !isServiceEnabled()) openScreen(Intent(AndroidSettings.ACTION_ACCESSIBILITY_SETTINGS))
            }
            .setNegativeButton(getString(R.string.disclosure_decline)) { _, _ ->
                toast("동의하지 않으면 AI가 이 폰을 조작할 수 없어요. 언제든 체크리스트에서 다시 볼 수 있어요.")
            }
            .setOnDismissListener { disclosureDialog = null }
            .show()
    }

    private fun renderAi() {
        val box = aiBox
        box.removeAllViews()
        if (!settings.isPaired) {
            box.visibility = View.GONE
            return
        }
        box.visibility = View.VISIBLE
        val info = agentInfo
        val sub = if (!info?.deviceName.isNullOrBlank()) "${info!!.deviceName} 전용 · 쓰는 AI 하나만 하면 돼요" else "쓰는 AI 하나만 하면 돼요"
        box.addView(title("AI 연결", sub))
        if (info == null) {
            box.addView(muted("연결 정보를 불러오는 중…"))
            val server = settings.serverUrl
            val token = settings.token ?: return
            ui.launch {
                val got = io.github.sgh1101.sonbal.net.AgentInfoClient.fetch(server, token)
                if (got != null) {
                    agentInfo = got
                    renderAi()
                } else {
                    box.removeAllViews()
                    box.addView(title("AI 연결"))
                    box.addView(muted("연결 정보를 불러오지 못했어요. 인터넷을 확인하고 앱을 다시 열어 주세요."))
                }
            }
            return
        }
        fun copy(label: String, text: String, done: String) {
            val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            cm.setPrimaryClip(android.content.ClipData.newPlainText(label, text))
            toast(done)
        }
        box.addView(text("Claude · ChatGPT · 그록", 15f).apply { typeface = MEDIUM })
        box.addView(muted("주소를 AI 설정의 커넥터에 추가하고(인증 없음), 첫 프롬프트를 채팅에 붙여 넣어요."))
        val r1 = row()
        r1.addView(button("주소 복사", primary = true) { copy("마노 주소", info.mcpUrl, "주소를 복사했어요. AI 커넥터에 붙여 넣으세요") })
        r1.addView(button("첫 프롬프트 복사") { copy("마노 첫 프롬프트", info.rolePrompt, "첫 프롬프트를 복사했어요") })
        box.addView(r1)
        box.addView(divider())
        box.addView(text("피클", 15f).apply { typeface = MEDIUM })
        box.addView(muted("안내문을 피클 채팅에 붙여 넣고, 토큰을 물어보면 토큰을 붙여 넣어요."))
        val r2 = row()
        r2.addView(button("안내문 복사", primary = true) { copy("마노 안내문", info.pickleBrief, "안내문을 복사했어요. 피클 채팅에 붙여 넣으세요") })
        r2.addView(button("토큰 복사") { copy("마노 토큰", info.token, "토큰을 복사했어요. 피클이 물어볼 때 붙여 넣으세요") })
        box.addView(r2)
        box.addView(muted("주소와 토큰은 이 공기계의 열쇠예요. 새어 나갔다면 관리 페이지 → 연결 → 주소·토큰 새로 만들기.").apply { setPadding(0, dp(10), 0, 0) })
    }

    /** Nothing is unlocked until the owner accepts this; dismissing it leaves the switch off. */
    private fun confirmUnlock() {
        AlertDialog.Builder(this)
            .setTitle("잠금 자동 해제를 켤까요?")
            .setMessage(
                "• AI 주소나 토큰이 새면 남이 이 폰의 잠금을 풀고 화면을 볼 수 있어요.\n\n" +
                    "• 은행·인증 앱과 개인 사진이 없는 전용 공기계에서만 켜세요.\n\n" +
                    "• 결제·본인인증은 여전히 내 승인이 있어야 진행돼요.\n\n" +
                    "언제든 이 스위치로 끄거나 PIN을 지울 수 있어요.",
            )
            .setPositiveButton("이해했어요, 켜기") { _, _ ->
                settings.allowAiUnlock = true
                ActivityLog.add(this, "주인", "위험 안내에 동의하고 잠금 화면 자동 해제 켬")
            }
            .setNegativeButton("취소", null)
            .setOnDismissListener { renderOwnerUnlock() }
            .show()
    }

    private fun renderOwnerUnlock() {
        val box = ownerUnlockBox ?: return
        box.removeAllViews()
        box.addView(title("잠금 화면 자동 해제", "이 버전에만 있어요"))
        box.addView(muted("AI 명령이 오면 이 폰이 저장된 PIN으로 직접 잠금을 풀어요. PIN은 이 폰 안에만 암호화돼 저장되고 서버·AI는 절대 못 봐요. AI 명령이 5분 없으면 다시 잠가요. 2번 연속 실패하면 스스로 꺼져요."))
        box.addView(text("⚠ 주소·토큰이 새어 나가면 남이 잠금까지 풀 수 있어요. 숫자 PIN 잠금만 지원해요.", 13f, Palette.amber).apply { setPadding(0, dp(8), 0, 0) })
        if (settings.hasUnlockPin) {
            box.addView(switchRow("AI 명령 때 잠금 해제 허용", if (settings.unlockFailures > 0) "최근 실패 ${settings.unlockFailures}회" else "PIN 저장됨", settings.allowAiUnlock) { on ->
                if (on) confirmUnlock() else {
                    settings.allowAiUnlock = false
                    ActivityLog.add(this, "주인", "잠금 화면 자동 해제 끔")
                }
            })
            box.addView(button("PIN 지우기") {
                settings.clearUnlockPin()
                ActivityLog.add(this, "주인", "저장된 PIN을 지웠어요")
                toast("PIN을 지웠어요")
                renderOwnerUnlock()
            })
        } else {
            val field = android.widget.EditText(this).apply {
                hint = "이 폰의 잠금 PIN (숫자 4~16자리)"
                inputType = android.text.InputType.TYPE_CLASS_NUMBER or android.text.InputType.TYPE_NUMBER_VARIATION_PASSWORD
                textSize = 15f
                setTextColor(Palette.ink)
                setHintTextColor(Palette.gray)
                background = rounded(android.graphics.Color.parseColor("#1F767680"), 12)
                setPadding(dp(14), dp(12), dp(14), dp(12))
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(10) }
            }
            box.addView(field)
            box.addView(button("PIN 저장", primary = true) {
                val pin = field.text.toString()
                if (!Regex("^[0-9]{4,16}$").matches(pin)) {
                    toast("숫자 4~16자리로 넣어 주세요")
                    return@button
                }
                settings.saveUnlockPin(pin)
                field.setText("")
                ActivityLog.add(this, "주인", "잠금 해제용 PIN을 저장했어요 (이 폰에만)")
                toast("저장했어요. 아래 스위치를 켜면 동작해요")
                renderOwnerUnlock()
            })
        }
    }

    /** The paired server, or the default one this build was made for. */
    private fun serverBase(): String = settings.serverUrl.ifEmpty { BuildConfig.DEFAULT_SERVER }.trimEnd('/')

    private fun openWeb(path: String) = openScreen(Intent(Intent.ACTION_VIEW, Uri.parse(serverBase() + path)))

    private fun openAccessibilitySettings() {
        if (settings.accessibilityConsent) openScreen(Intent(AndroidSettings.ACTION_ACCESSIBILITY_SETTINGS))
        else showAccessibilityDisclosure(openSettingsAfter = true)
    }

    override fun onStop() {
        watchers.forEach { it.cancel() }
        watchers.clear()
        super.onStop()
    }

    override fun onDestroy() {
        // onSaveInstanceState already ran, so dismissing here does not lose the pending link.
        pairDialog?.dismiss()
        disclosureDialog?.dismiss()
        ui.cancel()
        super.onDestroy()
    }

    // ------------------------------------------------------------------ layout

    @Suppress("DEPRECATION")
    private fun styleSystemBars() {
        window.statusBarColor = android.graphics.Color.TRANSPARENT
        window.navigationBarColor = Palette.bg
        var flags = window.decorView.systemUiVisibility
        flags = if (Palette.dark) flags and View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR.inv() else flags or View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR
        if (Build.VERSION.SDK_INT >= 27) {
            flags = if (Palette.dark) flags and View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR.inv() else flags or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
        }
        window.decorView.systemUiVisibility = flags
    }

    private fun buildScreen(): View {
        val content = column(16).apply {
            setPadding(dp(16), dp(20), dp(16), dp(16))
        }
        screen = content

        content.addView(row().apply {
            addView(ImageView(this@MainActivity).apply {
                setImageResource(R.mipmap.ic_launcher)
                layoutParams = LinearLayout.LayoutParams(dp(44), dp(44)).apply { marginEnd = dp(12) }
            })
            addView(column().apply {
                addView(text("마노", 24f, Palette.ink, bold = true).apply { letterSpacing = -0.03f })
                addView(muted("AI 비서의 손이 되는 공기계"))
            })
        })
        content.addView(muted("결제·본인인증은 주인이 승인해야만 진행돼요. 비밀번호는 AI가 절대 입력하지 않아요.").apply {
            setPadding(0, dp(14), 0, dp(18))
        })

        // Status, with the one thing to do next while setup is unfinished
        statusCard = card()
        content.addView(statusCard.apply {
            setPadding(dp(18), dp(20), dp(18), dp(10))
            val head = row()
            statusDot = dot(Palette.gray)
            statusTitle = text("", 19f, Palette.ink, bold = true).apply { letterSpacing = -0.02f }
            statusDetail = muted("").apply { setPadding(0, dp(2), 0, 0) }
            head.addView(statusDot)
            head.addView(column().apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                addView(statusTitle)
                addView(statusDetail)
            })
            addView(head)
            nextStep = button("", primary = true) {}.apply {
                visibility = View.GONE
                textSize = 15f
                minHeight = dp(50)
                minimumHeight = dp(50)
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                    topMargin = dp(16)
                }
            }
            addView(nextStep)
            lastAction = text("", 13f, Palette.ink).apply {
                background = rounded(Palette.sunken, 12)
                setPadding(dp(12), dp(10), dp(12), dp(10))
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                    topMargin = dp(14)
                }
            }
            addView(lastAction)
            addView(divider().apply { (layoutParams as LinearLayout.LayoutParams).topMargin = dp(14) })
            val pauseRow = switchRow("AI 조작 허용", "끄면 AI 명령을 모두 거절해요 (알림에서도 바꿀 수 있어요)", !settings.paused) { allowed ->
                if (syncingSwitch) return@switchRow
                settings.paused = !allowed
                ActivityLog.add(this@MainActivity, "주인", if (allowed) "앱에서 AI 다시 허용" else "앱에서 AI 일시정지")
                AgentService.instance?.onLocalPauseChanged()
            }
            pauseSwitch = pauseRow.getChildAt(pauseRow.childCount - 1) as Switch
            addView(pauseRow)
        })

        // Pairing
        // AI connection (shown once paired): copy the address, token and guides right here.
        aiBox = card()
        content.addView(aiBox)

        pairingBox = card()
        content.addView(pairingBox)

        // Checklist
        checklist = card()
        content.addView(checklist)

        // Safety
        content.addView(card().apply {
            addView(title("안전 장치", "늘 켜져 있어요"))
            addView(bullet("✓", Palette.green, "결제·주문·송금 버튼 → 주인 승인"))
            addView(bullet("✓", Palette.green, "본인인증·인증번호 → 주인 승인"))
            addView(bullet("✓", Palette.green, "비밀번호·PIN 입력 → AI는 절대 못 해요"))
            addView(bullet("✓", Palette.green, "전화·문자 링크, 마노 앱 자신 → 차단"))
            addView(divider())
            addView(text("선택 규칙", 12f, Palette.muted).apply { typeface = MEDIUM; setPadding(0, dp(4), 0, 0) })
            addView(switchRow("금융·인증 앱 안에서는 모두 승인", "은행·페이·카드·증권·PASS 앱 속 모든 조작", settings.sensitiveApps) {
                settings.sensitiveApps = it
            })
            addView(switchRow("탈퇴·해지·초기화 → 승인", null, settings.destructive) { settings.destructive = it })
            addView(switchRow("충전 중에는 항상 깨어 있기", "명령이 바로 도착해요. 공기계는 충전기에 꽂아 두세요.", settings.stayAwakeCharging) {
                settings.stayAwakeCharging = it
                AgentService.instance?.onSettingsChanged()
            })
            addView(divider())
            addView(text("내 규칙", 15f).apply { typeface = MEDIUM; setPadding(0, dp(4), 0, 0) })
            addView(muted("이 단어가 들어간 버튼은 항상 승인받아요."))
            val custom = input("한 줄에 하나씩 (예: 예약하기)", multiLine = true).apply {
                setText(settings.customKeywords.joinToString("\n"))
            }
            addView(custom)
            addView(button("저장") {
                settings.customKeywords = custom.text.toString().lines()
                toast("저장했어요 (${settings.customKeywords.size}개)")
            })
        })

        // Owner build only: let the phone type its own PIN on the lock screen.
        if (BuildConfig.OWNER_UNLOCK) {
            ownerUnlockBox = card()
            content.addView(ownerUnlockBox)
        }

        // About: policies and account deletion (Google Play asks for both inside the app)
        content.addView(card().apply {
            addView(title("정보"))
            addView(muted("마노 서버: ${PairLink.hostOf(serverBase())}"))
            val links = row()
            links.addView(button("개인정보처리방침") { openWeb("/privacy") })
            links.addView(button("이용약관") { openWeb("/terms") })
            addView(links)
            addView(button("계정 삭제") { openWeb("/account/delete") })
        })

        // Activity log
        content.addView(card().apply {
            addView(title("최근 활동", "이 폰에만 저장돼요"))
            logText = text("", 12f, Palette.muted).apply {
                typeface = Typeface.MONOSPACE
                background = rounded(Palette.sunken, 12)
                setPadding(dp(12), dp(10), dp(12), dp(10))
            }
            addView(logText)
            addView(button("기록 지우기") { ActivityLog.clear(this@MainActivity) })
        })

        content.addView(muted("마노 ${BuildConfig.VERSION_NAME} · 오픈소스 (MIT) · github.com/Sgh1101/sonbal").apply {
            gravity = Gravity.CENTER
            setPadding(0, dp(8), 0, dp(24))
        })

        return ScrollView(this).apply {
            background = Palette.backdrop()
            fitsSystemWindows = true
            isFillViewport = true
            addView(content)
        }
    }

    // ------------------------------------------------------------------ rendering

    private fun renderStatus() {
        if (!::statusTitle.isInitialized) return
        val st = AgentState.status.value
        if (pauseSwitch.isChecked == st.localPaused) {
            syncingSwitch = true
            pauseSwitch.isChecked = !st.localPaused
            syncingSwitch = false
        }
        val serviceOn = AgentService.instance != null
        val paired = settings.isPaired
        val (color, title, detail) = when {
            !paired -> Triple(Palette.gray, "연결이 필요해요", "주인 폰의 마노 관리 페이지에서 ‘연결 QR 만들기’를 누르고, 이 폰 카메라로 찍어요.")
            !settings.accessibilityConsent -> Triple(Palette.amber, "접근성 사용 안내에 동의해 주세요", "마노가 화면에서 무엇을 읽는지 확인하고 동의하면 다음 단계로 가요.")
            !serviceOn -> Triple(Palette.amber, "접근성 권한을 켜 주세요", "설정 → 접근성 → 설치된 앱 → 마노 → 사용. 회색으로 막혀 있으면 앱 정보 → ⋮ → 제한된 설정 허용.")
            st.link == Link.REJECTED -> Triple(Palette.red, "다시 연결해 주세요", st.detail)
            st.localPaused -> Triple(Palette.blue, "AI 일시정지됨 (이 폰)", "위 스위치나 알림에서 다시 허용할 수 있어요.")
            st.consolePaused -> Triple(Palette.blue, "AI 일시정지됨 (관리 페이지)", "관리 페이지에서 다시 허용할 수 있어요.")
            st.link == Link.CONNECTED -> Triple(Palette.green, "연결됨 · AI 대기 중", "서버: ${st.detail}")
            else -> Triple(Palette.amber, "연결 중…", st.detail)
        }
        setDotColor(statusDot, color)
        statusTitle.text = title
        statusDetail.text = detail
        lastAction.text = if (st.lastAction.isNotEmpty()) "마지막 동작 · ${st.lastAction}" else ""
        lastAction.visibility = if (st.lastAction.isNotEmpty()) View.VISIBLE else View.GONE
        val next: Pair<String, () -> Unit>? = when {
            !paired -> null
            !settings.accessibilityConsent -> "접근성 안내 보고 동의하기" to { showAccessibilityDisclosure(openSettingsAfter = true) }
            !serviceOn -> (if (isServiceEnabled()) "접근성 설정 열기 (껐다 다시 켜기)" else "접근성 서비스 켜기") to { openAccessibilitySettings() }
            else -> null
        }
        nextStep.visibility = if (next == null) View.GONE else View.VISIBLE
        if (next != null) {
            nextStep.text = next.first
            nextStep.setOnClickListener { next.second() }
        }
        arrange()
    }

    /**
     * Setup first: until the phone is ready, the steps sit right under the status card;
     * once it is, the AI connection comes first and the setup cards move down.
     */
    private fun arrange() {
        if (!::screen.isInitialized) return
        val paired = settings.isPaired
        val ready = paired && settings.accessibilityConsent && isServiceEnabled() && AgentService.instance != null
        val order: List<View> = when {
            !paired -> listOf(pairingBox, checklist, aiBox)
            !ready -> listOf(checklist, pairingBox, aiBox)
            else -> listOf(aiBox, checklist, pairingBox)
        }
        val start = screen.indexOfChild(statusCard) + 1
        if (order.withIndex().all { (i, v) -> screen.getChildAt(start + i) === v }) return
        order.forEach { screen.removeView(it) }
        order.forEachIndexed { i, v -> screen.addView(v, start + i) }
    }

    private fun renderPairing() {
        val box = pairingBox
        box.removeAllViews()
        box.addView(title("서버와 연결"))
        val paired = settings.isPaired
        if (paired) {
            box.addView(row().apply {
                addView(pill("연결됨", Palette.green).apply { (layoutParams as LinearLayout.LayoutParams).marginEnd = dp(10) })
                addView(text(PairLink.hostOf(settings.serverUrl), 14f).apply { typeface = MEDIUM })
            })
            box.addView(muted("관리 페이지: ${settings.serverUrl}/app").apply { setPadding(0, dp(8), 0, 0) })
        } else {
            box.addView(bullet("1", Palette.accent, "내 폰에서 마노 관리 페이지(${PairLink.hostOf(serverBase())})에 가입·로그인하고 ‘연결 QR 만들기’를 눌러요."))
            box.addView(bullet("2", Palette.accent, "이 폰 카메라로 QR을 찍고 ‘마노 앱에서 연결하기’를 눌러요."))
            box.addView(muted("카메라가 안 되면 연결 링크를 복사해서 아래에 붙여넣어도 돼요.").apply { setPadding(0, dp(6), 0, 0) })
            box.addView(button("처음이에요: 가입 페이지 열기", primary = true) { openWeb("/login#signup") })
        }
        val field = input("sonbal://pair?… 또는 https://…/p/…")
        val buttons = row()
        buttons.addView(button("붙여넣기") {
            val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            val clip = cm.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(this)?.toString().orEmpty()
            field.setText(clip)
        })
        buttons.addView(button(if (paired) "이 링크로 다시 연결" else "연결", primary = true) { startPairing(field.text.toString()) })
        if (paired) {
            val reveal = button("다른 링크로 다시 연결") { v ->
                v.visibility = View.GONE
                field.visibility = View.VISIBLE
                buttons.visibility = View.VISIBLE
            }
            field.visibility = View.GONE
            buttons.visibility = View.GONE
            box.addView(reveal)
            box.addView(button("연결 해제") { confirmUnpair() })
        }
        box.addView(field)
        box.addView(buttons)
    }

    private fun renderChecklist() {
        val box = checklist
        box.removeAllViews()
        box.addView(title("준비 체크리스트", "처음 한 번만"))

        val consent = settings.accessibilityConsent
        box.addView(item(
            ok = consent,
            title = "접근성 사용 안내 읽고 동의",
            sub = if (consent) "동의했어요. 마노가 화면을 읽고 대신 누를 수 있어요." else "마노가 화면에서 무엇을 읽고 어디로 보내는지 확인하고 동의해요.",
            actions = listOf("안내 보기" to { showAccessibilityDisclosure(openSettingsAfter = false) }).takeIf { !consent }.orEmpty(),
        ))

        val serviceEnabled = isServiceEnabled()
        val serviceRunning = AgentService.instance != null
        box.addView(item(
            ok = serviceEnabled && serviceRunning,
            title = "접근성 서비스 켜기",
            sub = when {
                serviceEnabled && !serviceRunning -> "켜져 있지만 멈춰 있어요. 껐다가 다시 켜 주세요."
                serviceEnabled -> "화면 읽기·대신 누르기가 켜져 있어요."
                else -> "설정 → 접근성 → 설치된 앱(설치된 서비스) → 마노 → 사용. 회색으로 막혀 있으면 ‘앱 정보 열기’ → ⋮ → 제한된 설정 허용."
            },
            actions = listOf(
                "접근성 설정 열기" to { openAccessibilitySettings() },
                "앱 정보 열기" to { openScreen(Intent(AndroidSettings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName"))) },
            ).takeIf { !(serviceEnabled && serviceRunning) }.orEmpty(),
        ))

        if (Build.VERSION.SDK_INT >= 33) {
            val granted = checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
            box.addView(item(granted, "알림 허용", "연결 상태와 ‘AI 일시정지’ 버튼을 알림으로 보여줘요.",
                listOf("허용하기" to { requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1) }).takeIf { !granted }.orEmpty()))
        }

        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        val unrestricted = pm.isIgnoringBatteryOptimizations(packageName)
        box.addView(item(unrestricted, "배터리 최적화에서 제외", "꺼져 있으면 폰이 잠들 때 연결이 끊길 수 있어요. 삼성은 ‘절전 예외 앱’에도 추가해 주세요.",
            listOf("제외하기" to {
                    openScreen(Intent(AndroidSettings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
            }).takeIf { !unrestricted }.orEmpty()))

        val km = getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager
        val secure = km.isDeviceSecure
        box.addView(item(!secure, "화면 잠금: 없음 또는 스와이프",
            if (secure) "PIN·패턴·비밀번호 잠금이 있으면 AI가 화면을 열 수 없어요. 공기계 전용이라면 잠금을 ‘없음’이나 ‘스와이프’로 바꿔 주세요."
            else "AI가 화면을 켜고 바로 쓸 수 있어요.",
            listOf("잠금 설정 열기" to { openScreen(Intent(AndroidSettings.ACTION_SECURITY_SETTINGS)) }).takeIf { secure }.orEmpty(), warnOnly = true))

        val bm = getSystemService(Context.BATTERY_SERVICE) as BatteryManager
        val charging = bm.isCharging
        box.addView(item(charging, "충전기에 꽂아 두기", if (charging) "충전 중이에요." else "공기계는 늘 충전기에 꽂아 두는 게 좋아요.", emptyList(), warnOnly = true))

        if (Build.VERSION.SDK_INT < 30) {
            box.addView(item(false, "스크린샷", "안드로이드 11 이상에서만 AI에게 화면 사진을 보낼 수 있어요. 지금은 화면 목록(글자)만 보내요.", emptyList(), warnOnly = true))
        }
    }

    private fun item(ok: Boolean, title: String, sub: String, actions: List<Pair<String, () -> Unit>>, warnOnly: Boolean = false): View {
        val c = column().apply { setPadding(0, dp(8), 0, dp(8)) }
        val mark = when {
            ok -> badge("✓", Palette.green)
            warnOnly -> badge("!", Palette.amber)
            else -> badge("", Palette.gray, filled = false)
        }
        c.addView(row().apply {
            addView(mark)
            addView(text(title, 15f, if (ok) Palette.muted else Palette.ink).apply { typeface = if (ok) Typeface.DEFAULT else BOLD })
        })
        c.addView(muted(sub).apply { setPadding(dp(36), dp(2), 0, 0) })
        if (actions.isNotEmpty()) {
            val r = row().apply { setPadding(dp(36), 0, 0, 0) }
            actions.forEach { (label, fn) -> r.addView(button(label) { fn() }) }
            c.addView(r)
        }
        return c
    }

    private fun renderLog(entries: List<ActivityLog.Entry>) {
        if (!::logText.isInitialized) return
        logText.text = if (entries.isEmpty()) "아직 활동이 없어요." else entries.take(40).joinToString("\n") { ActivityLog.format(it) }
    }

    // ------------------------------------------------------------------ actions

    private fun handleIntent(intent: Intent?) {
        val data = intent?.data ?: return
        if (data.scheme != "sonbal") return
        val link = PairLink.fromDeepLink(data.toString())
        intent.data = null
        if (link == null) {
            toast("연결 링크가 올바르지 않아요. QR을 다시 만들어 주세요.")
            return
        }
        confirmPair(link)
    }

    private fun startPairing(raw: String) {
        val link = PairLink.parse(raw)
        if (link == null) {
            toast("연결 링크를 알아볼 수 없어요. sonbal://pair?… 또는 https://…/p/… 형태여야 해요.")
            return
        }
        confirmPair(link)
    }

    private fun confirmPair(link: PairLink) {
        pairDialog?.dismiss()
        val replacing = settings.isPaired && settings.serverUrl != link.server
        pendingLink = link
        pairDialog = AlertDialog.Builder(this)
            .setTitle("이 서버와 연결할까요?")
            .setMessage(
                "${PairLink.hostOf(link.server)}\n\n이 서버를 통해 AI가 이 폰을 조작하게 돼요. 내가 만든 서버(내 관리 페이지의 QR)가 맞을 때만 연결하세요." +
                    if (replacing) "\n\n지금 연결된 ${PairLink.hostOf(settings.serverUrl)} 연결은 끊어져요." else "",
            )
            .setPositiveButton("연결") { _, _ -> pair(link) }
            .setNegativeButton("취소", null)
            .setOnDismissListener { d ->
                if (d === pairDialog) {
                    pendingLink = null
                    pairDialog = null
                }
            }
            .show()
    }

    private fun pair(link: PairLink) {
        if (pairing) return
        pairing = true
        toast("연결하는 중…")
        ui.launch {
            when (val r = PairingClient.pair(link)) {
                is PairingClient.Result.Paired -> {
                    settings.savePairing(link.server, r.token, r.deviceId)
                    ActivityLog.add(this@MainActivity, "주인", "${PairLink.hostOf(link.server)} 에 연결")
                    AgentService.instance?.onPairingChanged()
                    agentInfo = null
                    renderAi()
                    toast("연결됐어요! 접근성 권한까지 켜면 끝이에요.")
                    if (!settings.accessibilityConsent) showAccessibilityDisclosure(openSettingsAfter = true)
                }
                is PairingClient.Result.Failed -> {
                    AlertDialog.Builder(this@MainActivity).setTitle("연결 실패").setMessage(r.message).setPositiveButton("확인", null).show()
                }
            }
            pairing = false
            renderPairing()
            renderStatus()
            renderChecklist()
            arrange()
        }
    }

    private fun confirmUnpair() {
        AlertDialog.Builder(this)
            .setTitle("연결을 해제할까요?")
            .setMessage("AI가 더 이상 이 폰을 쓸 수 없어요. 다시 쓰려면 관리 페이지에서 QR을 새로 만들어야 해요.")
            .setPositiveButton("해제") { _, _ ->
                settings.clearPairing()
                ActivityLog.add(this, "주인", "앱에서 연결 해제")
                AgentService.instance?.onPairingChanged()
                agentInfo = null
                renderAi()
                renderPairing()
                renderStatus()
                arrange()
            }
            .setNegativeButton("취소", null)
            .show()
    }

    private fun isServiceEnabled(): Boolean {
        val enabled = AndroidSettings.Secure.getString(contentResolver, AndroidSettings.Secure.ENABLED_ACCESSIBILITY_SERVICES) ?: return false
        val me = ComponentName(this, AgentService::class.java)
        return enabled.split(':').any { ComponentName.unflattenFromString(it) == me }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        renderChecklist()
    }

    private fun openScreen(intent: Intent) {
        try {
            startActivity(intent)
        } catch (e: Exception) {
            runCatching { startActivity(Intent(AndroidSettings.ACTION_SETTINGS)) }
        }
    }

    private fun toast(s: String) = Toast.makeText(this, s, Toast.LENGTH_LONG).show()

    private companion object {
        const val STATE_SERVER = "pending.server"
        const val STATE_CODE = "pending.code"
    }
}
