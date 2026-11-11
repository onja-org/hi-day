//! Which Hi Day server this agent talks to — the counterpart of
//! `server-url.ts` and `api-base-url.ts`. Hi Day is self-hostable, so most
//! installs aren't talking to hiday.io: `DESKTOP_API_URL` wins, then the
//! address saved from the login screen, then the default.

use std::path::Path;
use std::time::Duration;

const SETUP_STATE_FILE: &str = "setup-state.json";
const PROBE_TIMEOUT: Duration = Duration::from_secs(8);

/// This spike's default is a local backend, release build or not: see
/// `crate::api_base_url`. Shipping restores installed → https://api.hiday.io.
pub fn default_url() -> &'static str {
    crate::DEV_API_URL
}

fn env_override() -> Option<String> {
    std::env::var("DESKTOP_API_URL").ok().filter(|v| !v.is_empty())
}

pub fn remembered(data_dir: &Path) -> Option<String> {
    let state: serde_json::Value = serde_json::from_slice(&std::fs::read(data_dir.join(SETUP_STATE_FILE)).ok()?).ok()?;
    state.get("serverUrl")?.as_str().map(str::to_owned).filter(|s| !s.is_empty())
}

fn remember(data_dir: &Path, url: Option<&str>) {
    let path = data_dir.join(SETUP_STATE_FILE);
    let mut state: serde_json::Value = std::fs::read(&path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .filter(serde_json::Value::is_object)
        .unwrap_or_else(|| serde_json::json!({}));
    match url {
        Some(url) => state["serverUrl"] = url.into(),
        None => {
            if let Some(fields) = state.as_object_mut() {
                fields.remove("serverUrl");
            }
        }
    }
    if let Err(e) = crate::write_atomic(&path, state.to_string().as_bytes()) {
        eprintln!("could not save the server address: {e}");
    }
}

/// The server to use now.
pub fn current(data_dir: &Path) -> String {
    env_override().or_else(|| remembered(data_dir)).unwrap_or_else(|| default_url().to_owned())
}

#[derive(Debug, Clone, PartialEq)]
pub struct State {
    pub url: String,
    pub is_default: bool,
    /// `DESKTOP_API_URL` set in the environment can't be overridden here.
    pub can_edit: bool,
}

pub fn state(data_dir: &Path) -> State {
    let url = current(data_dir);
    State { is_default: url == default_url(), can_edit: env_override().is_none(), url }
}

fn private_host(host: &str) -> bool {
    if host.ends_with(".local") || host.ends_with(".localhost") {
        return true;
    }
    let octets: Vec<u8> = host.split('.').filter_map(|p| p.parse().ok()).collect();
    if octets.len() != 4 || host.split('.').count() != 4 {
        return false;
    }
    matches!((octets[0], octets[1]), (10, _) | (192, 168)) || (octets[0] == 172 && (16..=31).contains(&octets[1]))
}

/// What's wrong with an address someone typed, in words for them; `None`
/// when it will do. Plain http only reaches this machine or a private
/// network: a password-equivalent device token never crosses the internet
/// unencrypted.
pub fn problem(value: &str) -> Option<&'static str> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Some("Enter the address of your Hi Day server.");
    }
    let Ok(url) = url::Url::parse(trimmed) else {
        return Some("That is not a valid address. It should look like https://hiday.example.com.");
    };
    match url.scheme() {
        "https" => None,
        "http" => {
            let host = url.host_str().unwrap_or("").to_lowercase();
            let local = ["localhost", "127.0.0.1", "::1", "[::1]"].contains(&host.as_str());
            (!local && !private_host(&host)).then_some(
                "Use https:// for a server on the internet. Plain http:// is only allowed for localhost and private networks.",
            )
        }
        _ => Some("The address must start with https:// or http://."),
    }
}

/// `scheme://host[:port]/path`, no trailing slash, no query or fragment.
pub fn normalise(value: &str) -> String {
    let Ok(url) = url::Url::parse(value.trim()) else { return value.trim().to_owned() };
    let host = url.host_str().unwrap_or("");
    let port = url.port().map(|p| format!(":{p}")).unwrap_or_default();
    format!("{}://{host}{port}{}", url.scheme(), url.path().trim_end_matches('/'))
}

/// The web app's origin, as the server last said (the tray's links); kept
/// so they work signed out too.
pub fn web_app_url(data_dir: &Path) -> Option<String> {
    let state: serde_json::Value = serde_json::from_slice(&std::fs::read(data_dir.join(SETUP_STATE_FILE)).ok()?).ok()?;
    state.get("webAppUrl")?.as_str().map(str::to_owned)
}

pub fn remember_web_app_url(data_dir: &Path, url: &str) {
    let Some(origin) = url::Url::parse(url).ok().map(|u| u.origin().ascii_serialization()).filter(|o| o != "null") else { return };
    if web_app_url(data_dir).as_deref() == Some(origin.as_str()) {
        return;
    }
    let path = data_dir.join(SETUP_STATE_FILE);
    let mut state: serde_json::Value = std::fs::read(&path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .filter(serde_json::Value::is_object)
        .unwrap_or_else(|| serde_json::json!({}));
    state["webAppUrl"] = origin.into();
    let _ = crate::write_atomic(&path, state.to_string().as_bytes());
}

/// Just the host (and port), for the collapsed summary; the whole address
/// if it won't parse.
pub fn host_of(url: &str) -> String {
    url::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(|h| u.port().map_or(h.to_owned(), |p| format!("{h}:{p}"))))
        .unwrap_or_else(|| url.to_owned())
}

/// Whether a Hi Day server answers at `url` (its public `/config`).
fn reachable(url: &str) -> bool {
    let agent = ureq::Agent::config_builder().timeout_global(Some(PROBE_TIMEOUT)).build().new_agent();
    agent.get(format!("{url}/config")).call().is_ok_and(|r| r.status().is_success())
}

/// Checks and saves an address typed on the login screen: the saved one on
/// success, or what to tell the person.
pub fn save(data_dir: &Path, value: &str) -> Result<String, String> {
    save_with(data_dir, value, reachable)
}

fn save_with(data_dir: &Path, value: &str, probe: impl Fn(&str) -> bool) -> Result<String, String> {
    if env_override().is_some() {
        return Err("DESKTOP_API_URL is set in this environment, so the server cannot be changed here.".into());
    }
    if let Some(problem) = problem(value) {
        return Err(problem.into());
    }
    let candidate = normalise(value);
    if !probe(&candidate) {
        return Err(format!("Could not reach a Hi Day server at {candidate}. Check the address and that the server is running."));
    }
    remember(data_dir, Some(&candidate));
    Ok(candidate)
}

/// Back to the default.
pub fn reset(data_dir: &Path) -> State {
    remember(data_dir, None);
    state(data_dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn says_what_is_wrong_with_an_address() {
        assert_eq!(problem("  "), Some("Enter the address of your Hi Day server."));
        assert!(problem("hiday.example.com").unwrap().starts_with("That is not a valid address"));
        assert_eq!(problem("ftp://hiday.example.com"), Some("The address must start with https:// or http://."));
        assert!(problem("http://hiday.example.com").unwrap().starts_with("Use https://"));
        for fine in ["https://hiday.example.com", "http://localhost:3001", "http://127.0.0.1", "http://[::1]:3001", "http://10.0.0.5", "http://192.168.1.20", "http://172.20.0.1", "http://box.local"] {
            assert_eq!(problem(fine), None, "{fine}");
        }
        assert!(problem("http://172.32.0.1").is_some(), "outside 172.16/12");
    }

    #[test]
    fn normalises_to_scheme_host_and_path() {
        assert_eq!(normalise(" https://Hiday.Example.com/api/ "), "https://hiday.example.com/api");
        assert_eq!(normalise("http://localhost:3001/?x=1#y"), "http://localhost:3001");
    }

    // Only saved once something answers there: a typo must not strand the
    // login screen on a server that doesn't exist.
    #[test]
    fn saves_only_what_answers_and_resets_to_the_default() {
        if std::env::var_os("DESKTOP_API_URL").is_some() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(SETUP_STATE_FILE), r#"{"autoStartTimer":false}"#).unwrap();
        let refused = save_with(dir.path(), "https://nowhere.example", |_| false).unwrap_err();
        assert!(refused.starts_with("Could not reach a Hi Day server at https://nowhere.example."));
        assert_eq!(current(dir.path()), default_url());

        assert_eq!(save_with(dir.path(), "https://hiday.example.com/", |_| true).unwrap(), "https://hiday.example.com");
        let s = state(dir.path());
        assert_eq!((s.url.as_str(), s.is_default), ("https://hiday.example.com", false));
        assert!(!crate::power_on::enabled(dir.path()), "other setup state survives");

        assert!(reset(dir.path()).is_default);
    }
}
