//! Runs a resolver side-car and talks the pinned JSON-lines protocol with
//! it — the counterpart of `resolver-manager.ts`. Platform URL reading
//! never happens in the app's own process (URL_TRACKING_CONTEXT.md
//! invariant 7): a hung accessibility call stalls the side-car, which the
//! watchdog kills and restarts, never the app.
//!
//! Every request has a deadline (2s). A ping every 5s; two missed in a row
//! kills the child. An exit restarts it with exponential backoff (1s
//! doubling, capped at 30s); after 5 failed restarts it stays down
//! ("degraded") until the app restarts.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::protocol::{parse_message, Message, Request, Resolved};

pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(2);
const PING_INTERVAL: Duration = Duration::from_secs(5);
const MAX_MISSED_PINGS: u32 = 2;
const MAX_LINE_BYTES: usize = 1_000_000;
const MAX_RESTARTS: u32 = 5;
const BASE_BACKOFF: Duration = Duration::from_secs(1);
const MAX_BACKOFF: Duration = Duration::from_secs(30);

#[derive(Debug, Clone)]
pub struct SpawnConfig {
    pub command: std::path::PathBuf,
    pub args: Vec<String>,
}

/// What the manager tells its owner, on the manager's own threads.
#[derive(Debug, Clone, PartialEq)]
pub enum ManagerEvent {
    Ready { platform: String, caps: Vec<String> },
    Focus { pid: i64, hwnd: i64, app: String },
    Error { code: String, detail: String },
    Restarting { attempt: u32, delay: Duration },
    Degraded { reason: String },
}

/// Why a resolve produced no reading. Messages keep the `[code]` prefix the
/// health tracker and the "URL unknown" decision key on.
pub type ResolveResult = Result<Resolved, String>;

type Pending = Arc<Mutex<HashMap<u64, Sender<Option<Message>>>>>;

struct Inner {
    config: SpawnConfig,
    on_event: Box<dyn Fn(ManagerEvent) + Send + Sync>,
    stdin: Mutex<Option<ChildStdin>>,
    child: Mutex<Option<Child>>,
    pending: Pending,
    next_id: AtomicU64,
    stopped: AtomicBool,
    degraded: AtomicBool,
    restarts: Mutex<u32>,
    /// Bumped per spawn, so a stale reader or watchdog can tell it's stale.
    generation: AtomicU64,
}

#[derive(Clone)]
pub struct ResolverManager {
    inner: Arc<Inner>,
}

fn verbose() -> bool {
    std::env::var_os("HIDAY_DEBUG_URL").is_some()
}

impl ResolverManager {
    pub fn start(config: SpawnConfig, on_event: impl Fn(ManagerEvent) + Send + Sync + 'static) -> Self {
        let manager = Self {
            inner: Arc::new(Inner {
                config,
                on_event: Box::new(on_event),
                stdin: Mutex::new(None),
                child: Mutex::new(None),
                pending: Arc::default(),
                next_id: AtomicU64::new(1),
                stopped: AtomicBool::new(false),
                degraded: AtomicBool::new(false),
                restarts: Mutex::new(0),
                generation: AtomicU64::new(0),
            }),
        };
        manager.spawn_child();
        manager
    }

    pub fn stop(&self) {
        self.inner.stopped.store(true, Ordering::SeqCst);
        self.fail_all();
        *self.inner.stdin.lock().unwrap_or_else(|e| e.into_inner()) = None;
        if let Some(mut child) = self.inner.child.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    pub fn resolve(&self, pid: i64, hwnd: i64) -> ResolveResult {
        let id = self.inner.next_id.fetch_add(1, Ordering::SeqCst);
        match self.request(Request::Resolve { id, pid, hwnd }, id)? {
            Message::Resolved { resolved, .. } => Ok(resolved),
            Message::Failed { message, .. } => Err(message),
            _ => Err("[bad-response] Resolver replied to a resolve request with a non-resolve response.".into()),
        }
    }

    fn ping(&self) -> bool {
        let id = self.inner.next_id.fetch_add(1, Ordering::SeqCst);
        matches!(self.request(Request::Ping { id }, id), Ok(Message::Ok { .. } | Message::Resolved { .. }))
    }

    fn request(&self, request: Request, id: u64) -> Result<Message, String> {
        let (tx, rx) = mpsc::channel();
        self.inner.pending.lock().unwrap_or_else(|e| e.into_inner()).insert(id, tx);
        let line = serde_json::to_string(&request).unwrap_or_default();
        let written = {
            let mut stdin = self.inner.stdin.lock().unwrap_or_else(|e| e.into_inner());
            match stdin.as_mut() {
                Some(w) => writeln!(w, "{line}").and_then(|_| w.flush()).map_err(|e| format!("[write-failed] Failed to write to resolver: {e}")),
                None => Err("[resolver-not-running] Resolver is not running.".into()),
            }
        };
        if let Err(e) = written {
            self.inner.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
            return Err(e);
        }
        let op = match request {
            Request::Resolve { .. } => "resolve",
            Request::Ping { .. } => "ping",
        };
        match rx.recv_timeout(REQUEST_TIMEOUT) {
            Ok(Some(message)) => Ok(message),
            Ok(None) => Err("[resolver-exited] Resolver process is no longer running.".into()),
            Err(_) => {
                self.inner.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
                Err(format!("[agent-timeout] Timed out waiting for a response to \"{op}\"."))
            }
        }
    }

    fn fail_all(&self) {
        for (_, tx) in self.inner.pending.lock().unwrap_or_else(|e| e.into_inner()).drain() {
            let _ = tx.send(None);
        }
    }

    fn spawn_child(&self) {
        let generation = self.inner.generation.fetch_add(1, Ordering::SeqCst) + 1;
        let mut command = Command::new(&self.inner.config.command);
        command.args(&self.inner.config.args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        // win-resolver.exe is a console program and hiday.exe has no console
        // to lend it, so Windows would open one (a Terminal window on 11) —
        // Electron's `windowsHide`. CREATE_NO_WINDOW.
        #[cfg(windows)]
        std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0800_0000);
        let spawned = command.spawn();
        let mut child = match spawned {
            Ok(child) => child,
            Err(e) => {
                eprintln!("url resolver: could not start: {e}");
                self.on_gone(generation);
                return;
            }
        };
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        *self.inner.stdin.lock().unwrap_or_else(|e| e.into_inner()) = child.stdin.take();
        *self.inner.child.lock().unwrap_or_else(|e| e.into_inner()) = Some(child);

        // Side-car logs: only with the debug switch, since a resolver's
        // stderr may carry page details (URLs never go to the normal log).
        if let Some(stderr) = stderr {
            std::thread::spawn(move || {
                for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                    if verbose() {
                        eprintln!("[resolver] {line}");
                    }
                }
            });
        }
        if let Some(stdout) = stdout {
            let manager = self.clone();
            std::thread::spawn(move || {
                manager.read_lines(stdout);
                manager.on_gone(generation);
            });
        }
        let manager = self.clone();
        std::thread::spawn(move || manager.watchdog(generation));
    }

    /// Splits stdout into lines, discarding an unterminated line that
    /// grows past the cap instead of buffering without bound.
    fn read_lines(&self, stdout: impl Read) {
        let mut reader = BufReader::new(stdout);
        let mut line = Vec::new();
        loop {
            let available = match reader.fill_buf() {
                Ok([]) | Err(_) => return,
                Ok(buf) => buf,
            };
            let (chunk, newline) = match available.iter().position(|b| *b == b'\n') {
                Some(i) => (&available[..i], Some(i)),
                None => (available, None),
            };
            line.extend_from_slice(chunk);
            let consumed = newline.map_or(chunk.len(), |i| i + 1);
            reader.consume(consumed);
            if newline.is_some() {
                let text = String::from_utf8_lossy(&line).into_owned();
                line.clear();
                if !text.trim().is_empty() {
                    self.handle_line(&text);
                }
            } else if line.len() > MAX_LINE_BYTES {
                eprintln!("url resolver: a line exceeded {MAX_LINE_BYTES} bytes without a newline; discarding it");
                line.clear();
            }
        }
    }

    fn handle_line(&self, line: &str) {
        let Some(message) = parse_message(line) else {
            // Never echo the line itself: it may be a URL.
            eprintln!("url resolver: dropped a malformed line ({} bytes)", line.len());
            return;
        };
        let reply_to = match &message {
            Message::Resolved { id, .. } | Message::Ok { id } | Message::Failed { id, .. } => Some(*id),
            _ => None,
        };
        if let Some(id) = reply_to {
            match self.inner.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id) {
                Some(tx) => {
                    let _ = tx.send(Some(message));
                }
                None if verbose() => eprintln!("url resolver: dropped a response for stale request {id}"),
                None => {}
            }
            return;
        }
        let event = match message {
            Message::Focus { pid, hwnd, app, .. } => ManagerEvent::Focus { pid, hwnd, app },
            Message::Ready { platform, caps } => ManagerEvent::Ready { platform, caps },
            Message::Error { code, detail } => ManagerEvent::Error { code, detail },
            _ => return,
        };
        (self.inner.on_event)(event);
    }

    fn watchdog(&self, generation: u64) {
        let mut missed = 0;
        loop {
            std::thread::sleep(PING_INTERVAL);
            if self.inner.stopped.load(Ordering::SeqCst) || self.inner.generation.load(Ordering::SeqCst) != generation {
                return;
            }
            if self.ping() {
                missed = 0;
                *self.inner.restarts.lock().unwrap_or_else(|e| e.into_inner()) = 0;
                continue;
            }
            missed += 1;
            if missed >= MAX_MISSED_PINGS {
                eprintln!("url resolver: not answering pings, restarting it");
                if let Some(child) = self.inner.child.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
                    let _ = child.kill();
                }
                return;
            }
        }
    }

    fn on_gone(&self, generation: u64) {
        if self.inner.generation.load(Ordering::SeqCst) != generation {
            return;
        }
        *self.inner.stdin.lock().unwrap_or_else(|e| e.into_inner()) = None;
        if let Some(mut child) = self.inner.child.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        self.fail_all();
        if self.inner.stopped.load(Ordering::SeqCst) || self.inner.degraded.load(Ordering::SeqCst) {
            return;
        }
        let attempt = {
            let mut restarts = self.inner.restarts.lock().unwrap_or_else(|e| e.into_inner());
            *restarts += 1;
            *restarts
        };
        if attempt > MAX_RESTARTS {
            self.inner.degraded.store(true, Ordering::SeqCst);
            (self.inner.on_event)(ManagerEvent::Degraded {
                reason: format!("Resolver failed to stay running after {MAX_RESTARTS} restart attempts."),
            });
            return;
        }
        let delay = (BASE_BACKOFF * 2u32.pow(attempt - 1)).min(MAX_BACKOFF);
        (self.inner.on_event)(ManagerEvent::Restarting { attempt, delay });
        let manager = self.clone();
        std::thread::spawn(move || {
            std::thread::sleep(delay);
            if !manager.inner.stopped.load(Ordering::SeqCst) && !manager.inner.degraded.load(Ordering::SeqCst) {
                manager.spawn_child();
                // A stop that landed between the check and the spawn found
                // no child to end: this one would be left running.
                if manager.inner.stopped.load(Ordering::SeqCst) {
                    if let Some(mut child) = manager.inner.child.lock().unwrap_or_else(|e| e.into_inner()).take() {
                        let _ = child.kill();
                        let _ = child.wait();
                    }
                }
            }
        });
    }
}

/// `[code] message` → `code`, lowercased; "unknown" without a prefix.
pub fn error_code(message: &str) -> String {
    message
        .strip_prefix('[')
        .and_then(|rest| rest.split_once(']'))
        .map(|(code, _)| code)
        .filter(|code| !code.is_empty() && code.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'))
        .map(str::to_lowercase)
        .unwrap_or_else(|| "unknown".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_codes_come_from_the_bracket_prefix() {
        assert_eq!(error_code("[no-address-bar] nothing there"), "no-address-bar");
        assert_eq!(error_code("[Agent-Timeout] x"), "agent-timeout");
        assert_eq!(error_code("plain message"), "unknown");
    }
}
