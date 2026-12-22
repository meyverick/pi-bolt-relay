//! PTY screen emulation behind a trait. Only PTY jobs ever allocate an
//! emulator. Bounds: 100 rows × 240 cols plain-text snapshots.

use crate::protocol::{ApiError, ApiResult, SCREEN_MAX_COLS, SCREEN_MAX_ROWS};

pub struct ScreenSnapshot {
    pub text: String,
    pub truncated: bool,
    pub cols: u16,
    pub rows: u16,
    pub cursor: [u16; 2],
    pub alternate_screen: bool,
    pub fingerprint: u64,
}

pub trait ScreenEmulator: Send {
    fn process(&mut self, bytes: &[u8]);
    fn resize(&mut self, cols: u16, rows: u16);
    fn snapshot(&self) -> ScreenSnapshot;
}

pub fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        hash ^= u64::from(*b);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// Enforce the 100×240 plain-text bound on any renderer output.
pub fn bound_screen_text(text: &str) -> (String, bool) {
    let mut truncated = false;
    let lines: Vec<String> = text
        .split('\n')
        .take(usize::from(SCREEN_MAX_ROWS) + 1)
        .map(|line| {
            let mut chars = line.chars();
            let bounded: String = chars.by_ref().take(usize::from(SCREEN_MAX_COLS)).collect();
            if chars.next().is_some() {
                truncated = true;
            }
            bounded
        })
        .collect();
    if text.split('\n').count() > usize::from(SCREEN_MAX_ROWS) {
        truncated = true;
    }
    (
        lines
            .into_iter()
            .take(usize::from(SCREEN_MAX_ROWS))
            .collect::<Vec<_>>()
            .join("\n"),
        truncated,
    )
}

pub struct Vt100Screen {
    parser: vt100::Parser,
    cols: u16,
    rows: u16,
}

impl Vt100Screen {
    pub fn new(cols: u16, rows: u16) -> Self {
        let cols = cols.clamp(1, SCREEN_MAX_COLS);
        let rows = rows.clamp(1, SCREEN_MAX_ROWS);
        Self {
            parser: vt100::Parser::new(rows, cols, 0),
            cols,
            rows,
        }
    }
}

impl ScreenEmulator for Vt100Screen {
    fn process(&mut self, bytes: &[u8]) {
        self.parser.process(bytes);
    }

    fn resize(&mut self, cols: u16, rows: u16) {
        self.cols = cols.clamp(1, SCREEN_MAX_COLS);
        self.rows = rows.clamp(1, SCREEN_MAX_ROWS);
        self.parser.screen_mut().set_size(self.rows, self.cols);
    }

    fn snapshot(&self) -> ScreenSnapshot {
        let screen = self.parser.screen();
        let raw = screen.contents();
        let (text, truncated) = bound_screen_text(&raw);
        // contents() pads to full height; trim trailing blank rows so
        // snapshots stay small and match line-oriented expectations.
        let trimmed = text.trim_end_matches('\n').to_string();
        let (r, c) = screen.cursor_position();
        ScreenSnapshot {
            fingerprint: fnv1a64(trimmed.as_bytes()),
            text: trimmed,
            truncated,
            cols: self.cols,
            rows: self.rows,
            cursor: [r, c],
            alternate_screen: screen.alternate_screen(),
        }
    }
}

/// PTY key vocabulary (named keys + Ctrl+A..Ctrl+Z), matching
/// `modules/team/src/process-pty-types.ts`.
pub fn encode_terminal_key(key: &str) -> ApiResult<Vec<u8>> {
    let named: &[u8] = match key {
        "Up" => b"\x1b[A",
        "Down" => b"\x1b[B",
        "Left" => b"\x1b[D",
        "Right" => b"\x1b[C",
        "Enter" => b"\r",
        "Escape" => b"\x1b",
        "Tab" => b"\t",
        "Backspace" => b"\x7f",
        "Delete" => b"\x1b[3~",
        "Home" => b"\x1b[H",
        "End" => b"\x1b[F",
        "PageUp" => b"\x1b[5~",
        "PageDown" => b"\x1b[6~",
        _ => {
            if let Some(letter) = key.strip_prefix("Ctrl+")
                && letter.len() == 1
                && letter.as_bytes()[0].is_ascii_uppercase()
            {
                return Ok(vec![letter.as_bytes()[0] - 64]);
            }
            return Err(ApiError::validation(
                "unsupported_key",
                format!("unsupported terminal key: {key}"),
            ));
        }
    };
    Ok(named.to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn named_and_ctrl_keys() {
        assert_eq!(encode_terminal_key("Up").expect("k"), b"\x1b[A");
        assert_eq!(encode_terminal_key("Down").expect("k"), b"\x1b[B");
        assert_eq!(encode_terminal_key("Enter").expect("k"), b"\r");
        assert_eq!(encode_terminal_key("Ctrl+C").expect("k"), vec![3]);
        assert_eq!(encode_terminal_key("Ctrl+A").expect("k"), vec![1]);
        assert_eq!(encode_terminal_key("Ctrl+Z").expect("k"), vec![26]);
        assert!(encode_terminal_key("ctrl+c").is_err());
        assert!(encode_terminal_key("F1").is_err());
        assert!(encode_terminal_key("Ctrl+1").is_err());
        assert!(encode_terminal_key("").is_err());
    }

    #[test]
    fn menu_redraw_snapshot_and_cursor() {
        let mut screen = Vt100Screen::new(40, 10);
        screen.process(b"1. Apple\r\n2. Banana\r\n3. Cherry\r\n");
        screen.process(b"\x1b[3A"); // cursor to first line-ish
        let before = screen.snapshot();
        assert!(
            before.text.contains("1. Apple"),
            "snapshot: {:?}",
            before.text
        );
        assert!(before.text.contains("2. Banana"));
        screen.process(b"\x1b[B"); // Down
        let after_down = screen.snapshot();
        assert_ne!(
            before.cursor, after_down.cursor,
            "cursor should move on Down"
        );
        screen.process(b"\x1b[2B\x1b[2Kdone\r\n");
        let after = screen.snapshot();
        assert!(after.text.contains("done"));
        assert_ne!(before.fingerprint, after.fingerprint);
    }

    #[test]
    fn alternate_screen_flag() {
        let mut screen = Vt100Screen::new(20, 5);
        assert!(!screen.snapshot().alternate_screen);
        screen.process(b"\x1b[?1049hmenu");
        assert!(screen.snapshot().alternate_screen);
        screen.process(b"\x1b[?1049l");
        assert!(!screen.snapshot().alternate_screen);
    }

    #[test]
    fn bound_truncates_long_lines() {
        let long = "x".repeat(300);
        let (text, truncated) = bound_screen_text(&long);
        assert!(truncated);
        assert_eq!(text.chars().count(), 240);
    }

    #[test]
    fn resize_clamps() {
        let mut screen = Vt100Screen::new(80, 24);
        screen.resize(999, 999);
        let snap = screen.snapshot();
        assert_eq!(snap.cols, 240);
        assert_eq!(snap.rows, 100);
    }
}
