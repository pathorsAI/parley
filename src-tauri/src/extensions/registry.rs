//! What is installed, and the file-system side of installing and removing it.
//!
//! Layout under `<app_data_dir>/extensions/`:
//!
//! - `registry.json` — the installed extensions, the permissions the user
//!   granted each, whether it is enabled, and the developer-mode switch;
//! - `packages/<id>/` — a signed package, extracted;
//! - `data/<id>/` — the extension's own data directory (passed to it);
//! - `logs/<id>.log` — its stderr and Parley's notes about it.
//!
//! A development folder (developer mode) is run in place: only its path is
//! recorded, nothing is copied.

use std::io::Read;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::manifest::{Manifest, MANIFEST_FILE};
use super::signing;

/// Largest package Parley will read (a bundled runtime fits; a mistake does not).
const MAX_PACKAGE_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Origin {
    /// Installed from a package signed by a key Parley trusts.
    Signed,
    /// Loaded from a local folder with developer mode on.
    Folder,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Installed {
    pub manifest: Manifest,
    pub origin: Origin,
    /// The extension's root: `packages/<id>` or the development folder.
    pub root: PathBuf,
    pub enabled: bool,
    /// The scopes the user agreed to at install. A development folder whose
    /// manifest later asks for more is not started until it is reinstalled.
    pub granted_scopes: Vec<String>,
    pub installed_at_ms: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Registry {
    #[serde(default)]
    pub developer_mode: bool,
    #[serde(default)]
    pub extensions: Vec<Installed>,
}

/// The extensions directory and the paths inside it.
#[derive(Clone, Debug)]
pub struct Dirs {
    pub base: PathBuf,
}

impl Dirs {
    pub fn new(app_data_dir: &Path) -> Self {
        Self {
            base: app_data_dir.join("extensions"),
        }
    }
    pub fn registry(&self) -> PathBuf {
        self.base.join("registry.json")
    }
    pub fn package(&self, id: &str) -> PathBuf {
        self.base.join("packages").join(id)
    }
    pub fn data(&self, id: &str) -> PathBuf {
        self.base.join("data").join(id)
    }
    pub fn log(&self, id: &str) -> PathBuf {
        self.base.join("logs").join(format!("{id}.log"))
    }
}

impl Registry {
    /// The saved registry; an unreadable file is logged and treated as empty
    /// (the packages stay on disk and reinstalling restores them).
    pub fn load(dirs: &Dirs) -> Registry {
        match std::fs::read(dirs.registry()) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|e| {
                log::error!("extensions: registry.json is unreadable, starting empty: {e}");
                Registry::default()
            }),
            Err(_) => Registry::default(),
        }
    }

    /// Write atomically (temp file + rename).
    pub fn save(&self, dirs: &Dirs) -> Result<(), String> {
        std::fs::create_dir_all(&dirs.base).map_err(|e| e.to_string())?;
        let tmp = dirs.base.join("registry.json.tmp");
        let bytes = serde_json::to_vec_pretty(self).map_err(|e| e.to_string())?;
        std::fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, dirs.registry()).map_err(|e| e.to_string())
    }

    pub fn get(&self, id: &str) -> Option<&Installed> {
        self.extensions.iter().find(|e| e.manifest.id == id)
    }

    pub fn get_mut(&mut self, id: &str) -> Option<&mut Installed> {
        self.extensions.iter_mut().find(|e| e.manifest.id == id)
    }

    /// Add or replace (an upgrade keeps nothing of the old entry but its id).
    pub fn upsert(&mut self, entry: Installed) {
        self.extensions.retain(|e| e.manifest.id != entry.manifest.id);
        self.extensions.push(entry);
        self.extensions.sort_by(|a, b| a.manifest.id.cmp(&b.manifest.id));
    }
}

/// A package or folder read for the install sheet, not yet installed.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Inspected {
    pub manifest: Manifest,
    pub origin: Origin,
    /// Whether an extension with this id is already installed (an upgrade).
    pub replaces: bool,
}

/// Read a package: its signature first, then its manifest.
pub fn read_package(path: &Path) -> Result<(Vec<u8>, Manifest), String> {
    read_package_with(path, |bytes| signing::verify_package_file(path, bytes))
}

fn read_package_with(
    path: &Path,
    verify: impl FnOnce(&[u8]) -> Result<(), String>,
) -> Result<(Vec<u8>, Manifest), String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("cannot read the package: {e}"))?;
    if meta.len() > MAX_PACKAGE_BYTES {
        return Err("the package is too large".into());
    }
    let bytes = std::fs::read(path).map_err(|e| format!("cannot read the package: {e}"))?;
    verify(&bytes)?;
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(&bytes[..]))
        .map_err(|e| format!("the package is not a valid archive: {e}"))?;
    let mut raw = Vec::new();
    {
        let mut file = archive
            .by_name(MANIFEST_FILE)
            .map_err(|_| "the package has no manifest.json at its root".to_string())?;
        file.read_to_end(&mut raw).map_err(|e| e.to_string())?;
    }
    drop(archive);
    let manifest = Manifest::parse(&raw)?;
    Ok((bytes, manifest))
}

/// Read a development folder's manifest.
pub fn read_folder(path: &Path) -> Result<Manifest, String> {
    if !path.is_dir() {
        return Err("not a folder".into());
    }
    let raw = std::fs::read(path.join(MANIFEST_FILE))
        .map_err(|_| "the folder has no manifest.json".to_string())?;
    let manifest = Manifest::parse(&raw)?;
    check_command_exists(path, &manifest)?;
    Ok(manifest)
}

fn check_command_exists(root: &Path, manifest: &Manifest) -> Result<(), String> {
    let desktop = manifest.hosts.desktop.as_ref().ok_or("no desktop host")?;
    if root.join(&desktop.command).is_file() {
        Ok(())
    } else {
        Err(format!("the command {} is missing", desktop.command))
    }
}

/// Extract a verified package into `packages/<id>`, replacing a previous
/// version only once the new one is fully on disk.
pub fn extract_package(dirs: &Dirs, bytes: &[u8], manifest: &Manifest) -> Result<PathBuf, String> {
    let dest = dirs.package(&manifest.id);
    let staging = dest.with_extension("installing");
    let _ = std::fs::remove_dir_all(&staging);
    std::fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
    let result = unzip_into(bytes, &staging).and_then(|()| check_command_exists(&staging, manifest));
    if let Err(e) = result {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(e);
    }
    let _ = std::fs::remove_dir_all(&dest);
    std::fs::rename(&staging, &dest).map_err(|e| e.to_string())?;
    Ok(dest)
}

/// Unpack every regular file, refusing paths that leave `dest` and skipping
/// symbolic links (they could point anywhere).
fn unzip_into(bytes: &[u8], dest: &Path) -> Result<(), String> {
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes))
        .map_err(|e| format!("the package is not a valid archive: {e}"))?;
    for i in 0..archive.len() {
        let mut file = archive.by_index(i).map_err(|e| e.to_string())?;
        let Some(rel) = file.enclosed_name() else {
            return Err(format!("the package has an unsafe path: {}", file.name()));
        };
        if file.is_symlink() {
            log::warn!("extensions: skipping symbolic link {}", file.name());
            continue;
        }
        let out = dest.join(rel);
        if file.is_dir() {
            std::fs::create_dir_all(&out).map_err(|e| e.to_string())?;
            continue;
        }
        if let Some(parent) = out.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut writer = std::fs::File::create(&out).map_err(|e| e.to_string())?;
        std::io::copy(&mut file, &mut writer).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        if let Some(mode) = file.unix_mode() {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&out, std::fs::Permissions::from_mode(mode & 0o755));
        }
    }
    Ok(())
}

/// Make the command executable (a zip made on Windows carries no mode).
pub fn ensure_executable(root: &Path, manifest: &Manifest) {
    #[cfg(unix)]
    if let Some(desktop) = &manifest.hosts.desktop {
        use std::os::unix::fs::PermissionsExt;
        let cmd = root.join(&desktop.command);
        if let Ok(meta) = std::fs::metadata(&cmd) {
            let mut perms = meta.permissions();
            if perms.mode() & 0o111 == 0 {
                perms.set_mode(perms.mode() | 0o755);
                let _ = std::fs::set_permissions(&cmd, perms);
            }
        }
    }
    #[cfg(not(unix))]
    let _ = (root, manifest);
}

/// Remove an extension's files: its extracted package (never a development
/// folder, which is the author's), its data directory and its log.
pub fn remove_files(dirs: &Dirs, entry: &Installed) {
    if entry.origin == Origin::Signed {
        let _ = std::fs::remove_dir_all(dirs.package(&entry.manifest.id));
    }
    let _ = std::fs::remove_dir_all(dirs.data(&entry.manifest.id));
    let _ = std::fs::remove_file(dirs.log(&entry.manifest.id));
}

/// Whether the manifest now on disk asks only for what was granted. Signed
/// packages cannot change after install; development folders can.
pub fn within_grant(entry: &Installed, current: &Manifest) -> bool {
    current
        .scopes
        .iter()
        .all(|s| entry.granted_scopes.contains(s))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    fn tmp() -> PathBuf {
        let d = std::env::temp_dir().join(format!("parley-ext-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn manifest_json(id: &str) -> String {
        json!({
            "id": id,
            "name": { "zh-TW": "示範", "en": "Demo" },
            "scopes": ["live:source"],
            "hosts": { "desktop": { "command": "bin/run", "platforms": ["macos", "windows", "linux"] } }
        })
        .to_string()
    }

    fn zip_of(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut buf = std::io::Cursor::new(Vec::new());
        {
            let mut w = zip::ZipWriter::new(&mut buf);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated)
                .unix_permissions(0o755);
            for (name, data) in files {
                w.start_file(*name, opts).unwrap();
                w.write_all(data).unwrap();
            }
            w.finish().unwrap();
        }
        buf.into_inner()
    }

    #[test]
    fn a_signed_package_is_read_and_extracted() {
        let dir = tmp();
        let m = manifest_json("demo");
        let bytes = zip_of(&[("manifest.json", m.as_bytes()), ("bin/run", b"#!/bin/sh\n")]);
        let pkg = dir.join("demo.parleyext");
        std::fs::write(&pkg, &bytes).unwrap();

        let (pair, public) = signing::tests::test_key();
        let sig = signing::tests::sign(&pair, &bytes);
        let (read, manifest) =
            read_package_with(&pkg, |b| signing::verify_with(b, &sig, &[&public])).unwrap();
        assert_eq!(manifest.id, "demo");

        let dirs = Dirs::new(&dir);
        let root = extract_package(&dirs, &read, &manifest).unwrap();
        assert!(root.join("bin/run").is_file());
        assert!(!root.with_extension("installing").exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn an_unsigned_or_tampered_package_is_refused_before_it_is_opened() {
        let dir = tmp();
        let bytes = zip_of(&[("manifest.json", manifest_json("demo").as_bytes())]);
        let pkg = dir.join("demo.parleyext");
        std::fs::write(&pkg, &bytes).unwrap();
        // No .sig next to it.
        assert!(read_package(&pkg).unwrap_err().contains("not signed"));
        // A .sig by a key Parley does not trust.
        let (pair, _) = signing::tests::test_key();
        std::fs::write(dir.join("demo.parleyext.sig"), signing::tests::sign(&pair, &bytes)).unwrap();
        assert!(read_package(&pkg).unwrap_err().contains("does not match"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_package_missing_its_command_is_not_installed() {
        let dir = tmp();
        let bytes = zip_of(&[("manifest.json", manifest_json("demo").as_bytes())]);
        let manifest = Manifest::parse(manifest_json("demo").as_bytes()).unwrap();
        let dirs = Dirs::new(&dir);
        assert!(extract_package(&dirs, &bytes, &manifest)
            .unwrap_err()
            .contains("missing"));
        assert!(!dirs.package("demo").exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn paths_escaping_the_package_are_refused() {
        let dir = tmp();
        let bytes = zip_of(&[("../evil", b"x")]);
        assert!(unzip_into(&bytes, &dir).unwrap_err().contains("unsafe path"));
        assert!(!dir.parent().unwrap().join("evil").exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_folder_is_read_in_place() {
        let dir = tmp();
        std::fs::write(dir.join("manifest.json"), manifest_json("dev-demo")).unwrap();
        assert!(read_folder(&dir).unwrap_err().contains("missing"));
        std::fs::create_dir_all(dir.join("bin")).unwrap();
        std::fs::write(dir.join("bin/run"), "#!/bin/sh\n").unwrap();
        assert_eq!(read_folder(&dir).unwrap().id, "dev-demo");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn the_registry_round_trips_and_upserts() {
        let dir = tmp();
        let dirs = Dirs::new(&dir);
        assert_eq!(Registry::load(&dirs), Registry::default());
        let manifest = Manifest::parse(manifest_json("demo").as_bytes()).unwrap();
        let entry = Installed {
            manifest: manifest.clone(),
            origin: Origin::Folder,
            root: dir.clone(),
            enabled: true,
            granted_scopes: manifest.scopes.clone(),
            installed_at_ms: 1,
        };
        let mut reg = Registry {
            developer_mode: true,
            extensions: vec![],
        };
        reg.upsert(entry.clone());
        reg.upsert(Installed {
            enabled: false,
            ..entry.clone()
        });
        assert_eq!(reg.extensions.len(), 1);
        reg.save(&dirs).unwrap();
        let back = Registry::load(&dirs);
        assert_eq!(back, reg);
        assert!(!back.get("demo").unwrap().enabled);

        // A folder that now asks for more than was granted.
        let mut grown = manifest.clone();
        grown.scopes.push("recordings:import".into());
        assert!(within_grant(&entry, &manifest));
        assert!(!within_grant(&entry, &grown));
        let _ = std::fs::remove_dir_all(dir);
    }
}
