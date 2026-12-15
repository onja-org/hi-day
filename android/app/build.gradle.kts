import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
}

// The upload key, which signs what is sent to Google Play (Play App Signing
// re-signs it for phones). Its details live outside the repo, in a
// properties file: `-Phiday.uploadKey=<file>`, the HIDAY_UPLOAD_KEY
// variable, or ~/keys/hiday-upload.properties. Without one, release builds
// come out unsigned.
val uploadKey: Properties? = listOfNotNull(
    project.findProperty("hiday.uploadKey") as String?,
    System.getenv("HIDAY_UPLOAD_KEY"),
    "${System.getProperty("user.home")}/keys/hiday-upload.properties",
).map(::file).firstOrNull { it.isFile }?.let { found ->
    Properties().apply { found.inputStream().use(::load) }
}

android {
    namespace = "io.hiday.app"
    compileSdk = 36

    defaultConfig {
        applicationId = "io.hiday.app"
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
    }

    signingConfigs {
        if (uploadKey != null) {
            create("upload") {
                storeFile = file(uploadKey.getProperty("storeFile"))
                storePassword = uploadKey.getProperty("storePassword")
                keyAlias = uploadKey.getProperty("keyAlias")
                keyPassword = uploadKey.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        debug {
            // The emulator reaches the computer's backend and web app on
            // localhost through `adb reverse` (see README.md).
            buildConfigField("String", "DEFAULT_SERVER_URL", "\"http://localhost:3001\"")
            // `-Phiday.reminderHourSeconds=60` makes the "still running"
            // reminders' hours a minute each, to try them out.
            buildConfigField(
                "long", "REMINDER_HOUR_SECONDS",
                "${project.findProperty("hiday.reminderHourSeconds") ?: 3600}L",
            )
        }
        release {
            signingConfig = signingConfigs.findByName("upload")
            buildConfigField("String", "DEFAULT_SERVER_URL", "\"https://api.hiday.io\"")
            buildConfigField("long", "REMINDER_HOUR_SECONDS", "3600L")
            // Not shrunk yet: kotlinx.serialization and WorkManager need
            // keep rules checked on a real release build first.
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.browser)
    implementation(libs.androidx.work)
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.ui)
    implementation(libs.compose.ui.tooling.preview)
    implementation(libs.compose.material3)
    implementation(libs.compose.material.icons)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.kotlinx.serialization.json)
    debugImplementation(libs.compose.ui.tooling)

    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
}
