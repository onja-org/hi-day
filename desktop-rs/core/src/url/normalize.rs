//! Address-bar text → a stored URL, or a reason it isn't one — the
//! counterpart of `url-capture/normalization/` (normalize, canonicalize,
//! host-validation, denylists). Rule order matters and is the same:
//! 1. spaces in the host part (a half-typed search, "3 tabs");
//! 2. no valid host (by the public suffix list, an IP, or localhost);
//! 3. placeholder strings (about:blank, chrome://newtab);
//! 4. the sensitive-path denylist, against path + query + fragment BEFORE
//!    any stripping — a token in the query or fragment must never pass;
//! 5. canonicalize: https assumed, host lowercased/punycoded, default port
//!    dropped, path capped at 512.
//!
//! The denylists are copies of the Electron agent's JSON files (in
//! `data/`): keep them in step with `desktop/src/.../normalization/`.

use std::sync::OnceLock;

use serde::Deserialize;
use url::Url;

const MAX_PATH_LENGTH: usize = 512;
const INTERNAL_SCHEMES: [&str; 4] = ["chrome", "edge", "about", "file"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueryPolicy {
    Strip,
    Keep,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rejection {
    ContainsSpace,
    InvalidHost,
    Placeholder,
    SensitivePath,
    Unparseable,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Normalized {
    pub url: String,
    pub host: String,
    pub path: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SensitivePatterns {
    path_patterns: Vec<String>,
    query_key_patterns: Vec<String>,
}

#[derive(Deserialize)]
struct Placeholders {
    placeholders: Vec<String>,
}

fn sensitive() -> &'static SensitivePatterns {
    static P: OnceLock<SensitivePatterns> = OnceLock::new();
    P.get_or_init(|| serde_json::from_str(include_str!("data/sensitive-path-patterns.json")).expect("bundled sensitive-path patterns"))
}

fn placeholders() -> &'static [String] {
    static P: OnceLock<Vec<String>> = OnceLock::new();
    P.get_or_init(|| {
        serde_json::from_str::<Placeholders>(include_str!("data/placeholder-strings.json"))
            .expect("bundled placeholder strings")
            .placeholders
    })
}

/// What's between the scheme and the first `/`, `?` or `#`.
fn host_candidate(raw: &str) -> &str {
    let rest = raw.find("://").map_or(raw, |i| &raw[i + 3..]);
    rest.find(['/', '?', '#']).map_or(rest, |i| &rest[..i])
}

fn starts_with_scheme(s: &str, needs_slashes: bool) -> bool {
    let mut chars = s.chars();
    if !chars.next().is_some_and(|c| c.is_ascii_alphabetic()) {
        return false;
    }
    let Some(colon) = s.find(':') else { return false };
    if !s[..colon].chars().all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c)) {
        return false;
    }
    !needs_slashes || s[colon..].starts_with("://")
}

fn is_valid_host(raw: &str) -> bool {
    let lower = raw.trim().to_lowercase();
    if INTERNAL_SCHEMES.iter().any(|s| lower.starts_with(&format!("{s}:"))) {
        return true;
    }
    let candidate = host_candidate(raw);
    if candidate.is_empty() {
        return false;
    }
    // A bracketed IPv6 literal, with or without a port.
    if let Some(inner) = candidate.strip_prefix('[') {
        return inner.split(']').next().is_some_and(|ip| ip.parse::<std::net::Ipv6Addr>().is_ok());
    }
    let host = match candidate.rsplit_once(':') {
        Some((h, port)) if port.chars().all(|c| c.is_ascii_digit()) => h,
        _ => candidate,
    };
    if host.eq_ignore_ascii_case("localhost") || host.parse::<std::net::Ipv4Addr>().is_ok() {
        return true;
    }
    // Needs a registrable domain under the public suffix list: "settings"
    // is a single label (a suffix of its own), never a site.
    match url::Host::parse(host) {
        // Electron's tldts reads only ICANN suffixes, so a bare private
        // suffix — github.io, vercel.app, blogspot.com — is itself a site
        // there; psl counts those as suffixes with no domain above them.
        // A private suffix always has a dot: one label is never a site.
        Ok(url::Host::Domain(ascii)) => {
            let name = ascii.as_bytes();
            psl::domain(name).is_some()
                || psl::suffix(name).is_some_and(|s| s.typ() == Some(psl::Type::Private) && s.as_bytes().contains(&b'.'))
        }
        Ok(_) => true,
        Err(_) => false,
    }
}

fn matches_sensitive(path_query_fragment: &str) -> bool {
    let p = sensitive();
    let lower = path_query_fragment.to_lowercase();
    p.path_patterns.iter().any(|pat| lower.contains(&pat.to_lowercase()))
        || p.query_key_patterns.iter().any(|key| {
            let key = key.to_lowercase();
            ['?', '&', '#'].iter().any(|d| lower.contains(&format!("{d}{key}=")))
        })
}

fn truncate(path: String) -> String {
    if path.chars().count() > MAX_PATH_LENGTH {
        path.chars().take(MAX_PATH_LENGTH).collect()
    } else {
        path
    }
}

fn path_or_none(path: &str) -> Option<&str> {
    (!path.is_empty() && path != "/").then_some(path)
}

fn canonicalize(raw: &str, policy: QueryPolicy) -> Option<Normalized> {
    let trimmed = raw.trim();
    let has_scheme = starts_with_scheme(trimmed, true) || trimmed.to_lowercase().starts_with("about:");
    let url = Url::parse(&if has_scheme { trimmed.to_owned() } else { format!("https://{trimmed}") }).ok()?;
    match url.scheme() {
        "about" => {
            return Some(Normalized { url: format!("about:{}", url.path()), host: url.path().to_owned(), path: None });
        }
        "file" => {
            let path = (!url.path().is_empty()).then(|| truncate(url.path().to_owned()));
            return Some(Normalized { url: format!("file://{}", path.as_deref().unwrap_or("")), host: "file".into(), path });
        }
        "chrome" | "edge" => {
            let host = url.host_str().unwrap_or("").to_owned();
            let path = path_or_none(url.path()).map(|p| truncate(p.to_owned()));
            return Some(Normalized { url: format!("{}://{host}{}", url.scheme(), path.as_deref().unwrap_or("")), host, path });
        }
        _ => {}
    }
    let hostname = url.host_str()?;
    let host = match url.port() {
        Some(port) => format!("{hostname}:{port}"),
        None => hostname.to_owned(),
    };
    let mut rest = path_or_none(url.path()).unwrap_or("").to_owned();
    if policy == QueryPolicy::Keep {
        if let Some(q) = url.query().filter(|q| !q.is_empty()) {
            rest.push('?');
            rest.push_str(q);
        }
        if let Some(f) = url.fragment().filter(|f| !f.is_empty()) {
            rest.push('#');
            rest.push_str(f);
        }
    }
    let path = (!rest.is_empty()).then(|| truncate(rest));
    Some(Normalized { url: format!("https://{host}{}", path.as_deref().unwrap_or("")), host, path })
}

/// One address-bar reading. `Keep` is the default (full-URL capture: for
/// a single-page app the fragment IS the location); `Strip` drops query
/// and fragment for an org that opts into the stricter policy.
pub fn normalize(raw: &str, policy: QueryPolicy) -> Result<Normalized, Rejection> {
    if host_candidate(raw).contains(' ') {
        return Err(Rejection::ContainsSpace);
    }
    if !is_valid_host(raw) {
        return Err(Rejection::InvalidHost);
    }
    let lowered = raw.trim().to_lowercase();
    if placeholders().iter().any(|p| p.to_lowercase() == lowered) {
        return Err(Rejection::Placeholder);
    }
    let trimmed = raw.trim();
    let with_scheme = if starts_with_scheme(trimmed, false) { trimmed.to_owned() } else { format!("https://{trimmed}") };
    let preview = Url::parse(&with_scheme).map_err(|_| Rejection::Unparseable)?;
    let mut path_query_fragment = preview.path().to_owned();
    if let Some(q) = preview.query().filter(|q| !q.is_empty()) {
        path_query_fragment.push('?');
        path_query_fragment.push_str(q);
    }
    if let Some(f) = preview.fragment().filter(|f| !f.is_empty()) {
        path_query_fragment.push('#');
        path_query_fragment.push_str(f);
    }
    if matches_sensitive(&path_query_fragment) {
        return Err(Rejection::SensitivePath);
    }
    canonicalize(raw, policy).ok_or(Rejection::Unparseable)
}

#[cfg(test)]
mod tests {
    //! Ported case by case from `normalization/tests/normalize.spec.ts`.
    use super::*;

    fn strip(raw: &str) -> Result<Normalized, Rejection> {
        normalize(raw, QueryPolicy::Strip)
    }

    fn ok(url: &str, host: &str, path: Option<&str>) -> Result<Normalized, Rejection> {
        Ok(Normalized { url: url.into(), host: host.into(), path: path.map(Into::into) })
    }

    #[test]
    fn a_bare_private_suffix_is_a_site_as_tldts_reads_it() {
        assert!(is_valid_host("github.io"));
        assert!(is_valid_host("vercel.app"));
        assert!(is_valid_host("foo.github.io"));
        assert!(is_valid_host("example.com"));
        assert!(!is_valid_host("com"));
        assert!(!is_valid_host("settings"));
    }

    #[test]
    fn accepted_readings() {
        assert_eq!(strip("example.com/a/b"), ok("https://example.com/a/b", "example.com", Some("/a/b")));
        assert_eq!(strip("example.com"), ok("https://example.com", "example.com", None));
        assert_eq!(strip("Example.COM"), ok("https://example.com", "example.com", None));
        assert_eq!(strip("https://example.com:443/a"), ok("https://example.com/a", "example.com", Some("/a")));
        assert_eq!(strip("example.com/a#section-2"), ok("https://example.com/a", "example.com", Some("/a")));
        assert_eq!(strip("example.com/search?q=shoes"), ok("https://example.com/search", "example.com", Some("/search")));
        assert_eq!(
            normalize("example.com/search?q=shoes", QueryPolicy::Keep),
            ok("https://example.com/search?q=shoes", "example.com", Some("/search?q=shoes"))
        );
        assert_eq!(strip("münchen.de/a"), ok("https://xn--mnchen-3ya.de/a", "xn--mnchen-3ya.de", Some("/a")));
        assert_eq!(strip("192.168.1.1/status"), ok("https://192.168.1.1/status", "192.168.1.1", Some("/status")));
        let v6 = strip("[::1]:8080/status").unwrap();
        assert_eq!((v6.host.as_str(), v6.path.as_deref()), ("[::1]:8080", Some("/status")));
        let local = strip("localhost:3000/app").unwrap();
        assert_eq!((local.host.as_str(), local.path.as_deref()), ("localhost:3000", Some("/app")));
        assert_eq!(strip("chrome://settings/passwords"), ok("chrome://settings/passwords", "settings", Some("/passwords")));
        let file = strip("file:///C:/Users/x/report.pdf").unwrap();
        assert!(file.host == "file" && file.url.starts_with("file://"));
        let long = strip(&format!("example.com/{}", "a".repeat(600))).unwrap();
        assert_eq!(long.path.unwrap().len(), 512);
    }

    /// Under the list's private half, a site's own front page is a site.
    #[test]
    fn a_hosts_own_page_counts_as_the_sites_on_it_do() {
        for host in ["github.io", "vercel.app", "onja.github.io", "example.co.uk"] {
            assert!(is_valid_host(host), "{host}");
        }
        for not in ["settings", "com", "co.uk"] {
            assert!(!is_valid_host(not), "{not}");
        }
    }

    #[test]
    fn rejected_readings() {
        assert_eq!(strip("how do I center a div in css"), Err(Rejection::ContainsSpace));
        assert_eq!(strip("what does mr. smith do for a living"), Err(Rejection::ContainsSpace));
        assert_eq!(strip("3 tabs"), Err(Rejection::ContainsSpace));
        assert_eq!(strip("settings"), Err(Rejection::InvalidHost));
        assert_eq!(strip(""), Err(Rejection::InvalidHost));
        assert_eq!(strip("about:blank"), Err(Rejection::Placeholder));
        assert_eq!(strip("New Tab"), Err(Rejection::ContainsSpace));
        assert_eq!(strip("Nouvel onglet"), Err(Rejection::ContainsSpace));
        assert_eq!(strip("chrome://newtab"), Err(Rejection::Placeholder));
        assert_eq!(strip("example.com/account/reset-password?token=abc123"), Err(Rejection::SensitivePath));
        assert_eq!(strip("example.com/oauth/callback?access_token=xyz"), Err(Rejection::SensitivePath));
        assert_eq!(strip("example.com/email/unsubscribe?u=123"), Err(Rejection::SensitivePath));
    }

    #[test]
    fn full_url_capture_keeps_fragments_by_default() {
        let keep = |raw| normalize(raw, QueryPolicy::Keep).map(|n| n.url);
        assert_eq!(keep("mail.google.com/mail/u/0/#inbox"), Ok("https://mail.google.com/mail/u/0/#inbox".into()));
        assert_eq!(keep("mail.google.com/mail/u/0/#sent"), Ok("https://mail.google.com/mail/u/0/#sent".into()));
        assert_eq!(keep("example.com/search?q=full+path&n=2#results"), Ok("https://example.com/search?q=full+path&n=2#results".into()));
        for credential in [
            "example.com/callback#access_token=SECRET&token_type=bearer",
            "example.com/login#id_token=eyJhbGciOi",
            "example.com/cb#refresh_token=abc",
        ] {
            assert_eq!(normalize(credential, QueryPolicy::Keep), Err(Rejection::SensitivePath), "{credential}");
        }
        assert_eq!(strip("mail.google.com/mail/u/0/#inbox").map(|n| n.url), Ok("https://mail.google.com/mail/u/0/".into()));
    }
}
