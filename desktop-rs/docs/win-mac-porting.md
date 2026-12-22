<!-- What the Electron agent does on Windows and macOS, read from desktop/ and native/win/ on 2026-11-12: the checklist for the Rust port. Paths are relative to the repo root (D = desktop/, M = desktop/src/main/, W = native/win/resolver/). -->

# Hi Day Electron agent: Windows/macOS porting checklist

Everything below was read from source. Paths are relative to the repo root (D = `desktop/`, M = `desktop/src/main/`, W = `native/win/resolver/`). Line numbers are approximate to ±2. Items marked **VERIFY** are platform facts I inferred and didn't confirm in the code. Items marked **DEAD** exist in the tree but nothing in the running app calls them.

---

## 0. Global facts and surprises (read first)
- `platform.ts` (M/platform.ts:8-19) contains only `toDevicePlatform`, mapping `win32→'windows'`, `darwin→'macos'`, `linux→'linux'` (anything else throws), plus `isWaylandSession()`, which is Linux-only.
- **There are two name vocabularies.**
  - The backend and renderer use `'windows' | 'macos'`.
  - The side-car `ready.platform` uses `'win32'` / `'darwin'`, and so does the registry key set (`RegistryPlatform`).
- **The URL side-car starts whenever `appUrlTracking === "apps_urls"` and someone is signed in, even with no timer running** (`syncUrlCapture`, M/main.ts:1498-1521).
  - On macOS this means the System Events Automation prompt can appear right after login or launch. The side-car's 1.5 s focus poll triggers it.
  - The session engine only gates *recording* on timer state (`setTimerRunning`). It does not gate the side-car itself.
- `windowSampler` runs only when `appUrlTracking !== "off"` AND a timer is running AND `mayCapture` is true (main.ts:1443). The screenshot sampler follows the same rule plus `screenshotsEnabled`.
- No `Menu.setApplicationMenu` call anywhere, so Electron's default menu is in effect. On macOS that means the stock app menu, so ⌘Q goes through `before-quit`.
- No `app.dock.hide()` and no `LSUIElement`: the app shows in the macOS Dock. No template tray images either.
- **DEAD code:**
  - `resolvers/darwin/permission-state.ts`, `permission-onboarding.ts`, `permission-probe.ts`, and `AUTOMATION_COPY` / `PERMISSION_COPY` are used only by tests (confirmed by `docs/url-tracking-permissions.md:5`). The only live parts of `permission-copy.ts` are `ACCESSIBILITY_COPY.deniedGuidance` and `SETTINGS_DEEP_LINKS`.
  - `resolvers/win32/installed-browsers.ts` has no importer.
  - `win-resolver.exe --disable-uia` (remote kill switch) and `--capture-fixtures` are never passed: the Windows spawn config has no `args`.
  - `W/sign.ps1` is not called by any workflow or script.
  - The `ev:"error"` protocol event is defined, but neither the darwin nor the win32 side-car ever emits it.
- `PERMISSION_COPY.screenRecording` ("Not currently used by this app.") and the `not-required` default in `permission-state.ts` are wrong for the app as a whole. Screen Recording does gate window titles (via @paymoapp) and screenshots. Those two statements are only true for URL capture.

---

## 1. Active window / app sampling (win + mac)
- **File:** M/window-sampler.ts. **Module:** `@paymoapp/active-window` ^2.2.0, loaded lazily with `require` (`loadActiveWindowModule`, :50-64).
  - `initialize()` is called once before the first `getActiveWindow()`, with no `osxRunLoop` (Electron already has a run loop) (:74-88).
  - The module is listed in `asarUnpack` in electron-builder.yml.
  - It is never loaded on Linux.
- **Interval:** `DEFAULT_WINDOW_SAMPLE_INTERVAL_MS = 5_000` (:8). `start()` ticks immediately, then on the interval.
- **Fields the library returns:** `title, application, path, pid, icon`, plus on Windows `windows.isUWPApp` / `uwpPackage`.
  - **Only `application` and `title` are used.** `path`, `pid`, `icon` and the UWP package are dropped.
  - No exe path or bundle id goes to the backend.
- **Payload** (`WindowSample` → `AppEventPayload`, M/app-event-uploader.ts:27-41): `{ appName, title?, titleUnavailableReason?, sampledAt (ISO) }`.
  - A sample with `appName === null` is dropped.
  - If org "window titles" is off, `title` is nulled (main.ts:1293-1296).
  - Batched via the offline queue (max 500 per batch) to `POST /device/app-events`.
- **There is no per-OS app-name normalisation anywhere on the app-events path.** Whatever @paymoapp reports as `application` is sent verbatim.
  - **VERIFY** what that is on Windows (likely the FileDescription, e.g. "Google Chrome", with a fallback to the exe name).
  - **VERIFY** what UWP apps report, since `uwpPackage` is ignored.
- If `getActiveWindow()` throws (no focused window), the result is treated as undefined and the tick still emits `{appName:null,...}`, which is then dropped.
- **`classifyTitleUnavailability`** (M/window-sample.ts:319-332), checked in priority order:
  1. macOS and `systemPreferences.getMediaAccessStatus('screen') !== 'granted'` → `'permission-denied'`, title nulled.
  2. (Linux only.)
  3. An owner name exists but the title is blank → `'hidden-by-app'`.
  4. Otherwise null.
- The macOS check deliberately uses Electron's non-prompting API, not `requestPermissions()` (:144-151).
- **Heartbeat health** (M/app-capture-health.ts:50-57): off Linux, it is `ok` if the addon loaded. Otherwise it is `unavailable` with detail "The window-tracking library failed to load, so no apps are recorded."
  - `describeDisplaySession` returns null off Linux.

## 2. Idle, suspend/resume, lock screen, shutdown
- **Idle source on win/mac:** `powerMonitor.getSystemIdleTime()`. GNOME D-Bus idle is Linux-only.
  - `readIdleSeconds` (main.ts:1311-1317).
  - IPC `idle:seconds` (main.ts:2826-2834). The renderer polls it every `IDLE_POLL_INTERVAL_MS = 10_000` (renderer.ts:20).
  - While a timer runs, main also samples idle every `IDLE_SAMPLE_INTERVAL_MS = 10_000` into `lastIdleReading` (main.ts:391, 1470-1480). This is used to back-date a sleep.
- **main.ts powerMonitor handlers** (main.ts:3191-3200):
  - `suspend`: calls `holdRunningTimerForSleep()` (main.ts:2217-2245).
    - Since 349d021d: if there is a session, a running unpaused timer and a cached idle policy, it saves an `idle-hold.json` record `{projectId, taskId, idleStartedAt, returnedAt:null, reason:"sleep", timerRunning:true}` and stops nothing. `idleStartedAt` is `whenInputStopped(lastIdleReading)`, or the sleep itself with handling off. On wake, `sleepHoldOnWake` carries on (under the threshold, or under 2 min with handling off) or ends the entry at `idleStartedAt` with a named stop.
    - With no policy cached it just pauses, and says so on wake.
  - `resume`: calls `markIdleReturnedOnWake()`, which runs `idleHoldStore.markReturned(now)` and sends `idle:wake` to the renderer.
  - `shutdown`: sets `isQuitting = true` and `quittingForPowerEvent = true`, then pauses the timer.
- **PowerAdapter for URL capture** (M/url-capture/power-adapter.ts:68-90):
  - Subscribes to `suspend`, `resume`, `lock-screen`, `unlock-screen`, `shutdown`.
  - These map to the engine events `powerStateChanged{awake}`, `screenLockChanged{locked}`, and `timerStateChanged{running:false}`.
  - Polls idle every 5 000 ms with a 120 000 ms threshold. It reports un-idle when idle seconds decrease.
- **Windows-specific:**
  - `BrowserWindow 'session-end'` (main.ts:732-734) sets `isQuitting = true` so logoff/shutdown doesn't just hide the window. Electron emits this event on Windows only.
  - **VERIFY:** Electron's `powerMonitor 'shutdown'` is documented as Linux and macOS only. If so, Windows shutdown relies on `session-end` plus SIGTERM/`before-quit`, and the "pause on shutdown" handler won't fire there.
- **SIGTERM/SIGINT** (main.ts:3206-3212): set `quittingForPowerEvent = true`, then `app.quit()`.

## 3. Screenshots (win + mac)
- **File:** M/screenshot-sampler.ts. **API:** Electron `desktopCapturer.getSources({types:['screen'], thumbnailSize:{w,h}})`.
  - `w/h = primaryDisplay.size × scaleFactor`, rounded (:45-58).
  - Takes **`sources[0]`**. Nothing checks that this is the primary display, so on multi-monitor setups it may be a different screen at the wrong aspect ratio.
  - Encoded as JPEG quality 70. A null or empty thumbnail means skip silently.
- **Cadence:** `DEFAULT_SCREENSHOT_INTERVAL_MS = 600_000`, overridable by the org's `screenshotFrequencySeconds` via `setIntervalMs`.
  - Quota per wall-clock 10-minute period (`SCREENSHOT_PERIOD_MS = 600_000`): `max = max(1, round(600000/interval))`.
  - Only a successful capture counts against the quota.
  - `start()` captures immediately.
- **macOS with Screen Recording denied:** the code comment assumes an empty or black image, which is skipped. There's no per-OS gate in the sampler: it still calls `desktopCapturer` on every tick.
  - **VERIFY:** on recent macOS, `getSources` can itself trigger the TCC prompt on first call, and may return a wallpaper-only image rather than an empty one.
- **Upload:** ScreenshotUploader (presigned URL, offline queue). Not OS-specific.

## 4. macOS permissions
| Gate | Used for | How it's probed | When it prompts |
|---|---|---|---|
| Screen Recording | Window titles (@paymoapp) and screenshots | `systemPreferences.getMediaAccessStatus("screen") === "granted"` (window-sampler.ts:151; main.ts:2736-2738) | Only on the "Grant Access" click: IPC `tracking:requestScreenRecordingAccess` → `loadActiveWindowModule()?.requestPermissions()` (main.ts:2774-2780). Per the library docs, the app must relaunch before the grant takes effect. |
| Accessibility | Firefox AX helper only | `systemPreferences.isTrustedAccessibilityClient(false)` (never prompts). Reported as granted when Firefox isn't installed: `isFirefoxInstalled()` runs `mdfind "kMDItemCFBundleIdentifier == 'org.mozilla.firefox'"` with a 3 s timeout, caches a definite answer, and treats a failure as installed (main.ts:1060-1072, 2756-2760) | Never prompted by the app. Only a deep link is offered. |
| Automation (Apple Events) | System Events (focus) plus each of Chrome, Edge, Brave, Opera, Vivaldi, Safari | No check API exists. An osascript failure matching `-1743` or "not authorized to send apple events" is classified `consent-denied` | Implicitly, the first time the side-car's osascript targets System Events (as soon as the resolver spawns) and then each browser (when it is focused). The prompt text is `NSAppleEventsUsageDescription`. |

- **`NSAppleEventsUsageDescription`** (electron-builder.yml `mac.extendInfo`): "Hi Day reads the address bar of your browser windows while a timer is running, so your time entries can include which websites you were working on. It never controls your browser or changes anything in it."
- **Entitlements** (D/build/entitlements.mac.plist): `cs.allow-jit`, `cs.allow-unsigned-executable-memory`, `cs.allow-dyld-environment-variables`, `cs.disable-library-validation`, `automation.apple-events` (all true). `hardenedRuntime: true`.
- **Deep links** (M/resolvers/darwin/permission-copy.ts:9-13), opened with `shell.openExternal` via IPC `tracking:openPrivacySettings(pane)`, which does nothing off macOS (main.ts:2816-2823):
  - automation: `x-apple.systempreferences:com.apple.preference.security?Privacy_Automation`
  - accessibility: `…?Privacy_Accessibility`
  - screenRecording: `…?Privacy_ScreenCapture`
  - The renderer only ever passes `'accessibility'` or `'screenRecording'`. There is no Automation UI.
- **IPC `tracking:permissionStatus`** returns `{windowTrackingEnabled, appUrlTracking, screenshotsEnabled, platform, screenRecordingGranted, waylandCaptureIsNoisy, waylandUnsupported, accessibilityGranted, accessibilityGuidance}` (main.ts:2709-2765).
- **Renderer banners** (renderer.ts:1723-1801; index.html:86-106). The renderer re-checks every `STATUS_POLL_INTERVAL_MS = 15_000`.
  - **Screen Recording banner.** Shown on macOS when `((appUrlTracking!=="off" && windowTrackingEnabled) || screenshotsEnabled) && !screenRecordingGranted`.
    - Copy: "Window title tracking is off — needs Screen Recording access."
    - Buttons: "Grant Access" and "Open System Settings". The settings button is hidden unless the platform is macOS.
    - After a Grant click, the banner re-polls every 2 500 ms for up to 30 000 ms.
  - **Accessibility banner.** Shown on macOS when `appUrlTracking === "apps_urls" && !accessibilityGranted`.
    - Copy (`ACCESSIBILITY_COPY.deniedGuidance`): "Firefox will still show up in your activity, but without the specific page — just "Firefox" — until you allow this in System Settings → Privacy & Security → Accessibility."
    - Button: "Open System Settings".
- **Unused copy (DEAD).**
  - `AUTOMATION_COPY`: title "Let Hi Day see which app you're using"; unlocks "Lets the app notice which browser window you have open, and read its address bar, only while your timer is running."; deniedGuidance "Website tracking is off for this browser until you allow it in System Settings → Privacy & Security → Automation."
  - `ACCESSIBILITY_COPY.title` "Let Hi Day read Firefox's address bar"; unlocks "Firefox doesn't support the faster method the other browsers use, so this is the only way to see which Firefox page you're on."
- **Grants reset after re-signing.** TCC grants are keyed to the code signature. The ad-hoc signature (`identity: "-"`) changes every build, so every update re-prompts for all permissions (README:594-595; docs/url-tracking-permissions.md:33-37).

## 5. URL capture on macOS
- **It is a side-car, not in-process.**
  - Command: `process.execPath`. Args: `[dist/main/resolvers/darwin/index.js]` (resolver-paths.ts:112-114).
  - Env: `ELECTRON_RUN_AS_NODE=1`, `RESOLVER_IS_PACKAGED=1|0`, `RESOLVER_RESOURCES_PATH=process.resourcesPath` (main.ts:163-178).
  - It speaks the same JSON-lines protocol as the other side-cars (see §6).
  - It emits `{"ev":"ready","platform":"darwin","caps":["focus","url","private"]}` and then starts the focus monitor (darwin/index.ts:176-178).
- **All osascript calls go through `OsascriptRunner`** (darwin/osascript-runner.ts).
  - Runs `osascript <file.applescript> [args]`, killed with SIGKILL after 1 200 ms.
  - Global concurrency is 1: a second call is rejected immediately as `busy`, not queued.
  - Scripts are written once to `mkdtemp(tmpdir()/darwin-resolver-scripts-)/<name>.applescript` and never cleaned up (scripts.ts:288-308).
- **Focus monitor** (darwin/focus-monitor.ts).
  - Polls every 1 500 ms and skips a tick if the previous poll is still in flight.
  - A poll that fails (including `busy`) is "unavailable" and does not emit.
  - A change is detected by **pid only**.
  - It emits `{ev:"focus", pid, hwnd:0, app:<process name>, title, ts:Date.now()}`.
  - Script `frontmost-app` (exact):
```applescript
on run argv
  tell application "System Events"
    set frontApp to first application process whose frontmost is true
    set appName to name of frontApp
    set bundleId to bundle identifier of frontApp
    -- Some legitimate processes (menu-bar/background helpers) have no
    -- bundle id at all; "missing value" can't be concatenated with & below
    -- without raising a runtime error, so coerce it to empty first.
    if bundleId is missing value then set bundleId to ""
    set appPid to unix id of frontApp
    try
      set w to front window of frontApp
      set winTitle to name of w
      set {xPos, yPos} to position of w
      set {winWidth, winHeight} to size of w
    on error
      set winTitle to ""
      set xPos to 0
      set yPos to 0
      set winWidth to 0
      set winHeight to 0
    end try
  end tell
  return appName & tab & bundleId & tab & appPid & tab & winTitle & tab & xPos & tab & yPos & tab & winWidth & tab & winHeight
end run
```
  - Output parsing: tab-separated, at least 8 fields. The first 3 and last 4 are fixed; the title is whatever lies between, rejoined with tabs.
  - **VERIFY:** reading System Events window attributes probably needs Accessibility. Without it, the `try` block silently gives an empty title.
- **Resolve flow** (darwin/index.ts:105-144).
  - If `request.pid !== lastFocus.pid`, the reply is `[focus-mismatch] Resolve request does not match the currently focused app.`
  - `lookupBrowser(registry,'darwin',bundleId)` falls back to `chromium-generic`.
  - Gecko family goes to the Firefox AX helper. Everything else goes to Apple Events, with retries on `busy`: up to 6 retries, 150 ms apart.
  - Success reply: `{id, ok:true, url, title, browser:<appName>, private, source:'apple-events'|'ax', confidence:'exact'|'displayed', ms}`.
  - Failure message format: `"[<code>] <message>"`.
- **Chromium-family script** (scripts.ts:209-234).
  - The app name is templated in as a **literal** (with `"` and `\` escaped), never passed as an argument. AppleScript only resolves a dictionary against a literal name at compile time.
  - One file per browser: `chromium-<darwinAppName>`.
```applescript
on run argv
  tell application "System Events"
    if not (exists process "${literal}") then
      error "not-running"
    end if
    set isFrontmost to frontmost of process "${literal}"
  end tell
  if not isFrontmost then
    error "not-frontmost"
  end if
  tell application "${literal}"
    if (count of windows) = 0 then
      error "no-window"
    end if
    set w to front window
    set theURL to URL of active tab of w
    set theTitle to title of active tab of w
    set theMode to mode of w
  end tell
  return theURL & tab & theTitle & tab & theMode
end run
```
  - Parsing: url is the first field, mode the last, the title is the middle (rejoined). `private = (mode === 'incognito')`.
- **Safari script** (`SAFARI_SCRIPT`, scripts.ts:241-262).
  - Same guards with the literal "Safari". Reads `URL of current tab of w` and `name of current tab of w`, returning `theURL & tab & theTitle`.
  - `private` is always **null**, never false.
- **`PERMISSION_PROBE_SCRIPT`** (DEAD; scripts.ts:273-286): `set appName to item 1 of argv` → System Events `exists process` check, else `error "not-running"` → `tell application appName / get name` → `return "ok"`.
- **Registry** (M/url-capture/browser-registry.json).

  | Browser | darwin bundle id | darwinAppName |
  |---|---|---|
  | chrome | `com.google.Chrome` | "Google Chrome" |
  | edge | `com.microsoft.edgemac` | "Microsoft Edge" |
  | brave | `com.brave.Browser` | "Brave Browser" |
  | opera | `com.operasoftware.Opera` | "Opera" |
  | vivaldi | `com.vivaldi.Vivaldi` | "Vivaldi" |
  | arc | `company.thebrowser.Browser` | none, so it returns `unsupported-browser` |
  | firefox | `org.mozilla.firefox` | none (gecko, uses `ax-omnibox`) |
  | safari | `com.apple.Safari` | "Safari" (webkit) |

  `chromium-generic` is the fallback and has no darwinAppName. Every non-browser app falls back to it and returns `unsupported-browser`.
- **Firefox Swift AX helper** (D/native/darwin/firefox-ax-helper-swift/Sources/firefox-ax-helper/main.swift; wrapper darwin/firefox-ax.ts).
  - **This is NOT a stdin/stdout protocol.** It is a one-shot CLI spawned per resolve: `firefox-ax-helper resolve <pid>`, with a 2 000 ms timeout and SIGKILL.
  - It prints one JSON line:
    - success `{"ok":true,"value":<raw urlbar text>,"title":<window title>}`
    - failure `{"ok":false,"code":…,"message":…}` with exit code 1.
  - There is also a `dump <pid> [delaySeconds]` debug subcommand that writes the tree to stderr.
  - Steps:
    1. `AXIsProcessTrusted()`, else `permission-denied`.
    2. `AXUIElementCreateApplication(pid)`.
    3. **Set `AXEnhancedUserInterface=true` and `AXManualAccessibility=true` on Firefox.** This side effect is what makes Firefox build its tree.
    4. Read `kAXFocusedWindowAttribute`, else `no-window`.
    5. Read `kAXTitleAttribute`, else `no-window`.
    6. Walk all `AXToolbar` descendants (depth limit 6), looking for the first `AXComboBox`/`AXTextField` with a non-empty `kAXValueAttribute`. If none, sleep 0.4 s and retry once, else `field-not-found`.
  - Error codes: `permission-denied | no-window | field-not-found | bad-invocation | timeout | unknown`.
  - **Private detection happens on the TS side**, as a substring match of the title against `firefox-private-markers.json`: `"(Private Browsing)"`, `"(Navigation privée)"`, `"(Privates Surfen)"`, `"(Navegación privada)"`, `"(Navigazione privata)"`, `"(Privé surfen)"`, `"(Privat surfing)"`, `"(プライベートブラウジング)"`, `"(Приватный просмотр)"`. This file is shared with Windows.
  - Firefox replies use `source:'ax'`, `confidence:'displayed'`.
  - **Bug:** the helper's 2 000 ms timeout equals the manager's `requestTimeoutMs`. `osascript-runner.ts:20-31` documents this exact pattern as making the inner deadline unreachable, so Firefox timeouts surface as `[agent-timeout]`.
  - **Path:** packaged → `<resourcesPath>/native/darwin/firefox-ax-helper`; dev → `desktop/native/darwin/firefox-ax-helper` (firefox-ax-helper-path.ts).
  - **Build:** `build.sh` runs `xcrun swiftc -O -target {arm64,x86_64}-apple-macos11.0 -framework ApplicationServices` for each arch, then `lipo -create` into a universal binary. `--native` builds a single arch and must not ship. Package.swift uses tools 5.7 and `.macOS(.v11)`.
  - **Bundling:** `extraResources from: native/darwin/firefox-ax-helper`.
  - **Pre-pack check:** `beforePack.mjs` fails the build if the helper is missing or if `lipo -info` lacks `x86_64` or `arm64`.
- **Installed-browser detection** (darwin/installed-browsers.ts): `mdfind "kMDItemCFBundleIdentifier == '<bundleId>'"`, 3 s timeout. Non-empty stdout means installed; a failure or timeout gives null. Only `.lookup('org.mozilla.firefox')` is live.
- **Error taxonomy** (darwin/errors.ts), checked in this order:
  1. `timeout` (osascript deadline hit).
  2. `consent-denied` (`-1743` or `/not authorized to send apple events/i`).
  3. The custom markers `not-running`, `not-frontmost`, `no-window`.
  4. `unsupported-dictionary` (`-1708` or `/doesn't understand/i`).
  5. `unknown` (stderr text). Unknowns are logged to stderr as `[osascript-unclassified] …`.
  - Also `unsupported-browser` (resolver-level) and `busy`.
- **"URL unknown" sessions** (resolver-orchestrator.ts:47, 198-215). The codes `no-address-bar`, `consent-denied` and `unsupported-browser` produce a `urlUnreadable` event with `source:'apple-events'`, but only if `identifyBrowser(app)` matches.
  - On darwin that matches against `match.darwin` (a bundle id) or `darwinAppName` (the process name).
  - **Firefox and Arc have no `darwinAppName`**, so their time is dropped rather than recorded as unknown.

## 6. URL capture on Windows
- **Spawn** (main.ts:180-187; resolver-paths.ts:125-133):
  - Command `win-resolver.exe`, **no args, no extra env**.
  - Packaged path: `<resourcesPath>\native\win\resolver\win-resolver.exe`.
  - Dev path: `<repo>/native/win/resolver/WinResolver/bin/Release/net8.0-windows/win-x64/win-resolver.exe`. Note this is the non-publish directory.
  - Bundled via `extraResources from: ../native/win/resolver/WinResolver/bin/Release/net8.0-windows/win-x64/publish → native/win/resolver`.
  - The side-car reads `browser-registry.json` and `firefox-private-markers.json` from `AppContext.BaseDirectory` and exits if either is missing. `beforePack.mjs` enforces both.
- **Build:** `dotnet publish … -c Release -r win-x64 --self-contained -p:PublishSingleFile=true`, net8.0-windows. It is deliberately not AOT and not trimmed (COM interop). `InvariantGlobalization`. Uses FlaUI.Core/UIA3 4.0.0.
- **ResolverManager protocol** (M/url-capture/protocol.ts; resolver-manager.ts). This is the same protocol for every side-car: newline-delimited JSON over stdin/stdout, with stderr going to the logger.
  - **Requests (agent → side-car):**
    - `{"id":int,"op":"ping"}`
    - `{"id":int,"op":"resolve","pid":int,"hwnd":number}`. Windows hwnd is Int64; macOS sends 0.
  - **Responses:**
    - Ping ack: `{"id","ok":true}`.
    - Resolve OK: `{"id","ok":true,"url","title","browser","private":bool|null,"source":"apple-events"|"ax"|"uia"|"atspi"|"title","confidence":"exact"|"displayed"|"guess"("unknown" is orchestrator-only),"ms"}`.
    - Error: `{"id","ok":false,"message":"[code] text"}`.
  - **Events (side-car → agent):**
    - `{"ev":"focus","pid","hwnd","app","title","ts"}`
    - `{"ev":"ready","platform","caps":[...]}`
    - `{"ev":"error","code","detail"}` (never emitted)
  - **Manager constants:** `requestTimeoutMs 2000`, `pingIntervalMs 5000`, `maxMissedPings 2` (then kill), `maxLineBytes 1_000_000`, `maxRestartAttempts 5` (then `degraded`), backoff 1000 ms doubling up to 30 000 ms. Manager-side error tags: `[agent-timeout]`, `[no-response]`, `[resolver-not-running]`, `[resolver-exited]`, `[write-failed]`, `[manager-stopped]`, `[bad-response]`.
  - **Orchestrator:** every focus event triggers a resolve and starts a 5 000 ms re-resolve heartbeat. There is **no browser gate**, so on Windows a UIA read is attempted on every focused app (e.g. Notepad).
- **C# DTOs** (W/WinResolver.Core/Protocol.cs), with exact JSON names:
  - `PingOkResponse{id,ok=true}`
  - `ErrorResponse{id,ok=false,message}`
  - `ResolveOkResponse{id,ok,url,title,browser,private(bool?),source,confidence,ms(long)}`
  - `FocusEvent{ev="focus",pid(int),hwnd(long),app,title,ts(long ms)}`
  - `ReadyEvent{ev="ready",platform,caps[]}`
  - `ErrorEvent{ev="error",code,detail}`
  - Requests: `PingRequest(Id)`, `ResolveRequest(Id,Pid,Hwnd)`. RequestParser needs `id` int32, `op` string, `pid` int32, `hwnd` int64.
- **Program.cs flow** (W/WinResolver/Program.cs):
  - Writes `ready` with `platform:"win32"` and caps `["focus","url","private"]` (or `["focus"]` with `--disable-uia`).
  - stdout writes are locked and flushed. Ping is answered synchronously on the main thread. The process exits when stdin closes.
  - Resolve steps:
    1. pid ≠ lastFocus.pid → `[focus-mismatch] Resolve request does not match the currently focused window.`
    2. Re-read the live window title with `GetWindowText`.
    3. **Integrity check:** `IsElevatedRelativeToUs(pid)` → `[elevated-target] Target process runs at a higher integrity level than this agent and cannot be read.`
    4. `--disable-uia` → `{url:"", title, browser:app, private:null, source:"title", confidence:"guess", ms:0}`.
    5. Otherwise, queue the read on a single MTA `UiaWorker` thread and race it against `Task.Delay(250)`.
       - If the delay wins: `[uia-timeout] UIA read did not complete within the 250ms deadline.` Late results are discarded via `AnsweredRequestTracker`.
       - On success: `source:"uia"`, `confidence:"displayed"`, `browser` = exe name.
       - An unexpected exception gives `[unexpected] UIA read threw <Type>.` Only the type and stack go to stderr, never the message.
- **Failure tags** (ResolveFailure.cs): `not-implemented`, `elevated-target`, `focus-mismatch`, `uia-timeout`, `no-address-bar`, `address-bar-focused`, `unexpected`.
- **FocusWatcher** (W/WinResolver/FocusWatcher.cs):
  - `SetWinEventHook(EVENT_SYSTEM_FOREGROUND=0x3, …, WINEVENT_OUTOFCONTEXT)` on a dedicated message-pump thread, filtering to `idObject == OBJID_WINDOW (0)`.
  - pid comes from `GetWindowThreadProcessId`.
  - `app` = `Path.GetFileName(QueryFullProcessImageName(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION 0x1000)))`, e.g. `"chrome.exe"` with the extension. Matching is **case-sensitive**.
  - If the hook fails, there are silently no focus events.
- **IntegrityLevelChecker:**
  - Reads `OpenProcess(0x1000)`, then `OpenProcessToken(TOKEN_QUERY 0x8)`, then `GetTokenInformation(TokenIntegrityLevel=25)`. The last SID sub-authority is the RID.
  - Levels: Untrusted 0x0, Low 0x1000, Medium 0x2000, MediumPlus 0x2100, High 0x3000, System 0x4000, Protected 0x5000.
  - If the target's level can't be read, it is not treated as elevated. If our own level can't be read, it defaults to Medium.
- **AddressBarReader** (UIA, FlaUI):
  - `FromHandle(hwnd)`; null → `no-address-bar`.
  - Candidates are every `Edit` and `ComboBox` descendant of every `ToolBar` descendant. The search is never window-wide.
  - Value order: ValuePattern, then LegacyIAccessible, then TextPattern (max 2048 characters, which is what Gecko needs).
  - `AddressBarSelector`: the first candidate without `HasKeyboardFocus` whose value passes `HostValidator`. HostValidator rejects values with a space, adds `https://` if no scheme, needs a DNS host with a dot, or an IP, or `localhost` / `*.localhost`.
  - If nothing passes and some Edit has focus → `address-bar-focused`; otherwise `no-address-bar`.
  - Private detection: `firefox-title-marker` uses the shared markers. `chromium-window-mode` uses `FindFirstDescendant(AutomationId == "IncognitoAvatarButton")`, which is an **unverified guess**.
  - Env `WINRESOLVER_DIAGNOSE_TREE=1` adds stderr tree diagnostics.
- **win32 registry `match`:** chrome.exe, msedge.exe, brave.exe, opera.exe, vivaldi.exe, firefox.exe. Arc and Safari have none. Fallback is `chromium-generic`.
- **win32/installed-browsers.ts (DEAD):** `reg query "HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\<exe>"`, then the same under HKCU. Exit 0 means installed; 3 s timeout.
- Docs: Windows needs no consent. `W/MANUAL_TESTING.md` has the per-browser checklist (elevated check, timeout check).

## 7. Tray, menu, dock, indicators
- **Tray** (main.ts:897-910):
  - Starts with `assets/icon-idle.png`, resized to **16 px on Windows and 22 px elsewhere**. It is a colour PNG, not a template image.
  - Tooltip "Hi Day". `tray.on("click", reopenMainWindow)` on every OS.
  - **VERIFY macOS:** with `setContextMenu` set, a left click opens the menu, so the click handler may never run there.
- **Recording indicator** (M/recording-indicator.ts; main.ts:922-948):
  - Tray icon is `icon-recording.png` or `icon-idle.png`. Tooltip is "Hi Day — tracking" or "Hi Day — not tracking".
  - **Windows:** `mainWindow.setOverlayIcon(icon-recording.png 16×16 | null, tooltip)`.
  - **macOS:** `app.dock?.setBadge("●" | "")`.
- **Tray menu** (M/tray-menu.ts). Groups are separated; signed-in-only items are noted.
  1. "Start timer" / "Stop timer" (signed in); "Add time note…" (signed in, and a web URL is known); "Open Hi Day".
  2. "Recent projects" (disabled header) plus up to 3 project names. Names are cut to 40 characters with "…", and `&` is escaped to `&&` (a Windows/Linux mnemonic issue).
  3. "Signed in as {name|email}", the email, the organisation (all disabled), "Sign out…".
  4. "Open dashboard"; "Add/Edit time" (signed in).
  5. "Preferences" submenu: checkbox "Always on top (compact views)"; checkbox "Start timer when the computer starts" (signed in); "Ask before closing again" (only if a close choice is remembered). Then "Check for updates…" and "About Hi Day".
  6. "Quit Hi Day".
  - Web paths: `/dashboard`, `/open/timesheet`, `/open/notes`.
- **Window pinning** (M/window-pinning.ts):
  - `pinLevel` is `'pop-up-menu'` on win32 (to clear the taskbar) and `'floating'` on macOS.
  - The full window is never pinned. Compact and mini views follow the preference.
  - `forceToFront` (main.ts:750-757) temporarily sets always-on-top at the same level, calls `moveTop`, then `focus`.
- **Window:** `frame:false`, `transparent:true`, `hasShadow:false`, `resizable:false`, on all OS. The window icon is only read on Linux.
- **Surfacing attention** (main.ts:1348-1362):
  - macOS: `app.focus({steal:true})` and `app.dock?.bounce("informational")`.
  - Windows: `flashFrame(true)` until the window gains focus.
  - `raiseWindowInsistently` also flashes the frame on every OS.
- **Dock:** no `dock.hide`, no `LSUIElement`. `app.on("activate", reopenMainWindow)` (main.ts:3107), which fires on Dock click.
- **Windows:** `app.setAppUserModelId("io.hiday.app")` (main.ts:3086). This groups pinned shortcuts with the running window and is needed for toasts.

## 8. Launch at login and auto-start
- **Launch at login** (M/auto-launch.ts:322-339):
  - Packaged only, on every launch: `app.setLoginItemSettings({ openAtLogin: true, openAsHidden: false })` on win32 and darwin. There is no user toggle, so it **re-enables a login item the user turned off**.
  - **VERIFY Windows:** Electron writes `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, with the value name defaulting to the AUMID (`io.hiday.app`). A Rust replacement should overwrite that entry rather than add a second one.
  - **macOS:** a login item. `openAsHidden` is deprecated and ignored on macOS 13+.
- **Auto-start the timer once per power-on or day** (M/auto-start.ts):
  - `decideAutoStart` is pure. It returns `wait` if disabled or signed out. If neither the day nor the boot is new, it returns `wait`. If a timer is running, or an idle answer or recovered-timer answer is pending, it returns `spend`. Otherwise `start`.
  - The `localDay` format is `YYYY-MM-DD` in local time.
  - **macOS boot id:** `sysctl -n kern.bootsessionuuid`, stored as `id:<uuid>`.
  - **Windows boot id:** `reg query "HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Memory Management\PrefetchParameters" /v BootId`, parsed with `/\bBootId\s+REG_DWORD\s+(0x[0-9a-f]+)/i` and stored as `id:0x1f`.
  - **Fallback:** `at:<round(now - os.uptime()*1000)>`, with `SAME_BOOT_TOLERANCE_MS = 120000`. On Windows, `GetTickCount64` includes sleep and Fast Startup, so a power-on may not change it.
  - An `id:` value compares by exact equality. Stdout/stderr of the probes are ignored.
  - State lives in setup-state (`lastAutoStartedBoot` / `lastAutoStartedDay`), wired at main.ts:2677-2696.

## 9. Single instance and `hiday://`
- `app.requestSingleInstanceLock()`; quit if not obtained (main.ts:3068-3072).
- `second-instance` → `reopenMainWindow`. This is how a deep link reaches Windows (and Linux). **argv is not parsed.**
- `open-url` (macOS, registered before ready) → `event.preventDefault(); reopenMainWindow()`. **The URL is ignored.**
- `reopenMainWindow` does nothing until `startupComplete`, so a cold-start link just launches the app.
- **Registration:**
  - electron-builder `protocols: [{name:"Hi Day", schemes:["hiday"]}]` writes the macOS Info.plist `CFBundleURLTypes`. NSIS ignores it.
  - At runtime, `registerDeepLinkScheme()` runs last, after the tray and updater (main.ts:3039-3066):
    - packaged: `app.setAsDefaultProtocolClient("hiday")`
    - dev: `setAsDefaultProtocolClient("hiday", process.execPath, [resolve(argv[1])])`
- If the window is hidden when reopened, it receives `window:reopened` so the renderer refetches the day.

## 10. Auto-updater
- **File:** M/auto-updater.ts.
  - `supportsSilentAutoUpdate` = win32 or linux. **macOS is set to `'unsupported'`** because it is unsigned and Squirrel.Mac refuses, so it relies on the manual banner.
  - Packaged only. `autoDownload=true`, `autoInstallOnAppQuit=true`.
  - Checks immediately, then every `CHECK_INTERVAL_MS = 4h`.
  - Phases: `idle | checking | downloading | downloaded | unsupported`. Any error is reported as `unsupported`.
  - A downloaded version that isn't newer is reported as idle.
  - `quitAndInstall()` runs on `update:restart`.
- **Feed:** electron-builder `publish: github onja-org/hi-day-releases`.
  - Windows assets: `hiday-win-x64.exe`, `.exe.blockmap`, `latest.yml`.
  - macOS assets: `hiday-mac-{arm64,x64}.{dmg,zip}` plus `.blockmap`, and `latest-mac.yml`. The zip is kept for future Squirrel.Mac.
  - `artifactName: hiday-${os}-${arch}.${ext}`, `compression: maximum`. The `--publish never` flag is used and uploads happen in a separate step (scripts/release.sh:36-46).
- **Manual check:** M/update-checker.ts uses `https://api.github.com/repos/onja-org/hi-day-releases/releases/latest`; the releases page is `https://github.com/onja-org/hi-day-releases/releases/latest`.
- **Update dialog copy** (update-check-dialog.ts):
  - "{Hi Day X|An update} is ready to install" / "Restart now to finish updating, or it installs the next time Hi Day quits." [Restart now, Later]
  - "Downloading …" [OK]
  - "Hi Day X is available" / "You have Y. Download the new version from the releases page." [Download, Later]
  - "No newer version found" / "You have Hi Day Y." [OK]
- **Banners:** "Version X downloaded — restart to apply." with a "View update" button.
- **Surfacing notifications:** title "Update available"; body "Version X is downloading." or "Version X is ready — restart to apply."
- **NSIS:** `target nsis x64`, `oneClick:false`, `allowToChangeInstallationDirectory:true`, icon `build/icon.ico`.
- **mac:** dmg and zip for x64 and arm64; category `public.app-category.productivity`; `identity:"-"` (ad-hoc); `hardenedRuntime:true`; entitlements as in §4. **No notarisation config.**
- **beforePack.mjs:** checks the side-car is present (with its JSON data files on Windows), and on macOS that the helper is universal. **afterPack.mjs:** Linux-only `--no-sandbox` wrapper; it does nothing on Windows or macOS.
- **Signing:** there is no Windows code signing. sign.ps1 (signtool, env `WIN_CODESIGN_PFX_PATH` / `_PASSWORD` / `WIN_CODESIGN_THUMBPRINT`, timestamp `http://timestamp.digicert.com`) is not wired in.
- **Migration note:** Windows electron-updater installs whatever `latest.yml` points to, which is the only automatic path onto a Rust build. macOS has no automatic path.

## 11. Device identity, auth storage, userData
- **Fingerprint:** `userData/device-fingerprint.txt`, a plaintext `randomUUID()` (M/device-identity.ts). It is not derived from hardware, so it carries over to a new implementation as long as the file is read.
- **Session:** `userData/session.dat` (M/auth-store.ts).
  - Written with `safeStorage.encryptString(JSON)` when `isEncryptionAvailable()`, else plaintext. If decryption fails, `load()` returns null, which means a re-pair.
  - **VERIFY format for Rust decryption.** Windows: Chromium os_crypt, a "v10" AES-GCM key in `userData/Local State` wrapped with DPAPI. macOS: Keychain item "Hi Day Safe Storage", AES-CBC with PBKDF2. If Rust can't decrypt it, every user has to pair again.
  - Session fields: `email, name?, organisationName, userId?, organisationId?, deviceId, deviceToken, lastProjectId?, lastTaskId?, recentProjectIds?, waylandScreenshotGranted?`.
- **userData location:** `app.setName("Hi Day")` sets it, so `%APPDATA%\Hi Day` on Windows and `~/Library/Application Support/Hi Day` on macOS. Unpackaged it is `appData/Hi Day (dev)` unless `--user-data-dir` is given (main.ts:300-311).
- **Other userData files:** `setup-state.json`, `offline-cache.json`, `idle-hold.json`, `pending-timer-ops.json`, `crash-relaunch-history.json`, `offline-queue.db`, `url-sessions.sqlite`, and `url-capture-debug.jsonl` (only with `HIDAY_DEBUG_URL_CAPTURE=1`).

## 12. Quit/close behaviour and `main.ts` platform gates
- **Close button:** the remembered `CloseAction` (`quit` | `minimize`→hide), otherwise the renderer prompt `window:closeRequested`. `isQuitting` bypasses this.
- **`window-all-closed`:** quits unless on darwin. The window normally hides, so this rarely fires.
- **`activate`:** reopens the window (macOS).
- **`before-quit`:** sets `isQuitting`, calls `preventDefault()`, shows quit progress (unless a power event caused the quit), pauses the timer, drains unsent records (skipped for power events), stops URL capture, the heartbeat and sync, then calls `app.quit()` again (main.ts:3147-3179).
- **Crash recovery:** `uncaughtException` and `unhandledRejection` trigger a best-effort pause, then `app.relaunch()` and `app.exit(1)`, with a loop guard (main.ts:411-437).
- **Notifications:** no permission request on any OS; everything is gated on `Notification.isSupported()`.
  - "Time tracking stopped" / {body}
  - "Not tracking time" / "Open Hi Day and log in to start tracking." | "You're not tracking time."
  - Timer notice: title "Hi Day", body from the renderer.
  - Surface notices: "Screenshot capture enabled" / "Screenshot capture has been enabled by your admin." plus the update ones.
- **Dialogs:**
  - Sign out: "Sign out of Hi Day?" with detail "Your timer will be paused, and signing back in means approving this device in your browser again." (or without the first clause) [Sign out, Cancel].
  - About: message "Hi Day", detail "Version X" [OK].
  - Allowed-apps notice: "Your organisation now tracks time from the mobile app. Your timer has been stopped and you can't start one here."
- **Every `process.platform` gate in main.ts:** 163/180 (spawn), 625-638 (registry source: darwin→`apple-events`, win32→`uia`), 898/930 (tray size), 936 (overlay), 944 (dock badge), 1244/1254/1282 (Linux trackers and idle), 1349 (focus steal vs flash), 2737/2757 (permission status), 2777 (Grant Access), 2819 (open settings), 2945/2978 (Linux browser restart/activation), 3086 (AUMID), 3111 (window-all-closed).

## 13. Platform/OS values sent to the backend
- **Pairing** (`auth:startPairing`, main.ts:1997-2008; api-client.ts:28-34): `{deviceFingerprint, platform: 'windows'|'macos', osVersion: os.release(), hostname: os.hostname(), appVersion: app.getVersion()}`.
  - **`os.release()` on macOS is the Darwin kernel version** (e.g. "23.5.0", not "14.5").
  - **On Windows it is e.g. "10.0.22631"**, which is what Windows 11 reports too.
  - The Rust port must send the same strings.
- **Heartbeat** (api-client.ts:412-442): `{appVersion, appCaptureStatus?, appCaptureDetail?, urlCaptureStatus?, urlCaptureDetail?, displaySession?}`. `displaySession` is always null off Linux. On a 400 it retries with `{appVersion}` only.
- **URL capture health** (url-capture-health.ts):
  - `degraded` resolver → "The website reader kept stopping and has been switched off until the app restarts."
  - caps lacking `url` → the last error detail, or "Website tracking is not available on this device."
- **Ready-event platform strings** (logged only): `darwin`, `win32`.

## 14. Renderer per-OS differences
- The only per-OS differences are the two macOS banners in §4 (renderer.ts:1723-1801; index.html:86-106).
  - The settings button is hidden unless the platform is macOS.
  - The Accessibility banner is macOS-only.
- The browser-restart setup screen is Linux-only (`browser-restart-prompt.ts:96`).
- No OS-specific keyboard shortcuts or title-bar variants. The title bar is custom with `frame:false` everywhere.

---

## Timeouts and intervals
| What | Value | Where |
|---|---|---|
| Window sample | 5 000 ms | window-sampler.ts:8 |
| Screenshot default / period | 600 000 ms / 600 000 ms | screenshot-sampler.ts:6,11 |
| JPEG quality | 70 | screenshot-sampler.ts:19 |
| Renderer status / permission poll | 15 000 ms | renderer.ts:11 |
| Screen Recording grant re-poll | 2 500 ms for up to 30 000 ms | renderer.ts:26-27 |
| Renderer idle poll / main idle sample | 10 000 ms / 10 000 ms | renderer.ts:20; main.ts:391 |
| PowerAdapter idle poll / threshold | 5 000 ms / 120 000 ms | power-adapter.ts:27-28 |
| Surface "active" idle threshold | 60 s | window-surfacing.ts:59 |
| Resolver request timeout / ping / missed pings | 2 000 ms / 5 000 ms / 2 | resolver-manager.ts:165-176 |
| Restart attempts / backoff | 5 / 1 s doubling to 30 s | same |
| Max stdout line | 1 000 000 bytes | same |
| URL re-resolve heartbeat | 5 000 ms | heartbeat-scheduler.ts:326 |
| macOS focus poll | 1 500 ms | focus-monitor.ts:149 |
| osascript deadline | 1 200 ms | osascript-runner.ts:33 |
| Apple Events `busy` retry | 6 retries, 150 ms apart | darwin/index.ts:77-78 |
| Firefox AX helper deadline | 2 000 ms (equals the manager's, see bug note) | firefox-ax.ts:300 |
| AX field retry sleep | 0.4 s, AX tree depth limit 6 | main.swift:120,67 |
| mdfind / reg query | 3 000 ms | installed-browsers.ts (both) |
| UIA hard deadline | 250 ms | Program.cs:150 |
| Auto-update check | 4 h | auto-updater.ts:222 |
| Same-boot tolerance (fallback) | 120 000 ms | auto-start.ts:146 |
| API request timeout | 5 000 ms | api-client.ts:24 |
