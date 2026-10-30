//! `hiday --resolver`: this binary as the URL side-car, speaking the
//! pinned JSON-lines protocol on stdin/stdout (logs on stderr only — any
//! other byte on stdout is a protocol violation).

use std::io::{BufRead, Write};

use super::protocol::{parse_request_line, Request};

fn send(out: &mut impl Write, value: serde_json::Value) -> std::io::Result<()> {
    writeln!(out, "{value}")?;
    out.flush()
}

/// Runs until stdin closes (the app exited or stopped us).
pub fn run() -> std::io::Result<()> {
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    // No URL reader on this platform yet: say so, rather than fail every
    // resolve slowly. The app reports website tracking as unavailable.
    send(&mut out, serde_json::json!({ "ev": "ready", "platform": std::env::consts::OS, "caps": [] }))?;
    send(&mut out, serde_json::json!({ "ev": "error", "code": "unsupported", "detail": "Website tracking isn't available in this build yet." }))?;
    for line in std::io::stdin().lock().lines() {
        match parse_request_line(&line?) {
            Some(Request::Ping { id }) => send(&mut out, serde_json::json!({ "id": id, "ok": true }))?,
            Some(Request::Resolve { id, .. }) => {
                send(&mut out, serde_json::json!({ "id": id, "ok": false, "message": "[unsupported] No URL reader in this build." }))?
            }
            None => eprintln!("resolver: ignored a malformed request"),
        }
    }
    Ok(())
}
