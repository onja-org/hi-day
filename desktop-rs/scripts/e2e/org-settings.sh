# Sourced by the e2e scripts that change the organisation's settings: they
# are snapshotted once ORG_ID is known and put back exactly on exit, so a
# run leaves them as it found them — deleting a key instead can change
# behaviour (an absent projectsEnabled means Projects off).
org_settings_save(){
  psql -h localhost -U postgres -d "${HIDAY_E2E_DB:-workforce_monitoring}" -At -c "select settings::text from organisations where id='$ORG_ID'" > "$OUT/org-settings-before.json"
}
org_settings_restore(){
  [ -s "$OUT/org-settings-before.json" ] || return 0
  psql -h localhost -U postgres -d "${HIDAY_E2E_DB:-workforce_monitoring}" -q -v s="$(cat "$OUT/org-settings-before.json")" >/dev/null <<SQL
update organisations set settings = :'s'::jsonb where id='$ORG_ID';
SQL
}
