package io.github.sgh1101.sonbal.net

import android.os.Build
import io.github.sgh1101.sonbal.BuildConfig
import io.github.sgh1101.sonbal.core.PairLink
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

object Http {
    val userAgent: String = "sonbal-android/${BuildConfig.VERSION_NAME}"

    /** One client for the whole app; the WebSocket derives its own settings from it. */
    val client: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .writeTimeout(20, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build()
    }

    fun deviceJson(): JSONObject = JSONObject()
        .put("model", Build.MODEL ?: "")
        .put("manufacturer", Build.MANUFACTURER ?: "")
        .put("android", Build.VERSION.RELEASE ?: "")
}

/** Exchanges a one-time pairing code for this phone's long-lived device token. */
object PairingClient {
    sealed interface Result {
        data class Paired(val token: String, val deviceId: String) : Result
        data class Failed(val message: String) : Result
    }

    suspend fun pair(link: PairLink): Result = withContext(Dispatchers.IO) {
        val body = JSONObject().put("code", link.code).put("device", Http.deviceJson()).toString()
        val req = Request.Builder()
            .url("${link.server}/api/device/pair")
            .header("User-Agent", Http.userAgent)
            .post(body.toRequestBody("application/json".toMediaType()))
            .build()
        try {
            Http.client.newCall(req).execute().use { res ->
                val text = res.body?.string().orEmpty()
                val json = runCatching { JSONObject(text) }.getOrNull()
                when {
                    res.isSuccessful && json?.optString("token").orEmpty().length >= 20 ->
                        Result.Paired(json!!.getString("token"), json.optString("deviceId"))
                    json?.optString("error") == "invalid_or_expired_code" ->
                        Result.Failed("연결 코드가 만료됐거나 이미 쓰였어요. 관리 페이지에서 QR을 새로 만들어 주세요.")
                    res.code == 404 -> Result.Failed("마노 서버가 아닌 것 같아요 (${link.host}).")
                    else -> Result.Failed("연결 실패 (HTTP ${res.code}). 잠시 후 다시 시도해 주세요.")
                }
            }
        } catch (e: IOException) {
            Result.Failed("서버에 접속할 수 없어요: ${e.message ?: e.javaClass.simpleName}")
        }
    }
}

/** What the owner needs to connect an AI, fetched with this phone's own device token. */
object AgentInfoClient {
    data class Info(val mcpUrl: String, val token: String, val pickleBrief: String, val rolePrompt: String, val deviceName: String = "")

    suspend fun fetch(server: String, deviceToken: String): Info? = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url("$server/api/device/agent")
            .header("User-Agent", Http.userAgent)
            .header("Authorization", "Bearer $deviceToken")
            .get()
            .build()
        try {
            Http.client.newCall(req).execute().use { res ->
                if (!res.isSuccessful) return@withContext null
                val j = JSONObject(res.body?.string().orEmpty())
                Info(
                    j.getString("mcpUrl"),
                    j.getString("token"),
                    j.getString("pickleBrief"),
                    j.getString("rolePrompt"),
                    j.optString("deviceName"),
                )
            }
        } catch (e: Exception) {
            null
        }
    }
}
