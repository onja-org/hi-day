//! The resolver protocol — pinned, do not redesign (URL_TRACKING_CONTEXT.md).
//! One JSON object per line on stdin/stdout; logs on stderr only.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Source {
    AppleEvents,
    Ax,
    Uia,
    Atspi,
    Title,
}

impl Source {
    /// Lower is more trusted: apple-events beats everything.
    pub fn precedence(self) -> u8 {
        match self {
            Source::AppleEvents => 0,
            Source::Ax => 1,
            Source::Uia => 2,
            Source::Atspi => 3,
            Source::Title => 4,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Confidence {
    /// The real URL, straight from the browser (Apple Events).
    Exact,
    /// Normalized from the rendered address bar (UIA, AX, AT-SPI).
    Displayed,
    /// A host inferred from a window title.
    Guess,
    /// A focused browser whose address couldn't be read — set by the
    /// orchestrator, never by a resolver.
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
pub enum Request {
    Resolve { id: u64, pid: i64, hwnd: i64 },
    Ping { id: u64 },
}

/// A request line as the resolver side reads it; `None` for anything that
/// isn't one (the resolver ignores it rather than crash).
pub fn parse_request_line(line: &str) -> Option<Request> {
    let value: serde_json::Value = serde_json::from_str(line).ok()?;
    let obj = value.as_object()?;
    let id = obj.get("id")?.as_u64()?;
    match obj.get("op")?.as_str()? {
        "ping" => Some(Request::Ping { id }),
        "resolve" => Some(Request::Resolve { id, pid: obj.get("pid")?.as_i64()?, hwnd: obj.get("hwnd")?.as_i64()? }),
        _ => None,
    }
}

/// A successful `resolve`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Resolved {
    pub url: String,
    pub title: String,
    pub browser: String,
    pub private: Option<bool>,
    pub source: Source,
    pub confidence: Confidence,
    pub ms: u64,
}

/// Anything a resolver writes: a response (has `id`/`ok`) or an event (has `ev`).
#[derive(Debug, Clone, PartialEq)]
pub enum Message {
    Resolved { id: u64, resolved: Resolved },
    /// A ping ack — or any bare `{id, ok: true}`; the manager knows which op it sent.
    Ok { id: u64 },
    Failed { id: u64, message: String },
    Focus { pid: i64, hwnd: i64, app: String, title: String, ts: i64 },
    Ready { platform: String, caps: Vec<String> },
    Error { code: String, detail: String },
}

/// Parses one line from a resolver. `None` for malformed JSON or an
/// unknown shape: the manager logs and carries on.
pub fn parse_message(line: &str) -> Option<Message> {
    let v: serde_json::Value = serde_json::from_str(line).ok()?;
    let o = v.as_object()?;
    let s = |k: &str| o.get(k).and_then(|x| x.as_str()).map(str::to_owned);
    if let Some(ev) = o.get("ev").and_then(|e| e.as_str()) {
        return match ev {
            "focus" => Some(Message::Focus {
                pid: o.get("pid")?.as_i64()?,
                hwnd: o.get("hwnd")?.as_i64()?,
                app: s("app").unwrap_or_default(),
                title: s("title").unwrap_or_default(),
                ts: o.get("ts").and_then(|t| t.as_i64()).unwrap_or(0),
            }),
            "ready" => Some(Message::Ready {
                platform: s("platform").unwrap_or_default(),
                caps: serde_json::from_value(o.get("caps").cloned().unwrap_or_default()).unwrap_or_default(),
            }),
            "error" => Some(Message::Error { code: s("code").unwrap_or_default(), detail: s("detail").unwrap_or_default() }),
            _ => None,
        };
    }
    let id = o.get("id")?.as_u64()?;
    match o.get("ok")?.as_bool()? {
        false => Some(Message::Failed { id, message: s("message").unwrap_or_default() }),
        true if o.contains_key("url") => Some(Message::Resolved { id, resolved: serde_json::from_value(v.clone()).ok()? }),
        true => Some(Message::Ok { id }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_lines_parse_like_the_electron_resolvers_do() {
        assert_eq!(parse_request_line(r#"{"id":41,"op":"resolve","pid":8123,"hwnd":197426}"#), Some(Request::Resolve { id: 41, pid: 8123, hwnd: 197426 }));
        assert_eq!(parse_request_line(r#"{"id":42,"op":"ping"}"#), Some(Request::Ping { id: 42 }));
        assert_eq!(parse_request_line(r#"{"id":"x","op":"ping"}"#), None);
        assert_eq!(parse_request_line(r#"{"id":1,"op":"resolve","pid":1}"#), None);
        assert_eq!(parse_request_line("not json"), None);
        assert_eq!(serde_json::to_string(&Request::Ping { id: 3 }).unwrap(), r#"{"op":"ping","id":3}"#);
    }

    #[test]
    fn messages_parse_from_the_pinned_examples() {
        let ok = parse_message(r#"{ "id": 41, "ok": true, "url": "github.com/onja/agent/issues/42", "title": "Issue #42", "browser": "chrome", "private": false, "source": "uia", "confidence": "displayed", "ms": 34 }"#);
        assert!(matches!(ok, Some(Message::Resolved { id: 41, resolved }) if resolved.source == Source::Uia && resolved.private == Some(false)));
        assert_eq!(parse_message(r#"{"id":42,"ok":true}"#), Some(Message::Ok { id: 42 }));
        assert_eq!(parse_message(r#"{"id":43,"ok":false,"message":"timeout"}"#), Some(Message::Failed { id: 43, message: "timeout".into() }));
        assert!(matches!(parse_message(r#"{ "ev": "focus", "pid": 8123, "hwnd": 197426, "app": "chrome.exe", "title": "Issue #42", "ts": 1757308800123 }"#), Some(Message::Focus { pid: 8123, .. })));
        assert_eq!(parse_message(r#"{ "ev": "ready", "platform": "linux", "caps": ["focus", "url"] }"#), Some(Message::Ready { platform: "linux".into(), caps: vec!["focus".into(), "url".into()] }));
        assert_eq!(parse_message("{\"id\": 1, \"ok\""), None);
    }

    #[test]
    fn active_ms_goes_on_the_wire_as_an_integer() {
        let s = super::super::UrlSession {
            id: "a".into(), url: "x".into(), host: "x".into(), path: None, title: None, browser: "chrome".into(),
            private: None, device_id: "d".into(), started_at: 1, ended_at: Some(2), active_ms: 2104, tz_offset_min: 0,
            source: Source::Atspi, confidence: Confidence::Displayed,
        };
        let json = serde_json::to_value(&s).unwrap();
        assert!(json["activeMs"].is_i64(), "a fractional activeMs failed every sync with a 400");
        assert_eq!(json["source"], "atspi");
    }
}
