//! Starting the timer when the computer comes on — the counterpart of
//! `auto-start.ts` and its keys in `setup-state.ts`. Once per power-on and
//! once per day, for someone who left it on in Preferences: the occasion is
//! spent as the decision is taken, so a start declined (a timer already
//! running, a question waiting) isn't offered again until the next one.

use std::path::Path;

const SETUP_STATE_FILE: &str = "setup-state.json";
/// Without an exact boot id, two readings of "booted at" taken a while
/// apart drift by rounding and clock adjustments; within this, same boot.
const SAME_BOOT_TOLERANCE_MS: i64 = 2 * 60 * 1000;

#[derive(Debug, Clone, PartialEq)]
pub struct Input {
    pub enabled: bool,
    pub boot: Option<String>,
    pub last_boot: Option<String>,
    pub today: String,
    pub last_day: Option<String>,
    pub signed_in: bool,
    pub timer_running: bool,
    pub awaiting_idle_answer: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    Start,
    /// The occasion came but nothing should start: used up all the same.
    Spend,
    Wait,
}

pub fn decide(input: &Input) -> Decision {
    if !input.enabled || !input.signed_in {
        return Decision::Wait;
    }
    let new_day = input.last_day.as_deref() != Some(input.today.as_str());
    let new_boot = input.boot.as_deref().is_some_and(|boot| !is_same_boot(boot, input.last_boot.as_deref()));
    if !new_day && !new_boot {
        return Decision::Wait;
    }
    if input.timer_running || input.awaiting_idle_answer {
        return Decision::Spend;
    }
    Decision::Start
}

/// `id:<boot id>` where the OS has one, else `at:<when it booted, ms>`.
pub fn boot_identity() -> Option<String> {
    #[cfg(target_os = "linux")]
    if let Some(id) = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok().map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()) {
        return Some(format!("id:{id}"));
    }
    #[cfg(windows)]
    if let Some(id) = crate::win::boot_id() {
        return Some(id);
    }
    #[cfg(target_os = "macos")]
    if let Some(id) = crate::mac::boot_id() {
        return Some(id);
    }
    let uptime = uptime_seconds()?;
    Some(format!("at:{}", (chrono::Utc::now().timestamp_millis() as f64 - uptime * 1000.0).round() as i64))
}

fn uptime_seconds() -> Option<f64> {
    #[cfg(windows)]
    {
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetTickCount64() -> u64;
        }
        // SAFETY: plain call. Counts sleep too, as Node's os.uptime() does there.
        return Some(unsafe { GetTickCount64() } as f64 / 1000.0);
    }
    #[cfg(not(windows))]
    std::fs::read_to_string("/proc/uptime").ok()?.split_whitespace().next()?.parse().ok()
    // (macOS has no /proc: with kern.bootsessionuuid unreadable there is no fallback.)
}

pub fn is_same_boot(boot: &str, remembered: Option<&str>) -> bool {
    let Some(remembered) = remembered else { return false };
    if boot.starts_with("id:") || remembered.starts_with("id:") {
        return boot == remembered;
    }
    match (boot.strip_prefix("at:").and_then(|a| a.parse::<i64>().ok()), remembered.strip_prefix("at:").and_then(|b| b.parse::<i64>().ok())) {
        (Some(a), Some(b)) => (a - b).abs() <= SAME_BOOT_TOLERANCE_MS,
        _ => false,
    }
}

/// The machine's calendar day. Main's Electron keys this by the machine's
/// day while totals use the organisation's; kept as main has it.
pub fn local_day() -> String {
    crate::localtime::now().format("%Y-%m-%d").to_string()
}

fn read_state(data_dir: &Path) -> serde_json::Value {
    std::fs::read(data_dir.join(SETUP_STATE_FILE))
        .ok()
        .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
        .filter(serde_json::Value::is_object)
        .unwrap_or_else(|| serde_json::json!({}))
}

fn update_state(data_dir: &Path, change: impl FnOnce(&mut serde_json::Value)) {
    let mut state = read_state(data_dir);
    change(&mut state);
    if let Err(e) = crate::write_atomic(&data_dir.join(SETUP_STATE_FILE), state.to_string().as_bytes()) {
        eprintln!("could not save the setup state: {e}");
    }
}

/// Off unless switched on, for the preview: on by default (as Electron is)
/// it would start a timer beside the Electron app's and track the person
/// twice. At cutover the default returns to on.
pub fn enabled(data_dir: &Path) -> bool {
    read_state(data_dir).get("autoStartTimer").and_then(serde_json::Value::as_bool) == Some(true)
}

pub fn set_enabled(data_dir: &Path, on: bool) {
    update_state(data_dir, |s| s["autoStartTimer"] = on.into());
}

/// Decides for this power-on and day, spending the occasion unless it's
/// `Wait`, in one write. `true` when the timer should start now.
pub fn due(data_dir: &Path, signed_in: bool, timer_running: bool, awaiting_idle_answer: bool) -> bool {
    let state = read_state(data_dir);
    let text = |key: &str| state.get(key).and_then(|v| v.as_str()).map(str::to_owned);
    let input = Input {
        enabled: enabled(data_dir),
        boot: boot_identity(),
        last_boot: text("lastAutoStartedBoot"),
        today: local_day(),
        last_day: text("lastAutoStartedDay"),
        signed_in,
        timer_running,
        awaiting_idle_answer,
    };
    let decision = decide(&input);
    if decision != Decision::Wait {
        update_state(data_dir, |s| {
            // An unknown boot leaves the remembered one as it was.
            if let Some(boot) = &input.boot {
                s["lastAutoStartedBoot"] = boot.clone().into();
            }
            s["lastAutoStartedDay"] = input.today.clone().into();
        });
    }
    decision == Decision::Start
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input() -> Input {
        Input {
            enabled: true,
            boot: Some("id:b2".into()),
            last_boot: Some("id:b1".into()),
            today: "2026-11-11".into(),
            last_day: Some("2026-11-11".into()),
            signed_in: true,
            timer_running: false,
            awaiting_idle_answer: false,
        }
    }

    #[test]
    fn starts_on_a_new_power_on_or_a_new_day() {
        assert_eq!(decide(&input()), Decision::Start);
        assert_eq!(decide(&Input { boot: Some("id:b1".into()), last_day: Some("2026-11-10".into()), ..input() }), Decision::Start);
    }

    #[test]
    fn waits_within_the_same_power_on_and_day_or_when_off_or_signed_out() {
        assert_eq!(decide(&Input { boot: Some("id:b1".into()), ..input() }), Decision::Wait);
        assert_eq!(decide(&Input { enabled: false, ..input() }), Decision::Wait);
        assert_eq!(decide(&Input { signed_in: false, ..input() }), Decision::Wait);
        assert_eq!(decide(&Input { boot: None, ..input() }), Decision::Wait, "an unknown boot is not a new one");
    }

    #[test]
    fn spends_the_occasion_when_something_already_runs_or_asks() {
        assert_eq!(decide(&Input { timer_running: true, ..input() }), Decision::Spend);
        assert_eq!(decide(&Input { awaiting_idle_answer: true, ..input() }), Decision::Spend);
    }

    #[test]
    fn boots_compare_by_id_or_within_two_minutes_and_never_across_kinds() {
        assert!(is_same_boot("id:a", Some("id:a")));
        assert!(!is_same_boot("id:a", Some("id:b")));
        assert!(is_same_boot("at:1000000", Some("at:1090000")));
        assert!(!is_same_boot("at:1000000", Some("at:1200001")));
        assert!(!is_same_boot("id:a", Some("at:1")));
        assert!(!is_same_boot("at:1", None));
    }

    #[test]
    fn due_spends_the_occasion_once_and_keeps_other_setup_state() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(SETUP_STATE_FILE), r#"{"waylandScreenshotGranted":true}"#).unwrap();
        assert!(!due(dir.path(), true, false, false), "off by default while it's a preview");
        set_enabled(dir.path(), true);
        assert!(due(dir.path(), true, false, false));
        assert!(!due(dir.path(), true, false, false), "the same power-on and day again");
        assert_eq!(read_state(dir.path())["waylandScreenshotGranted"], true);
        set_enabled(dir.path(), false);
        assert!(!enabled(dir.path()));
    }
}
