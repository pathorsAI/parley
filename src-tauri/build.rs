fn main() {
    let os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let env = std::env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();
    let arch = std::env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
    let windows_msvc = os == "windows" && env == "msvc";

    // The Windows build compiles whisper.cpp with ggml's Vulkan backend (see the
    // Windows `whisper-rs` entry in Cargo.toml), and whisper-rs-sys links it
    // against `vulkan-1.lib`. `vulkan-1.dll` comes with GPU drivers, not with
    // Windows, so delay-load it: the app must still start on a PC without one.
    // `src/vulkan_delayload.rs` holds the hooks that make the missing DLL a
    // clean "no Vulkan" instead of a crash on first use; `/INCLUDE` makes the
    // linker take those hook symbols from this crate, not `delayimp.lib`'s
    // null defaults. MSVC only — the only Windows toolchain this app builds
    // with — and x86_64/aarch64, where C symbols carry no `_` prefix.
    if windows_msvc && arch != "x86" {
        println!("cargo:rustc-link-arg=/DELAYLOAD:vulkan-1.dll");
        println!("cargo:rustc-link-arg=delayimp.lib");
        println!("cargo:rustc-link-arg=/INCLUDE:__pfnDliNotifyHook2");
        println!("cargo:rustc-link-arg=/INCLUDE:__pfnDliFailureHook2");
    }

    // The Common Controls v6 manifest, for every executable this crate links:
    // the app, the lib's unit-test binary and the examples. The Tauri tree
    // imports `TaskDialogIndirect` from comctl32.dll — rfd with its
    // `common-controls-v6` feature (turned on by tauri-plugin-dialog), and
    // muda and tauri-runtime-wry under tauri's default `common-controls-v6`
    // feature — and only the side-by-side v6 assembly exports it. Without
    // the manifest Windows loads the v5 comctl32.dll from System32 and refuses
    // to start the process (STATUS_ENTRYPOINT_NOT_FOUND, 0xc0000139).
    //
    // tauri-build only embeds its manifest in `[[bin]]` targets
    // (`cargo:rustc-link-arg-bins`), and `cargo:rustc-link-arg-tests` does not
    // reach `cargo test --lib` either (Cargo applies it to `[[test]]` targets
    // only), so the linker embeds the manifest instead, for all targets — the
    // way Tauri's own build script does it for its test binaries. The app then
    // must not get tauri-build's copy as well: two RT_MANIFEST resources fail
    // the link (CVT1100), hence `new_without_app_manifest()` below. The file is
    // tauri-build's default manifest, and `/MANIFESTUAC:NO` keeps the linker
    // from adding a `trustInfo` block that manifest never had.
    if windows_msvc {
        let manifest = std::path::Path::new(&std::env::var("CARGO_MANIFEST_DIR").unwrap())
            .join("windows-app-manifest.xml");
        println!("cargo:rerun-if-changed={}", manifest.display());
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());
        println!("cargo:rustc-link-arg=/MANIFESTUAC:NO");
    }

    // The static C runtime (+crt-static, set for this target in
    // .cargo/config.toml): Rust and every C/C++ library CMake or cc builds
    // link libcmt. The one exception is audiopus_sys, which links a prebuilt
    // opus.lib compiled /MD; its objects ask for msvcrt.lib, the import
    // library of the DLL runtime, which would drag VCRUNTIME140.dll back in
    // next to libcmt. Refuse it: their CRT references resolve against the
    // static runtime instead (the linker accepts a dllimport reference to a
    // function defined in the image, warning LNK4217). Release builds through
    // the Tauri CLI do the same (tauri-build's STATIC_VCRUNTIME handling).
    let crt_static = std::env::var("CARGO_CFG_TARGET_FEATURE")
        .unwrap_or_default()
        .split(',')
        .any(|feature| feature == "crt-static");
    if windows_msvc && crt_static {
        println!("cargo:rustc-link-arg=/NODEFAULTLIB:msvcrt.lib");
    }

    emit_app_signing_key();

    let attributes = tauri_build::Attributes::new()
        .windows_attributes(tauri_build::WindowsAttributes::new_without_app_manifest());
    if let Err(error) = tauri_build::try_build(attributes) {
        // What `tauri_build::build()` does on failure.
        println!("{error:#}");
        std::process::exit(1);
    }
}

/// Writes `$OUT_DIR/app_signing_key.rs` for `src/app_signature.rs`: the
/// app request signing key from `PARLEY_APP_SIGNING_KEY`, XORed with a pad
/// generated here, as two byte arrays, plus the key id from
/// `PARLEY_APP_SIGNING_KID`. Only the release workflow's cloud-edition build
/// sets them; everywhere else (forks, PR CI, local builds) the arrays are
/// empty and the app sends no signature.
///
/// The masking keeps the key from showing up as one plain string in the
/// binary. It is a speed bump against `strings`, not protection: anyone who
/// disassembles the app can recombine the halves.
fn emit_app_signing_key() {
    use std::hash::{BuildHasher, Hasher};

    println!("cargo:rerun-if-env-changed=PARLEY_APP_SIGNING_KEY");
    println!("cargo:rerun-if-env-changed=PARLEY_APP_SIGNING_KID");
    let key = std::env::var("PARLEY_APP_SIGNING_KEY").unwrap_or_default();
    let key = key.trim();
    let kid = std::env::var("PARLEY_APP_SIGNING_KID").unwrap_or_default();
    let kid = kid.trim();

    let (masked, pad, kid) = if key.is_empty() {
        (Vec::new(), Vec::new(), "")
    } else {
        // A key without a usable kid is a misconfigured release: fail the
        // build rather than ship an app whose every signature is refused.
        let kid_ok = (1..=16).contains(&kid.len())
            && kid
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
        if !kid_ok {
            panic!(
                "PARLEY_APP_SIGNING_KEY is set but PARLEY_APP_SIGNING_KID is not [a-z0-9-]{{1,16}}"
            );
        }
        // Each RandomState is seeded from the OS's randomness; no extra crate.
        let mut pad = Vec::with_capacity(key.len());
        while pad.len() < key.len() {
            let mut h = std::collections::hash_map::RandomState::new().build_hasher();
            h.write_usize(pad.len());
            pad.extend_from_slice(&h.finish().to_le_bytes());
        }
        pad.truncate(key.len());
        let masked: Vec<u8> = key.bytes().zip(&pad).map(|(k, p)| k ^ p).collect();
        (masked, pad, kid)
    };

    let out = std::path::PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR"));
    let code = format!(
        "// Generated by build.rs (emit_app_signing_key). Do not edit.\n\
         const MASKED_KEY: &[u8] = &{masked:?};\n\
         const KEY_PAD: &[u8] = &{pad:?};\n\
         const KID: &str = {kid:?};\n"
    );
    std::fs::write(out.join("app_signing_key.rs"), code).expect("write app_signing_key.rs");
}
