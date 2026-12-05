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
    compileSdk = 35

    defaultConfig {
        applicationId = "io.github.sgh1101.sonbal"
        minSdk = 24
        targetSdk = 35
        versionCode = (System.getenv("SONBAL_VERSION_CODE") ?: "1").toInt()
        versionName = System.getenv("SONBAL_VERSION_NAME") ?: "0.1.0"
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
