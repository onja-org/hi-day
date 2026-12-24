#!/usr/bin/env bash
# Deletes what e2e.sh created in the LOCAL dev DB, keyed on this machine's
# spike device fingerprint, then the spike's data dir. See README.md.
set -euo pipefail
. "$(dirname "$0")/guard.sh"
: "${PGPASSWORD:?set PGPASSWORD}"
fp=$(cat ~/.config/hiday/device-fingerprint.txt)
psql -h localhost -U postgres -d "${HIDAY_E2E_DB:-workforce_monitoring}" -v ON_ERROR_STOP=1 -q <<SQL
begin;
create temp table spike_dev as select id from devices where "deviceFingerprint"='$fp';
create temp table spike_te as select id from time_entries where "deviceId" in (select id from spike_dev);
delete from audit_logs where exists (select 1 from (select id from spike_te union all select id from spike_dev) x where audit_logs.metadata::text like '%' || x.id || '%');
delete from app_events where "deviceId" in (select id from spike_dev);
delete from activity_samples where "deviceId" in (select id from spike_dev);
delete from screenshots where "deviceId" in (select id from spike_dev);
delete from url_sessions where "deviceId" in (select id from spike_dev);
delete from consent_records where "deviceId" in (select id from spike_dev);
delete from time_entry_pauses where "timeEntryId" in (select id from spike_te);
delete from time_entries where id in (select id from spike_te);
delete from device_sessions where "deviceId" in (select id from spike_dev);
delete from device_pairing_requests where "deviceFingerprint"='$fp';
delete from devices where id in (select id from spike_dev);
commit;
SQL
rm -rf ~/.config/hiday
echo "cleaned up device $fp"
