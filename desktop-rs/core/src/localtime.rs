//! The machine's local time, never panicking.
//!
//! chrono's `Local` unwraps the OS's zone rules. On Windows those come from
//! GetTimeZoneInformationForYear, and when that fails (it does under Wine)
//! the panic kills whichever thread asked: the UI's, as easily as any. So
//! on Windows the zone is the system's IANA name read through chrono-tz,
//! the same tables the organisation's day already uses. Only if that is
//! missing does it fall back to the zone's current offset, then UTC.
//! Elsewhere `Local` reads the tz database and is used as is.

#[cfg(windows)]
use chrono::Offset;
use chrono::{DateTime, FixedOffset, NaiveDate, NaiveDateTime, TimeZone, Utc};

/// The system's zone as chrono-tz knows it, looked up at most once a minute
/// (a laptop that travels changes zone while the app runs).
#[cfg(windows)]
pub fn system_zone() -> Option<chrono_tz::Tz> {
    use std::sync::Mutex;
    use std::time::{Duration, Instant};
    static CACHE: Mutex<Option<(Instant, Option<chrono_tz::Tz>)>> = Mutex::new(None);
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((at, zone)) = *cache {
        if at.elapsed() < Duration::from_secs(60) {
            return zone;
        }
    }
    let zone = iana_time_zone::get_timezone().ok().and_then(|name| name.parse().ok());
    *cache = Some((Instant::now(), zone));
    zone
}

/// The machine's offset from UTC at an instant.
pub fn offset_at(utc: &NaiveDateTime) -> FixedOffset {
    #[cfg(windows)]
    {
        if let Some(zone) = system_zone() {
            return zone.offset_from_utc_datetime(utc).fix();
        }
        crate::win::current_utc_offset_seconds().and_then(FixedOffset::east_opt).unwrap_or_else(|| Utc.fix())
    }
    #[cfg(not(windows))]
    chrono::Local.offset_from_utc_datetime(utc)
}

/// An instant in the machine's local time.
pub fn to_local<Tz: TimeZone>(at: &DateTime<Tz>) -> DateTime<FixedOffset> {
    let utc = at.naive_utc();
    utc.and_utc().with_timezone(&offset_at(&utc))
}

pub fn now() -> DateTime<FixedOffset> {
    to_local(&Utc::now())
}

/// The local calendar day of an instant.
pub fn date_at(at_ms: i64) -> Option<NaiveDate> {
    Some(to_local(&DateTime::<Utc>::from_timestamp_millis(at_ms)?).date_naive())
}

/// Local midnight starting the day that holds `at_ms`, in epoch ms. On a
/// day that begins in a DST gap, the first moment that exists.
pub fn start_of_day_ms(at_ms: i64) -> Option<i64> {
    let midnight = date_at(at_ms)?.and_hms_opt(0, 0, 0)?;
    #[cfg(windows)]
    {
        if let Some(zone) = system_zone() {
            return crate::day::start_of_day_in_zone(at_ms, zone);
        }
        // An hour either side covers any DST shift at midnight.
        let guess = midnight - offset_at(&midnight).fix();
        Some(guess.and_utc().timestamp_millis())
    }
    #[cfg(not(windows))]
    chrono::Local.from_local_datetime(&midnight).earliest().map(|d| d.timestamp_millis())
}

/// A time of day as this machine writes it: "18:05", or "06:05 PM".
pub fn clock(at: &DateTime<FixedOffset>) -> String {
    use std::sync::OnceLock;
    static TWELVE_HOUR: OnceLock<bool> = OnceLock::new();
    // Tests read the same everywhere.
    clock_as(at, !cfg!(test) && *TWELVE_HOUR.get_or_init(twelve_hour))
}

fn clock_as(at: &DateTime<FixedOffset>, twelve_hour: bool) -> String {
    at.format(if twelve_hour { "%I:%M %p" } else { "%H:%M" }).to_string()
}

#[cfg(target_os = "macos")]
fn twelve_hour() -> bool {
    crate::mac::twelve_hour_clock()
}
#[cfg(windows)]
fn twelve_hour() -> bool {
    crate::win::twelve_hour_clock()
}
#[cfg(not(any(windows, target_os = "macos")))]
fn twelve_hour() -> bool {
    let locale = ["LC_ALL", "LC_TIME", "LANG"].iter().filter_map(|k| std::env::var(k).ok()).find(|v| !v.is_empty());
    twelve_hour_locale(locale.as_deref().unwrap_or_default())
}

/// Whether a POSIX locale ("en_US.UTF-8") writes a 12-hour clock.
#[cfg_attr(any(windows, target_os = "macos"), allow(dead_code))]
fn twelve_hour_locale(locale: &str) -> bool {
    let name = locale.split(['.', '@']).next().unwrap_or_default();
    let (language, region) = name.split_once('_').unwrap_or((name, ""));
    match language {
        "en" => matches!(region, "US" | "CA" | "AU" | "NZ" | "IN" | "PH" | "PK" | "SG" | "HK"),
        "hi" | "bn" | "ar" | "ko" => true,
        "es" => matches!(region, "US" | "MX" | "CO"),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn times_follow_the_machines_clock() {
        let at = chrono::DateTime::parse_from_rfc3339("2026-12-23T18:05:00+03:00").unwrap();
        assert_eq!(super::clock_as(&at, false), "18:05");
        assert_eq!(super::clock_as(&at, true), "06:05 PM");
        assert!(super::twelve_hour_locale("en_US.UTF-8") && !super::twelve_hour_locale("en_GB.UTF-8"));
        assert!(!super::twelve_hour_locale("fr_FR@euro") && !super::twelve_hour_locale("C.UTF-8") && !super::twelve_hour_locale(""));
    }

    #[test]
    fn local_midnight_is_within_a_day_before() {
        let at = 1_762_900_000_000; // 2025-11-11T22:26:40Z
        let start = super::start_of_day_ms(at).unwrap();
        assert!(start <= at && at - start < 25 * 3_600_000, "{start} vs {at}");
        assert_eq!(super::date_at(start), super::date_at(at));
    }
}
