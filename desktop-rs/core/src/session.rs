//! The stored device session — the counterpart of `auth-store.ts`. The
//! device token goes to the OS keyring (Secret Service / Credential
//! Manager / Keychain); when no keyring is available (e.g. a Linux machine
//! with no keyring daemon) it falls back to the session file, like the
//! Electron agent's plaintext fallback, rather than failing to sign in.

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::api::PairedDevice;

const SESSION_FILE_NAME: &str = "session.json";
const KEYRING_SERVICE: &str = "io.hiday.app";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub email: String,
    pub name: String,
    pub organisation_name: String,
    pub device_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub organisation_id: Option<String>,
    #[serde(skip)]
    pub device_token: String,
}

impl Session {
    /// Who queued data belongs to: one person in one organisation
    /// (`sessionOwner` in the Electron agent). One Device serves everybody
    /// on a machine, so a device token says nothing about who was at the
    /// keyboard; everything queued is stamped with this, and only what
    /// matches whoever is signed in now is ever sent.
    pub fn owner(&self) -> String {
        match (&self.user_id, &self.organisation_id) {
            (Some(user), Some(org)) => format!("user:{user}|org:{org}"),
            // A session saved before pairing returned ids; the next login stores them.
            _ => format!("email:{}|orgName:{}", self.email.to_lowercase(), self.organisation_name),
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionFile {
    #[serde(flatten)]
    session: Session,
    /// Only present when the keyring was unavailable at save time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_token: Option<String>,
}

impl From<PairedDevice> for Session {
    fn from(d: PairedDevice) -> Self {
        Session {
            email: d.email,
            name: d.name,
            organisation_name: d.organisation_name,
            device_id: d.device_id,
            user_id: d.user_id,
            organisation_id: d.organisation_id,
            device_token: d.device_token,
        }
    }
}

/// Where the token lives, so tests can run without a keyring.
pub trait SecretStore: Send + Sync {
    fn set(&self, account: &str, secret: &str) -> Result<(), String>;
    fn get(&self, account: &str) -> Option<String>;
    fn delete(&self, account: &str);
}

pub struct OsKeyring;

impl SecretStore for OsKeyring {
    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        keyring::Entry::new(KEYRING_SERVICE, account)
            .and_then(|e| e.set_password(secret))
            .map_err(|e| e.to_string())
    }

    fn get(&self, account: &str) -> Option<String> {
        keyring::Entry::new(KEYRING_SERVICE, account).ok()?.get_password().ok()
    }

    fn delete(&self, account: &str) {
        if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, account) {
            let _ = entry.delete_credential();
        }
    }
}

pub struct SessionStore<S: SecretStore = OsKeyring> {
    dir: PathBuf,
    secrets: S,
}

impl SessionStore<OsKeyring> {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self::with_secrets(dir, OsKeyring)
    }
}

impl<S: SecretStore> SessionStore<S> {
    pub fn with_secrets(dir: impl Into<PathBuf>, secrets: S) -> Self {
        Self { dir: dir.into(), secrets }
    }

    fn path(&self) -> PathBuf {
        self.dir.join(SESSION_FILE_NAME)
    }

    /// `None` sends the person to the login view, which can pair again — so
    /// any unreadable state (missing file, bad JSON, lost keyring entry)
    /// reads as "no session" rather than an error.
    pub fn load(&self) -> Option<Session> {
        let file: SessionFile = serde_json::from_slice(&fs::read(self.path()).ok()?).ok()?;
        let token = match file.device_token {
            Some(token) => token,
            None => self.secrets.get(&file.session.device_id)?,
        };
        Some(Session { device_token: token, ..file.session })
    }

    pub fn save(&self, session: &Session) -> std::io::Result<()> {
        let in_keyring = self.secrets.set(&session.device_id, &session.device_token);
        if let Err(err) = &in_keyring {
            eprintln!("keyring unavailable, storing the device token in the session file: {err}");
        }
        let file = SessionFile {
            session: session.clone(),
            device_token: in_keyring.is_err().then(|| session.device_token.clone()),
        };
        fs::create_dir_all(&self.dir)?;
        write_private(&self.path(), &serde_json::to_vec_pretty(&file)?)
    }

    pub fn clear(&self) {
        if let Some(session) = self.load() {
            self.secrets.delete(&session.device_id);
        }
        let _ = fs::remove_file(self.path());
    }
}

/// Writes a file only the current user can read (it may hold the token).
fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path)?;
        f.write_all(bytes)
    }
    #[cfg(not(unix))]
    fs::write(path, bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Mutex;

    #[derive(Default)]
    struct FakeKeyring {
        entries: Mutex<HashMap<String, String>>,
        broken: bool,
    }

    impl SecretStore for FakeKeyring {
        fn set(&self, account: &str, secret: &str) -> Result<(), String> {
            if self.broken {
                return Err("no keyring daemon".into());
            }
            self.entries.lock().unwrap().insert(account.into(), secret.into());
            Ok(())
        }
        fn get(&self, account: &str) -> Option<String> {
            self.entries.lock().unwrap().get(account).cloned()
        }
        fn delete(&self, account: &str) {
            self.entries.lock().unwrap().remove(account);
        }
    }

    fn session() -> Session {
        Session {
            email: "a@b.c".into(),
            name: "Ada".into(),
            organisation_name: "Onja".into(),
            device_id: "dev-1".into(),
            user_id: Some("u1".into()),
            organisation_id: Some("o1".into()),
            device_token: "secret-token".into(),
        }
    }

    #[test]
    fn token_goes_to_the_keyring_not_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let store = SessionStore::with_secrets(dir.path(), FakeKeyring::default());
        store.save(&session()).unwrap();
        let on_disk = fs::read_to_string(dir.path().join(SESSION_FILE_NAME)).unwrap();
        assert!(!on_disk.contains("secret-token"));
        assert_eq!(store.load(), Some(session()));
    }

    #[test]
    fn falls_back_to_the_file_without_a_keyring() {
        let dir = tempfile::tempdir().unwrap();
        let store = SessionStore::with_secrets(dir.path(), FakeKeyring { broken: true, ..Default::default() });
        store.save(&session()).unwrap();
        assert_eq!(store.load(), Some(session()));
    }

    #[test]
    fn clear_and_unreadable_state_read_as_no_session() {
        let dir = tempfile::tempdir().unwrap();
        let store = SessionStore::with_secrets(dir.path(), FakeKeyring::default());
        assert_eq!(store.load(), None);
        store.save(&session()).unwrap();
        store.clear();
        assert_eq!(store.load(), None);
        fs::write(dir.path().join(SESSION_FILE_NAME), "not json").unwrap();
        assert_eq!(store.load(), None);
    }
}
