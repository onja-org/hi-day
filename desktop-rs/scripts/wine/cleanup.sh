#!/usr/bin/env bash
# Deletes what Wine sessions created in the LOCAL dev DB: every device the
# Windows build paired (platform windows, this spike's version) and its data.
set -euo pipefail
: "${PGPASSWORD:?set PGPASSWORD}"
psql -h localhost -U postgres -d workforce_monitoring -v ON_ERROR_STOP=1 -q <<'SQL'
begin;
create temp table spike_dev as select id, "deviceFingerprint" from devices where platform='windows' and "appVersion"='0.0.1';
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
delete from device_pairing_requests where "deviceFingerprint" in (select "deviceFingerprint" from spike_dev);
delete from devices where id in (select id from spike_dev);
commit;
SQL
echo "cleaned up the Wine devices"
