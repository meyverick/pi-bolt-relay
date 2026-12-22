//! Bounded per-job output storage: memory ring (hot) segments spilling to
//! private per-job temp segment files, with per-job/per-session quotas and
//! explicit eviction gap reporting. Offsets are absolute per-stream byte
//! offsets; retained window is `[retained_from, written)`.

use std::collections::VecDeque;
use std::fs;
use std::io::Write as _;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

/// Spill segment files are coalesced: many small output chunks append into
/// one bounded file instead of one file per chunk.
const SPILL_FILE_MAX: u64 = 64 * 1024;
/// In-memory segments are capped so a single flush appends at most this
/// many bytes to a spill file.
const APPEND_CHUNK_MAX: usize = 32 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum StreamId {
    Stdout,
    Stderr,
    Merged,
}

impl StreamId {
    pub fn name(self) -> &'static str {
        match self {
            Self::Stdout => "stdout",
            Self::Stderr => "stderr",
            Self::Merged => "merged",
        }
    }
    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "stdout" => Some(Self::Stdout),
            "stderr" => Some(Self::Stderr),
            "merged" => Some(Self::Merged),
            _ => None,
        }
    }
}

enum SegLoc {
    Mem(Vec<u8>),
    /// Byte range `[offset, offset + segment_len)` inside a shared,
    /// bounded spill segment file.
    File {
        path: PathBuf,
        offset: u64,
    },
}

struct Segment {
    start: u64,
    len: u64,
    loc: SegLoc,
}

impl Segment {
    fn bytes(&self) -> Vec<u8> {
        match &self.loc {
            SegLoc::Mem(data) => data.clone(),
            SegLoc::File { path, offset } => {
                let all = fs::read(path).unwrap_or_default();
                let lo = (*offset as usize).min(all.len());
                let hi = (lo + self.len as usize).min(all.len());
                all[lo..hi].to_vec()
            }
        }
    }
    fn file_path(&self) -> Option<&PathBuf> {
        match &self.loc {
            SegLoc::File { path, .. } => Some(path),
            SegLoc::Mem(_) => None,
        }
    }
}

pub struct StreamStore {
    pub written: u64,
    pub retained_from: u64,
    segments: VecDeque<Segment>,
    mem_bytes: usize,
    gaps: Vec<(u64, u64)>,
    /// Current coalescing spill file receiving flushes (bounded size).
    spill_file: Option<PathBuf>,
    spill_file_len: u64,
    spill_seq: u64,
}

impl StreamStore {
    fn new(_id: StreamId) -> Self {
        Self {
            written: 0,
            retained_from: 0,
            segments: VecDeque::new(),
            mem_bytes: 0,
            gaps: Vec::new(),
            spill_file: None,
            spill_file_len: 0,
            spill_seq: 0,
        }
    }

    pub fn retained(&self) -> u64 {
        self.written - self.retained_from
    }

    fn record_gap(&mut self, start: u64, end: u64) {
        if start >= end {
            return;
        }
        if let Some(last) = self.gaps.last_mut()
            && last.1 == start
        {
            last.1 = end;
            return;
        }
        self.gaps.push((start, end));
    }

    /// Drop the oldest `count` retained bytes (recording the gap).
    pub fn drop_front(&mut self, count: u64) {
        let gap_start = self.retained_from;
        let mut remaining = count.min(self.retained());
        while remaining > 0 {
            let Some(front) = self.segments.front_mut() else {
                break;
            };
            if front.len > remaining {
                // Partial: shrink the front segment in place.
                match &mut front.loc {
                    SegLoc::Mem(data) => {
                        data.drain(..remaining as usize);
                        self.mem_bytes -= remaining as usize;
                    }
                    SegLoc::File { offset, .. } => {
                        *offset += remaining;
                    }
                }
                front.start += remaining;
                front.len -= remaining;
                self.retained_from += remaining;
                remaining = 0;
            } else {
                let seg = self.segments.pop_front().expect("front checked");
                let seg_len = seg.len;
                if matches!(seg.loc, SegLoc::Mem(_)) {
                    self.mem_bytes -= seg_len as usize;
                }
                self.retained_from += seg_len;
                remaining -= seg_len;
                if let Some(path) = seg.file_path().cloned() {
                    self.maybe_unlink(&path);
                }
            }
        }
        self.record_gap(gap_start, self.retained_from);
    }

    /// Remove a spill file once no segment references it and it is no
    /// longer the active coalescing target.
    fn maybe_unlink(&self, path: &PathBuf) {
        if self.spill_file.as_ref() == Some(path) {
            return;
        }
        if self.segments.iter().any(|s| s.file_path() == Some(path)) {
            return;
        }
        let _ = fs::remove_file(path);
    }

    pub fn gaps_in(&self, from: u64, to: u64) -> Vec<(u64, u64)> {
        self.gaps
            .iter()
            .filter_map(|&(s, e)| {
                let start = s.max(from);
                let end = e.min(to);
                (start < end).then_some((start, end))
            })
            .collect()
    }

    fn read_range(&self, from: u64, to: u64) -> Vec<u8> {
        let mut out = Vec::with_capacity((to - from) as usize);
        for seg in &self.segments {
            let seg_end = seg.start + seg.len;
            if seg_end <= from || seg.start >= to {
                continue;
            }
            let lo = from.max(seg.start) - seg.start;
            let hi = to.min(seg_end) - seg.start;
            let bytes = seg.bytes();
            let hi = (hi as usize).min(bytes.len());
            let lo = (lo as usize).min(hi);
            out.extend_from_slice(&bytes[lo..hi]);
        }
        out
    }
}

pub struct ReadOut {
    pub bytes: Vec<u8>,
    pub start: u64,
    pub end: u64,
    pub written: u64,
    pub retained_from: u64,
    pub gaps: Vec<(u64, u64)>,
    pub truncated: bool,
}

/// All stream stores of one job plus its spill directory.
pub struct JobStorage {
    /// `None` = no-spill mode (private dir unavailable): storage stays
    /// bounded in RAM and reports evictions as gaps.
    pub spill_dir: Option<PathBuf>,
    stdout: Option<StreamStore>,
    stderr: Option<StreamStore>,
    merged: Option<StreamStore>,
    hot_cap: u64,
    job_quota: u64,
}

impl JobStorage {
    /// `pty` jobs keep only the merged store; pipe jobs keep stdout, stderr
    /// and a merged arrival-order copy (all three count toward the quota).
    pub fn new(
        _job_id: &str,
        pty: bool,
        spill_dir: Option<PathBuf>,
        job_quota: u64,
        hot_cap: u64,
    ) -> Self {
        // Create the per-job dir exclusively (it must not already exist);
        // any failure degrades this job to bounded-RAM no-spill mode.
        let spill_dir = spill_dir.filter(|dir| make_private_dir(dir).is_ok());
        Self {
            spill_dir,
            stdout: if pty {
                None
            } else {
                Some(StreamStore::new(StreamId::Stdout))
            },
            stderr: if pty {
                None
            } else {
                Some(StreamStore::new(StreamId::Stderr))
            },
            merged: Some(StreamStore::new(StreamId::Merged)),
            hot_cap,
            job_quota,
        }
    }

    pub fn store(&self, id: StreamId) -> Option<&StreamStore> {
        match id {
            StreamId::Stdout => self.stdout.as_ref(),
            StreamId::Stderr => self.stderr.as_ref(),
            StreamId::Merged => self.merged.as_ref(),
        }
    }

    fn store_mut(&mut self, id: StreamId) -> Option<&mut StreamStore> {
        match id {
            StreamId::Stdout => self.stdout.as_mut(),
            StreamId::Stderr => self.stderr.as_mut(),
            StreamId::Merged => self.merged.as_mut(),
        }
    }

    pub fn streams(&self) -> Vec<StreamId> {
        let mut out = Vec::new();
        if self.stdout.is_some() {
            out.push(StreamId::Stdout);
        }
        if self.stderr.is_some() {
            out.push(StreamId::Stderr);
        }
        if self.merged.is_some() {
            out.push(StreamId::Merged);
        }
        out
    }

    pub fn retained_total(&self) -> u64 {
        self.streams()
            .iter()
            .filter_map(|id| self.store(*id))
            .map(StreamStore::retained)
            .sum()
    }

    fn mem_total(&self) -> usize {
        self.streams()
            .iter()
            .filter_map(|id| self.store(*id))
            .map(|s| s.mem_bytes)
            .sum()
    }

    /// Append bytes to one store. Pipe jobs must call this for the specific
    /// stream and additionally for `Merged` (arrival order). Returns the
    /// absolute start offset of the appended range.
    pub fn append(&mut self, id: StreamId, bytes: &[u8]) -> u64 {
        let Some(store) = self.store_mut(id) else {
            return 0;
        };
        let start = store.written;
        if bytes.is_empty() {
            return start;
        }
        for (i, chunk) in bytes.chunks(APPEND_CHUNK_MAX).enumerate() {
            store.segments.push_back(Segment {
                start: start + (i * APPEND_CHUNK_MAX) as u64,
                len: chunk.len() as u64,
                loc: SegLoc::Mem(chunk.to_vec()),
            });
        }
        store.mem_bytes += bytes.len();
        store.written += bytes.len() as u64;
        self.flush_excess_to_spill();
        self.enforce_job_quota();
        start
    }

    fn flush_excess_to_spill(&mut self) {
        let spill_dir = self.spill_dir.clone();
        if spill_dir.is_none() {
            // No-spill mode: bound RAM by evicting the oldest retained
            // bytes (all segments are in memory here), reported as gaps.
            while (self.mem_total() as u64) > self.hot_cap {
                let excess = (self.mem_total() as u64) - self.hot_cap;
                let mut progressed = false;
                for id in self.streams() {
                    if (self.mem_total() as u64) <= self.hot_cap {
                        break;
                    }
                    if let Some(store) = self.store_mut(id) {
                        let drop_n = excess.min(store.mem_bytes as u64);
                        if drop_n > 0 {
                            store.drop_front(drop_n);
                            progressed = true;
                        }
                    }
                }
                if !progressed {
                    break;
                }
            }
            return;
        }
        let spill_dir = spill_dir.expect("checked above");
        // Flush oldest in-memory segments (across stores, they are suffixes)
        // into bounded coalescing spill files until the hot total fits.
        while (self.mem_total() as u64) > self.hot_cap {
            let mut flushed_any = false;
            for id in self.streams() {
                if (self.mem_total() as u64) <= self.hot_cap {
                    break;
                }
                let Some(store) = self.store_mut(id) else {
                    continue;
                };
                let Some(pos) = store
                    .segments
                    .iter()
                    .position(|s| matches!(s.loc, SegLoc::Mem(_)))
                else {
                    continue;
                };
                let data = match &store.segments[pos].loc {
                    SegLoc::Mem(d) => d.clone(),
                    SegLoc::File { .. } => Vec::new(),
                };
                // Pick (or roll over) the coalescing file for this stream.
                let needs_new = match &store.spill_file {
                    None => true,
                    Some(_) => store.spill_file_len + data.len() as u64 > SPILL_FILE_MAX,
                };
                if needs_new {
                    let path = spill_dir.join(format!("{}-seg{}.bin", id.name(), store.spill_seq));
                    store.spill_seq += 1;
                    if fs::write(&path, b"").is_err() {
                        continue;
                    }
                    store.spill_file = Some(path);
                    store.spill_file_len = 0;
                }
                let path = store.spill_file.clone().expect("set above");
                let offset = store.spill_file_len;
                let appended = fs::OpenOptions::new()
                    .append(true)
                    .open(&path)
                    .and_then(|mut f| f.write_all(&data));
                if appended.is_err() {
                    continue;
                }
                store.spill_file_len += data.len() as u64;
                let len = store.segments[pos].len as usize;
                store.segments[pos].loc = SegLoc::File { path, offset };
                store.mem_bytes -= len;
                flushed_any = true;
            }
            if !flushed_any {
                break;
            }
        }
    }

    fn enforce_job_quota(&mut self) {
        // Evict oldest bytes first: the store with the smallest retained_from.
        loop {
            let total = self.retained_total();
            if total <= self.job_quota {
                return;
            }
            let excess = total - self.job_quota;
            let mut victim: Option<StreamId> = None;
            let mut victim_from = u64::MAX;
            for id in self.streams() {
                if let Some(store) = self.store(id)
                    && store.retained() > 0
                    && store.retained_from < victim_from
                {
                    victim_from = store.retained_from;
                    victim = Some(id);
                }
            }
            let Some(victim) = victim else { return };
            let drop_n = excess.min(self.store(victim).map_or(0, StreamStore::retained));
            if drop_n == 0 {
                return;
            }
            if let Some(store) = self.store_mut(victim) {
                store.drop_front(drop_n);
            }
        }
    }

    /// Evict `count` oldest bytes job-wide (session-quota enforcement).
    pub fn evict_oldest(&mut self, count: u64) {
        let mut remaining = count;
        while remaining > 0 {
            let mut victim: Option<StreamId> = None;
            let mut victim_from = u64::MAX;
            for id in self.streams() {
                if let Some(store) = self.store(id)
                    && store.retained() > 0
                    && store.retained_from < victim_from
                {
                    victim_from = store.retained_from;
                    victim = Some(id);
                }
            }
            let Some(victim) = victim else { return };
            let n = remaining.min(self.store(victim).map_or(0, StreamStore::retained));
            if n == 0 {
                return;
            }
            if let Some(store) = self.store_mut(victim) {
                store.drop_front(n);
            }
            remaining -= n;
        }
        self.enforce_job_quota();
    }

    pub fn read(&self, id: StreamId, offset: u64, max_bytes: u64) -> Option<ReadOut> {
        let store = self.store(id)?;
        let start = offset.max(store.retained_from).min(store.written);
        let end = (start + max_bytes).min(store.written);
        let bytes = store.read_range(start, end);
        let end = start + bytes.len() as u64;
        let gaps = store.gaps_in(offset.min(store.written), store.written);
        // Truncated whenever eviction cut the requested window OR the
        // max_bytes cap cut the result short of the stream end.
        let truncated = start > offset || end < store.written;
        Some(ReadOut {
            bytes,
            start,
            end,
            written: store.written,
            retained_from: store.retained_from,
            gaps,
            truncated,
        })
    }

    /// Retained bytes in `[from, to)` for search/watch initial scans.
    pub fn window(&self, id: StreamId, from: u64, to: u64) -> Option<Vec<u8>> {
        let store = self.store(id)?;
        let from = from.max(store.retained_from).min(store.written);
        let to = to.min(store.written).max(from);
        Some(store.read_range(from, to))
    }

    pub fn cleanup(&mut self) {
        for id in self.streams() {
            if let Some(store) = self.store_mut(id) {
                store.segments.clear();
                store.mem_bytes = 0;
                store.spill_file = None;
                store.spill_file_len = 0;
            }
        }
        if let Some(dir) = &self.spill_dir {
            let _ = fs::remove_dir_all(dir);
        }
    }
}

impl Drop for JobStorage {
    fn drop(&mut self) {
        self.cleanup();
    }
}

/// Create the private session spill root EXCLUSIVELY (0700, unpredictable
/// name; fails if a candidate already exists and retries with a new name).
/// Returns `None` when no private directory can be created — callers then
/// run in no-spill mode (bounded RAM with reported eviction gaps) rather
/// than ever writing process output into a predictable/shared path.
pub fn spill_root() -> Option<PathBuf> {
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    for _ in 0..16 {
        let candidate = std::env::temp_dir().join(format!(
            "pi-bolt-relay-supervisor-{}-{:x}",
            std::process::id(),
            spill_random_u64()
                ^ COUNTER
                    .fetch_add(1, Ordering::SeqCst)
                    .wrapping_mul(0x9e37_79b9_7f4a_7c15)
        ));
        match make_private_dir(&candidate) {
            Ok(()) => return Some(candidate),
            Err(_) => continue,
        }
    }
    None
}

fn spill_random_u64() -> u64 {
    #[cfg(unix)]
    {
        let mut buf = [0u8; 8];
        if let Ok(mut f) = fs::File::open("/dev/urandom")
            && std::io::Read::read_exact(&mut f, &mut buf).is_ok()
        {
            return u64::from_ne_bytes(buf);
        }
    }
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    nanos ^ ((std::process::id() as u64) << 32) ^ 0xa5a5_5a5a_1234_5678
}

/// Create `dir` exclusively with mode 0700 on POSIX (the directory is
/// created with its final permissions, no chmod-after-create window).
/// Fails if the path already exists (including as a symlink).
fn make_private_dir(dir: &PathBuf) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        let mut builder = fs::DirBuilder::new();
        builder.mode(0o700);
        builder.create(dir)
    }
    #[cfg(not(unix))]
    {
        fs::create_dir(dir)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_job(tag: &str) -> JobStorage {
        let dir =
            std::env::temp_dir().join(format!("pbr-storage-test-{}-{}", std::process::id(), tag));
        let _ = fs::remove_dir_all(&dir);
        JobStorage::new(
            tag,
            false,
            Some(dir),
            1024,
            crate::protocol::HOT_BYTES_PER_JOB,
        )
    }

    #[test]
    fn append_read_offsets_and_gaps() {
        let mut st = temp_job("basic");
        st.append(StreamId::Stdout, b"hello ");
        st.append(StreamId::Merged, b"hello ");
        st.hot_cap = 4; // force spill quickly
        st.append(StreamId::Stdout, b"world");
        let out = st.read(StreamId::Stdout, 0, 100).expect("read");
        assert_eq!(out.bytes, b"hello world");
        assert_eq!(out.start, 0);
        assert_eq!(out.end, 11);
        assert_eq!(out.written, 11);
        st.append(StreamId::Stdout, &vec![b'x'; 2000]);
        let out = st.read(StreamId::Stdout, 0, 10).expect("read");
        assert!(out.truncated);
        assert!(out.start > 0);
        assert_eq!(out.gaps.first().map(|g| g.0), Some(0));
        assert!(st.spill_dir.as_ref().expect("spill dir").exists());
        st.cleanup();
        assert!(!st.spill_dir.as_ref().expect("spill dir").exists());
    }

    #[test]
    fn quota_evicts_oldest_across_streams() {
        let mut st = temp_job("quota");
        st.append(StreamId::Stdout, &vec![b'a'; 600]);
        st.append(StreamId::Merged, &vec![b'a'; 600]);
        // Job quota 1024 total: oldest store (stdout, from 0) loses bytes.
        assert!(st.retained_total() <= 1024);
        assert!(st.store(StreamId::Stdout).expect("store").retained_from > 0);
    }

    #[test]
    fn spill_files_are_coalesced_and_bounded() {
        let dir =
            std::env::temp_dir().join(format!("pbr-storage-test-{}-coalesce", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let mut st = JobStorage::new(
            "coalesce",
            false,
            Some(dir.clone()),
            8 * 1024 * 1024,
            crate::protocol::HOT_BYTES_PER_JOB,
        );
        st.hot_cap = 1024; // force spill almost immediately
        let line = b"line-0123456789\n";
        let mut total = 0usize;
        for _ in 0..1800 {
            st.append(StreamId::Stdout, line);
            st.append(StreamId::Merged, line);
            total += line.len();
        }
        // ~28 KiB per stream: old one-file-per-chunk design would leave
        // thousands of files; coalescing bounds files by 64 KiB segments.
        let count = |d: &PathBuf| -> usize { fs::read_dir(d).map(|rd| rd.count()).unwrap_or(0) };
        let files = count(&dir);
        assert!(
            files <= 8,
            "spill file count must be coalesced/bounded, got {files} for {total} bytes/stream"
        );
        // Data still reads back correctly across segment files.
        let out = st.read(StreamId::Stdout, 0, 64).expect("read");
        assert_eq!(&out.bytes[..16], b"line-0123456789\n".as_slice());
        st.cleanup();
        assert!(!dir.exists());
    }

    #[test]
    fn spill_root_is_exclusive_and_unpredictable() {
        let a = spill_root().expect("root a");
        let b = spill_root().expect("root b");
        assert_ne!(a, b, "roots must be unpredictable/distinct");
        assert!(a.exists() && b.exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for root in [&a, &b] {
                let mode = fs::metadata(root).expect("meta").permissions().mode();
                assert_eq!(mode & 0o777, 0o700, "spill root must be 0700: {root:?}");
            }
        }
        let _ = fs::remove_dir_all(&a);
        let _ = fs::remove_dir_all(&b);
    }

    #[test]
    fn no_spill_mode_bounds_ram_and_reports_gaps() {
        let mut st = JobStorage::new(
            "nospill",
            false,
            None,
            64 * 1024,
            crate::protocol::HOT_BYTES_PER_JOB,
        );
        st.hot_cap = 8 * 1024;
        st.append(StreamId::Stdout, &vec![b'y'; 200 * 1024]);
        assert!(
            st.retained_total() <= 64 * 1024,
            "retained bounded: {}",
            st.retained_total()
        );
        let out = st.read(StreamId::Stdout, 0, 16).expect("read");
        assert!(out.truncated, "evictions must be reported in no-spill mode");
        assert!(!out.gaps.is_empty());
        st.cleanup();
    }

    #[test]
    fn window_matches_read() {
        let mut st = temp_job("window");
        st.append(StreamId::Stderr, b"0123456789");
        assert_eq!(st.window(StreamId::Stderr, 3, 7).expect("w"), b"3456");
        assert!(st.store(StreamId::Stdout).is_some());
    }
}
