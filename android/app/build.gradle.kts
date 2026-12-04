import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// A release `android-v<N>` is built with `-PversionCode=N` and, for a later update notice, `-Pcommit=<its commit>`.
val appVersionCode = providers.gradleProperty("versionCode").orNull?.toInt() ?: 1
val commit = providers.gradleProperty("commit").orNull
val releaseKeystore = System.getenv("ANDROID_KEYSTORE_FILE")?.ifEmpty { null }
val releaseKeystorePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")?.ifEmpty { null }

android {
    namespace = "dev.gripi.android"
    compileSdk = 36

    defaultConfig {
        applicationId = "dev.gripi.android"
        minSdk = 30
        targetSdk = 36
        versionCode = appVersionCode
        versionName = appVersionCode.toString()
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        buildConfigField("String", "COMMIT", commit?.let { "\"$it\"" } ?: "null")
    }

    signingConfigs {
        create("release") {
            storeFile = releaseKeystore?.let(::file)
            storePassword = releaseKeystorePassword
            keyAlias = "gripi"
            keyPassword = releaseKeystorePassword
        }
    }

    buildTypes {
        release {
            signingConfig = signingConfigs.getByName("release")
        }
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    testOptions {
        animationsDisabled = true
    }
}

tasks.matching { it.name == "packageRelease" }.configureEach {
    doFirst {
        check(releaseKeystore != null && releaseKeystorePassword != null) {
            "A release build needs ANDROID_KEYSTORE_FILE and ANDROID_KEYSTORE_PASSWORD"
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    implementation("androidx.webkit:webkit:1.18.0")
    implementation("org.unifiedpush.android:connector:3.3.6")

    testImplementation("junit:junit:4.13.2")
    // Android's own org.json is only a stub in JVM tests.
    testImplementation("org.json:json:20260814")
    testImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")

    androidTestImplementation("androidx.test:runner:1.7.0")
    androidTestImplementation("androidx.test:rules:1.7.0")
    androidTestImplementation("androidx.test.ext:junit:1.3.0")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.7.0")
    androidTestImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")
}
