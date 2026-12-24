//! One running agent per person — the counterpart of Electron's
//! `requestSingleInstanceLock`. Two would each track: two timers' worth of
//! samples, screenshots and heartbeats from one machine.
//!
//! The first instance holds an exclusive lock on a lock file for as long as
//! it runs (the OS releases it however the process ends, so a crash never
//! leaves a stale lock) and listens beside it: a Unix socket, or on Windows
//! a loopback port written to a file. A later launch finds the lock taken,
//! asks the first to show its window, and exits.

use std::fs::File;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};

#[cfg(unix)]
use std::os::unix::net::{UnixListener as Listener, UnixStream};
#[cfg(windows)]
use std::net::{TcpListener as Listener, TcpStream};

pub const SHOW: &str = "show";

pub enum Claim {
    /// This is the first: keep `lock` alive; messages arrive on `listener`.
    First { lock: File, listener: Option<Listener> },
    /// Another is running and was told `message`.
    Second,
}

/// A debug build runs beside an installed one: on Linux both use the same
/// runtime directory, so the names differ too (as `data_dir` does).
fn file(extension: &str) -> String {
    format!("{}.{extension}", if cfg!(debug_assertions) { "hiday-dev" } else { "hiday" })
}

/// Where the lock and socket live: the per-user runtime directory, else
/// the data directory.
pub fn dir(data_dir: &Path) -> PathBuf {
    std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from).filter(|d| d.is_dir()).unwrap_or_else(|| data_dir.to_path_buf())
}

#[cfg(unix)]
fn connect(dir: &Path) -> Option<UnixStream> {
    UnixStream::connect(dir.join(file("sock"))).ok()
}

#[cfg(windows)]
fn connect(dir: &Path) -> Option<TcpStream> {
    let port: u16 = std::fs::read_to_string(dir.join(file("port"))).ok()?.trim().parse().ok()?;
    TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), std::time::Duration::from_millis(500)).ok()
}

#[cfg(unix)]
fn bind(dir: &Path) -> std::io::Result<Listener> {
    // Ours now, so any socket file left is from an instance that's gone.
    let socket = dir.join(file("sock"));
    let _ = std::fs::remove_file(&socket);
    Listener::bind(&socket)
}

#[cfg(windows)]
fn bind(dir: &Path) -> std::io::Result<Listener> {
    let listener = Listener::bind(("127.0.0.1", 0))?;
    crate::write_atomic(&dir.join(file("port")), listener.local_addr()?.port().to_string().as_bytes())?;
    Ok(listener)
}

pub fn claim(dir: &Path, message: &str) -> std::io::Result<Claim> {
    claim_waiting(dir, message, std::time::Duration::ZERO)
}

/// As `claim`, but waits up to `wait` for the lock to come free first: a
/// copy relaunched after a crash starts while the one it replaces is still
/// exiting, and must take over rather than hand over to it.
pub fn claim_waiting(dir: &Path, message: &str, wait: std::time::Duration) -> std::io::Result<Claim> {
    std::fs::create_dir_all(dir)?;
    let lock = File::options().create(true).truncate(false).write(true).open(dir.join(file("lock")))?;
    let until = std::time::Instant::now() + wait;
    let mut taken = lock.try_lock();
    while matches!(taken, Err(std::fs::TryLockError::WouldBlock)) && std::time::Instant::now() < until {
        std::thread::sleep(std::time::Duration::from_millis(100));
        taken = lock.try_lock();
    }
    match taken {
        Ok(()) => {}
        Err(std::fs::TryLockError::WouldBlock) => {
            // Best effort: the first may still be starting up its listener.
            for _ in 0..20 {
                if let Some(mut stream) = connect(dir) {
                    let _ = writeln!(stream, "{message}");
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            return Ok(Claim::Second);
        }
        Err(std::fs::TryLockError::Error(e)) => return Err(e),
    }
    let listener = bind(dir).map_err(|e| eprintln!("single instance: nothing for a second launch to reach: {e}")).ok();
    Ok(Claim::First { lock, listener })
}

/// Calls `on_message` with each line a later launch sends, on its own thread.
pub fn listen(listener: Listener, on_message: impl Fn(String) + Send + 'static) {
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            for line in BufReader::new(stream).lines().map_while(Result::ok) {
                on_message(line);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_second_claim_reaches_the_first_and_the_lock_frees_when_it_ends() {
        let dir = tempfile::tempdir().unwrap();
        let Claim::First { lock, listener } = claim(dir.path(), SHOW).unwrap() else { panic!("first") };
        let (tx, rx) = std::sync::mpsc::channel();
        listen(listener.unwrap(), move |m| tx.send(m).unwrap());
        assert!(matches!(claim(dir.path(), SHOW).unwrap(), Claim::Second));
        assert_eq!(rx.recv_timeout(std::time::Duration::from_secs(2)).unwrap(), SHOW);
        drop(lock);
        assert!(matches!(claim(dir.path(), SHOW).unwrap(), Claim::First { .. }), "a crashed first leaves nothing stale");
    }
}
