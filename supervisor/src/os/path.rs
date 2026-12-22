//! Literal executable resolution with effective-PATH semantics, ported from
//! `modules/team/src/process-executable.ts`. Pure lookup over an injected
//! stat surface so Windows semantics are testable on any host. Never a shell.

use std::collections::HashMap;
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileStat {
    pub is_file: bool,
    pub executable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Resolution {
    Resolved {
        path: String,
        interpreter_required: bool,
    },
    NotFound,
    NotExecutable {
        path: String,
    },
}

fn lookup_env<'a>(
    env: &'a HashMap<String, String>,
    key: &str,
    windows: bool,
) -> Option<&'a String> {
    if !windows {
        return env.get(key);
    }
    env.iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(key))
        .map(|(_, v)| v)
}

/// Effective env for resolution: workload env if it carries PATH, else
/// parent env merged under it (mirrors team `resolutionEnvironment`).
pub fn resolution_environment(
    effective: &HashMap<String, String>,
    parent: &HashMap<String, String>,
    windows: bool,
) -> HashMap<String, String> {
    if lookup_env(effective, "PATH", windows).is_some() {
        return effective.clone();
    }
    let mut merged = parent.clone();
    merged.extend(effective.iter().map(|(k, v)| (k.clone(), v.clone())));
    merged
}

#[cfg(unix)]
pub fn real_stat(path: &Path) -> Option<FileStat> {
    use std::os::unix::ffi::OsStrExt;
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() {
        return Some(FileStat {
            is_file: false,
            executable: false,
        });
    }
    let c_path = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    // SAFETY: c_path is a NUL-terminated CString owned by this scope.
    let executable = unsafe { libc::access(c_path.as_ptr(), libc::X_OK) } == 0;
    Some(FileStat {
        is_file: true,
        executable,
    })
}

#[cfg(windows)]
pub fn real_stat(path: &Path) -> Option<FileStat> {
    let meta = std::fs::metadata(path).ok()?;
    Some(FileStat {
        is_file: meta.is_file(),
        executable: meta.is_file(),
    })
}

#[cfg(not(any(unix, windows)))]
pub fn real_stat(path: &Path) -> Option<FileStat> {
    let meta = std::fs::metadata(path).ok()?;
    Some(FileStat {
        is_file: meta.is_file(),
        executable: meta.is_file(),
    })
}

const INTERPRETER_EXTENSIONS: [&str; 3] = [".bat", ".cmd", ".ps1"];

fn extension_of(candidate: &str) -> String {
    let base = candidate.rsplit(['/', '\\']).next().unwrap_or(candidate);
    match base.rfind('.') {
        Some(idx) if idx > 0 => base[idx..].to_lowercase(),
        _ => String::new(),
    }
}

fn join_str(dir: &str, name: &str, windows: bool) -> String {
    if dir.is_empty() {
        return name.to_string();
    }
    let sep = if windows { '\\' } else { '/' };
    if dir.ends_with(sep) || dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}{sep}{name}")
    }
}

fn is_absolute(path: &str, windows: bool) -> bool {
    if windows {
        let bytes = path.as_bytes();
        (bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/'))
            || path.starts_with("\\\\")
            || path.starts_with('\\')
    } else {
        path.starts_with('/')
    }
}

/// Resolve `command` against `cwd` (a string path; `/` or `\` separated
/// depending on `windows`) using `env` and an injected stat function that
/// receives candidate path strings.
pub fn resolve_executable(
    command: &str,
    cwd: &str,
    env: &HashMap<String, String>,
    windows: bool,
    stat: &dyn Fn(&str) -> Option<FileStat>,
) -> Resolution {
    if command.trim().is_empty() || command.contains('\0') {
        return Resolution::NotFound;
    }
    let mut first_non_executable: Option<String> = None;

    let rooted = |dir: &str| -> String {
        if is_absolute(dir, windows) {
            dir.to_string()
        } else if windows && !dir.contains('/') && !dir.contains('\\') && !dir.is_empty() {
            join_str(cwd, dir, windows)
        } else if dir.is_empty() {
            cwd.to_string()
        } else {
            // POSIX relative entries (incl. "") root at cwd; generic fallback:
            join_str(cwd, dir, windows)
        }
    };

    let probe = |candidate: &str, first_non: &mut Option<String>| -> Option<Resolution> {
        let info = stat(candidate)?;
        if info.is_file && info.executable {
            let interpreter_required =
                windows && INTERPRETER_EXTENSIONS.contains(&extension_of(candidate).as_str());
            Some(Resolution::Resolved {
                path: candidate.to_string(),
                interpreter_required,
            })
        } else {
            if first_non.is_none() {
                *first_non = Some(candidate.to_string());
            }
            None
        }
    };

    let finish = |first_non: &Option<String>| -> Resolution {
        match first_non {
            Some(path) => Resolution::NotExecutable { path: path.clone() },
            None => Resolution::NotFound,
        }
    };

    let has_separator = if windows {
        command.contains('/') || command.contains('\\')
    } else {
        command.contains('/')
    };
    if is_absolute(command, windows) || has_separator {
        let candidate = if is_absolute(command, windows) {
            command.to_string()
        } else {
            // resolve(cwd, command) — normalize away "./" segments loosely:

            join_str(cwd, command, windows)
        };
        return probe(&candidate, &mut first_non_executable)
            .unwrap_or_else(|| finish(&first_non_executable));
    }

    if windows {
        let path_value = lookup_env(env, "PATH", true).cloned().unwrap_or_default();
        let directories: Vec<&str> = if lookup_env(env, "PATH", true).is_some() {
            path_value.split(';').collect()
        } else {
            Vec::new()
        };
        let pathext_raw = lookup_env(env, "PATHEXT", true).cloned();
        let pathext: Vec<String> = pathext_raw
            .unwrap_or_else(|| ".COM;.EXE;.BAT;.CMD".to_string())
            .split(';')
            .map(|e| e.trim().to_string())
            .filter(|e| !e.is_empty())
            .collect();
        let has_extension = command
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(command)
            .contains('.');
        let mut suffixes: Vec<String> = vec![String::new()];
        if !has_extension {
            suffixes.extend(pathext);
        }
        for dir in std::iter::once(cwd.to_string()).chain(directories.iter().map(|d| rooted(d))) {
            for suffix in &suffixes {
                let candidate = join_str(&dir, &format!("{command}{suffix}"), true);
                if let Some(hit) = probe(&candidate, &mut first_non_executable) {
                    return hit;
                }
            }
        }
        return finish(&first_non_executable);
    }

    let path_value = lookup_env(env, "PATH", false).cloned();
    let directories: Vec<String> = match &path_value {
        None => vec!["/bin".to_string(), "/usr/bin".to_string()],
        Some(v) => v.split(':').map(str::to_string).collect(),
    };
    for dir in &directories {
        let candidate = join_str(&rooted(dir), command, false);
        if let Some(hit) = probe(&candidate, &mut first_non_executable) {
            return hit;
        }
    }
    finish(&first_non_executable)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn fake_stat(
        files: HashSet<&'static str>,
        execs: HashSet<&'static str>,
    ) -> impl Fn(&str) -> Option<FileStat> {
        move |candidate: &str| {
            let normalized = candidate.replace('\\', "/").to_lowercase();
            let present = files.iter().any(|f| normalized.ends_with(f));
            if !present {
                return None;
            }
            let executable = execs.iter().any(|e| normalized.ends_with(e));
            Some(FileStat {
                is_file: true,
                executable,
            })
        }
    }

    #[test]
    fn posix_path_lookup_order() {
        let env: HashMap<String, String> =
            [("PATH".to_string(), "/nonexistent:/usr/bin:/bin".to_string())]
                .into_iter()
                .collect();
        let stat = fake_stat(
            HashSet::from(["/bin/node", "/usr/bin/node"]),
            HashSet::from(["node"]),
        );
        let r = resolve_executable("node", "/", &env, false, &stat);
        assert_eq!(
            r,
            Resolution::Resolved {
                path: "/usr/bin/node".into(),
                interpreter_required: false
            }
        );
    }

    #[test]
    fn posix_literal_metacharacters_are_bare_names() {
        let env: HashMap<String, String> = [("PATH".to_string(), "/bin".to_string())]
            .into_iter()
            .collect();
        let stat = fake_stat(HashSet::from(["/bin/node"]), HashSet::from(["node"]));
        // A command containing a separator is cwd-relative only, never PATH.
        let r = resolve_executable("./node;$HOME", "/work", &env, false, &stat);
        assert_eq!(r, Resolution::NotFound);
        let r = resolve_executable("node", "/work", &env, false, &stat);
        assert!(matches!(r, Resolution::Resolved { .. }));
    }

    #[test]
    fn posix_non_executable_reports_first() {
        let env: HashMap<String, String> = [("PATH".to_string(), "/bin".to_string())]
            .into_iter()
            .collect();
        let stat = fake_stat(HashSet::from(["/bin/node"]), HashSet::new());
        let r = resolve_executable("node", "/", &env, false, &stat);
        assert_eq!(
            r,
            Resolution::NotExecutable {
                path: "/bin/node".into()
            }
        );
    }

    #[test]
    fn windows_pathext_and_cwd_first() {
        let env: HashMap<String, String> = [
            ("PATH".to_string(), "C:\\tools".to_string()),
            ("PATHEXT".to_string(), ".EXE;.BAT".to_string()),
        ]
        .into_iter()
        .collect();
        let stat = fake_stat(HashSet::from(["tool.exe"]), HashSet::from(["tool.exe"]));
        let r = resolve_executable("tool", "C:\\work", &env, true, &stat);
        assert!(matches!(r, Resolution::Resolved { .. }), "{r:?}");
        let stat2 = fake_stat(HashSet::from(["run.bat"]), HashSet::from(["run.bat"]));
        let r = resolve_executable("run", "C:\\work", &env, true, &stat2);
        assert_eq!(
            r,
            Resolution::Resolved {
                path: "C:\\work\\run.BAT".into(),
                interpreter_required: true
            }
        );
    }

    #[test]
    fn windows_case_insensitive_path_key() {
        let env: HashMap<String, String> = [("path".to_string(), "C:\\tools".to_string())]
            .into_iter()
            .collect();
        let stat = fake_stat(HashSet::from(["x.exe"]), HashSet::from(["x.exe"]));
        let r = resolve_executable("x.exe", "C:\\work", &env, true, &stat);
        assert!(matches!(r, Resolution::Resolved { .. }), "{r:?}");
    }

    #[test]
    fn resolution_environment_falls_back_to_parent_path() {
        let effective: HashMap<String, String> =
            [("FOO".to_string(), "1".to_string())].into_iter().collect();
        let parent: HashMap<String, String> = [("PATH".to_string(), "/bin".to_string())]
            .into_iter()
            .collect();
        let merged = resolution_environment(&effective, &parent, false);
        assert_eq!(merged.get("PATH").map(String::as_str), Some("/bin"));
        assert_eq!(merged.get("FOO").map(String::as_str), Some("1"));
    }
}
