//! One running agent per person — the counterpart of Electron's
//! `requestSingleInstanceLock`. Two would each track: two timers' worth of
//! samples, screenshots and heartbeats from one machine.
//!
//! The first instance holds an exclusive `flock` on a lock file for as long
//! as it runs (the kernel releases it however the process ends, so a crash
//! never leaves a stale lock) and listens on a socket beside it. A later
//! launch finds the lock taken, asks the first to show its window, and
//! exits.
#![cfg(unix)]

use std::fs::File;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::io::AsRawFd;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};

pub const SHOW: &str = "show";

pub enum Claim {
    /// This is the first: keep `lock` alive; messages arrive on `listener`.
    First { lock: File, listener: Option<UnixListener> },
    /// Another is running and was told `message`.
    Second,
}

/// Where the lock and socket live: the per-user runtime directory, else
/// the data directory.
pub fn dir(data_dir: &Path) -> PathBuf {
    std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from).filter(|d| d.is_dir()).unwrap_or_else(|| data_dir.to_path_buf())
}

pub fn claim(dir: &Path, message: &str) -> std::io::Result<Claim> {
    std::fs::create_dir_all(dir)?;
    let lock = File::create(dir.join("hiday.lock"))?;
    // SAFETY: flock on a descriptor this function owns; non-blocking.
    if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        let err = std::io::Error::last_os_error();
        if err.kind() != std::io::ErrorKind::WouldBlock {
            return Err(err);
        }
        // Best effort: the first may still be starting up its listener.
        for _ in 0..20 {
            if let Ok(mut stream) = UnixStream::connect(dir.join("hiday.sock")) {
                let _ = writeln!(stream, "{message}");
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        return Ok(Claim::Second);
    }
    // Ours now, so any socket file left is from an instance that's gone.
    let socket = dir.join("hiday.sock");
    let _ = std::fs::remove_file(&socket);
    let listener = UnixListener::bind(&socket).map_err(|e| eprintln!("single instance: no socket for a second launch to reach: {e}")).ok();
    Ok(Claim::First { lock, listener })
}

/// Calls `on_message` with each line a later launch sends, on its own thread.
pub fn listen(listener: UnixListener, on_message: impl Fn(String) + Send + 'static) {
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
