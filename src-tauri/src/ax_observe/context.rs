//! The platform-neutral half of reading a field's context: given what the
//! platform read (the whole value and where the caret is, or a window of text
//! already ending at the caret), keep the stretch just before the caret.
//!
//! That stretch is what the polish gets to see so a dictation can match the
//! text it continues: a name already written in a diary entry is spelled the
//! same way in the next sentence. It is bounded here, before it leaves Rust,
//! so a whole document never crosses into the webview.

/// Characters kept from just before the caret. Enough for the paragraph a
/// dictation continues and the names in it; more is mostly noise to the
/// polish and cost on the wire.
pub(super) const BEFORE_CHARS: usize = 1000;

/// A field value longer than this is not read at all (a whole document, an
/// editor buffer, a terminal's scrollback). Counted in chars. Only macOS
/// reads the whole value; Windows asks UI Automation for the tail alone.
#[cfg(target_os = "macos")]
pub(super) const MAX_SOURCE_CHARS: usize = 200_000;

/// The last [`BEFORE_CHARS`] chars of `before`, starting at a line or
/// sentence boundary when one is close, so the context does not open in the
/// middle of a word. `None` when nothing is left after trimming.
pub(super) fn tail(before: &str) -> Option<String> {
    let chars: Vec<char> = before.chars().collect();
    let start = chars.len().saturating_sub(BEFORE_CHARS);
    let mut cut = &chars[start..];
    if start > 0 {
        // Drop the partial sentence the cut landed in, unless that would
        // throw away most of what was kept.
        if let Some(i) = cut.iter().position(|c| is_boundary(*c)) {
            if i < BEFORE_CHARS / 4 {
                cut = &cut[i + 1..];
            }
        }
    }
    let s: String = cut.iter().collect();
    let trimmed = s.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

fn is_boundary(c: char) -> bool {
    matches!(c, '\n' | '.' | '!' | '?' | '。' | '！' | '？' | '；' | ';')
}

/// The text before the caret in a whole field `value`, where `caret` is the
/// selection's start in UTF-16 units (what macOS and UI Automation both count
/// in). No caret, or one past the end, means the end of the field: a paste
/// with no known position lands there.
#[cfg(any(target_os = "macos", test))]
pub(super) fn before_caret(value: &str, caret: Option<usize>) -> &str {
    let Some(caret) = caret else {
        return value;
    };
    let mut units = 0usize;
    for (byte, c) in value.char_indices() {
        if units >= caret {
            return &value[..byte];
        }
        units += c.len_utf16();
    }
    value
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caret_splits_on_utf16_units() {
        // "林子涵😀" is 3 BMP chars + one surrogate pair = 5 units.
        let v = "林子涵😀今天";
        assert_eq!(before_caret(v, Some(3)), "林子涵");
        assert_eq!(before_caret(v, Some(5)), "林子涵😀");
        assert_eq!(before_caret(v, None), v);
        assert_eq!(before_caret(v, Some(999)), v);
        assert_eq!(before_caret(v, Some(0)), "");
    }

    #[test]
    fn a_caret_inside_a_surrogate_pair_keeps_the_whole_char() {
        // Unit 4 is the second half of 😀: the char is kept whole rather than
        // the string being cut through it.
        assert_eq!(before_caret("林子涵😀今", Some(4)), "林子涵😀");
    }

    #[test]
    fn short_text_is_kept_whole_and_trimmed() {
        assert_eq!(tail("  今天和林子涵去爬山。\n").as_deref(), Some("今天和林子涵去爬山。"));
        assert_eq!(tail("   \n "), None);
        assert_eq!(tail(""), None);
    }

    #[test]
    fn long_text_keeps_the_end_from_a_sentence_boundary() {
        let head = "前".repeat(5000);
        let text = format!("{head}。後面這段才是要保留的。");
        let kept = tail(&text).unwrap();
        assert!(kept.chars().count() <= BEFORE_CHARS);
        assert!(kept.ends_with("後面這段才是要保留的。"));
        // The first boundary after the cut is most of the way through what
        // was kept, so the partial run of 前 before it stays.
        assert!(kept.starts_with('前'));

        // Here the boundary is 9 chars in: the partial run before it goes.
        let text = format!("{head}。{}", "後".repeat(990));
        let kept = tail(&text).unwrap();
        assert_eq!(kept, "後".repeat(990));
    }
}
