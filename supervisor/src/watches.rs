//! Watch definitions, validation, streaming matchers, and file polling
//! state. Probe execution lives in `probe.rs`, prompt detection in
//! `prompt.rs`; this module never blocks the coordinator itself.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use serde::Deserialize;

use crate::os::LaunchMode;
use crate::protocol::{
    ApiError, ApiResult, MAX_PATH_CHARS, MAX_PROBE_DEADLINE_MS, MAX_QUERY_CHARS, MAX_TIMER_MS,
    PATTERN_SIZE_LIMIT, excerpt_of,
};
use crate::storage::StreamId;

pub use crate::probe::{ProbeOutcome, run_probe};
pub use crate::prompt::PromptDetector;

#[derive(Debug, Clone, Deserialize)]
pub struct WatchDefRaw {
    pub condition: ConditionRaw,
    #[serde(default)]
    pub recurrence: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind")]
pub enum ConditionRaw {
    #[serde(rename = "output")]
    Output {
        query: String,
        #[serde(rename = "match", default)]
        match_: Option<String>,
        #[serde(default)]
        stream: Option<String>,
    },
    #[serde(rename = "screen")]
    Screen {
        query: String,
        #[serde(rename = "match", default)]
        match_: Option<String>,
    },
    #[serde(rename = "http")]
    Http { url: String, deadline_ms: u64 },
    #[serde(rename = "tcp")]
    Tcp {
        host: String,
        port: u16,
        deadline_ms: u64,
    },
    #[serde(rename = "file")]
    File { path: String, change: String },
    #[serde(rename = "elapsed")]
    Elapsed { duration_ms: u64 },
    #[serde(rename = "inactivity")]
    Inactivity { duration_ms: u64 },
    #[serde(rename = "terminal")]
    Terminal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Recurrence {
    Once,
    Recurring,
}

impl Recurrence {
    pub fn name(self) -> &'static str {
        match self {
            Self::Once => "once",
            Self::Recurring => "recurring",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileChange {
    Created,
    Modified,
}

#[derive(Debug, Clone)]
pub enum ProbeKind {
    Http { target: ProbeTarget },
    Tcp { target: ProbeTarget },
}

#[derive(Debug, Clone)]
pub struct ProbeTarget {
    pub connect_host: String,
    pub host_header: String,
    pub port: u16,
    pub path: String,
    pub deadline_ms: u64,
}

#[derive(Debug, Clone)]
pub enum Condition {
    Output {
        query: String,
        pattern: bool,
        regex: Option<regex::bytes::Regex>,
        stream: Option<StreamId>,
    },
    Screen {
        query: String,
        pattern: bool,
        regex: Option<regex::bytes::Regex>,
    },
    Probe {
        kind: ProbeKind,
    },
    File {
        path: String,
        change: FileChange,
    },
    Elapsed {
        duration_ms: u64,
    },
    Inactivity {
        duration_ms: u64,
    },
    Terminal,
}

impl Condition {
    pub fn kind_name(&self) -> &'static str {
        match self {
            Self::Output { .. } => "output",
            Self::Screen { .. } => "screen",
            Self::Probe {
                kind: ProbeKind::Http { .. },
            } => "http",
            Self::Probe {
                kind: ProbeKind::Tcp { .. },
            } => "tcp",
            Self::File { .. } => "file",
            Self::Elapsed { .. } => "elapsed",
            Self::Inactivity { .. } => "inactivity",
            Self::Terminal => "terminal",
        }
    }

    pub fn to_json(&self) -> serde_json::Value {
        match self {
            Self::Output {
                query,
                pattern,
                stream,
                ..
            } => serde_json::json!({
                "kind": "output",
                "query": query,
                "match": if *pattern { "pattern" } else { "literal" },
                "stream": stream.map(|s| s.name()),
            }),
            Self::Screen { query, pattern, .. } => serde_json::json!({
                "kind": "screen",
                "query": query,
                "match": if *pattern { "pattern" } else { "literal" },
            }),
            Self::Probe {
                kind: ProbeKind::Http { target },
            } => serde_json::json!({
                "kind": "http",
                "url": http_url_of(target),
                "deadline_ms": target.deadline_ms,
            }),
            Self::Probe {
                kind: ProbeKind::Tcp { target },
            } => serde_json::json!({
                "kind": "tcp",
                "host": target.connect_host,
                "port": target.port,
                "deadline_ms": target.deadline_ms,
            }),
            Self::File { path, change } => serde_json::json!({
                "kind": "file",
                "path": path,
                "change": match change { FileChange::Created => "created", FileChange::Modified => "modified" },
            }),
            Self::Elapsed { duration_ms } => {
                serde_json::json!({ "kind": "elapsed", "duration_ms": duration_ms })
            }
            Self::Inactivity { duration_ms } => {
                serde_json::json!({ "kind": "inactivity", "duration_ms": duration_ms })
            }
            Self::Terminal => serde_json::json!({ "kind": "terminal" }),
        }
    }
}

fn http_url_of(target: &ProbeTarget) -> String {
    format!("http://{}{}", target.host_header, target.path)
}

#[derive(Debug, Clone)]
pub struct NormalizedWatch {
    pub condition: Condition,
    pub recurrence: Recurrence,
}

impl NormalizedWatch {
    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "condition": self.condition.to_json(),
            "recurrence": self.recurrence.name(),
        })
    }
}

pub fn compile_pattern(query: &str) -> ApiResult<regex::bytes::Regex> {
    regex::bytes::RegexBuilder::new(&multiline_crlf_pattern(query).to_string())
        .multi_line(true)
        .size_limit(PATTERN_SIZE_LIMIT)
        .dfa_size_limit(PATTERN_SIZE_LIMIT)
        .build()
        .map_err(|_| {
            ApiError::validation(
                "invalid_pattern",
                "pattern is invalid or exceeds the compiled-size bound",
            )
        })
}

/// Line-oriented anchor semantics (matching modules/team's matcher):
/// patterns compile multi-line, and an unescaped `$` outside a character
/// class is rewritten to `(?:\r?$)` so `$` matches at a line end in
/// CRLF streams (PTY output) as well as LF streams. Byte offsets of
/// matches in the original stream are unaffected.
fn multiline_crlf_pattern(query: &str) -> String {
    let mut out = String::with_capacity(query.len() + 8);
    let mut in_class = false;
    let mut class_first = false;
    let mut escaped = false;
    for c in query.chars() {
        if escaped {
            out.push(c);
            escaped = false;
            class_first = false;
            continue;
        }
        match c {
            '\\' => {
                out.push(c);
                escaped = true;
            }
            '[' if !in_class => {
                in_class = true;
                class_first = true;
                out.push(c);
            }
            ']' if in_class && !class_first => {
                in_class = false;
                out.push(c);
            }
            '$' if !in_class => {
                out.push_str("(?:\\r?$)");
            }
            _ => {
                out.push(c);
                class_first = false;
            }
        }
    }
    out
}

fn validate_query(query: &str) -> ApiResult<()> {
    if query.chars().count() > MAX_QUERY_CHARS
        || !query.chars().any(|c| !c.is_whitespace())
        || query.contains('\0')
    {
        return Err(ApiError::validation(
            "invalid_query",
            "query must be 1..1024 chars, non-blank, NUL-free",
        ));
    }
    Ok(())
}

fn query_matcher(
    query: &str,
    match_: &Option<String>,
) -> ApiResult<(bool, Option<regex::bytes::Regex>)> {
    validate_query(query)?;
    match match_.as_deref() {
        None | Some("literal") => Ok((false, None)),
        Some("pattern") => Ok((true, Some(compile_pattern(query)?))),
        Some(_) => Err(ApiError::validation(
            "invalid_value",
            "match must be 'literal' or 'pattern'",
        )),
    }
}

pub fn validate_watch_def(raw: &WatchDefRaw, mode: LaunchMode) -> ApiResult<NormalizedWatch> {
    let recurrence = match raw.recurrence.as_deref() {
        None | Some("once") => Recurrence::Once,
        Some("recurring") => Recurrence::Recurring,
        Some(_) => {
            return Err(ApiError::validation(
                "invalid_watch",
                "recurrence must be 'once' or 'recurring'",
            ));
        }
    };
    let condition = match &raw.condition {
        ConditionRaw::Output {
            query,
            match_,
            stream,
        } => {
            let (pattern, regex) = query_matcher(query, match_)?;
            let stream_id = match stream.as_deref() {
                None => None,
                Some(name) => Some(
                    StreamId::from_name(name)
                        .ok_or_else(|| ApiError::validation("invalid_value", "unknown stream"))?,
                ),
            };
            if let Some(s) = stream_id {
                let ok = match mode {
                    LaunchMode::Pty => s == StreamId::Merged,
                    LaunchMode::Pipe => s != StreamId::Merged || true, // merged store exists for pipes too
                };
                if !ok {
                    return Err(ApiError::validation(
                        "stream_mode_mismatch",
                        "use stdout/stderr with pipes or merged with PTY",
                    ));
                }
            }
            Condition::Output {
                query: query.clone(),
                pattern,
                regex,
                stream: stream_id,
            }
        }
        ConditionRaw::Screen { query, match_ } => {
            if mode != LaunchMode::Pty {
                return Err(ApiError::validation(
                    "unsupported_mode",
                    "screen watches require PTY mode",
                ));
            }
            let (pattern, regex) = query_matcher(query, match_)?;
            Condition::Screen {
                query: query.clone(),
                pattern,
                regex,
            }
        }
        ConditionRaw::Http { url, deadline_ms } => {
            let target = parse_http_url(url, *deadline_ms)?;
            Condition::Probe {
                kind: ProbeKind::Http { target },
            }
        }
        ConditionRaw::Tcp {
            host,
            port,
            deadline_ms,
        } => {
            let target = parse_tcp_target(host, *port, *deadline_ms)?;
            Condition::Probe {
                kind: ProbeKind::Tcp { target },
            }
        }
        ConditionRaw::File { path, change } => {
            if path.is_empty() || path.chars().count() > MAX_PATH_CHARS || path.contains('\0') {
                return Err(ApiError::validation(
                    "invalid_watch",
                    "invalid file watch path",
                ));
            }
            let change = match change.as_str() {
                "created" => FileChange::Created,
                "modified" => FileChange::Modified,
                _ => {
                    return Err(ApiError::validation(
                        "invalid_watch",
                        "change must be 'created' or 'modified'",
                    ));
                }
            };
            Condition::File {
                path: path.clone(),
                change,
            }
        }
        ConditionRaw::Elapsed { duration_ms } => {
            validate_timer(*duration_ms)?;
            Condition::Elapsed {
                duration_ms: *duration_ms,
            }
        }
        ConditionRaw::Inactivity { duration_ms } => {
            validate_timer(*duration_ms)?;
            Condition::Inactivity {
                duration_ms: *duration_ms,
            }
        }
        ConditionRaw::Terminal => Condition::Terminal,
    };
    Ok(NormalizedWatch {
        condition,
        recurrence,
    })
}

fn validate_timer(duration_ms: u64) -> ApiResult<()> {
    if !(1..=MAX_TIMER_MS).contains(&duration_ms) {
        return Err(ApiError::validation(
            "invalid_duration",
            "duration_ms out of range",
        ));
    }
    Ok(())
}

fn validate_deadline(deadline_ms: u64) -> ApiResult<()> {
    if !(1..=MAX_PROBE_DEADLINE_MS).contains(&deadline_ms) {
        return Err(ApiError::validation(
            "invalid_duration",
            "deadline_ms must be 1..120000",
        ));
    }
    Ok(())
}

/// Literal loopback check (no resolution), ported from process-probe.ts.
pub fn is_loopback_host(host: &str) -> bool {
    let unwrapped = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host);
    let lower = unwrapped.to_lowercase();
    if lower == "localhost" || lower == "::1" {
        return true;
    }
    let parts: Vec<&str> = lower.split('.').collect();
    if parts.len() != 4 || parts[0] != "127" {
        return false;
    }
    parts[1..].iter().all(|octet| {
        if octet.len() > 1 && octet.starts_with('0') {
            return false;
        }
        octet.parse::<u32>().map(|v| v <= 255).unwrap_or(false)
            && !octet.is_empty()
            && octet.chars().all(|c| c.is_ascii_digit())
    })
}

pub fn parse_http_url(url: &str, deadline_ms: u64) -> ApiResult<ProbeTarget> {
    validate_deadline(deadline_ms)?;
    if url.chars().count() > MAX_PATH_CHARS || url.contains('\0') {
        return Err(ApiError::validation("invalid_url", "invalid probe URL"));
    }
    let lower = url.to_lowercase();
    let rest = if let Some(r) = lower.strip_prefix("https://") {
        let _ = r;
        return Err(ApiError::validation(
            "unsupported_scheme",
            "https readiness probes are not supported by the sidecar; use http loopback or tcp",
        ));
    } else if let Some(r) = url.strip_prefix("http://") {
        r
    } else if lower.starts_with("http://") {
        // Case-variant scheme ("HTTP://…"): strip the canonical 7 chars.
        &url[7..]
    } else {
        return Err(ApiError::validation(
            "invalid_url",
            "probe URL must start with http://",
        ));
    };
    let (authority, path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    if authority.contains('@') {
        return Err(ApiError::validation(
            "credentials_in_url",
            "probe URLs must not carry credentials",
        ));
    }
    let (host, port) = split_host_port(authority, 80)?;
    if !is_loopback_host(&host) {
        return Err(ApiError::validation(
            "non_loopback_target",
            "probe target is not loopback",
        ));
    }
    let connect_host = pin_localhost(&host);
    Ok(ProbeTarget {
        connect_host,
        host_header: authority.to_string(),
        port,
        path: path.to_string(),
        deadline_ms,
    })
}

pub fn parse_tcp_target(host: &str, port: u16, deadline_ms: u64) -> ApiResult<ProbeTarget> {
    validate_deadline(deadline_ms)?;
    if port < 1 {
        return Err(ApiError::validation(
            "invalid_port",
            "port must be 1..65535",
        ));
    }
    if host.is_empty() || host.chars().count() > 256 || host.contains('\0') {
        return Err(ApiError::validation("invalid_value", "invalid probe host"));
    }
    if !is_loopback_host(host) {
        return Err(ApiError::validation(
            "non_loopback_target",
            "probe target is not loopback",
        ));
    }
    Ok(ProbeTarget {
        connect_host: pin_localhost(host),
        host_header: host.to_string(),
        port,
        path: String::new(),
        deadline_ms,
    })
}

fn pin_localhost(host: &str) -> String {
    let unwrapped = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host);
    if unwrapped.eq_ignore_ascii_case("localhost") {
        "127.0.0.1".to_string()
    } else {
        unwrapped.to_string()
    }
}

fn split_host_port(authority: &str, default_port: u16) -> ApiResult<(String, u16)> {
    if let Some(rest) = authority.strip_prefix('[') {
        let Some(end) = rest.find(']') else {
            return Err(ApiError::validation(
                "invalid_url",
                "invalid bracketed host",
            ));
        };
        let host = rest[..end].to_string();
        let tail = &rest[end + 1..];
        if tail.is_empty() {
            return Ok((host, default_port));
        }
        if let Some(port_str) = tail.strip_prefix(':') {
            return Ok((host, parse_port(port_str)?));
        }
        return Err(ApiError::validation("invalid_url", "invalid authority"));
    }
    match authority.rsplit_once(':') {
        Some((host, port_str))
            if !port_str.is_empty() && port_str.chars().all(|c| c.is_ascii_digit()) =>
        {
            Ok((host.to_string(), parse_port(port_str)?))
        }
        _ => Ok((authority.to_string(), default_port)),
    }
}

fn parse_port(text: &str) -> ApiResult<u16> {
    let port: u32 = text
        .parse()
        .map_err(|_| ApiError::validation("invalid_port", "invalid port"))?;
    if !(1..=65535).contains(&port) {
        return Err(ApiError::validation(
            "invalid_port",
            "port must be 1..65535",
        ));
    }
    Ok(port as u16)
}

// Streaming output matcher (chunk-spanning)

pub enum OutputMatcher {
    Literal {
        needle: Vec<u8>,
        tail: Vec<u8>,
    },
    Pattern {
        regex: regex::bytes::Regex,
        tail: Vec<u8>,
    },
}

impl OutputMatcher {
    pub fn new(pattern: bool, query: &str, regex: Option<regex::bytes::Regex>) -> Self {
        if pattern {
            match regex {
                Some(re) => Self::Pattern {
                    regex: re,
                    tail: Vec::new(),
                },
                None => Self::Literal {
                    needle: query.as_bytes().to_vec(),
                    tail: Vec::new(),
                },
            }
        } else {
            Self::Literal {
                needle: query.as_bytes().to_vec(),
                tail: Vec::new(),
            }
        }
    }

    /// Feed one chunk; returns (new match count, first match excerpt).
    pub fn feed(&mut self, bytes: &[u8]) -> (usize, Option<String>) {
        match self {
            Self::Literal { needle, tail } => {
                if needle.is_empty() {
                    // SAFETY of logic: empty needle rejected at validation; defensive.
                    return (0, None);
                }
                let mut combined = std::mem::take(tail);
                combined.extend_from_slice(bytes);
                let finder = memchr::memmem::Finder::new(needle);
                let mut count = 0usize;
                let mut first: Option<String> = None;
                for start in finder.find_iter(&combined) {
                    count += 1;
                    if first.is_none() {
                        first = Some(excerpt_of(&combined[start..start + needle.len()], 2048));
                    }
                }
                let keep = needle.len().saturating_sub(1).min(combined.len());
                *tail = combined[combined.len() - keep..].to_vec();
                (count, first)
            }
            Self::Pattern { regex, tail } => {
                let mut combined = std::mem::take(tail);
                combined.extend_from_slice(bytes);
                let mut count = 0usize;
                let mut first: Option<String> = None;
                for m in regex.find_iter(&combined) {
                    count += 1;
                    if first.is_none() {
                        first = Some(excerpt_of(m.as_bytes(), 2048));
                    }
                }
                // Retain a bounded overlap window (32 KiB) for spanning matches.
                let keep = (32 * 1024).min(combined.len());
                let tail_slice = combined[combined.len() - keep..].to_vec();
                *tail = tail_slice;
                (count, first)
            }
        }
    }

    pub fn reset(&mut self) {
        match self {
            Self::Literal { tail, .. } | Self::Pattern { tail, .. } => tail.clear(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileState {
    pub exists: bool,
    pub mtime_ms: u64,
    pub size: u64,
}

pub fn stat_file(path: &str) -> FileState {
    match std::fs::metadata(path) {
        Ok(meta) => {
            let mtime_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            FileState {
                exists: meta.is_file() || meta.is_dir(),
                mtime_ms,
                size: meta.len(),
            }
        }
        Err(_) => FileState {
            exists: false,
            mtime_ms: 0,
            size: 0,
        },
    }
}

pub struct WatchState {
    pub watch_id: String,
    pub condition: Condition,
    pub recurrence: Recurrence,
    pub created_at_ms: u64,
    pub output_matchers: HashMap<StreamId, OutputMatcher>,
    pub screen_fingerprint: Option<u64>,
    pub file_baseline: Option<FileState>,
    pub next_file_poll: Instant,
    pub elapsed_deadline: Option<Instant>,
    pub inactivity_deadline: Option<Instant>,
    pub probe_running: bool,
    pub probe_run_id: u64,
    pub probe_next_at: Instant,
    pub probe_notified_ready: bool,
    pub probe_ever_ready: bool,
}

impl WatchState {
    pub fn new(
        watch_id: String,
        normalized: NormalizedWatch,
        created_at_ms: u64,
        now: Instant,
        last_output_at: Instant,
    ) -> Self {
        let (elapsed_deadline, inactivity_deadline) = match &normalized.condition {
            Condition::Elapsed { duration_ms } => {
                (Some(now + Duration::from_millis(*duration_ms)), None)
            }
            Condition::Inactivity { duration_ms } => (
                None,
                Some(last_output_at + Duration::from_millis(*duration_ms)),
            ),
            _ => (None, None),
        };
        Self {
            watch_id,
            condition: normalized.condition,
            recurrence: normalized.recurrence,
            created_at_ms,
            output_matchers: HashMap::new(),
            screen_fingerprint: None,
            file_baseline: None,
            next_file_poll: now,
            elapsed_deadline,
            inactivity_deadline,
            probe_running: false,
            probe_run_id: 0,
            probe_next_at: now,
            probe_notified_ready: false,
            probe_ever_ready: false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_rules() {
        assert!(is_loopback_host("localhost"));
        assert!(is_loopback_host("127.0.0.1"));
        assert!(is_loopback_host("127.53.1.9"));
        assert!(is_loopback_host("::1"));
        assert!(is_loopback_host("[::1]"));
        assert!(!is_loopback_host("127.00.0.1"));
        assert!(!is_loopback_host("0.0.0.0"));
        assert!(!is_loopback_host("example.com"));
        assert!(!is_loopback_host("192.168.1.1"));
        assert!(!is_loopback_host("::"));
    }

    #[test]
    fn url_validation() {
        let t = parse_http_url("http://127.0.0.1:8080/health?x=1", 5000).expect("url");
        assert_eq!(t.port, 8080);
        assert_eq!(t.path, "/health?x=1");
        assert!(parse_http_url("https://127.0.0.1/", 1000).is_err());
        assert!(parse_http_url("http://user:pass@127.0.0.1/", 1000).is_err());
        assert!(parse_http_url("http://8.8.8.8/", 1000).is_err());
        assert!(parse_http_url("http://localhost.evil.com/", 1000).is_err());
        let t2 = parse_http_url("http://localhost/admin", 1000).expect("localhost");
        assert_eq!(t2.connect_host, "127.0.0.1");
        assert_eq!(t2.host_header, "localhost");
    }

    #[test]
    fn literal_matcher_spans_chunks() {
        let mut m = OutputMatcher::new(false, "needle", None);
        let (c1, _) = m.feed(b"some nee");
        let (c2, first) = m.feed(b"dle here needle");
        assert_eq!(c1, 0);
        assert_eq!(c2, 2);
        assert_eq!(first.as_deref(), Some("needle"));
        let (c3, _) = m.feed(b" more");
        assert_eq!(c3, 0);
    }

    #[test]
    fn pattern_matcher_spans_chunks() {
        let re = compile_pattern("err(or)?\\s+\\d{1,3}").expect("re");
        let mut m = OutputMatcher::new(true, "x", Some(re));
        let (c1, _) = m.feed(b"got err");
        let (c2, first) = m.feed(b"or 42 done");
        assert_eq!(c1, 0);
        assert_eq!(c2, 1);
        assert_eq!(first.as_deref(), Some("error 42"));
    }

    #[test]
    fn prompt_confirmation_dedup_and_rearm() {
        let mut d = PromptDetector::new();
        let hit = d.feed_screen("Overwrite file? [y/N] ");
        assert!(hit.is_some());
        assert_eq!(hit.expect("hit").kind, "confirmation");
        // Same prompt redrawn: deduped.
        assert!(d.feed_screen("Overwrite file? [y/N] ").is_none());
        // Rearm via accepted input: fires again.
        d.note_input_dispatched();
        assert!(d.feed_screen("Overwrite file? [y/N] ").is_some());
    }

    #[test]
    fn prompt_menu_and_question() {
        let mut d = PromptDetector::new();
        let hit = d.feed_screen("Choose:\n1. Apple\n2. Banana");
        let hit = hit.expect("menu hit");
        assert_eq!(hit.kind, "menu");
        let mut d2 = PromptDetector::new();
        let hit = d2.feed_screen("Enter name: ");
        assert_eq!(hit.expect("prompt hit").kind, "prompt");
    }

    #[test]
    fn prompt_requires_current_question() {
        // Historical answered prompt above completed output must not refire.
        let mut d = PromptDetector::new();
        assert!(d.feed_screen("Continue? [y/N]\nall done\n").is_none());
    }
}
