//! Wire types, limits, validation helpers, and error vocabulary for the
//! `v: 1` NDJSON control protocol. See PROTOCOL.md (same directory) — this
//! module is the executable half of that contract.

use std::collections::HashMap;

pub const PROTOCOL_VERSION: u64 = 1;
pub const MAX_LINE_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_READ_BYTES: u64 = 1024 * 1024;
pub const DEFAULT_READ_BYTES: u64 = 32 * 1024;
pub const EVENT_EXCERPT_BYTES: usize = 2 * 1024;
pub const MAX_TIMER_MS: u64 = 2_147_483_647;
pub const MAX_PROBE_DEADLINE_MS: u64 = 120_000;
pub const MAX_QUERY_CHARS: usize = 1024;
pub const MAX_COMMAND_CHARS: usize = 4096;
pub const MAX_ARGUMENT_CHARS: usize = 8192;
pub const MAX_ARGUMENTS: usize = 128;
pub const MAX_PATH_CHARS: usize = 4096;
pub const MAX_LABEL_CHARS: usize = 256;
pub const MAX_INPUT_CHARS: usize = 8192;
pub const MAX_KEYS: usize = 64;
pub const MAX_OUTPUT_LINES: u64 = 1000;
pub const MAX_SEARCH_LIMIT: u64 = 1000;
pub const MAX_CONTEXT_LINES: u32 = 20;
pub const MAX_GAPS_REPORTED: usize = 100;
pub const HOT_BYTES_PER_JOB: u64 = 256 * 1024;

/// Environment variable names for quota overrides (read once at sidecar
/// startup by the coordinator; see PROTOCOL.md "Configurable quotas").
pub const ENV_HOT_BYTES_PER_JOB: &str = "PI_RELAY_SUPERVISOR_HOT_BYTES_PER_JOB";
pub const ENV_JOB_BYTES: &str = "PI_RELAY_SUPERVISOR_JOB_BYTES";
pub const ENV_SESSION_BYTES: &str = "PI_RELAY_SUPERVISOR_SESSION_BYTES";

const HOT_MIN: u64 = 4 * 1024;
const HOT_MAX: u64 = 256 * 1024 * 1024;
const JOB_MIN: u64 = 64 * 1024;
const JOB_MAX: u64 = 1024 * 1024 * 1024;
const SESSION_MIN: u64 = 64 * 1024;
const SESSION_MAX: u64 = 8 * 1024 * 1024 * 1024;

/// Effective storage quotas. Parsed from the sidecar's own process
/// environment; invalid or out-of-bounds values fall back to the
/// compile-time defaults. Cross-quota consistency is then enforced by
/// clamping: hot <= job, and session >= job.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QuotaConfig {
    pub hot_bytes_per_job: u64,
    pub job_bytes: u64,
    pub session_bytes: u64,
}

impl QuotaConfig {
    pub fn defaults() -> Self {
        Self {
            hot_bytes_per_job: HOT_BYTES_PER_JOB,
            job_bytes: JOB_BYTES_QUOTA,
            session_bytes: SESSION_BYTES_QUOTA,
        }
    }

    pub fn from_env() -> Self {
        let env: std::collections::HashMap<String, String> = std::env::vars().collect();
        Self::from_env_map(&env)
    }

    pub fn from_env_map(env: &std::collections::HashMap<String, String>) -> Self {
        let defaults = Self::defaults();
        let parse = |name: &str, min: u64, max: u64, fallback: u64| -> u64 {
            match env.get(name) {
                None => fallback,
                Some(raw) => match raw.trim().parse::<u64>() {
                    Ok(v) if (min..=max).contains(&v) => v,
                    _ => fallback,
                },
            }
        };
        let mut config = Self {
            hot_bytes_per_job: parse(
                ENV_HOT_BYTES_PER_JOB,
                HOT_MIN,
                HOT_MAX,
                defaults.hot_bytes_per_job,
            ),
            job_bytes: parse(ENV_JOB_BYTES, JOB_MIN, JOB_MAX, defaults.job_bytes),
            session_bytes: parse(
                ENV_SESSION_BYTES,
                SESSION_MIN,
                SESSION_MAX,
                defaults.session_bytes,
            ),
        };
        if config.hot_bytes_per_job > config.job_bytes {
            config.hot_bytes_per_job = config.job_bytes;
        }
        if config.session_bytes < config.job_bytes {
            config.session_bytes = config.job_bytes;
        }
        config
    }
}
pub const JOB_BYTES_QUOTA: u64 = 8 * 1024 * 1024;
pub const SESSION_BYTES_QUOTA: u64 = 64 * 1024 * 1024;
pub const ACTIVE_JOBS_PER_SESSION: usize = 16;
pub const RETAINED_JOBS_PER_SESSION: usize = 128;
pub const WATCHES_PER_JOB: usize = 32;
pub const WATCHES_PER_SESSION: usize = 256;
pub const INPUT_QUEUE_PER_JOB: usize = 32;
pub const DEFAULT_STOP_GRACE_MS: u64 = 2000;
pub const SCREEN_MAX_ROWS: u16 = 100;
pub const SCREEN_MAX_COLS: u16 = 240;
pub const PROBE_POLL_MS: u64 = 100;
pub const FILE_POLL_MS: u64 = 250;
pub const PATTERN_SIZE_LIMIT: usize = 1024 * 1024;

#[derive(Debug, Clone)]
pub struct ApiError {
    pub stage: &'static str,
    pub code: &'static str,
    pub message: String,
}

impl ApiError {
    pub fn new(stage: &'static str, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            stage,
            code,
            message: message.into(),
        }
    }
    pub fn validation(code: &'static str, message: impl Into<String>) -> Self {
        Self::new("validation", code, message)
    }
    pub fn spawn(code: &'static str, message: impl Into<String>) -> Self {
        Self::new("spawn", code, message)
    }
    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "stage": self.stage,
            "code": self.code,
            "message": truncate_bytes(&self.message, 512),
        })
    }
}

pub type ApiResult<T> = Result<T, ApiError>;

pub fn truncate_bytes(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_string();
    }
    let mut end = max;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_string()
}

/// Lossy excerpt bounded by bytes (event excerpts, final excerpt).
pub fn excerpt_of(bytes: &[u8], max: usize) -> String {
    let slice = if bytes.len() > max {
        &bytes[bytes.len() - max..]
    } else {
        bytes
    };
    truncate_bytes(&String::from_utf8_lossy(slice), max)
}

pub fn check_no_nul(value: &str) -> bool {
    !value.contains('\0')
}

/// Shared string field rule: non-blank, length-capped, NUL-free.
pub fn check_text(value: &str, max_chars: usize) -> bool {
    value.chars().count() <= max_chars
        && value.chars().any(|c| !c.is_whitespace())
        && check_no_nul(value)
}

pub fn sanitize_environment(source: &HashMap<String, String>) -> HashMap<String, String> {
    const EXCLUDED: [&str; 8] = [
        "PI_TEAM_HUB_URL",
        "PI_TEAM_TOKEN",
        "PI_TEAM_AGENT",
        "PI_TEAM_SESSION_ID",
        "PI_RELAY_HUB_URL",
        "PI_RELAY_TOKEN",
        "PI_RELAY_AGENT",
        "PI_RELAY_SESSION_ID",
    ];
    source
        .iter()
        .filter(|(key, _)| !EXCLUDED.iter().any(|x| x.eq_ignore_ascii_case(key)))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}

pub fn validate_env(env: &HashMap<String, String>) -> ApiResult<()> {
    for (key, value) in env {
        if key.is_empty() || key.contains('=') || key.contains('\0') || value.contains('\0') {
            return Err(ApiError::validation(
                "env_invalid",
                "Environment entries must be KEY=VALUE with a non-empty key and no NUL bytes",
            ));
        }
    }
    Ok(())
}

/// Base64 (standard alphabet, padded) — small local encoder, no dependency.
pub fn base64_encode(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(ALPHABET[(n >> 18) as usize & 63] as char);
        out.push(ALPHABET[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            ALPHABET[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            ALPHABET[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foob"), "Zm9vYg==");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn sanitize_is_case_insensitive() {
        let mut env = HashMap::new();
        env.insert("PI_TEAM_TOKEN".to_string(), "secret".to_string());
        env.insert("pi_relay_hub_url".to_string(), "x".to_string());
        env.insert("PATH".to_string(), "/bin".to_string());
        let clean = sanitize_environment(&env);
        assert_eq!(clean.len(), 1);
        assert!(clean.contains_key("PATH"));
    }

    #[test]
    fn truncate_respects_char_boundaries() {
        let text = "aébc";
        let cut = truncate_bytes(text, 2);
        assert_eq!(cut, "a");
    }
    #[test]
    fn quota_config_defaults_and_fallback() {
        let empty = std::collections::HashMap::new();
        assert_eq!(QuotaConfig::from_env_map(&empty), QuotaConfig::defaults());
        let mut env = std::collections::HashMap::new();
        env.insert(ENV_JOB_BYTES.to_string(), "not-a-number".to_string());
        env.insert(ENV_HOT_BYTES_PER_JOB.to_string(), "-5".to_string());
        env.insert(ENV_SESSION_BYTES.to_string(), "10".to_string());
        // invalid / out-of-bounds / below-minimum all fall back
        assert_eq!(QuotaConfig::from_env_map(&env), QuotaConfig::defaults());
        env.insert(
            ENV_JOB_BYTES.to_string(),
            "99999999999999999999999999".to_string(),
        );
        assert_eq!(QuotaConfig::from_env_map(&env).job_bytes, JOB_BYTES_QUOTA);
    }

    #[test]
    fn quota_config_honors_valid_and_clamps() {
        let mut env = std::collections::HashMap::new();
        env.insert(ENV_HOT_BYTES_PER_JOB.to_string(), "16777216".to_string());
        env.insert(ENV_JOB_BYTES.to_string(), "1048576".to_string());
        env.insert(ENV_SESSION_BYTES.to_string(), "131072".to_string());
        let cfg = QuotaConfig::from_env_map(&env);
        assert_eq!(cfg.job_bytes, 1048576);
        assert_eq!(cfg.hot_bytes_per_job, 1048576, "hot clamped to job quota");
        assert_eq!(
            cfg.session_bytes, 1048576,
            "session clamped up to job quota"
        );
    }
}
