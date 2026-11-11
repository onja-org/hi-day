//! The organisation's day — the counterpart of `day-boundary.ts`. Totals,
//! the midnight split and the cached day all count from when the day began
//! where the organisation is, which the server counts from too; a laptop
//! in another zone must draw the same line, not its own midnight.

use chrono::{Datelike, Local, NaiveDate, TimeZone, Timelike, Utc};
use chrono_tz::Tz;

/// The zone's wall clock at `at_ms`, read as if it were UTC (`readClockAsUtc`).
fn clock_as_utc(at_ms: i64, zone: Tz) -> Option<i64> {
    let local = zone.timestamp_millis_opt(at_ms).single()?;
    let wall = NaiveDate::from_ymd_opt(local.year(), local.month(), local.day())?
        .and_hms_opt(local.hour() % 24, local.minute(), local.second())?;
    Some(wall.and_utc().timestamp_millis())
}

/// When `at`'s day began in `zone`, found the way the backend finds it: by
/// correcting a guess twice. Where a zone skips its own midnight this lands
/// an hour early — deliberately, to match the server, not to fix it here.
pub fn start_of_day_in_zone(at_ms: i64, zone: Tz) -> Option<i64> {
    let local = zone.timestamp_millis_opt(at_ms).single()?;
    let wanted = NaiveDate::from_ymd_opt(local.year(), local.month(), local.day())?.and_hms_opt(0, 0, 0)?.and_utc().timestamp_millis();
    let mut guess = wanted;
    for _ in 0..2 {
        guess += wanted - clock_as_utc(guess, zone)?;
    }
    Some(guess)
}

fn zone_of(zone: Option<&str>) -> Option<Tz> {
    zone?.parse().ok()
}

fn start_of_local_day(at_ms: i64) -> i64 {
    let Some(at) = Local.timestamp_millis_opt(at_ms).single() else { return at_ms };
    at.date_naive()
        .and_hms_opt(0, 0, 0)
        .and_then(|midnight| Local.from_local_datetime(&midnight).earliest())
        .map_or(at_ms, |d| d.timestamp_millis())
}

/// The organisation's day start; the machine's midnight when its zone is
/// unknown or unreadable — all an agent that never reached anybody can draw.
pub fn start_of_day(at_ms: i64, zone: Option<&str>) -> i64 {
    zone_of(zone).and_then(|z| start_of_day_in_zone(at_ms, z)).unwrap_or_else(|| start_of_local_day(at_ms))
}

/// `YYYY-MM-DD` of the organisation's calendar day, for stamping what's cached.
pub fn day_key(at_ms: i64, zone: Option<&str>) -> String {
    match zone_of(zone).and_then(|z| z.timestamp_millis_opt(at_ms).single().map(|d| d.date_naive())) {
        Some(date) => date.format("%Y-%m-%d").to_string(),
        None => Local.timestamp_millis_opt(at_ms).single().map_or_else(
            || Utc.timestamp_millis_opt(at_ms).single().map(|d| d.format("%Y-%m-%d").to_string()).unwrap_or_default(),
            |d| d.format("%Y-%m-%d").to_string(),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ms(iso: &str) -> i64 {
        chrono::DateTime::parse_from_rfc3339(iso).unwrap().timestamp_millis()
    }
    fn iso(ms: i64) -> String {
        crate::idle::iso_from_ms(ms)
    }
    fn zone(name: &str) -> Tz {
        name.parse().unwrap()
    }

    // An Antananarivo organisation (UTC+3) on a Berlin laptop (UTC+1).
    #[test]
    fn agrees_with_berlin_before_the_organisations_day_rolls_over_and_parts_after() {
        let eleven_pm_berlin = ms("2026-11-09T22:00:00.000Z");
        assert_eq!(iso(start_of_day_in_zone(eleven_pm_berlin, zone("Indian/Antananarivo")).unwrap()), "2026-11-09T21:00:00.000Z");
        assert_eq!(iso(start_of_day_in_zone(eleven_pm_berlin, zone("Europe/Berlin")).unwrap()), "2026-11-08T23:00:00.000Z");
    }

    #[test]
    fn finds_midnight_on_the_days_the_clocks_change() {
        let forward = start_of_day_in_zone(ms("2026-03-29T12:00:00.000Z"), zone("Europe/Berlin")).unwrap();
        assert_eq!(iso(forward), "2026-03-28T23:00:00.000Z");
        let back = start_of_day_in_zone(ms("2026-10-25T12:00:00.000Z"), zone("Europe/Berlin")).unwrap();
        assert_eq!(iso(back), "2026-10-24T22:00:00.000Z");
        let next = start_of_day_in_zone(ms("2026-10-26T12:00:00.000Z"), zone("Europe/Berlin")).unwrap();
        assert_eq!((next - back) / 3_600_000, 25, "a long day is never skipped");
    }

    // Chile springs forward at its own midnight: there is no 00:00 that day.
    #[test]
    fn lands_an_hour_early_where_a_zone_skips_its_midnight_as_the_backend_does() {
        let start = start_of_day_in_zone(ms("2026-09-06T15:00:00.000Z"), zone("America/Santiago")).unwrap();
        let wall = zone("America/Santiago").timestamp_millis_opt(start).unwrap();
        assert_eq!(wall.format("%d/%m/%Y, %H:%M:%S").to_string(), "05/09/2026, 23:00:00");
    }

    #[test]
    fn never_lands_in_the_future_or_more_than_a_day_back() {
        let at = ms("2026-11-10T07:30:00.000Z");
        for name in ["Pacific/Kiritimati", "Pacific/Pago_Pago", "Asia/Kathmandu", "America/St_Johns", "UTC"] {
            let start = start_of_day_in_zone(at, zone(name)).unwrap();
            assert!(start <= at && at - start < 25 * 3_600_000, "{name}");
        }
    }

    #[test]
    fn follows_the_organisation_when_its_zone_is_known_and_the_machine_otherwise() {
        let at = ms("2026-11-09T22:00:00.000Z");
        assert_eq!(iso(start_of_day(at, Some("Indian/Antananarivo"))), "2026-11-09T21:00:00.000Z");
        assert_eq!(start_of_day(at, None), start_of_local_day(at));
        assert_eq!(start_of_day(at, Some("Mars/Olympus")), start_of_local_day(at), "an unreadable zone falls back, never fails");
    }

    #[test]
    fn stamps_the_organisations_calendar_day() {
        let at = ms("2026-11-09T22:00:00.000Z");
        assert_eq!(day_key(at, Some("Indian/Antananarivo")), "2026-11-10");
        assert_eq!(day_key(at, Some("Europe/Berlin")), "2026-11-09");
    }
}
