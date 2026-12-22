//! Encrypting the offline timer queue at rest: the Electron agent's
//! `queue-sealer.ts`, which uses `safeStorage`.
//!
//! The queue holds start and stop times the server accepts as when somebody
//! worked, so in plain JSON anyone could add hours with a text editor.
//! Sealed, they would have to get at the OS keyring first. That isn't proof
//! against someone determined (the same keyring holds the device token),
//! which is why the server also marks time it heard about late, but it does
//! stop the casual edit.
//!
//! The key is 32 random bytes kept in the OS keyring, one per data
//! directory; the file is ChaCha20-Poly1305 with a fresh nonce each write.

use std::path::Path;
use std::sync::OnceLock;

use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, CHACHA20_POLY1305, NONCE_LEN};
use ring::rand::{SecureRandom, SystemRandom};

const MAGIC: &[u8; 4] = b"HDQ1";
const AAD: &[u8] = b"hiday pending-timer-ops";
const KEYRING_SERVICE: &str = "io.hiday.app";

pub trait Sealer: Send + Sync {
    /// False on a machine with no keyring to encrypt with: the queue then
    /// stays plain, as the session's token does.
    fn available(&self) -> bool;
    fn seal(&self, plain: &[u8]) -> Option<Vec<u8>>;
    /// `None` for anything it didn't seal, or that was changed since.
    fn open(&self, sealed: &[u8]) -> Option<Vec<u8>>;
}

/// Sealing with a key held in memory.
pub struct KeySealer {
    key: LessSafeKey,
}

impl KeySealer {
    pub fn new(key: &[u8; 32]) -> Self {
        Self { key: LessSafeKey::new(UnboundKey::new(&CHACHA20_POLY1305, key).expect("a 32-byte key")) }
    }
}

impl Sealer for KeySealer {
    fn available(&self) -> bool {
        true
    }

    fn seal(&self, plain: &[u8]) -> Option<Vec<u8>> {
        let mut nonce = [0u8; NONCE_LEN];
        SystemRandom::new().fill(&mut nonce).ok()?;
        let mut body = plain.to_vec();
        self.key.seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce), Aad::from(AAD), &mut body).ok()?;
        Some([MAGIC.as_slice(), &nonce, &body].concat())
    }

    fn open(&self, sealed: &[u8]) -> Option<Vec<u8>> {
        let rest = sealed.strip_prefix(MAGIC.as_slice())?;
        if rest.len() < NONCE_LEN {
            return None;
        }
        let (nonce, body) = rest.split_at(NONCE_LEN);
        let mut body = body.to_vec();
        let plain = self.key.open_in_place(Nonce::try_assume_unique_for_key(nonce).ok()?, Aad::from(AAD), &mut body).ok()?;
        Some(plain.to_vec())
    }
}

/// The key from the OS keyring, made the first time. Asked once per launch:
/// a keyring that can't answer (none on this machine, or still locked)
/// leaves the queue plain for this run, and a later launch seals it.
pub struct KeyringSealer {
    account: String,
    sealer: OnceLock<Option<KeySealer>>,
}

impl KeyringSealer {
    /// One key per data directory, so a test run's scratch directory never
    /// shares one with the real install's.
    pub fn for_data_dir(data_dir: &Path) -> Self {
        Self { account: format!("pending-timer-ops-key:{}", data_dir.display()), sealer: OnceLock::new() }
    }

    fn inner(&self) -> Option<&KeySealer> {
        self.sealer
            .get_or_init(|| match key_from_keyring(&self.account) {
                Ok(key) => Some(KeySealer::new(&key)),
                Err(e) => {
                    eprintln!("the offline timer queue stays unencrypted this run: {e}");
                    None
                }
            })
            .as_ref()
    }
}

impl Sealer for KeyringSealer {
    fn available(&self) -> bool {
        self.inner().is_some()
    }

    fn seal(&self, plain: &[u8]) -> Option<Vec<u8>> {
        self.inner()?.seal(plain)
    }

    fn open(&self, sealed: &[u8]) -> Option<Vec<u8>> {
        self.inner()?.open(sealed)
    }
}

fn key_from_keyring(account: &str) -> Result<[u8; 32], String> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, account).map_err(|e| e.to_string())?;
    match entry.get_password() {
        Ok(hex) => decode_hex(&hex).ok_or_else(|| "the queue key in the keyring is unreadable".to_owned()),
        // Only a key that isn't there is made: one the keyring can't hand
        // over right now (locked) must not be replaced, or the queue sealed
        // with it could never be opened again.
        Err(keyring::Error::NoEntry) => {
            let mut key = [0u8; 32];
            SystemRandom::new().fill(&mut key).map_err(|_| "no randomness".to_owned())?;
            entry.set_password(&encode_hex(&key)).map_err(|e| e.to_string())?;
            Ok(key)
        }
        Err(e) => Err(e.to_string()),
    }
}

fn encode_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn decode_hex(text: &str) -> Option<[u8; 32]> {
    let text = text.trim();
    if text.len() != 64 {
        return None;
    }
    let mut key = [0u8; 32];
    for (i, byte) in key.iter_mut().enumerate() {
        *byte = u8::from_str_radix(text.get(i * 2..i * 2 + 2)?, 16).ok()?;
    }
    Some(key)
}

static INSTALLED: OnceLock<Box<dyn Sealer>> = OnceLock::new();

/// The app's sealer, set once at start. Tests never set one: their queues
/// stay plain JSON, which they read and write directly.
pub fn install(sealer: Box<dyn Sealer>) {
    let _ = INSTALLED.set(sealer);
}

pub fn installed() -> Option<&'static dyn Sealer> {
    INSTALLED.get().map(|s| s.as_ref())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_what_it_sealed_and_nothing_changed_or_foreign() {
        let sealer = KeySealer::new(&[7; 32]);
        let sealed = sealer.seal(b"[{\"type\":\"start\"}]").unwrap();
        assert!(sealed.starts_with(MAGIC));
        assert_eq!(sealer.open(&sealed).as_deref(), Some(b"[{\"type\":\"start\"}]".as_slice()));
        assert_ne!(sealer.seal(b"same").unwrap(), sealer.seal(b"same").unwrap(), "a fresh nonce each time");
        let mut changed = sealed.clone();
        *changed.last_mut().unwrap() ^= 1;
        assert_eq!(sealer.open(&changed), None);
        assert_eq!(KeySealer::new(&[8; 32]).open(&sealed), None, "another key");
        assert_eq!(sealer.open(b"[]"), None, "plain JSON");
        assert_eq!(sealer.open(b"HDQ1"), None);
    }

    #[test]
    fn the_key_round_trips_through_its_text_form() {
        let key: [u8; 32] = std::array::from_fn(|i| (i * 9) as u8);
        assert_eq!(decode_hex(&encode_hex(&key)), Some(key));
        assert_eq!(decode_hex("zz"), None);
    }
}
