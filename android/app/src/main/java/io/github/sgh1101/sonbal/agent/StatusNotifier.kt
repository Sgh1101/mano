package io.github.sgh1101.sonbal.agent

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import io.github.sgh1101.sonbal.R
import io.github.sgh1101.sonbal.core.ActivityLog
import io.github.sgh1101.sonbal.core.AgentState
import io.github.sgh1101.sonbal.core.AgentState.Link
import io.github.sgh1101.sonbal.core.Settings
import io.github.sgh1101.sonbal.ui.MainActivity

/** The always-visible notification on the spare phone: connection state, last action, pause button. */
class StatusNotifier(private val context: Context) {
    private val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

    init {
        if (Build.VERSION.SDK_INT >= 26) {
            val ch = NotificationChannel(CHANNEL, "손발 상태", NotificationManager.IMPORTANCE_LOW).apply {
                description = "연결 상태와 AI 일시정지 버튼"
                setShowBadge(false)
            }
            nm.createNotificationChannel(ch)
        }
    }

    fun show(status: AgentState.Status) {
        val settings = Settings.get(context)
        val paused = status.localPaused || status.consolePaused
        val title = when {
            status.link == Link.NOT_PAIRED -> "손발 · 연결 필요"
            status.link == Link.REJECTED -> "손발 · 다시 연결해 주세요"
            paused -> "손발 · AI 일시정지됨"
            status.link == Link.CONNECTED -> "손발 · 대기 중"
            else -> "손발 · 연결 중…"
        }
        val text = when {
            status.lastAction.isNotEmpty() && status.link == Link.CONNECTED -> status.lastAction
            status.detail.isNotEmpty() -> status.detail
            else -> "AI가 이 폰을 쓸 수 있어요. 결제·본인인증은 주인 승인 후에만 진행돼요."
        }

        val open = PendingIntent.getActivity(
            context, 0, Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val toggle = PendingIntent.getBroadcast(
            context, 1,
            Intent(context, NotificationActionReceiver::class.java).setAction(if (settings.paused) ACTION_RESUME else ACTION_PAUSE),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(context, CHANNEL) else {
            @Suppress("DEPRECATION")
            Notification.Builder(context).setPriority(Notification.PRIORITY_LOW)
        }
        val n = builder
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(Notification.BigTextStyle().bigText(text))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setContentIntent(open)
            .addAction(
                Notification.Action.Builder(
                    null,
                    if (settings.paused) "▶ AI 다시 허용" else "⏸ AI 일시정지",
                    toggle,
                ).build(),
            )
            .build()
        runCatching { nm.notify(ID, n) }
    }

    fun cancel() = nm.cancel(ID)

    companion object {
        const val CHANNEL = "status"
        const val ID = 1
        const val ACTION_PAUSE = "io.github.sgh1101.sonbal.PAUSE"
        const val ACTION_RESUME = "io.github.sgh1101.sonbal.RESUME"
    }
}

/** Handles the notification's pause / resume button. */
class NotificationActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val paused = when (intent.action) {
            StatusNotifier.ACTION_PAUSE -> true
            StatusNotifier.ACTION_RESUME -> false
            else -> return
        }
        Settings.get(context).paused = paused
        ActivityLog.add(context, "주인", if (paused) "알림에서 AI 일시정지" else "알림에서 AI 다시 허용")
        AgentService.instance?.onLocalPauseChanged() ?: StatusNotifier(context).show(AgentState.status.value)
    }
}
