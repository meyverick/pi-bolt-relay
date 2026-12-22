//! Adaptive possible-input prompt detection, ported from
//! `modules/team/src/process-prompt.ts`. Strictly observational: this
//! detector never writes input. Deduplication is by
//! `(interaction_epoch, normalized_line)`; accepted input rearms via
//! `note_input_dispatched`.

use crate::protocol::excerpt_of;

pub struct PromptHit {
    pub kind: &'static str,
    pub excerpt: String,
    pub fingerprint: String,
}

pub struct PromptDetector {
    tail: String,
    epoch: u64,
    last_fingerprint: Option<String>,
}

const PROMPT_MAX_SCAN_CHARS: usize = 8192;

fn prompt_tail_slice(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let skip = text.chars().count() - max_chars;
    text.chars().skip(skip).collect()
}

fn normalize_line(line: &str) -> String {
    let collapsed = line.split_whitespace().collect::<Vec<_>>().join(" ");
    let tail: String = collapsed
        .chars()
        .rev()
        .take(200)
        .collect::<String>()
        .chars()
        .rev()
        .collect();
    tail
}

fn confirmation_regexes() -> &'static [regex::Regex] {
    static RES: std::sync::OnceLock<Vec<regex::Regex>> = std::sync::OnceLock::new();
    RES.get_or_init(|| {
        [
            r"(?i)\[\s*y(?:es)?\s*/\s*n(?:o)?\s*\]",
            r"(?i)\(\s*y(?:es)?\s*/\s*n(?:o)?\s*\)",
            r"(?i)\[\s*yes\s*/\s*no\s*\]",
            r"(?i)\b(?:continue|proceed|overwrite|replace|delete|discard)\?\s*$",
        ]
        .iter()
        .map(|p| regex::Regex::new(p).expect("static prompt regex"))
        .collect()
    })
}

fn menu_option_regex() -> &'static regex::Regex {
    static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| regex::Regex::new(r"^\s*\d{1,3}[.)]\s+\S").expect("static menu regex"))
}

fn detect_prompt(lines: &[&str]) -> Option<(&'static str, String)> {
    let mut last_idx = lines.len();
    while last_idx > 0 && lines[last_idx - 1].trim().is_empty() {
        last_idx -= 1;
    }
    if last_idx == 0 {
        return None;
    }
    let last = lines[last_idx - 1];
    let window_start = last_idx.saturating_sub(10);
    let option_count = lines[window_start..last_idx]
        .iter()
        .filter(|l| menu_option_regex().is_match(l))
        .count();

    let is_confirmation = |line: &str| confirmation_regexes().iter().any(|re| re.is_match(line));

    if is_confirmation(last) {
        return Some((
            if option_count >= 2 {
                "menu"
            } else {
                "confirmation"
            },
            last.to_string(),
        ));
    }
    // Trailing menu-option block (>=2 options ending at last line).
    let mut option_start = last_idx;
    while option_start > 0 && menu_option_regex().is_match(lines[option_start - 1]) {
        option_start -= 1;
    }
    if last_idx - option_start >= 2 {
        let header = if option_start > 0 {
            Some(lines[option_start - 1])
        } else {
            None
        };
        let header_is_prompt = header
            .map(|h| is_confirmation(h) || h.ends_with(": "))
            .unwrap_or(false);
        return Some((
            "menu",
            if header_is_prompt {
                header.expect("checked").to_string()
            } else {
                last.to_string()
            },
        ));
    }
    if last.ends_with(": ") {
        return Some((
            if option_count >= 2 { "menu" } else { "prompt" },
            last.to_string(),
        ));
    }
    None
}

impl PromptDetector {
    pub fn new() -> Self {
        Self {
            tail: String::new(),
            epoch: 0,
            last_fingerprint: None,
        }
    }

    fn evaluate(&mut self, text: &str) -> Option<PromptHit> {
        let scanned = prompt_tail_slice(text, PROMPT_MAX_SCAN_CHARS);
        let lines: Vec<&str> = scanned.split('\n').collect();
        let (kind, line) = detect_prompt(&lines)?;
        let fingerprint = format!("{}:{}:{}", self.epoch, kind, normalize_line(&line));
        if self.last_fingerprint.as_deref() == Some(fingerprint.as_str()) {
            return None;
        }
        self.last_fingerprint = Some(fingerprint.clone());
        Some(PromptHit {
            kind,
            excerpt: excerpt_of(line.as_bytes(), 2048),
            fingerprint,
        })
    }

    pub fn feed_screen(&mut self, text: &str) -> Option<PromptHit> {
        self.evaluate(text)
    }

    pub fn feed_output(&mut self, text: &str) -> Option<PromptHit> {
        self.tail = prompt_tail_slice(&format!("{}{}", self.tail, text), PROMPT_MAX_SCAN_CHARS);
        if text.ends_with('\n') {
            None
        } else {
            let tail = self.tail.clone();
            self.evaluate(&tail)
        }
    }

    pub fn note_input_dispatched(&mut self) {
        self.epoch += 1;
    }
}

impl Default for PromptDetector {
    fn default() -> Self {
        Self::new()
    }
}
