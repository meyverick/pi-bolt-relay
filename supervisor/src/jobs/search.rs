//! Search operator (separate file: it is the largest single op).

use serde::Deserialize;

use std::collections::HashMap;

use super::*;

#[derive(Deserialize)]
struct SearchParams {
    job_id: String,
    query: String,
    #[serde(rename = "match", default)]
    match_: Option<String>,
    #[serde(default)]
    stream: Option<String>,
    #[serde(default)]
    offset: Option<u64>,
    #[serde(default)]
    limit: Option<u64>,
    #[serde(default)]
    max_bytes: Option<u64>,
    #[serde(default)]
    context_lines: Option<u32>,
}

impl Coordinator {
    pub(super) fn op_search(&mut self, value: &serde_json::Value) -> ApiResult<serde_json::Value> {
        let params: SearchParams = parse_params(value)?;
        if !check_text(&params.query, MAX_QUERY_CHARS) || !check_no_nul(&params.query) {
            return Err(ApiError::validation(
                "invalid_query",
                "invalid search query",
            ));
        }
        let limit = params.limit.unwrap_or(100);
        if limit == 0 || limit > MAX_SEARCH_LIMIT {
            return Err(ApiError::validation(
                "invalid_value",
                "limit must be 1..1000",
            ));
        }
        let max_bytes = params.max_bytes.unwrap_or(DEFAULT_READ_BYTES);
        if max_bytes == 0 || max_bytes > MAX_READ_BYTES {
            return Err(ApiError::validation(
                "invalid_value",
                "max_bytes must be 1..1048576",
            ));
        }
        let context_lines = params.context_lines.unwrap_or(0);
        if context_lines > MAX_CONTEXT_LINES {
            return Err(ApiError::validation(
                "invalid_value",
                "context_lines must be 0..20",
            ));
        }
        let pattern = match params.match_.as_deref() {
            None | Some("literal") => false,
            Some("pattern") => true,
            Some(_) => {
                return Err(ApiError::validation(
                    "invalid_value",
                    "match must be literal|pattern",
                ));
            }
        };
        let regex = if pattern {
            Some(compile_pattern(&params.query)?)
        } else {
            None
        };

        let job = self
            .jobs
            .get(&params.job_id)
            .ok_or_else(|| ApiError::new("unknown_job", "unknown_job", "unknown job_id"))?;
        let streams: Vec<StreamId> = match &params.stream {
            Some(name) => vec![self.resolve_stream(job, &Some(name.clone()))?],
            None => {
                if job.mode == LaunchMode::Pty {
                    vec![StreamId::Merged]
                } else {
                    vec![StreamId::Stdout, StreamId::Stderr]
                }
            }
        };
        let offset = params.offset.unwrap_or(0);

        #[derive(Clone)]
        struct Candidate {
            stream: StreamId,
            start: u64,
            end: u64,
        }
        let mut candidates: Vec<Candidate> = Vec::new();
        let mut gaps_json: Vec<serde_json::Value> = Vec::new();
        let mut gaps_overflow = false;
        let mut per_stream_written: HashMap<StreamId, u64> = HashMap::new();
        let mut per_stream_candidates: HashMap<StreamId, Vec<Candidate>> = HashMap::new();

        for stream in &streams {
            let Some(store) = job.storage.store(*stream) else {
                continue;
            };
            per_stream_written.insert(*stream, store.written);
            let base = store.retained_from;
            let from = offset.max(base);
            let gaps = store.gaps_in(offset.min(store.written), store.written);
            for &(s, e) in &gaps {
                if gaps_json.len() >= MAX_GAPS_REPORTED {
                    gaps_overflow = true;
                } else {
                    gaps_json
                        .push(serde_json::json!({ "stream": stream.name(), "start": s, "end": e }));
                }
            }
            let Some(window) = job.storage.window(*stream, base, store.written) else {
                continue;
            };
            let rel_from = (from - base) as usize;
            if rel_from > window.len() {
                per_stream_candidates.insert(*stream, Vec::new());
                continue;
            }
            let slice = &window[rel_from..];
            let mut found: Vec<(usize, usize)> = Vec::new();
            if pattern {
                if let Some(re) = &regex {
                    for m in re.find_iter(slice) {
                        found.push((m.start(), m.end()));
                    }
                }
            } else {
                let finder = memchr::memmem::Finder::new(params.query.as_bytes());
                for start in finder.find_iter(slice) {
                    found.push((start, start + params.query.len()));
                }
            }
            let mut mine: Vec<Candidate> = Vec::new();
            for (s, e) in found {
                let abs_s = base + (rel_from + s) as u64;
                let abs_e = base + (rel_from + e) as u64;
                // Never span an eviction gap.
                let crosses_gap = gaps
                    .iter()
                    .any(|&(gs, ge)| gs < abs_e && ge > abs_s && !(ge <= abs_s || gs >= abs_e));
                if crosses_gap {
                    continue;
                }
                mine.push(Candidate {
                    stream: *stream,
                    start: abs_s,
                    end: abs_e,
                });
            }
            per_stream_candidates.insert(*stream, mine.clone());
            candidates.extend(mine);
        }
        candidates.sort_by_key(|c| (c.start, c.stream));

        let mut items: Vec<serde_json::Value> = Vec::new();
        let mut remaining: u64 = max_bytes;
        let mut truncated = gaps_overflow;
        let mut returned_per_stream: HashMap<StreamId, Vec<Candidate>> = HashMap::new();
        for cand in &candidates {
            if items.len() as u64 >= limit {
                truncated = true;
                break;
            }
            let Some(window) = job.storage.window(cand.stream, 0, u64::MAX) else {
                continue;
            };
            let Some(store) = job.storage.store(cand.stream) else {
                continue;
            };
            let rel_s = (cand.start - store.retained_from) as usize;
            let rel_e = (cand.end - store.retained_from) as usize;
            if rel_e > window.len() {
                continue;
            }
            let matched = String::from_utf8_lossy(&window[rel_s..rel_e]).into_owned();
            let matched_bytes = matched.len() as u64;
            let (text, used) = if matched_bytes > remaining {
                if remaining == 0 {
                    truncated = true;
                    break;
                }
                let cut = truncate_bytes(&matched, remaining as usize);
                let used = cut.len() as u64;
                truncated = true;
                (cut, used)
            } else {
                (matched.clone(), matched_bytes)
            };
            let mut before: Vec<serde_json::Value> = Vec::new();
            let mut after: Vec<serde_json::Value> = Vec::new();
            if context_lines > 0 {
                let text_all = String::from_utf8_lossy(&window).into_owned();
                let rel_text_s = text_all
                    .char_indices()
                    .nth(rel_s)
                    .map(|(i, _)| i)
                    .unwrap_or(text_all.len());
                let _ = rel_text_s;
                // Context from the lossy window split around the match bytes.
                let before_text =
                    String::from_utf8_lossy(&window[..rel_s.min(window.len())]).into_owned();
                let mut before_lines: Vec<&str> = before_text.split('\n').collect();
                if before_text.ends_with('\n') || before_text.is_empty() {
                    before_lines.pop();
                } else {
                    before_lines.pop(); // the match's own line prefix
                }
                let chosen_before: Vec<&str> = before_lines
                    .iter()
                    .rev()
                    .take(context_lines as usize)
                    .rev()
                    .copied()
                    .collect();
                let after_text =
                    String::from_utf8_lossy(&window[rel_e.min(window.len())..]).into_owned();
                let mut after_lines: Vec<&str> = after_text.split('\n').collect();
                // First segment is the remainder of the match line.
                after_lines.remove(0);
                let chosen_after: Vec<&str> = after_lines
                    .iter()
                    .take(context_lines as usize)
                    .copied()
                    .collect();
                let mut budget = remaining.saturating_sub(used);
                for line in &chosen_before {
                    let cost = line.len() as u64 + 1;
                    if cost > budget {
                        break;
                    }
                    budget -= cost;
                    before.push(serde_json::json!(truncate_bytes(line, 4096)));
                }
                for line in &chosen_after {
                    let cost = line.len() as u64 + 1;
                    if cost > budget {
                        break;
                    }
                    budget -= cost;
                    after.push(serde_json::json!(truncate_bytes(line, 4096)));
                }
                remaining = budget;
            } else {
                remaining = remaining.saturating_sub(used);
            }
            items.push(serde_json::json!({
                "stream": cand.stream.name(),
                "start": cand.start,
                "end": cand.end,
                "text": text,
                "before": before,
                "after": after,
            }));
            returned_per_stream
                .entry(cand.stream)
                .or_default()
                .push(cand.clone());
            if matched_bytes > used {
                break;
            }
        }
        if items.len() < candidates.len() {
            truncated = true;
        }
        let mut next_offsets = serde_json::Map::new();
        let mut continuation = truncated;
        for stream in &streams {
            let written = per_stream_written.get(stream).copied().unwrap_or(0);
            let mine_all = per_stream_candidates
                .get(stream)
                .cloned()
                .unwrap_or_default();
            let mine_returned = returned_per_stream.get(stream).cloned().unwrap_or_default();
            let next = if mine_returned.is_empty() {
                if let Some(first) = mine_all.first() {
                    first.start
                } else {
                    written
                }
            } else {
                let last = mine_returned.last().expect("non-empty");
                // If unreturned candidates remain, resume at the first one.
                match mine_all
                    .iter()
                    .find(|c| c.start > last.start || (c.start == last.start && c.end > last.end))
                {
                    Some(next_cand) => next_cand.start,
                    None => last.end,
                }
            };
            if next < written {
                continuation = true;
            }
            next_offsets.insert(stream.name().to_string(), serde_json::json!(next));
        }
        Ok(serde_json::json!({
            "matches": items,
            "returned_count": items.len(),
            "truncated": truncated,
            "gaps": gaps_json,
            "next_offsets": next_offsets,
            "continuation": continuation,
        }))
    }
}
