//! Opening a SQLite file that may be damaged — Electron's 121f6e51.
//!
//! A file that isn't a database (a torn write, a disk that lied) failed every
//! launch, for good: the queue fell back to memory each time and lost what
//! it held at every quit, and website capture never came on. A corrupt file
//! is deleted, with its WAL and shared-memory files, and started afresh; any
//! other failure leaves the file alone, since it says nothing about it.

use std::path::{Path, PathBuf};

/// Whether `error` says the file itself is unusable.
pub fn is_corrupt(error: &rusqlite::Error) -> bool {
    matches!(
        error.sqlite_error_code(),
        Some(rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase)
    )
}

/// The file and its WAL companions.
fn files_of(path: &Path) -> [PathBuf; 3] {
    let with = |suffix: &str| PathBuf::from(format!("{}{suffix}", path.display()));
    [path.to_path_buf(), with("-wal"), with("-shm")]
}

/// Opens `path` with `open`; when it's corrupt, deletes it (and `extra`,
/// such as a folder of blobs its rows point at) and opens a fresh one.
pub fn open_recovering<T>(path: &Path, extra: &[PathBuf], open: impl Fn(&Path) -> rusqlite::Result<T>) -> rusqlite::Result<T> {
    match open(path) {
        Err(e) if is_corrupt(&e) => {
            eprintln!("{} is not a usable database ({e}); starting it afresh", path.display());
            for file in files_of(path) {
                let _ = std::fs::remove_file(file);
            }
            for other in extra {
                let _ = std::fs::remove_dir_all(other).or_else(|_| std::fs::remove_file(other));
            }
            open(path)
        }
        other => other,
    }
}
