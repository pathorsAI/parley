import ParleyKit

/// Hands this build's app-signature key to ParleyKit (Parley app request
/// signature v1; see `AppSignature`).
///
/// `AppSigningKeyMaterial` is generated at build time by
/// `ios/scripts/gen-app-signing-key.sh` (a pre-build script phase in
/// `project.yml`) into `ios/App/Generated/`, which is gitignored — it is never
/// in the repository. Only the
/// release workflow provides a key; every other build gets the `nil` variant
/// and its requests carry no signature, exactly as before. The key is stored as
/// a random pad and key XOR pad and recombined in memory at the first signed
/// request: a speed bump against `strings`, not protection — a key inside an
/// app binary can always be extracted by someone determined to.
///
/// Only the app target registers a key. The keyboard and Live Activity
/// extensions link ParleyKit but make no cloud requests (dictation runs in
/// the app process), so they keep ParleyKit's default of no key.
enum AppSigningKey {
    static func register() {
        guard let kid = AppSigningKeyMaterial.kid, let pad = AppSigningKeyMaterial.pad,
            let masked = AppSigningKeyMaterial.masked
        else { return }
        AppSignature.install(kid: kid, pad: pad, masked: masked)
    }
}
