plugins {
    id("com.android.application")
}

// 公开构建不读取任何本机配对文件：默认地址与令牌恒为空。
// 首次启动必须由用户输入电脑地址与电脑端生成的一次性配对码。

fun javaString(value: String?): String {
    val v = value ?: ""
    return "\"" + v.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n") + "\""
}

android {
    namespace = "com.zhaowen.dshmonitor"
    compileSdk = 35
    buildToolsVersion = "34.0.0"

    defaultConfig {
        applicationId = "com.zhaowen.dshmonitor"
        minSdk = 26
        targetSdk = 34
        versionCode = 10
        versionName = "0.8.0"

        buildConfigField("String", "DEFAULT_SERVERS", "\"\"")
        buildConfigField("String", "DEFAULT_TOKEN", "\"\"")
    }

    signingConfigs {
        getByName("debug") {
            storeFile = rootProject.file("keystore/debug.keystore")
            storePassword = "android"
            keyAlias = "androiddebugkey"
            keyPassword = "android"
        }
    }

    buildFeatures {
        buildConfig = true
    }

    buildTypes {
        getByName("debug") {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("debug")
        }
        getByName("release") {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.core:core:1.13.1")
}
