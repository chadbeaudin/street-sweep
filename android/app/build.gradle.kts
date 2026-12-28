import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val baseUrl = (project.findProperty("streetsweepBaseUrl") as String).trimEnd('/')
val webPackageJson = rootProject.file("../package.json").readText()
val webVersion = Regex("\"version\"\\s*:\\s*\"([^\"]+)\"").find(webPackageJson)!!.groupValues[1]

// Release signing comes from android/keystore.properties (never committed):
// storeFile, storePassword, keyAlias, keyPassword.
val keystoreProps = Properties().apply {
    val f = rootProject.file("keystore.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}

android {
    namespace = "com.streetsweep.app"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.streetsweep.app"
        minSdk = 26
        targetSdk = 35
        versionName = webVersion
        versionCode = webVersion.split(".").map { it.toInt() }.let { (major, minor, patch) -> major * 1_000_000 + minor * 1_000 + patch }
        buildConfigField("String", "BASE_URL", "\"$baseUrl\"")
    }

    signingConfigs {
        // CI passes -PdebugKeystore so every build is signed with the same key
        // and installs as an update over the last one.
        (project.findProperty("debugKeystore") as String?)?.let { path ->
            getByName("debug").storeFile = file(path)
        }
        if (keystoreProps.isNotEmpty()) {
            create("release") {
                storeFile = rootProject.file(keystoreProps.getProperty("storeFile"))
                storePassword = keystoreProps.getProperty("storePassword")
                keyAlias = keystoreProps.getProperty("keyAlias")
                keyPassword = keystoreProps.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.findByName("release")
        }
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.20.0")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("androidx.browser:browser:1.10.0")
    implementation("androidx.webkit:webkit:1.12.1")
    testImplementation("junit:junit:4.13.2")
}
