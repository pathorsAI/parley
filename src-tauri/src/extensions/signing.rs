//! Package signatures. Parley installs an extension package only when a
//! detached Ed25519 signature over the package's exact bytes verifies against
//! one of the public keys bundled in the app (decision 4 of the extension
//! spec: "only packages we sign"). A local folder can still be loaded with
//! developer mode on — that path never comes through here.
//!
//! The signature lives next to the package: `foo.parleyext` is signed by
//! `foo.parleyext.sig`, whose content is the base64 (standard alphabet) of the
//! 64-byte signature. `scripts/sign-extension.ts` produces it.
//!
//! Key handling is confined to this module: rotating the key means adding the
//! new public key to [`TRUSTED_KEYS`] (keeping the old one until every package
//! signed with it is re-signed), nothing else.

use base64::Engine;

/// Public keys (raw 32-byte Ed25519, base64) whose signatures Parley accepts.
/// The matching private key is held by Pathors release operations, never in
/// this repository.
pub const TRUSTED_KEYS: &[&str] = &[
    // 2026-12 extension signing key (PARLEY_EXTENSION_SIGNING_KEY).
    "sEABD118t/0O/ER21WH3Rbz4vhzVGOnWIs8tof4vUqg=",
];

/// The extension of the detached signature file.
pub const SIGNATURE_SUFFIX: &str = ".sig";

/// Verify `signature_b64` over `package` against the bundled keys.
pub fn verify(package: &[u8], signature_b64: &str) -> Result<(), String> {
    verify_with(package, signature_b64, TRUSTED_KEYS)
}

/// [`verify`] against an explicit key list (tests sign with their own key).
pub fn verify_with(package: &[u8], signature_b64: &str, keys: &[&str]) -> Result<(), String> {
    let engine = base64::engine::general_purpose::STANDARD;
    let signature = engine
        .decode(signature_b64.trim())
        .map_err(|_| "the signature file is not valid base64".to_string())?;
    if signature.len() != 64 {
        return Err("the signature file does not hold an Ed25519 signature".into());
    }
    for key in keys {
        let Ok(raw) = engine.decode(key) else {
            log::error!("extensions: a bundled signing key is not valid base64");
            continue;
        };
        let public = ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, raw);
        if public.verify(package, &signature).is_ok() {
            return Ok(());
        }
    }
    Err("the package's signature does not match any key Parley trusts".into())
}

/// Read `<package>.sig` and verify it over `package_bytes`.
pub fn verify_package_file(
    package_path: &std::path::Path,
    package_bytes: &[u8],
) -> Result<(), String> {
    let mut sig_path = package_path.as_os_str().to_owned();
    sig_path.push(SIGNATURE_SUFFIX);
    let sig = std::fs::read_to_string(&sig_path).map_err(|_| {
        format!(
            "the package is not signed: {} was not found next to it",
            std::path::Path::new(&sig_path)
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default()
        )
    })?;
    verify(package_bytes, &sig)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use ring::signature::{Ed25519KeyPair, KeyPair};

    /// A throwaway key pair and its public key in the bundled format.
    pub(crate) fn test_key() -> (Ed25519KeyPair, String) {
        let rng = ring::rand::SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
        let public = base64::engine::general_purpose::STANDARD.encode(pair.public_key().as_ref());
        (pair, public)
    }

    pub(crate) fn sign(pair: &Ed25519KeyPair, bytes: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(pair.sign(bytes).as_ref())
    }

    #[test]
    fn a_signature_by_a_trusted_key_verifies() {
        let (pair, public) = test_key();
        let sig = sign(&pair, b"package bytes");
        assert!(verify_with(b"package bytes", &sig, &[&public]).is_ok());
        // Whitespace around the base64 (a trailing newline) is fine.
        assert!(verify_with(b"package bytes", &format!("{sig}\n"), &[&public]).is_ok());
    }

    #[test]
    fn a_tampered_package_or_unknown_key_is_refused() {
        let (pair, public) = test_key();
        let (_, other) = test_key();
        let sig = sign(&pair, b"package bytes");
        assert!(verify_with(b"package bytez", &sig, &[&public]).is_err());
        assert!(verify_with(b"package bytes", &sig, &[&other]).is_err());
        // The bundled key did not sign a test key's package.
        assert!(verify(b"package bytes", &sig).is_err());
    }

    #[test]
    fn malformed_signatures_are_refused_with_a_reason() {
        let (_, public) = test_key();
        assert!(verify_with(b"x", "not base64!!", &[&public])
            .unwrap_err()
            .contains("base64"));
        assert!(verify_with(b"x", "AAAA", &[&public])
            .unwrap_err()
            .contains("Ed25519"));
    }

    #[test]
    fn the_bundled_keys_are_well_formed() {
        for key in TRUSTED_KEYS {
            let raw = base64::engine::general_purpose::STANDARD
                .decode(key)
                .unwrap();
            assert_eq!(raw.len(), 32);
        }
    }

    #[test]
    fn a_package_without_its_sig_file_is_unsigned() {
        let dir = std::env::temp_dir().join(format!("parley-sig-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let pkg = dir.join("x.parleyext");
        std::fs::write(&pkg, b"zip").unwrap();
        assert!(verify_package_file(&pkg, b"zip")
            .unwrap_err()
            .contains("not signed"));
        let _ = std::fs::remove_dir_all(dir);
    }
}
