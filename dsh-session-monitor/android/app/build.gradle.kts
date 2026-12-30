import java.util.Properties

plugins {
    id("com.android.application")
}

// 个人默认配对信息：放在仓库外的 local.defaults.properties（已 gitignore），不进版本库。
// 打包时把电脑地址与只读令牌编进 BuildConfig；公共构建没有这个文件就是空白，首次在 App 里填。
val localDefaults = Properties().apply {
    val f = rootProject.file("local.defaults.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}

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
        versionCode = 3
        versionName = "0.2.1"

        buildConfigField("String", "DEFAULT_SERVERS", javaString(localDefaults.getProperty("servers")))
        buildConfigField("String", "DEFAULT_TOKEN", javaString(localDefaults.getProperty("token")))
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
