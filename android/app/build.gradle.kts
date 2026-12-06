import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Release signing comes from the environment (CI secrets). Without it the release APK is
// signed with the debug key so it still installs; updates then need the same machine's key.
val keystoreFile = System.getenv("SONBAL_KEYSTORE")?.let { file(it) }?.takeIf { it.exists() }

android {
    namespace = "io.github.sgh1101.sonbal"
    compileSdk = 36

    defaultConfig {
        // The store identity (never changes once published). Code stays in the io.github.sgh1101.sonbal namespace.
        applicationId = "io.github.sgh1101.mano"
        minSdk = 24
        targetSdk = 36
        versionCode = (System.getenv("SONBAL_VERSION_CODE") ?: "1").toInt()
        versionName = System.getenv("SONBAL_VERSION_NAME") ?: "0.2.0"
        // Where "가입 페이지 열기" and the policy links go before the phone is paired.
        val defaultServer = System.getenv("MANO_DEFAULT_SERVER") ?: "https://mano.slgdj1228.workers.dev"
        buildConfigField("String", "DEFAULT_SERVER", "\"$defaultServer\"")
        // Personal build only (MANO_OWNER_UNLOCK=1): the phone may type the owner's saved PIN on the lock screen.
        // The published app is always built without it.
        val ownerUnlock = System.getenv("MANO_OWNER_UNLOCK") == "1"
        buildConfigField("boolean", "OWNER_UNLOCK", ownerUnlock.toString())
        if (ownerUnlock) versionNameSuffix = "-owner"
    }

    signingConfigs {
        if (keystoreFile != null) {
            create("release") {
                storeFile = keystoreFile
                storePassword = System.getenv("SONBAL_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("SONBAL_KEY_ALIAS")
                keyPassword = System.getenv("SONBAL_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = if (keystoreFile != null) signingConfigs.getByName("release") else signingConfigs.getByName("debug")
        }
        debug {
            versionNameSuffix = "-debug"
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        buildConfig = true
    }

    lint {
        // Accessibility automation needs a few things lint frowns upon (wake locks, battery exemptions).
        disable += setOf("BatteryLife", "Wakelock", "WakelockTimeout", "UseSwitchCompatOrMaterialCode", "SetTextI18n", "GradleDependency", "OldTargetApi", "AndroidGradlePluginVersion", "NewerVersionAvailable")
        abortOnError = true
        warningsAsErrors = false
    }

    packaging {
        resources.excludes += setOf("META-INF/*.version", "META-INF/*.kotlin_module", "kotlin/**", "DebugProbesKt.bin")
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    testImplementation("junit:junit:4.13.2")
}
