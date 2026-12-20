plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
}

android {
    namespace = "top.raymor.alter.node"
    compileSdk = 36

    defaultConfig {
        applicationId = "top.raymor.alter.node"
        minSdk = 29
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
        // 自己的設備都是 arm64；libwebrtc 每種 ABI 約 12 MB
        ndk { abiFilters += "arm64-v8a" }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
        aidl = true
    }
}

dependencies {
    compileOnly(libs.xposed.api)
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.ui)
    implementation(libs.compose.foundation)
    implementation(libs.compose.material3)
    implementation(libs.compose.ui.tooling.preview)
    implementation(libs.activity.compose)
    implementation(libs.lifecycle.runtime.compose)
    implementation(libs.lifecycle.service)
    implementation(libs.core.ktx)
    implementation(libs.coroutines)
    implementation(libs.okhttp)
    implementation(libs.webrtc)
    implementation(libs.work.runtime)
    implementation(libs.webkit)
    testImplementation(libs.junit4)
    testImplementation(libs.coroutines.test)
    testImplementation("org.json:json:20250517")
}
