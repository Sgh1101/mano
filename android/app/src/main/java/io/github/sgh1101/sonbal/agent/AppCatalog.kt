package io.github.sgh1101.sonbal.agent

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ResolveInfo
import android.os.Build
import io.github.sgh1101.sonbal.policy.Text
import java.util.concurrent.ConcurrentHashMap

/** Finds installed apps by name the way people say them: "쿠팡", "배민", "카톡", "com.coupang.mobile". */
class AppCatalog(private val context: Context) {
    data class App(val label: String, val pkg: String)

    private val labels = ConcurrentHashMap<String, String>()
    @Volatile private var cache: List<App> = emptyList()
    @Volatile private var cachedAt = 0L

    fun launchable(): List<App> {
        val now = System.currentTimeMillis()
        if (cache.isNotEmpty() && now - cachedAt < 60_000) return cache
        val pm = context.packageManager
        val intent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val infos: List<ResolveInfo> = if (Build.VERSION.SDK_INT >= 33) {
            pm.queryIntentActivities(intent, PackageManager.ResolveInfoFlags.of(0))
        } else {
            @Suppress("DEPRECATION")
            pm.queryIntentActivities(intent, 0)
        }
        val apps = infos.mapNotNull { ri ->
            val pkg = ri.activityInfo?.packageName ?: return@mapNotNull null
            if (pkg == context.packageName) return@mapNotNull null
            val label = runCatching { ri.loadLabel(pm).toString() }.getOrDefault(pkg)
            labels[pkg] = label
            App(Text.tidy(label), pkg)
        }.distinctBy { it.pkg }.sortedBy { it.label }
        cache = apps
        cachedAt = now
        return apps
    }

    fun label(pkg: String): String {
        if (pkg.isEmpty()) return ""
        labels[pkg]?.let { return it }
        val pm = context.packageManager
        val label = runCatching {
            val info = if (Build.VERSION.SDK_INT >= 33) {
                pm.getApplicationInfo(pkg, PackageManager.ApplicationInfoFlags.of(0))
            } else {
                @Suppress("DEPRECATION")
                pm.getApplicationInfo(pkg, 0)
            }
            pm.getApplicationLabel(info).toString()
        }.getOrDefault(pkg)
        labels[pkg] = label
        return label
    }

    fun search(query: String): List<App> {
        val q = Text.compact(query)
        if (q.isEmpty()) return launchable()
        return launchable().filter { Text.compact(it.label).contains(q) || it.pkg.lowercase().contains(q) }
    }

    /** Best match for what the AI asked to open, plus close alternatives. */
    fun find(query: String): Pair<App?, List<App>> {
        val apps = launchable()
        val raw = query.trim()
        apps.firstOrNull { it.pkg.equals(raw, ignoreCase = true) }?.let { return it to emptyList() }
        val q = Text.compact(raw)
        if (q.isEmpty()) return null to emptyList()
        // A package name asks for exactly that app: never open another one that merely shares a prefix.
        // (Unless an app is literally called that, like "Booking.com".)
        if (PACKAGE_NAME.matches(raw)) {
            apps.firstOrNull { Text.compact(it.label) == q }?.let { return it to emptyList() }
            return null to apps.filter { it.pkg.startsWith(raw, ignoreCase = true) }.take(4)
        }
        val wanted = ALIASES[q].orEmpty()
        apps.firstOrNull { it.pkg in wanted }?.let { return it to emptyList() }
        val names = (listOf(q) + wanted.filter { !it.contains('.') }.map(Text::compact)).distinct()
        fun score(a: App): Int {
            val l = Text.compact(a.label)
            var best = 0
            for (n in names) {
                best = maxOf(
                    best,
                    when {
                        l == n -> 100
                        l.startsWith(n) -> 80
                        l.contains(n) -> 60
                        n.contains(l) && l.length >= 2 -> 40
                        a.pkg.lowercase().contains(n) -> 30
                        else -> 0
                    },
                )
            }
            return best
        }
        val ranked = apps.map { it to score(it) }.filter { it.second > 0 }.sortedWith(compareBy({ -it.second }, { it.first.label.length }))
        val best = ranked.firstOrNull()?.first
        return best to ranked.drop(1).take(4).map { it.first }
    }

    companion object {
        private val PACKAGE_NAME = Regex("^[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z0-9_]+)+$")

        /** Nicknames → package names or full app labels. Keys are compact (no spaces, lower case). */
        private val ALIASES: Map<String, List<String>> = mapOf(
            "쿠팡" to listOf("com.coupang.mobile"),
            "쿠팡이츠" to listOf("com.coupang.mobile.eats"),
            "coupang" to listOf("com.coupang.mobile"),
            "네이버" to listOf("com.nhn.android.search"),
            "naver" to listOf("com.nhn.android.search"),
            "네이버지도" to listOf("com.nhn.android.nmap"),
            "네이버쇼핑" to listOf("com.nhn.android.search"),
            "카톡" to listOf("com.kakao.talk", "카카오톡"),
            "카카오톡" to listOf("com.kakao.talk"),
            "kakaotalk" to listOf("com.kakao.talk"),
            "카카오맵" to listOf("net.daum.android.map"),
            "카카오t" to listOf("com.kakao.taxi"),
            "카카오택시" to listOf("com.kakao.taxi"),
            "배민" to listOf("com.sampleapp", "배달의민족"),
            "배달의민족" to listOf("com.sampleapp"),
            "요기요" to listOf("com.fineapp.yogiyo"),
            "당근" to listOf("com.towneers.www", "당근"),
            "당근마켓" to listOf("com.towneers.www"),
            "11번가" to listOf("com.elevenst"),
            "지마켓" to listOf("com.ebay.global.gmarket", "G마켓"),
            "g마켓" to listOf("com.ebay.global.gmarket"),
            "옥션" to listOf("com.ebay.kr.auction"),
            "쓱" to listOf("kr.co.ssg", "SSG.COM"),
            "ssg" to listOf("kr.co.ssg"),
            "무신사" to listOf("com.musinsa.store"),
            "컬리" to listOf("com.dbs.kurly.m2", "컬리"),
            "마켓컬리" to listOf("com.dbs.kurly.m2"),
            "오늘의집" to listOf("net.bucketplace"),
            "크롬" to listOf("com.android.chrome"),
            "chrome" to listOf("com.android.chrome"),
            "인터넷" to listOf("com.sec.android.app.sbrowser", "com.android.chrome"),
            "삼성인터넷" to listOf("com.sec.android.app.sbrowser"),
            "유튜브" to listOf("com.google.android.youtube"),
            "youtube" to listOf("com.google.android.youtube"),
            "지메일" to listOf("com.google.android.gm"),
            "gmail" to listOf("com.google.android.gm"),
            "플레이스토어" to listOf("com.android.vending"),
            "playstore" to listOf("com.android.vending"),
            "구글지도" to listOf("com.google.android.apps.maps"),
            "구글맵" to listOf("com.google.android.apps.maps"),
            "설정" to listOf("com.android.settings"),
            "settings" to listOf("com.android.settings"),
            "토스" to listOf("viva.republica.toss"),
            "야놀자" to listOf("com.cultsotry.yanolja.nativeapp"),
            "여기어때" to listOf("kr.goodchoice.abouthere"),
            "알리" to listOf("com.alibaba.aliexpresshd", "AliExpress"),
            "알리익스프레스" to listOf("com.alibaba.aliexpresshd"),
            "테무" to listOf("com.einnovation.temu", "Temu"),
        )
    }
}
