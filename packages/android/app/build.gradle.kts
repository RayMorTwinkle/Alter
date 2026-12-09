plugins {
    alias(libs.plugins.android.application)
}

android {
    namespace = "top.raymor.alter.node"
    compileSdk = 36

    defaultConfig {
        applicationId = "top.raymor.alter.node"
        minSdk = 29
        targetSdk = 36
        versionCode = 1
        versionName = "0.0.1"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    compileOnly(libs.xposed.api)
}
