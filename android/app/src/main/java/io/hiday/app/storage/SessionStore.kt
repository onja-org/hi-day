package io.hiday.app.storage

import android.annotation.SuppressLint
import android.content.Context
import android.provider.Settings
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import io.hiday.app.net.HidayJson
import io.hiday.app.net.InstantSerializer
import kotlinx.serialization.Serializable
import java.security.KeyStore
import java.security.MessageDigest
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/// The signed-in session, encrypted with an AES key that never leaves the
/// Android Keystore. The preferences file holding it is excluded from
/// backups (`res/xml/data_extraction_rules.xml`), so a phone restored from
/// another one's backup can't sign in as it.
class SessionStore(context: Context) {
    private val prefs = context.getSharedPreferences("hiday-session", Context.MODE_PRIVATE)
    private val resolver = context.contentResolver

    companion object {
        private const val KEY_ALIAS = "hiday-session-key"
        private const val SESSION = "session"
        private const val SERVER = "last-server-url"
        private const val FINGERPRINT = "device-fingerprint"
        private const val PAIRING = "pending-pairing"
    }

    /// A sign-in waiting for approval in the browser, kept on disk because
    /// Android may kill hiday while the browser is in front. The code is
    /// single-use and short-lived, and gives nothing without the person's
    /// approval on the web.
    var pendingPairing: PendingPairing?
        get() = prefs.getString(PAIRING, null)?.let {
            runCatching { HidayJson.decodeFromString(PendingPairing.serializer(), it) }.getOrNull()
        }
        set(value) {
            val edit = prefs.edit()
            if (value == null) edit.remove(PAIRING)
            else edit.putString(PAIRING, HidayJson.encodeToString(PendingPairing.serializer(), value))
            edit.commit()
        }

    fun load(): StoredSession? {
        val sealed = prefs.getString(SESSION, null) ?: return null
        val text = runCatching { open(sealed) }.getOrNull() ?: return null
        return runCatching { HidayJson.decodeFromString(StoredSession.serializer(), text) }.getOrNull()
    }

    fun save(session: StoredSession) {
        val sealed = seal(HidayJson.encodeToString(StoredSession.serializer(), session))
        prefs.edit().putString(SESSION, sealed).putString(SERVER, session.serverUrl).commit()
    }

    fun clear() {
        prefs.edit().remove(SESSION).commit()
    }

    /// The server last signed in to, to prefill the sign-in screen.
    val lastServerUrl: String? get() = prefs.getString(SERVER, null)

    /// Identifies this phone to the server across sign-ins, so signing in
    /// again reuses its Device row instead of listing the phone twice.
    /// Built from `ANDROID_ID`, which is per app signing key and per user
    /// and survives reinstalling the app (as the iPhone's Keychain id
    /// does); hashed so the raw id never leaves the phone.
    @get:SuppressLint("HardwareIds")
    val deviceFingerprint: String
        get() {
            prefs.getString(FINGERPRINT, null)?.let { return it }
            val androidId = Settings.Secure.getString(resolver, Settings.Secure.ANDROID_ID)
            val seed = androidId?.takeIf { it.isNotBlank() } ?: java.util.UUID.randomUUID().toString()
            val digest = MessageDigest.getInstance("SHA-256").digest("hiday:$seed".toByteArray())
            val created = "android-" + digest.take(16).joinToString("") { "%02x".format(it) }
            prefs.edit().putString(FINGERPRINT, created).commit()
            return created
        }

    // Keystore

    private fun key(): SecretKey {
        val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (keyStore.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(
            KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return generator.generateKey()
    }

    private fun seal(text: String): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val sealed = cipher.iv + cipher.doFinal(text.toByteArray())
        return Base64.encodeToString(sealed, Base64.NO_WRAP)
    }

    private fun open(sealed: String): String {
        val bytes = Base64.decode(sealed, Base64.NO_WRAP)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes, 0, 12))
        return cipher.doFinal(bytes, 12, bytes.size - 12).decodeToString()
    }
}

@Serializable
data class PendingPairing(
    val code: String,
    val server: String,
    @Serializable(with = InstantSerializer::class) val startedAt: java.time.Instant,
)
