//! Installing an update the webview found, with progress it can keep up with.
//!
//! The updater plugin's own `download_and_install` sends the webview one
//! message per network chunk: about 1,900 of them within a few seconds for a
//! 30 MB build. Each is a script the page has to run, and in a page that had
//! been open for days they backed up for over a minute. Nothing repainted
//! meanwhile, so a window resized during the download kept its old picture:
//! cut off when made smaller, short of the edge when made larger. Here the
//! page hears only when the whole-number percent changes.

use tauri::ipc::Channel;
use tauri::{Manager, ResourceId, Webview};
use tauri_plugin_updater::Update;

/// Turns downloaded chunks into whole-number percents, each reported once.
#[derive(Default)]
struct Progress {
    got: u64,
    last: Option<u8>,
}

impl Progress {
    /// Count one chunk; the new percent when it changed. Always `None` while
    /// the total size is unknown.
    fn add(&mut self, chunk: usize, total: Option<u64>) -> Option<u8> {
        self.got = self.got.saturating_add(chunk as u64);
        let total = total.filter(|t| *t > 0)?;
        // At most 100, so the cast cannot truncate.
        let pct = (self.got.saturating_mul(100) / total).min(100) as u8;
        if self.last == Some(pct) {
            return None;
        }
        self.last = Some(pct);
        Some(pct)
    }
}

/// Download, verify and install the update `rid` (the handle the plugin's
/// `check` returned), sending each new percent downloaded to `on_progress`.
/// On Windows the installer ends the process from inside this call.
#[tauri::command]
pub(crate) async fn install_update(
    webview: Webview,
    rid: ResourceId,
    on_progress: Channel<u8>,
) -> Result<(), String> {
    let update = webview
        .resources_table()
        .get::<Update>(rid)
        .map_err(|e| e.to_string())?;
    let mut progress = Progress::default();
    update
        .download_and_install(
            |chunk, total| {
                if let Some(pct) = progress.add(chunk, total) {
                    let _ = on_progress.send(pct);
                }
            },
            || log::info!("update: download finished, verifying + installing"),
        )
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::Progress;

    #[test]
    fn a_long_download_reports_each_percent_once() {
        let mut progress = Progress::default();
        let sent: Vec<u8> = (0..1_887)
            .filter_map(|_| progress.add(16_384, Some(1_887 * 16_384)))
            .collect();
        assert_eq!(sent, (0..=100).collect::<Vec<u8>>());
    }

    #[test]
    fn an_unknown_size_reports_nothing() {
        let mut progress = Progress::default();
        assert_eq!(progress.add(16_384, None), None);
        assert_eq!(progress.add(16_384, Some(0)), None);
    }

    #[test]
    fn more_bytes_than_announced_stop_at_100() {
        let mut progress = Progress::default();
        assert_eq!(progress.add(300, Some(200)), Some(100));
        assert_eq!(progress.add(300, Some(200)), None);
    }
}
