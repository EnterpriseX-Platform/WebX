//! The public sites' rebuild trigger (docs/target-architecture.md, C6). Before, Studio built the static sites itself when someone
//! published there, and WordPress asked Studio to when a page was saved in its own editor. Now whoever changes what a site shows says so
//! here (`POST /internal/rebuilds`, the service credential: Studio, and the engines through it), and the control plane decides when to
//! build: once things have been quiet for the debounce (`WEBX_REBUILD_DEBOUNCE_SECS`, 20 unless set), it calls the build hook
//! (`WEBX_REBUILD_HOOK`, any URL: Studio's own `/api/internal/rebuild?from=control`, or a deploy pipeline's) once, with every workspace
//! asked for since the last build and `X-WebX-Rebuild-Secret: WEBX_REBUILD_HOOK_SECRET`. Never two at once: a request while the hook
//! runs makes one more call after it. Without the hook, requests are only counted (`GET /internal/rebuilds` shows them).
use serde_json::{json, Value};
use std::collections::BTreeSet;

/// What the trigger knows, kept in memory: a lost request (a restart) costs one late build, never a wrong one.
#[derive(Default)]
pub struct State {
    /// the workspaces asked for since the last call to the hook ("*": one asked for every site)
    pending: BTreeSet<String>,
    /// how many requests are waiting
    requests: u64,
    /// when the last request came (seconds), which the debounce counts from
    last_request: i64,
    /// a call to the hook is running
    running: bool,
    last_called: Option<i64>,
    last_result: Option<String>,
    called: u64,
}

pub struct Hook {
    pub url: String,
    pub secret: String,
    pub debounce_secs: i64,
}

/// The hook from the environment, or None (requests are then only counted).
pub fn hook_from_env() -> Option<Hook> {
    let url = std::env::var("WEBX_REBUILD_HOOK").unwrap_or_default().trim().to_string();
    if url.is_empty() {
        return None;
    }
    let debounce_secs = std::env::var("WEBX_REBUILD_DEBOUNCE_SECS").ok().and_then(|v| v.trim().parse::<i64>().ok()).filter(|n| *n >= 0).unwrap_or(20);
    Some(Hook { url, secret: std::env::var("WEBX_REBUILD_HOOK_SECRET").unwrap_or_default(), debounce_secs })
}

impl State {
    /// A request: `tenant` names one workspace, or none for every site. Returns whether a call to the hook should be planned now
    /// (none is waiting or running already).
    pub fn request(&mut self, tenant: Option<&str>, now: i64) -> bool {
        let first = self.requests == 0 && !self.running;
        self.pending.insert(tenant.map_or_else(|| "*".to_string(), str::to_string));
        self.requests += 1;
        self.last_request = now;
        first
    }

    /// When the planned call is due: None if nothing waits (or a call is running), else whether quiet long enough at `now`.
    pub fn due(&self, now: i64, debounce: i64) -> Option<bool> {
        if self.requests == 0 || self.running {
            return None;
        }
        Some(now - self.last_request >= debounce)
    }

    /// Takes what is waiting for one call to the hook: the workspaces ("*" alone when every site was asked for).
    pub fn take(&mut self, now: i64) -> Vec<String> {
        let tenants: Vec<String> = if self.pending.contains("*") { vec!["*".into()] } else { self.pending.iter().cloned().collect() };
        self.pending.clear();
        self.requests = 0;
        self.running = true;
        self.last_called = Some(now);
        self.called += 1;
        tenants
    }

    /// The call ended; returns whether more came in meanwhile (another call is then planned).
    pub fn finished(&mut self, result: String) -> bool {
        self.running = false;
        self.last_result = Some(result);
        self.requests > 0
    }

    pub fn to_json(&self, hook: bool) -> Value {
        json!({
            "hook": hook, "waiting": self.requests, "workspaces": self.pending.iter().collect::<Vec<_>>(), "running": self.running,
            "lastRequestAt": (self.last_request > 0).then(|| crate::sessions::stamp(self.last_request)),
            "lastCalledAt": self.last_called.map(crate::sessions::stamp), "lastResult": self.last_result, "calls": self.called,
        })
    }
}

/// Calls the hook once (blocking: run it off the async threads).
pub fn call_hook(hook: &Hook, tenants: &[String]) -> String {
    let agent = ureq::AgentBuilder::new().timeout(std::time::Duration::from_secs(30)).build();
    let mut req = agent.post(&hook.url).set("Content-Type", "application/json");
    if !hook.secret.is_empty() {
        req = req.set("X-WebX-Rebuild-Secret", &hook.secret);
    }
    match req.send_string(&json!({"tenants": tenants}).to_string()) {
        Ok(r) => format!("HTTP {}", r.status()),
        Err(ureq::Error::Status(code, _)) => format!("HTTP {code}"),
        Err(e) => format!("failed: {e}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_burst_makes_one_call_with_every_workspace() {
        let mut s = State::default();
        assert!(s.request(Some("acme"), 100), "the first plans a call");
        assert!(!s.request(Some("initech"), 105), "the next ones join it");
        assert!(!s.request(Some("acme"), 110));
        assert_eq!(s.due(120, 20), Some(false), "not quiet long enough");
        assert_eq!(s.due(130, 20), Some(true));
        assert_eq!(s.take(130), vec!["acme", "initech"]);
        assert_eq!(s.due(131, 20), None, "running");
        assert!(!s.request(Some("hooli"), 140), "one that comes while it runs waits");
        assert!(s.finished("HTTP 200".into()), "and plans one more call after it");
        assert_eq!(s.take(170), vec!["hooli"]);
        assert!(!s.finished("HTTP 200".into()));
        assert_eq!(s.to_json(true)["calls"], 2);
    }

    #[test]
    fn every_site_wins_over_a_list() {
        let mut s = State::default();
        s.request(Some("acme"), 1);
        s.request(None, 2);
        assert_eq!(s.take(30), vec!["*"]);
    }
}
