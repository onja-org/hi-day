# End-to-end run against a local backend

Drives the real binary over AT-SPI (Linux, a desktop session):

1. Sign in.
2. Approve the pairing as an existing local user, with no browser and no signup email.
3. Pick a project, then Start.
4. Compare the on-screen clock with the server.
5. Stop, then Sign out.

```bash
# The backend running on :3001, then:
export PGPASSWORD=…                         # local Postgres password
export HIDAY_E2E_USER_ID=<users.id>         # a local user in an org with projects
export HIDAY_E2E_PROJECT="<project name>"   # one of that user's projects
export HIDAY_BACKEND_ENV=…/backend/.env       # holds JWT_SECRET (gitignored, so not in a fresh worktree)
scripts/e2e/e2e.sh x11        # or: wayland
scripts/e2e/cleanup.sh        # delete the rows the run created (local dev DB only)
```

- `jwt.py` mints a 15-minute access token from `backend/.env`'s `JWT_SECRET`, without printing the secret. The approval endpoint needs nothing more than the `access_token` cookie with `sub` set to the user id.
- `bin/xdg-open` captures the approval URL instead of opening a browser.
- Set `HIDAY_DEBUG_TIMER=1` (the script does this) and the app logs each clock change with a Unix timestamp, so it can be lined up against the entry's `startedAt`.
