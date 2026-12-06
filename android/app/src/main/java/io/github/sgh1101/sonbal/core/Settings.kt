package io.github.sgh1101.sonbal.core

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import io.github.sgh1101.sonbal.policy.PolicyConfig
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** App settings. The device token is encrypted with a key that never leaves the Android keystore. */
class Settings private constructor(context: Context) {
    private val prefs: SharedPreferences = context.getSharedPreferences("sonbal", Context.MODE_PRIVATE)
    private val ownPackage: String = context.packageName

    @Volatile private var tokenCache: String? = null

    init {
        AgentState.setLocalPaused(prefs.getBoolean(K_PAUSED, false))
    }

    val serverUrl: String get() = prefs.getString(K_SERVER, "") ?: ""
    val deviceId: String get() = prefs.getString(K_DEVICE, "") ?: ""
    val isPaired: Boolean get() = serverUrl.isNotEmpty() && token != null

    val token: String?
        get() {
            tokenCache?.let { return it }
            val sealed = prefs.getString(K_TOKEN, null) ?: return null
            return SecretBox.open(sealed)?.also { tokenCache = it }
        }

    fun savePairing(server: String, token: String, deviceId: String) {
        val sealed = SecretBox.seal(token)
        prefs.edit().putString(K_SERVER, server).putString(K_TOKEN, sealed).putString(K_DEVICE, deviceId).apply()
        tokenCache = token
    }

    fun clearPairing() {
        tokenCache = null
        prefs.edit().remove(K_TOKEN).remove(K_DEVICE).apply()
    }

    // ------------------------------------------------------------------ owner build: lock-screen unlock
    // Only used when BuildConfig.OWNER_UNLOCK is true (a personal build, never the published one).
    // The PIN is entered by the owner in the app, sealed with the Android Keystore and never leaves the phone.

    val hasUnlockPin: Boolean get() = prefs.contains(K_UNLOCK_PIN)

    fun saveUnlockPin(pin: String) {
        prefs.edit().putString(K_UNLOCK_PIN, SecretBox.seal(pin)).putInt(K_UNLOCK_FAILS, 0).apply()
    }

    fun clearUnlockPin() {
        prefs.edit().remove(K_UNLOCK_PIN).putBoolean(K_UNLOCK_ALLOWED, false).putInt(K_UNLOCK_FAILS, 0).apply()
    }

    /** Allowed by the owner, PIN saved, and fewer than two failures in a row; otherwise null. */
    fun unlockPinIfAllowed(): String? {
        if (!allowAiUnlock || unlockFailures >= MAX_UNLOCK_FAILS) return null
        return prefs.getString(K_UNLOCK_PIN, null)?.let { SecretBox.open(it) }
    }

    var allowAiUnlock: Boolean
        get() = prefs.getBoolean(K_UNLOCK_ALLOWED, false)
        set(v) = prefs.edit().putBoolean(K_UNLOCK_ALLOWED, v).apply { if (v) putInt(K_UNLOCK_FAILS, 0) }.apply()

    var unlockFailures: Int
        get() = prefs.getInt(K_UNLOCK_FAILS, 0)
        set(v) = prefs.edit().putInt(K_UNLOCK_FAILS, v).apply()

    /** Paused from the phone itself (notification or app). The relay has its own pause switch. */
    var paused: Boolean
        get() = prefs.getBoolean(K_PAUSED, false)
        set(v) {
            prefs.edit().putBoolean(K_PAUSED, v).apply()
            AgentState.setLocalPaused(v)
        }

    var sensitiveApps: Boolean
        get() = prefs.getBoolean(K_SENSITIVE, true)
        set(v) = prefs.edit().putBoolean(K_SENSITIVE, v).apply()

    var destructive: Boolean
        get() = prefs.getBoolean(K_DESTRUCTIVE, true)
        set(v) = prefs.edit().putBoolean(K_DESTRUCTIVE, v).apply()

    /** Keep the CPU and Wi-Fi awake while charging so commands arrive instantly. */
    var stayAwakeCharging: Boolean
        get() = prefs.getBoolean(K_AWAKE, true)
        set(v) = prefs.edit().putBoolean(K_AWAKE, v).apply()

    var customKeywords: List<String>
        get() = (prefs.getString(K_CUSTOM, "") ?: "").split('\n').map { it.trim() }.filter { it.isNotEmpty() }
        set(v) = prefs.edit().putString(K_CUSTOM, v.map { it.trim() }.filter { it.isNotEmpty() }.distinct().take(50).joinToString("\n")).apply()

    /**
     * The owner read the accessibility disclosure and agreed (Google Play's prominent-disclosure rule).
     * Until then the service stays idle even if accessibility was switched on in system settings.
     */
    var accessibilityConsent: Boolean
        get() = prefs.getLong(K_CONSENT, 0L) > 0L
        set(v) = prefs.edit().putLong(K_CONSENT, if (v) System.currentTimeMillis() else 0L).apply()

    fun policyConfig(): PolicyConfig = PolicyConfig(
        sensitiveApps = sensitiveApps,
        destructive = destructive,
        customKeywords = customKeywords,
        ownPackage = ownPackage,
    )

    fun registerListener(l: SharedPreferences.OnSharedPreferenceChangeListener) = prefs.registerOnSharedPreferenceChangeListener(l)
    fun unregisterListener(l: SharedPreferences.OnSharedPreferenceChangeListener) = prefs.unregisterOnSharedPreferenceChangeListener(l)

    companion object {
        const val K_SERVER = "server"
        const val K_CONSENT = "a11y_consent_at"
        const val K_UNLOCK_PIN = "owner.unlockPin"
        const val K_UNLOCK_ALLOWED = "owner.unlockAllowed"
        const val K_UNLOCK_FAILS = "owner.unlockFails"
        /** Android throttles or wipes after many wrong PINs; stop well before that. */
        const val MAX_UNLOCK_FAILS = 2
        const val K_TOKEN = "token"
        const val K_DEVICE = "device"
        const val K_PAUSED = "paused"
        const val K_SENSITIVE = "policy.sensitiveApps"
        const val K_DESTRUCTIVE = "policy.destructive"
        const val K_CUSTOM = "policy.custom"
        const val K_AWAKE = "stayAwakeCharging"

        @Volatile private var instance: Settings? = null

        fun get(context: Context): Settings =
            instance ?: synchronized(this) { instance ?: Settings(context.applicationContext).also { instance = it } }
    }
}

/** AES-GCM with a non-exportable Android keystore key. */
internal object SecretBox {
    private const val ALIAS = "sonbal.token.v1"
    private const val TRANSFORM = "AES/GCM/NoPadding"
    private const val IV_LEN = 12

    private fun key(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getEntry(ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return gen.generateKey()
    }

    fun seal(plain: String): String {
        val c = Cipher.getInstance(TRANSFORM)
        c.init(Cipher.ENCRYPT_MODE, key())
        val out = c.iv + c.doFinal(plain.toByteArray(Charsets.UTF_8))
        return Base64.encodeToString(out, Base64.NO_WRAP)
    }

    fun open(sealed: String): String? = try {
        val all = Base64.decode(sealed, Base64.NO_WRAP)
        val c = Cipher.getInstance(TRANSFORM)
        c.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, all, 0, IV_LEN))
        String(c.doFinal(all, IV_LEN, all.size - IV_LEN), Charsets.UTF_8)
    } catch (e: Exception) {
        null
    }
}
