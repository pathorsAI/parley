import java.security.SecureRandom
import java.util.Properties
import org.gradle.api.file.DirectoryProperty
import org.gradle.api.provider.Property
import org.gradle.api.provider.SetProperty
import org.gradle.api.tasks.Input
import org.gradle.api.tasks.InputDirectory
import org.gradle.api.tasks.OutputDirectory
import org.gradle.api.tasks.PathSensitive
import org.gradle.api.tasks.PathSensitivity
import org.gradle.api.tasks.TaskAction

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
}

// ── Upload-key signing ──────────────────────────────────────────────────────
// Play App Signing holds the real app signing key; what we sign with here is the
// *upload* key (see RELEASING.md). Its location and passwords come from, in order
// of precedence, environment variables (how CI passes them) then local.properties
// (how a maintainer keeps them off the command line). Nothing is ever committed.
//
// Parley is open source, so the common case is a contributor with no keystore at
// all. That must not break the build: when the settings are absent we simply do
// not create the signing config, and `assembleRelease`/`bundleRelease` produce an
// unsigned artifact — a warning, never a configuration-time failure.

val localProperties = Properties().apply {
    val file = rootProject.file("local.properties")
    if (file.exists()) file.inputStream().use { load(it) }
}

fun signingSetting(envName: String, propertyName: String): String? =
    (System.getenv(envName) ?: localProperties.getProperty(propertyName))
        ?.trim()
        ?.takeIf { it.isNotEmpty() }

val uploadKeystorePath = signingSetting("PARLEY_UPLOAD_KEYSTORE", "parley.upload.keystore")
val uploadKeystorePassword =
    signingSetting("PARLEY_UPLOAD_KEYSTORE_PASSWORD", "parley.upload.keystore.password")
val uploadKeyAlias = signingSetting("PARLEY_UPLOAD_KEY_ALIAS", "parley.upload.key.alias")
val uploadKeyPassword =
    signingSetting("PARLEY_UPLOAD_KEY_PASSWORD", "parley.upload.key.password")

// Relative paths resolve against `android/`; absolute paths (what CI writes into
// $RUNNER_TEMP) pass through untouched.
val uploadKeystoreFile = uploadKeystorePath?.let { rootProject.file(it) }

val uploadSigningReady = uploadKeystoreFile != null &&
    uploadKeystoreFile.isFile &&
    uploadKeystorePassword != null &&
    uploadKeyAlias != null &&
    uploadKeyPassword != null

if (!uploadSigningReady) {
    // Only complain when a release artifact is actually being produced — a
    // contributor running `assembleDebug` has no reason to hear about this.
    val reason = when {
        uploadKeystorePath == null ->
            "PARLEY_UPLOAD_KEYSTORE is not set (env or local.properties `parley.upload.keystore`)"
        uploadKeystoreFile?.isFile != true ->
            "keystore file not found at ${uploadKeystoreFile?.absolutePath}"
        else ->
            "missing " + listOfNotNull(
                "PARLEY_UPLOAD_KEYSTORE_PASSWORD".takeIf { uploadKeystorePassword == null },
                "PARLEY_UPLOAD_KEY_ALIAS".takeIf { uploadKeyAlias == null },
                "PARLEY_UPLOAD_KEY_PASSWORD".takeIf { uploadKeyPassword == null },
            ).joinToString(", ")
    }
    gradle.taskGraph.whenReady {
        val buildingRelease = allTasks.any {
            it.project.path == ":app" && it.name.endsWith("Release")
        }
        if (buildingRelease) {
            logger.warn(
                "\n[parley] Release artifacts will be UNSIGNED: $reason." +
                    "\n[parley] This is expected for contributors without the upload key; the" +
                    "\n[parley] output cannot be installed on a device or uploaded to Play." +
                    "\n[parley] See android/RELEASING.md → \"Signing setup\".\n",
            )
        }
    }
}

// ── App request signature key ───────────────────────────────────────────────
// Release builds sign every request to the Parley cloud with a build-time key
// (`X-Parley-Signature`, see parleykit AppSignature). Same env-then-
// local.properties lookup as the upload key; only the release workflow sets it.
// Absent → empty fields, and the app signs nothing: contributor, debug and
// pull-request builds behave exactly as before.
//
// The key is emitted masked — XOR with a pad drawn fresh at configuration time,
// both halves as hex — so it is not one plain string in the dex. That is a
// speed bump, not protection: the pad ships next to it. The release workflow
// greps the built bundle for the raw key to make sure it stays that way.
val appSigningKey = signingSetting("PARLEY_APP_SIGNING_KEY", "parley.app.signing.key")
val appSigningKid = signingSetting("PARLEY_APP_SIGNING_KID", "parley.app.signing.kid")

if (appSigningKey != null && (appSigningKid == null || !Regex("[a-z0-9-]{1,16}").matches(appSigningKid))) {
    // A key without a usable kid would ship a build whose every request the
    // cloud rejects. Only reachable when a key is configured, so contributors
    // never see it.
    throw GradleException("PARLEY_APP_SIGNING_KEY is set but PARLEY_APP_SIGNING_KID is missing or not [a-z0-9-]{1,16}")
}

val appSigningKeyBytes = appSigningKey?.toByteArray(Charsets.UTF_8) ?: ByteArray(0)
val appSigningPad = ByteArray(appSigningKeyBytes.size).also { SecureRandom().nextBytes(it) }
val appSigningMasked = ByteArray(appSigningKeyBytes.size) { i ->
    (appSigningKeyBytes[i].toInt() xor appSigningPad[i].toInt()).toByte()
}

fun appSigningHex(bytes: ByteArray): String = bytes.joinToString("") { "%02x".format(it) }

android {
    namespace = "com.pathors.parley"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.pathors.parley"
        // minSdk 29: the MediaCodec Opus *encoder* arrived in API 29. The Ogg
        // container is written by hand now (see audio/OggStreamWriter.kt), so
        // MediaMuxer's OGG output — which also needed 29 — no longer figures.
        minSdk = 29
        targetSdk = 36
        versionCode = 23

        // 1.13, not 0.2: the jump is the point. Android shipped as 0.1.x while it
        // carried iOS 1.1's feature set, and this release is the one that closes
        // that gap — playback, search, onboarding, re-transcription, and a
        // recording that survives the things that used to delete it. Matching the
        // iOS number also means the two stores stop describing the same product
        // with numbers ten releases apart. There is no Android 1.0–1.12; the gap
        // in the tag history is the honest record of how this went.
        //
        // 1.14 is the hotfix for 1.13's microphone: a meeting recorded through it
        // rebuilt the input in a loop and sent the relay nothing it could
        // transcribe (see audio/PlatformSilenceEdge.kt).
        versionName = "1.30"

        // Instrumented tests only: audio/OggOpusEncoderDeviceTest drives the real
        // MediaCodec Opus encoder, which has no JVM stand-in.
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"

        // See "App request signature key" above. All three are "" without a key.
        buildConfigField("String", "APP_SIGNING_KID", "\"${if (appSigningKey != null) appSigningKid.orEmpty() else ""}\"")
        buildConfigField("String", "APP_SIGNING_PAD", "\"${appSigningHex(appSigningPad)}\"")
        buildConfigField("String", "APP_SIGNING_MASKED", "\"${appSigningHex(appSigningMasked)}\"")
    }

    signingConfigs {
        if (uploadSigningReady) {
            create("release") {
                storeFile = uploadKeystoreFile
                storePassword = uploadKeystorePassword
                keyAlias = uploadKeyAlias
                keyPassword = uploadKeyPassword
            }
        }
    }

    buildTypes {
        release {
            // Null when no upload key is configured → AGP emits an unsigned
            // app-release-unsigned.apk / unsigned .aab instead of failing.
            signingConfig = signingConfigs.findByName("release")
            isMinifyEnabled = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        compose = true
        // BuildConfig.DEBUG gates the store-screenshot demo mode, so a release
        // build cannot be talked into serving fixtures by a deep link.
        buildConfig = true
    }
}

// ── Assets shared with the other apps ───────────────────────────────────────
// Two folders at the repository root are the one copy of something every app
// ships, and are copied into the APK's assets at build time rather than kept a
// second time in this tree, where they would drift:
//
// - `public/sample/` → `sample/`: the bundled sample recording. The desktop
//   serves it, iOS references it from project.yml, and a copy here would go
//   stale the next time `scripts/sample/render.ts` re-renders ~700 KB of audio.
//   See onboarding/SampleRecordingStore.kt.
// - `announcements/` → `announcements/`: release notes and the feature guide,
//   one JSON file per entry, written once for every platform
//   (announcements/README.md). Copied with its subfolders (`features/`); the
//   loader skips `config.json` and `_*.json`.
//   See onboarding/AnnouncementStore.kt.

abstract class CopySharedAssets : DefaultTask() {
    @get:InputDirectory
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val source: DirectoryProperty

    /** The folder the files land in, under the assets root. */
    @get:Input
    abstract val assetFolder: Property<String>

    /** Which files to take, by extension; nothing else in the folder is copied. */
    @get:Input
    abstract val fileExtensions: SetProperty<String>

    /** Whether subfolders come along, keeping their paths. */
    @get:Input
    abstract val recursive: Property<Boolean>

    init {
        recursive.convention(false)
    }

    @get:OutputDirectory
    abstract val outputDir: DirectoryProperty

    @TaskAction
    fun copy() {
        val target = outputDir.get().asFile.resolve(assetFolder.get())
        target.deleteRecursively()
        target.mkdirs()
        val wanted = fileExtensions.get()
        val root = source.get().asFile
        val files = if (recursive.get()) {
            root.walkTopDown().filter { it.isFile }.toList()
        } else {
            root.listFiles { file -> file.isFile }.orEmpty().toList()
        }
        files
            .filter { it.extension in wanted }
            .forEach { it.copyTo(target.resolve(it.relativeTo(root).path), overwrite = true) }
    }
}

val copySampleAssets = tasks.register<CopySharedAssets>("copySampleAssets") {
    group = "build"
    description = "Copies public/sample (the bundled sample recording) into the APK's assets."
    source.set(rootProject.layout.projectDirectory.dir("../public/sample"))
    assetFolder.set("sample")
    fileExtensions.set(setOf("json", "ogg"))
}

val copyAnnouncementAssets = tasks.register<CopySharedAssets>("copyAnnouncementAssets") {
    group = "build"
    description = "Copies announcements/ (release notes and the feature guide) into the APK's assets."
    source.set(rootProject.layout.projectDirectory.dir("../announcements"))
    assetFolder.set("announcements")
    fileExtensions.set(setOf("json"))
    recursive.set(true)
}

androidComponents {
    onVariants { variant ->
        variant.sources.assets?.addGeneratedSourceDirectory(copySampleAssets, CopySharedAssets::outputDir)
        variant.sources.assets?.addGeneratedSourceDirectory(copyAnnouncementAssets, CopySharedAssets::outputDir)
    }
}

dependencies {
    implementation(project(":parleykit"))

    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.compose.ui.tooling.preview)
    debugImplementation(libs.androidx.compose.ui.tooling)
    implementation(libs.androidx.navigation.compose)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    // ProcessLifecycleOwner: "the app came back" drains the sync queues (AutoSync).
    implementation(libs.androidx.lifecycle.process)
    implementation(libs.androidx.datastore.preferences)
    // Media3/ExoPlayer plays the recording back. Its OggExtractor seeks
    // Opus streams natively, which is why Android needs none of the
    // hand-written seek machinery iOS had to build (see PlaybackEngine.kt).
    implementation(libs.androidx.media3.exoplayer)
    implementation(libs.androidx.browser)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.okhttp)

    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.okhttp.mockwebserver)

    androidTestImplementation(libs.junit)
    androidTestImplementation(libs.androidx.test.ext.junit)
    androidTestImplementation(libs.androidx.test.runner)
}
