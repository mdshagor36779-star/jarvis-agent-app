# JARVIS AI Agent — Project Update & Handoff Log (`PROJECT_LOG.md`)

> **IMPORTANT FOR EVERY AI AGENT WORKING IN THIS REPO (`projects/jarvis-agent`):**
> 1. **Always reply to the user in natural Bangla (বাংলা)** unless they explicitly ask otherwise.
> 2. **Do not break or remove existing working features** (HUD telemetry, Gemini Live & TTS word-sync, Voice ID, Terminal/Browser/Storage tools, Firebase Auth/Firestore sync). Always read this log and inspect existing code before changing architecture.
> 3. **Update this `PROJECT_LOG.md` file after every completed task/APK update** so any future AI account or agent has full continuity.
> 4. **Verify syntax (`node --check js/*.js sw.js`), browser behavior, push to `master`, build APK via `.github/workflows/build-apk.yml` (on code changes), and download `Jarvis-AI.apk` to `/sdcard/Download/Jarvis-AI.apk`** whenever delivering an Android update.

---

## 1. Project Identity & Core Configuration

- **Workspace Path**: `/data/user/0/ai.antigem/files/home/projects/jarvis-agent`
- **GitHub Repo**: `mdshagor36779-star/jarvis-agent-app` (branch `master`)
- **Live Web Relay / Pages URL**: `https://mdshagor36779-star.github.io/jarvis-agent-app/`
- **Android Package ID**: `com.jarvis.agent` (set in [capacitor.config.json](file:///data/user/0/ai.antigem/files/home/projects/jarvis-agent/capacitor.config.json))
- **Android Signing**: Persistent signing certificate stored in GitHub Actions Secrets (`JARVIS_SIGN_KEY_PEM`, `JARVIS_SIGN_CERT_PEM`, SHA-1 `B5:6D:59:2C:43:8B:60:C5:F8:F6:DA:A1:4A:62:A1:21:2B:A6:98:10`). `.github/workflows/build-apk.yml` loads them into `~/.android/debug.keystore` and auto-increments `versionCode` using `GITHUB_RUN_NUMBER + 100` so new APKs update cleanly without uninstalling or losing local data.
- **Firebase Project**: `jarvis-3f038` (`authDomain: jarvis-3f038.firebaseapp.com`, configured in [js/firebase-config.js](file:///data/user/0/ai.antigem/files/home/projects/jarvis-agent/js/firebase-config.js)).
  - **Known Auth Caveats**:
    - Firebase Console on `jarvis-3f038` currently has **Email enumeration protection** enabled, so `signInWithEmailAndPassword` returns `INVALID_LOGIN_CREDENTIALS` (`auth/invalid-credential`) for both unknown phone/email and wrong password on brand-new installs (`js/app.js` detects known local accounts via SHA-256 `jarvis_known_ids` and separates `"mobile number"` vs `"Gmail"` phrasing). Turning off Email enumeration protection in Firebase Console (`Authentication -> Settings -> User actions`) lets Firebase return exact `auth/wrong-password` and `auth/user-not-found` codes on fresh devices too.
    - App workspace, chats, API keys, tasks, memories, and vault backup are stored in **Cloud Firestore** (`users/{uid}` and `users/{uid}/files/vault`), NOT Realtime Database (`jarvis-3f038-default-rtdb.firebaseio.com`).
    - User's downloaded `/sdcard/Download/google-services.json` targets `project_id: "jarvis-3f038"` (`package_name: "com.jarvis.sk"`, empty `oauth_client: []`). Current Auth runs via Firebase Web SDK (`authDomain: jarvis-3f038.firebaseapp.com`, `Phone` and `Email/Password` enabled in Firebase Console). For native Android Google/Phone OAuth if needed later, `com.jarvis.agent` + SHA-1 `B5:6D:59:2C:43:8B:60:C5:F8:F6:DA:A1:4A:62:A1:21:2B:A6:98:10` should also be registered.
- **Tool Server Repo (Private)**: `mdshagor36779-star/jarvis-tools-server` (`https://github.com/mdshagor36779-star/jarvis-tools-server`, local clone `/data/user/0/ai.antigem/files/home/projects/jarvis-tools-server`). Empty catalog (`tools: []`), private owner & AI access only; tool payloads target `JARVIS STORAGE/Tools/<id>/` on Google Drive.
- **Current Latest Build**: Cache stamp `2026-12-21-23` (see Section 3 below; built via `.github/workflows/build-apk.yml`).

---

## 2. File & Architecture Map

- [index.html](file:///data/user/0/ai.antigem/files/home/projects/jarvis-agent/index.html) — App shell: `#introHost` (`#boot` loader without skip button), `#lockHost`, `#authHost` (`#authFormBody`, `#authVerifyBox`, `#authOtpBox`, `#authRecaptcha`), `main.app` HUD, `#toolSheet`, `#chatView`, `#drawerView`, `#setView`, `#driveConnect`, and inline `#boot` critical styles matching `hud.css`.
- [css/tokens.css](file:///data/user/0/ai.antigem/files/home/projects/jarvis-agent/css/tokens.css), [css/hud.css](file:///data/user/0/ai.antigem/files/home/projects/jarvis-agent/css/hud.css), [css/agent.css](file:///data/user/0/ai.antigem/files/home/projects/jarvis-agent/css/agent.css) — Responsive `--s`/`--vh`, native `100dvh`, GPU-friendly panes (`translate3d`), no `backdrop-filter`/`filter: blur` lag traps, `html.kb-open` rule to pause heavy background layers during typing.
- [js/store.js](file:///data/user/0/ai.antigem/files/home/projects/jarvis-agent/js/store.js) — Persistent state (`jarvis_agent_v2_*`), `VOICE_PERSONAS` (`JARVIS`/`Charon`, `MYRAA`/`Kore`, `ARLO`/`Orus`, `FINN`/`Fenrir`), `resetAccountWorkspace()`.
- [js/auth.js](file:///data/user/0/ai.antigem/files/home/projects/jarvis-agent/js/auth.js) — Fast `initializeAuth` (`indexedDBLocalPersistence`/`browserLocalPersistence`, skipping slow `iframe.js`), email/phone helpers (`toE164Phone`), `sendPhoneOtp`/`confirmPhoneOtp` (`RecaptchaVerifier` + `signInWithPhoneNumber` + password credential linking), Firestore `users/{uid}` & `users/{uid}/files/vault`, `sendEmailVerification` / `resendVerification` / `checkEmailVerified`.
- [js/app.js](file:///data/user/0/ai.antigem/files/home/projects/jarvis-agent/js/app.js) — Main controller: full boot sequence (`MIN_BOOT_MS = 2100`), Gmail verification gate, `resetWorkspaceForSwitch()`, immediate `flushCloudSave()`, Storage UI (`Mobile Storage` + `JARVIS Storage`), double-back handler (`window.__jarvisBack`), Settings & Chat wiring.
- [js/hud.js](file:///data/user/0/ai.antigem/files/home/projects/jarvis-agent/js/hud.js) — Scaling, `kb-open` keyboard focus optimization, smart-pausing `rainCanvas`, `initBootAndLock`, hardware telemetry via `JarvisNative`.
- [js/gemini-live.js](file:///data/user/0/ai.antigem/files/home/projects/jarvis-agent/js/gemini-live.js) & [js/gemini-engine.js](file:///data/user/0/ai.antigem/files/home/projects/jarvis-agent/js/gemini-engine.js) — Gemini Live WebSocket (`bn-BD`/`bn-IN`/`en-US` transcription, `START_SENSITIVITY_HIGH`, `450ms` prefix padding), streaming TTS & STT.
- [js/tool-server.js](file:///data/user/0/ai.antigem/files/home/projects/jarvis-agent/js/tool-server.js) — Private GitHub Tool Server client & empty-state store UI (`#btnTopTools`, `mdshagor36779-star/jarvis-tools-server`), token stored in user's Firestore-synced settings (`ghToolToken`), ready to download tools/weights directly into Google Drive (`JARVIS STORAGE/Tools/<id>/`).
- [js/drive.js](file:///data/user/0/ai.antigem/files/home/projects/jarvis-agent/js/drive.js) & [android-native/JarvisNative.java](file:///data/user/0/ai.antigem/files/home/projects/jarvis-agent/android-native/JarvisNative.java) — Google Drive v3 OAuth/folder client and Android native bridge (real file browsing, `StatFs`, external browser OAuth, binary read/write, `ensureSubfolder`, battery/CPU/thermal telemetry).
- [.github/workflows/build-apk.yml](file:///data/user/0/ai.antigem/files/home/projects/jarvis-agent/.github/workflows/build-apk.yml) — CI Capacitor Android generator & APK builder (stages only web assets + `JarvisNative.java` + `JarvisForegroundService.java` + `MainActivity.java`).

---

## 3. Chronological Update & Bug-Fix History

### 2026-12-21 — `2026-12-21-23` (No Browser OAuth Loop, Persistent Tools State & Storage Root Navigation)
- **Stopped Automatic Browser Redirect / Double OAuth Loop (`js/drive.js`, `js/app.js`)**: `autoReconnect()` and `window.__jarvisOAuthCallback` no longer auto-open external Chrome (`Drive.connect({ silent: true })` / repeat `Drive.connect()`) when a 1-hour Drive access token expires; instead, an inline `SESSION EXPIRED` banner with an explicit **RECONNECT** button appears inside JARVIS STORAGE while keeping cached folders intact. `Drive.restoreToken()` no longer restores expired tokenless-refresh sessions from Firestore, and `Drive.saveToken()` resolves Google account identity via `Drive.about` with `login_hint` instead of firing `jarvis-drive-account-cleared` blindly before knowing whether the account changed.
- **Fixed Intermittent Disappearing Tools / Downloaded / Skills After Refresh (`js/tool-server.js`, `js/drive.js`)**: Removed `.catch(() => null)` inside `ToolServer.verifyInstalled()` that previously misclassified `401` / rate-limit / offline / timeout errors as `404 not found` and temporarily hid installed tools under `needs_reinstall` until re-adopted later. Now only a confirmed `404` or `trashed` folder demotes an install, `_verifyPromise` deduplicates concurrent checks, and `clearInstalledForAccountChange()` preserves Mobile installs and only clears Drive installs on real account switches or explicit sign-out.
- **Added "Storage" Root Button Across JARVIS & Mobile Storage (`js/app.js`, `css/hud.css`)**: Added the `Storage` chooser button (`[data-fm-pick-root="1"]`) directly in the JARVIS Storage top header bar (matching Mobile Storage) and `‹ Back to Storage` buttons on the Google Drive sign-in, Mobile permission, and folder-picker views so returning to the two-folder chooser (`Mobile Storage` | `JARVIS Storage`) is always one tap away.
- Build stamp bumped to `2026-12-21-23`.

### 2026-12-20 — `2026-12-20-22` (Complete Tool Store + Storage + Viewer + Back Glitch & Auth Hardening)
- **Tool Store Uninstall Deletes Storage Files Completely**: `ToolServer.uninstall()` now removes recursive Drive folders inside `JARVIS STORAGE/Tools/<tool-id>/` (even if `driveFolderId` was missing/stale), clears `Drive` folder/list caches (`dirCache` + `listCache` inside `Drive.remove`), deletes local Mobile CacheStorage & Vault `/tools/<id>`, updates `_index.json`, and emits `jarvis-tools-changed` so Storage updates immediately. Deleting a tool folder from Storage also syncs `ToolServer.verifyInstalled()`. Fixed Mobile Storage tool install guard in `downloadToDrive()` (`storageMode() !== 'mobile'`).
- **Isolated `TOOLS` vs `STORAGE` Screens**: Introduced `activeToolSheet` state + `isSheetActive()` guards across `renderStorage()`, `fmSetPanel()`, `fmClearPanel()`, `recheckMobileAccess()`, `loadDriveFolder()`, `renderToolsPanel()`, and OAuth completion handlers (`jarvis_oauth_origin`). Signing into Google Drive from Tool Store no longer dumps Storage folders onto Tool Store, and Storage refreshes never overwrite Tools.
- **Fixed Folder Back-Navigation Glitches**: Fixed `sameFolder` root check in `loadDriveFolder()` (so navigating Back to Root no longer leaves subfolder files visible), switched folder navigation/Back to instant cache-first paint, fixed nested double scrollbars (`.tool-body.is-storage-list` vs `.fm-storage-scroll` + pull-to-refresh target), removed `backdrop-filter` WebView compositor ghosting, and wired Android Back button to dismiss open dialogs/action sheets cleanly before navigating up.
- **Pro Row & Archive (`ZIP`/`APK`) UI + Universal Dedicated Full-Screen Viewer**: Fixed clipped/broken `"VIEW"` & `›` alignment next to archive rows (`fileIcon`, `.fm-row-chev`, `.fm-view-pill`, centered `.fm-more`), ensured file view (`fm.viewer`) always takes precedence over archive listing (`fm.archive`), added instant tap-to-open on Mobile Storage & Vault files too, added loading spinner + image/audio/video/PDF/text/binary-hex-inspector viewer modes + `SAVE TO DEVICE` action, and raised `JarvisNative` preview limits (`1.5 MB` UTF-8 text, `32 MB` Base64 archive/media with OOM guard).
- **Auth Hardening**: Bounded Phone OTP `signInWithPhoneNumber` (`15s` timeout) & `confirmPhoneOtp` profile sync (`3s` timeout) and ensured `#btnAuthSubmit` busy state resets cleanly after completion.
- Build stamp bumped to `2026-12-20-22`.

### 2026-12-20 — `2026-12-20-21` (STORAGE viewer, ZIP/APK browsing, menu actions, refresh fix)
- Fixed duplicate pull-to-refresh listeners and made refresh require a deliberate 150px pull at the exact top with a 2.5s cooldown; no more glitchy refresh on a light pull.
- All files now open in a dedicated full-screen VIEW screen (code/text, image, binary info) with BACK/CLOSE — no inline box rendered inside the folder list.
- ZIP/APK/JAR and other zip-based files are recognised as containers: the menu says **VIEW** and opens a browsable folder list of their entries. Nested folders and text/code entries open inside the same viewer. Stored/deflated entries are supported.
- Text/code files now use **VIEW** too; folder rows keep **OPEN**.
- Fixed the other storage menu actions: rename, delete, copy, move and Save to device now work for Drive, JARVIS Vault and real Mobile Storage (native `fileAction` bridge added to `JarvisNative.java`).
- Build stamp bumped to `2026-12-20-21`.

### 2026-12-20 — `2026-12-20-20` (stable Drive session, storage chooser, same-account tools preserved)
- Drive session no longer logs out a few minutes after reopening: near-expiry access tokens stay "connected" and are silently renewed on the next API call; the cloud-backed token is always restored on boot.
- A stable Google account id (`jarvis_drive_account_id`) is kept separately from the access token. Reconnecting the SAME account preserves its installed tools/skills without re-downloading; a DIFFERENT account still cannot inherit them.
- Re-adoption: on connect/reconnect the app scans `JARVIS STORAGE/Tools/` and marks folders with a real `manifest.json` as installed — no fake state, no unnecessary reinstall.
- First open now shows a centred storage box: **Mobile Storage** (tools install locally) / **JARVIS STORAGE** (Google sign-in required before the store opens). Previously chosen storage is remembered.
- TOOLS tab shows no tools until a storage is chosen and ready; with JARVIS STORAGE selected but disconnected it shows a connect prompt. Mobile Storage uses local Cache Storage with on-demand skill reads.
- Build stamp bumped to `2026-12-20-20`.

### 2026-12-19 — `2026-12-19-19` (Drive session survives update; no fake tools offline/new account)
- Drive token is now cloud-backed (Firestore user settings) and restored on boot, so an app update / local data wipe no longer forces the user to sign in to JARVIS STORAGE again.
- Drive disconnect and fresh sign-in now clear all installed-tool records via events + a persisted identity marker. With no Drive connection, TOOLS/DOWNLOADED/SKILLS show no installed tools or skills, and the AI prompt never declares stale tools.
- A new Google account cannot inherit the previous account's tools/skills; installs are verified against the current Drive on open.
- STORAGE header reduced to a single compact row: quick-folder chips + "+ FOLDER" only. Removed STORAGE title, item/quota text, breadcrumbs, SORT label, and all filler; box is much smaller.
- Build stamp bumped to `2026-12-19-19`.

### 2026-12-19 — `2026-12-19-18` (STORAGE: compact quick-button box)
- The quick-folder chip row in JARVIS STORAGE now has a fixed compact height (30px, no extra padding) instead of an oversized box; chips are smaller with tighter gaps.
- Build stamp bumped to `2026-12-19-18`.

### 2026-12-19 — `2026-12-19-17` (STORAGE: hide index files, tap-to-open files)
- App-generated index records (`skill-index.json`, `_index.json`, and `index.json` inside Tools) are hidden from the JARVIS STORAGE file list — no more clutter in the tool folder.
- Tapping a file now opens it directly into the inline preview (previously it only opened an options menu). The ⋯ button still opens the action menu; long-press still works.
- File open made robust: shared `openPreviewForDrive()` handles text/images/extensionless files, catches errors with a clear toast, and scrolls the preview into view so its content is actually visible.
- Build stamp bumped to `2026-12-19-17`.

### 2026-12-19 — `2026-12-19-16` (Tool store: real install only, no fake states, compact UI)
- Fixed the "file not found" install failure: download URL was built from `file.path` (already `tools/<id>/...`) causing a doubled/broken path. Now uses the catalog `rawUrl` / filename directly; all catalog files verified HTTP 200.
- Install writes an `INSTALLED` record ONLY after every file downloads and saves in Drive. Downloading/failed attempts are transient progress only — never appear as installed skills or fake folders.
- The 6 MB ZIP archive is optional (real skill text lives in `skills-bundle.json`); a slow/failed archive no longer breaks an otherwise valid install.
- Removed ACCESS / GitHub repository config button from TOOLS bar. Errors shortened (e.g. "File not found on server", "Network error").
- Tool cards show size in MB + estimated install time, with a fixed compact height (no runaway text/box growth). DOWNLOADED tab shows only real installs.
- Build stamp bumped to `2026-12-19-16`.

### 2026-12-19 — `2026-12-19-15` (New-account Drive folder creation fix)
- Root cause: signing in with a NEW Google account kept the previous account's cached folder IDs (root/subfolder/structure cache), so `ensureStructure()` tried to create/find folders under stale IDs and failed with 404 ("could not create folders").
- Fresh sign-in now clears ALL Drive caches (folderCache, dirCache, listCache, persisted structure/list cache) and never carries the previous account's refresh token into the new session.
- Folder creation is now sequential with retry on rate-limit/5xx and re-list after create races, so a brand-new account reliably gets Projects, Models, App Data, etc.
- Hardened `apiFetch` with retry/timeout handling. Build stamp bumped to `2026-12-19-15`.

### 2026-12-18 — `2026-12-18-14` (Final tool-store fix: real install folder, real skill use, no fake installed state)
- Fixed critical install bug: `Drive.ensureSubfolder()` returns a folder ID string, but install code used `folder.id`; this could save tool files in wrong place / break real install. Now files are saved into the actual `JARVIS STORAGE/Tools/<tool-id>/` folder.
- Install is real only after download+Drive save+manifest+skill index succeed; failed/partial install shows retry/reinstall (no fake installed state). Legacy wrong `fast-game-tool` install is auto-marked for reinstall.
- Skills are grouped by tool in SKILLS tab. `read_tool_skill` reads from installed Drive bundle first, then public raw bundle, with smart skill-name matching.
- Installed tool declaration (`game_build_skill`) is registered to Gemini/tool engine so JARVIS can load and use the skill instructions on demand. Live/chat prompt also gets installed tool block.
- TOOLS catalog sync stays public (no token required), Drive session restore on STORAGE open improved, and cache/build stamp bumped to `2026-12-18-14`.

## 3. Chronological Update & Bug-Fix History

### 2026-12-18 — `2026-12-18-12` (Game Build Skill store/install/Drive reliability fix)
- **Tool renamed/published**: Public tool server updated from `fast-game-tool` to `Game Build Skill` (`id: game-build-skill`, v1.0.0). Catalog includes icon, manifest, skill-index (83 skills), raw fallback URLs, and release asset `game-build-skill-1.0.0.zip`.
- **Real install flow**: TOOLS install now downloads/verifies files, shows progress, saves to `JARVIS STORAGE/Tools/<tool-id>/` (manifest + skill-index + tool files), writes installed index only on success. Failed installs are marked incomplete/retry (no fake installed state). Release-asset download falls back to raw GitHub file for reliability.
- **No app update needed for future tools**: app keeps syncing public `registry.json` on TOOLS open; each tool is separate catalog entry/folder/asset, so newly published tools appear/install without rebuilding app.
- **Skill use path**: installed tool skills are indexed locally and exposed to Gemini via system prompt + new tools (`list_installed_tools`, `read_tool_skill`) so JARVIS can load installed skill files from Drive and apply them on demand.
- **Drive sign-in stuck fix**: if Drive is already connected, connect flow returns success immediately and storage UI opens (no stuck “SIGNING IN” panel). OAuth return handling remains for real browser sign-in.
- **Repo/release**: jarvis-tools-server pushed (`fac0c08`) and release `game-build-skill-1.0.0` published with zip asset. JARVIS app build stamp bumped to `2026-12-18-12`; APK rebuilt and newest placed in `/sdcard/Download`.

### 2026-12-18 — `2026-12-18-11` (FAST GAME TOOL public release in JARVIS Tool Server)
- User requested: release the "fast game tool" as a public tool in the JARVIS tool server. Source provided: `https://github.com/gamedev-skills/awesome-gamedev-agent-skills.git` (public, Apache-2.0, 82 SKILL.md files, router + game-loop + 10 engines).
- **Tool server repo (`mdshagor36779-star/jarvis-tools-server`, now PUBLIC)**: added `tools/fast-game-tool/` with `manifest.json`, `logo.svg`, `router-skill.md`, `SKILLS.md`, `UPSTREAM-LICENSE`, `UPSTREAM-NOTICE`, and the full bundle `fast-game-tool-1.0.0.zip` (6.0 MB, 83 bundled skills). `registry.json` is now a public catalog (`server: JARVIS PUBLIC TOOL SERVER`, `visibility: public`) containing `fast-game-tool` v1.0.0 with Google Drive target `JARVIS STORAGE/Tools/fast-game-tool/`, GitHub release asset URL, Gemini `aiDeclaration` (`fast_game_tool`) and the full 83-skill list.
- **Public release**: GitHub release `fast-game-tool-1.0.0` published with the zip asset: `https://github.com/mdshagor36779-star/jarvis-tools-server/releases/tag/fast-game-tool-1.0.0`.
- **JARVIS app (`js/tool-server.js`)**: tool catalog sync now works without a GitHub token (public server). Token is optional/rate-limit only and is sent only to `api.github.com` asset hosts (never to third-party hosts). UI copy changed from Private to Public server. Registry caches and installed-skill extraction unchanged.
- Repo pushed (`13998c7` tool server, JARVIS app commit below). Build stamp bumped to `2026-12-18-11`; APK rebuilt and newest kept in `/sdcard/Download`.

### 2026-12-18 — `2026-12-18-10` (Cached Drive listing no longer disappears while the app is idle)
- Verified the previous "instant cold open" fix in a live browser with a seeded Drive token/cache. Reopening the app, unlocking with the time passcode, then opening JARVIS STORAGE still showed `GOOGLE DRIVE · 0 ITEMS`, `RECONNECTING TO STORAGE` and an empty folder — even though `jarvis_gdrive_list_cache_v1` contained `Projects`, `Documents`, `Media`, `notes.txt`, `profile.png`.
- **Root cause**: `hydrateListCache()` stamped restored entries with `Date.now()`, but `Drive.list()` treated any non-forced cache older than 15 seconds as stale. If the user spent a minute on Home before opening Storage, the "cached-first" read went to the network instead, got 401 with the mock/expired token, and never populated `fm.driveFiles`. A freshly imported probe module (hydrated at that moment) returned all five cached items, confirming the TTL race.
- **Fix**: `list()` now uses a 24-hour TTL for non-forced reads (the "show what we already know" path). Every genuine refresh already passes `force: true` (pull-to-refresh, folder navigation, sync, folder create), so real Drive data is never stale; the long TTL only prevents pointless network work and keeps the last known files visible when a session is renewing. Restored entries keep their real timestamp instead of being fake-refreshed.
- Browser proof: before the fix, 401 responses + empty list; after the fix, a fresh page with the same persisted cache lists the cached folders/files immediately even when Storage is opened minutes later.
- Build stamp bumped to `2026-12-18-10`.

### 2026-12-18 — `2026-12-18-09` (Professional JARVIS STORAGE: freeze fixed, working file actions, fast cached open, real action sheet)
- User reported: storage did not feel like a professional file manager; after Google sign-in the folder-create/loading panel never appeared; reopening the app took too long to list folders; after listing, opening JARVIS STORAGE froze/stacked the app; file option buttons looked fine but did not work. Asked for a real, working, professional file-manager feel (hold/tap options like a phone file manager), not just UI decoration.
- **Root cause of freeze/missing panel (critical)**: `renderStorage()` called `window.__jarvisVaultChanged()`, which called `__jarvisRefreshStorage()`, which called `renderStorage()` again — infinite recursion that burned the stack, produced hundreds of DOM re-renders, and swallowed the progress panel before it could paint. `renderStorage()` is now pure; vault writes notify only from `vault.js`.
- **File actions now actually work in the APK**: Android WebView has no `WebChromeClient`, so `window.prompt()` / `confirm()` were silent no-ops. Added a reusable in-app dialog (`fmPrompt` / `fmConfirm`) with input, Enter/Escape, focus and CANCEL/OK/DELETE buttons; replaced every storage prompt (new folder, new file, rename, move, delete) plus the voice-profile prompt/confirm.
- **Options button fixed**: `⋯` lives inside a file row, so the row-navigation handler consumed the tap before the options handler. The `[data-fm-menu]` check now runs first for both Drive and mobile rows. Options open as a real bottom action sheet with icon, title, hint and only actions that work for that item/source (Open, Save, Rename, Copy, Move, Details, Delete, Cancel).
- **Sign-in → folder-create panel reliable**: storage opens first, then the panel is set; `prepareDriveStorage()` yields a frame before the slow Drive calls and shows `JARVIS STORAGE READY` briefly. Removed the parallel folder load that used to race the setup.
- **Fast open**: `js/drive.js` now persists the folder map and list results to `localStorage` and hydrates them on boot, so a fresh app open renders cached folders/files instantly, then refreshes from Drive in the background. All cache invalidations persist too.
- **Professional polish**: shimmer loading rows, item count in the header, working SORT toggle (name / newest / size), image preview for images in Drive/mobile storage, and CSS for the action sheet, dialog and skeletons.
- Build stamp bumped to `2026-12-18-09`.

### 2026-12-17 — `2026-12-17-06` (Voice speed/stability + greeting/name setting + storage sync refresh)
- User reported: after changing voice, voice chat gave repeated errors and got stuck; reply speed became slow in voice/text; AI greeted with "নমস্কার" instead of hello/hi; wanted setting for user name/title so JARVIS addresses user by that name and respects Sir/Boss/Shagor; app-stored files not visible in storage until Drive checked.
- `js/gemini-engine.js`: removed duplicate TTS enqueue on chat completion (agent turn already streams/speaks), reducing lag/stutter/double-speak; added user-title + greeting rules in system instruction (hello/hi rule, no forced নমস্কার on hello).
- `js/gemini-live.js`: chat/live instructions updated with user title rule and hello/hi greeting rule.
- `js/store.js` + `js/app.js` settings: added `User Name / Title` field (saved/sanitized). Empty clears forced title; values like Sir/Boss/Shagor allowed.
- `js/vault.js`: vault save now triggers `__jarvisVaultChanged` so storage UI/cloud/drive mirror refreshes when app writes files.
- `js/app.js`: vault change now schedules Drive mirror and refreshes storage UI; Drive folder load shows cached data then background syncs from Drive and refreshes if new files found.
- Build stamp bumped to `2026-12-17-06`.

### 2026-12-17 — `2026-12-17-05` (Drive storage manager UX: faster refresh, file options menu, no stale folder reopen)
- User reported: Drive files added from Google Drive were not visible in app; folder rows too small; folder/file open slow; storage should feel realtime/professional; reopening storage returned to old folder; no file options (delete/move/copy/rename/details/download).
- `js/drive.js`: `list()` now uses short 15s cache (instead of 120s) and fetches fresh when forced; added `deleteFile/renameFile/moveFile/copyFile/getFile` helpers.
- `js/app.js`: removed extra Drive header actions (kept only `+ FOLDER`); folder/file rows enlarged with bigger icon/text (`css/hud.css`).
- `js/app.js`: added file options menu (⋯ button + long press) with Open/Download/Rename/Copy/Move/Delete/Details/Close for Drive/JARVIS files and basic actions for mobile files.
- `js/app.js`: Drive folder loads show cached data instantly then refresh from network (`force refresh`) for faster perceived open.
- `js/app.js`: Storage open now starts at JARVIS STORAGE root (no stale last folder auto-open) and saves last path state helper added.
- `js/app.js`: OAuth return completion waits briefly for token/connect then runs folder-creation progress panel.
- Build stamp bumped to `2026-12-17-05`.

### 2026-12-17 — `2026-12-17-04` (Storage action buttons removed + folder-create progress panel)
- User requested: remove Upload/Sync/Log out buttons from JARVIS storage header (they came back) and show folder-creation progress in the same sign-in box area while creating Drive folders.
- `js/app.js`: removed `UPLOAD`, `SYNC APP`, `LOG OUT` buttons and hidden file input from JARVIS storage head; kept `+ FOLDER` only.
- `js/app.js`: `prepareDriveStorage()` now updates the in-storage panel with live progress (`Creating Drive folders (done/total): name`) and closes panel after completion.
- `js/app.js`: OAuth return path now waits briefly for connected state, then runs folder-create panel + folder load (avoids instant false "sign not complete").
- Build stamp bumped to `2026-12-17-04`.

### 2026-12-17 — `2026-12-17-03` (Remove OAuth return loading UI + reliable app return/deep-link handling)
- User reported: after Google account confirm, success screen shows but `Go back to app` does not return to APK; manual back shows sign-in not complete; loading UI appears on URL page before success screen.
- `index.html`: added early inline guard for APK OAuth return URLs (`state=apk_...`) to hide boot/auth/app immediately and force black background before modules load (removes loading UI on return URL page).
- `js/drive.js`: bounce return screen now shows static success UI immediately, removes intro/auth nodes, and tries Android intent deep links first (`intent://oauth2redirect...;scheme=com.jarvis.assistant.android;package=com.jarvis.agent;end`) with legacy fallbacks; button triggers return.
- `js/drive.js`: implicit token parse now emits `oauthListeners` success event (`ok:true`) so storage panel can proceed.
- `js/app.js`: when returning from OAuth without immediate connected token, show temporary "COMPLETING SIGN IN / checking result" panel then fail only after timeout (avoids false instant fail during callback race).
- Build stamp bumped to `2026-12-17-03`.

### 2026-12-17 — `2026-12-17-02` (APK OAuth return screen + custom deep-link scheme)
- User requested APK OAuth return/deep-link URL change to `com.jarvis.assistant.android` style and a plain post-sign-in screen (no loading/effect): black/white screen showing `Sign in successful`, `Your JARVIS Drive storage connecting`, `Go back to app`.
- `js/drive.js`: APK deep-link scheme changed to `com.jarvis.assistant.android://oauth2redirect`; web relay bounce screen now renders a static black success screen with the requested text and a manual return link (then auto-returns to app).
- `android-native/JarvisNative.java`: loopback callback HTML updated to same static success screen and new deep-link scheme.
- `.github/workflows/build-apk.yml`: Android intent filter scheme updated to `com.jarvis.assistant.android`; MainActivity accepts both new and legacy `com.jarvis.agent` deep links.
- Important: built-in Google OAuth client is a Web client, so the Google Console Authorized redirect URI must remain the HTTPS page `https://mdshagor36779-star.github.io/jarvis-agent-app/` (not the custom scheme). The HTTPS page receives OAuth and then returns to the app.
- Build stamp bumped to `2026-12-17-02`.

### 2026-12-17 — `2026-12-17-01` (Drive OAuth sign-complete fix for Web-client APK + persistent Firebase login restore)
- **User-reported issues**: after Google sign-in the app still showed `sign not complete` / sign-in failed, and after clearing the app from recents / reopening the APK the account login did not persist (user had to sign in again).
- **Root cause (Drive)**: the built-in OAuth client ID is a **Web** client (`...apps.googleusercontent.com`) with no client secret. The APK was starting the native loopback server but `connect()` still built the auth URL with the default web-relay `redirect_uri` and PKCE/code assumptions for the Web client path; `__jarvisOAuthCallback()` also hard-coded code exchange to `WEB_RELAY_URI`. Token exchange against `oauth2.googleapis.com/token` fails for this Web client with `client_secret is missing`, so the sign-in could not complete.
- **Root cause (login persistence)**: boot raced `Auth.init()` with a fixed 3200 ms window and read `currentUser()` before Firebase had fully rehydrated IndexedDB/local persistence; on a slow restore it treated the transient null as signed-out, removed `jarvis_had_session`, and showed login. `handleAuthUser(null)` also cleared the session marker during startup windows.
- **Fixes implemented**:
  - `js/drive.js`: added `FLOW_KEY` and `clearOAuthFlow()`; choose the OAuth flow from the actual client capability. Built-in Web client (no secret) now uses implicit token flow (`response_type=token`) with the registered HTTPS redirect `https://mdshagor36779-star.github.io/jarvis-agent-app/` in both web and APK (no loopback/PKCE/code exchange). Imported Desktop (`installed`) client JSON with a secret still uses PKCE code flow + loopback/custom scheme and stores the exact redirect URI in `FLOW_KEY`; `exchangeAuthCode()` now uses that exact stored redirect URI.
  - `js/drive.js`: `__jarvisOAuthCallback()` now accepts token/code in hash or query, validates `state` for both token and code paths, clears flow state on success/error, uses the stored redirect URI for code exchange, and reports state-mismatch errors to the in-storage panel.
  - `js/auth.js`: added `Auth.waitForInitialUser()` using `auth.authStateReady()` when available, with `onAuthStateChanged` fallback, so boot waits for real Firebase persistence restoration.
  - `js/app.js`: bind auth listener before reading initial auth state; await `Auth.waitForInitialUser()` (longer when a previous session existed); do not delete `jarvis_had_session` on transient startup nulls/offline init failure; re-check current user after minimum boot wait; keep the session marker for real restored sessions.
  - Build stamp bumped to `2026-12-17-01` across `index.html`, `sw.js`, `js/*.js`, `SW_BUILD`.
  - Syntax verified with `node --check js/app.js js/auth.js js/drive.js sw.js`.

### 2026-12-16 — `2026-12-16-06` (In-storage sign/prepare panel with CLOSE, Home-on-reopen, passcode lock restored)
- **User requirement**: Google sign-in / folder-create UI must be a floating panel **inside the JARVIS STORAGE box only** (not a global blocker), must have CLOSE, must close on Back/cancel/exit, must show a sign-failed message if the user returns without signing in, and must open the folder-create panel immediately on a successful return. A fresh app open must land on Home, not the previous folder/chat pane. Restore the removed password (passcode lock) screen: open = loading → login → password; if already logged in = loading → password (no login).
- **Fixes implemented**:
  - `index.html`: removed the global `#jarvisLoading` full-screen overlay entirely — nothing can block the whole app while connecting storage anymore.
  - `js/app.js`: new `fm.drivePanel` state (`signing` / `preparing` / `failed` / `busy`) rendered by `fmPanelHtml()` **inside `.fm-storage-head` of JARVIS STORAGE only**, always with a `CLOSE` button (`data-fm="drive-panel-close"`). Helpers `fmSetPanel()`, `fmClearPanel()`, `cancelDrivePanel()`; 30 s watchdog + focus/visibility stale check turn an abandoned sign-in into a visible `SIGN IN FAILED` message.
  - `js/app.js`: Back (`closeTopUi`) and closing the tool sheet now dismiss the panel first; root picker / switching storage roots also clears it. Sign-in click, `drive-organize`, `drive-sync` and new-folder progress all use the same in-storage panel.
  - `js/app.js`: OAuth success reopens JARVIS STORAGE and switches straight to the folder-create panel. `jarvis_open_storage_after_auth` now stores a timestamp; stale flags (older than 5 min) are ignored so a cold start returns Home. Returning without sign-in shows the failed panel/message.
  - `js/app.js` boot: `__jarvisSkipIntro = true` for all paths (the boot overlay is the loading UI), removed the two `__jarvisSkipLock = true` assignments. `js/hud.js` `initBootAndLock()` always shows `#lockHost` when `lockEnabled` (default true), marks `main.app` inert until unlock, and the keypad keyboard handler no longer waits for a removed intro host. Result: loading → login → password when signed out; loading → password when signed in.
  - `css/hud.css`: added `.fm-prepare-copy`, `.fm-prepare-close`, `.fm-prepare-bad`, `.fm-prepare-panel.failed` styles.
  - Syntax verified with `node --check js/*.js sw.js`.
  - **Delivered / verified**: pushed as `ae730bd`; Pages run `49997940352` green and live site serves stamp `2026-12-16-06` (no `jarvisLoading` element, in-storage panel code present). APK run `49997942473` green; artifact downloaded to `/sdcard/Download/Jarvis-AI-2026-12-17-complete.apk` (contains stamp `2026-12-16-06`, `fmPanelHtml`/`drive-panel-close`/`cancelDrivePanel`, no `__jarvisSkipLock`, versionName `2026.12.17-0708`, signing SHA-256 `21:2A:EF:9C:…:73:CE`). Device-side install was pending because ADB was disconnected at delivery time (user to reconnect ADB in AntiGem → Settings → ADB Connect, or tap the APK to update in place).

### 2026-12-16 — `2026-12-16-05` (Real two-way JARVIS STORAGE <-> Drive sync with per-project folders)
- **User requirement**: after Drive sign-in the loading panel must be replaced by the folder-create panel; files saved in the app must exist in Drive, and files saved directly in Drive must appear in the app. `/projects/<name>/...` must become `Drive/Projects/<name>/...` so one project's files never mix with another's; app data lives in `App Data`.
- **Fixes implemented**:
  - `js/drive.js`: added `ensurePath(parentId, path)` (creates nested folders under any base); `ensureSubfolder()` now delegates to it.
  - `js/app.js` `__jarvisMirrorDrive()`: no longer flattens paths into names. Vault `/projects/<name>/...` now mirrors to `Projects/<name>/...` (real nested Drive folders), `/data|notes|exports/...` to `App Data/<same>/...`, plus `App Data/jarvis-appdata.json` snapshot.
  - `js/app.js` new `__jarvisSyncFromDrive()`: walks `Projects` and `App Data` recursively, downloads files whose text differs from the Vault copy into matching Vault paths, so anything saved directly in Drive shows up in JARVIS STORAGE. Content comparison prevents mirror/import ping-pong.
  - Wired the import into `prepareDriveStorage()` (right after folder creation) and into `openStorage('jarvis')` (background pull + refresh).
  - Folder creation still runs to completion even if the user leaves JARVIS STORAGE; the panel is only rendered while that pane is open.
  - **Delivered / verified**: pushed as `ce23872`; APK built via Actions run `49836828822`, downloaded to `/sdcard/Download/Jarvis-AI-2026-12-16-complete.apk`, installed in place over the previous build (no uninstall / no data loss). Installed `base.apk` verified: stamp `2026-12-16-05`, `__jarvisSyncFromDrive` present, `needsEmailVerification`/`PRIVATE_OWNER_KEYS`/`showPrivateBlocked` all absent, OAuth replay/persist code present, signing cert SHA-256 `21:2A:EF:9C:…:73:CE` (same persistent cert as the previous build — future updates stay in place). Live Pages site also serves `2026-12-16-05`.

### 2026-12-16 — `2026-12-16-04` (Drive OAuth return no longer leaves the sign-in loader stuck)
- **What was wrong**: after Google sign-in, the deep-link return could arrive before `drive.js` had defined `window.__jarvisOAuthCallback`; native `deliverPendingOAuth()` cleared `pendingOAuthUrl` before checking, so the code was lost and the sign-in loader stayed forever. A stale `loopback` redirect mode could also make `exchangeAuthCode()` send the wrong `redirect_uri`.
- **Fixes implemented**:
  - `.github/workflows/build-apk.yml` `MainActivity.deliverPendingOAuth()`: persist the deep-link URL to `localStorage('jarvis_pending_oauth_url')`, keep it until JS confirms delivery (`value.contains("ok")`), retry every 300 ms otherwise.
  - `js/drive.js`: `exchangeAuthCode(code, redirectOverride)`; APK deep-link code exchange always uses `WEB_RELAY_URI` (the URI Google actually issued the code for). Clears `STATE_KEY`/`VERIFIER_KEY` after success. Added `replayPendingOAuth()` on module load to consume the persisted URL.
  - `js/app.js`: `showStorageLoader()` now has a 30 s watchdog and `hideStorageLoader()` clears it; `checkStaleLoader()` runs on both `focus` and `visibilitychange` so returning from the browser always clears an abandoned sign-in loader. Folder-creation panel still replaces it inside JARVIS STORAGE.
  - Also in `2026-12-16-03`: `signUp()` bounds `sendEmailVerification` (2.5 s) and `saveProfile` (3 s) so neither can hold `CREATING…` forever.

### 2026-12-16 — `2026-12-16-02` (Direct account creation — no verification/access gate)
- **What was wrong** (user report from the installed APK): clicking **Create account** left the button on `CREATING…` forever. Logging in with the same credentials worked and showed the **Verify your email** panel, and entering the app showed `PRIVATE / ACCESS RESTRICTED — This JARVIS workspace is private. Your account is not on the owner list.`; owner phone accounts are `p<number>@jarvis-user.local`, never in the old Gmail allowlist.
- **Fixes implemented**:
  - `js/auth.js`: `signUp()` no longer lets `saveProfile()`'s Firestore write block account creation — wrapped in a 3 s `Promise.race` with try/catch. The Firebase Auth account is already created at that point, so the UI can no longer hang on `CREATING…` because of a slow/flaky Firestore.
  - `js/app.js`: removed **all** email-verification gates — in `handleAuthSubmit()` (login + signup early returns), `handleAuthUser()` and `boot()` (`earlySync` gate + boot-time verify panel). New accounts now go straight into the app; the verification email is still sent in the background but is never blocking. Removed the now-unused `needsEmailVerification()`.
  - `js/app.js`/`css/hud.css`: in-app private/owner allowlist and its `ACCESS RESTRICTED` panel were already removed in `2026-12-16-01`; confirmed no `PRIVATE_OWNER_KEYS`/`showPrivateBlocked`/`private-block` references remain.
  - Cache stamp bumped `2026-12-16-01` -> `2026-12-16-02` across `index.html`, `sw.js`, `js/*.js` and `SW_BUILD`.

### 2026-12-16 — `2026-12-16-01` (Removed in-app private gate, cache bust, APK signature verification)
- **What was wrong**: A client-side `PRIVATE_OWNER_KEYS` / `showPrivateBlocked()` gate in `js/app.js` blocked the owner's own app and web access whenever the signed-in Firebase email did not match the hard-coded list. The user asked for the **repository/server** to be private, not for the app itself to be locked.
- **Fixes implemented**:
  - Removed `PRIVATE_OWNER_KEYS`, `isPrivateOwner()`, `showPrivateBlocked()` and the `handleAuthUser()` gate call from `js/app.js`; removed the `.private-block/.private-card` styles from `css/hud.css`. `handleAuthUser()` is back to the original cloud-restore/HUD flow.
  - Bumped every cache stamp from `2026-12-14-22` to `2026-12-16-01` in `index.html`, `sw.js` and all `js/*.js` import URLs, and fixed the stale `SW_BUILD` in `js/app.js` (`2026-12-12-netonly-9` -> `2026-12-16-01`) so the fix reaches phones immediately instead of serving cached gate code.
  - **APK signature finding**: verified certs with `openssl`: installed/old APK `81:BF:B4:...:B4:0B` (SHA-1 `5F:5A:25:1C:...:6C`, AGP-generated `CN=Android Debug`, 2026-12-15). New CI-pinned APK `21:2A:EF:9C:...:73:CE` (SHA-1 `B5:6D:59:2C:...:98:10`, `CN=JARVIS AI`) — matches the long-standing Actions secret, so **all future builds are mutually updateable**. The old debug key was generated on an ephemeral runner and is not recoverable, so the currently installed `81:BF` app cannot be upgraded in place; a one-time uninstall/reinstall is required, after which in-place updates work forever. Cloud restore brings back the workspace after sign-in.
  - GitHub Pages note: repo is currently **public** because free-account GitHub Pages does not serve private repos, and a private Pages site would need GitHub login that the WebView does not have. Real privacy belongs in Firebase (disable public sign-up + lock Firestore rules), not in the client gate.

### 2026-12-15 — `2026-12-15-15` (Drive Folder Upload Visibility, App Data Auto-Sync, Sign-in -> Folder-Create Panel Flow & Unified Mobile/Drive UI)
- Fixed `openStorage('jarvis', preservePath)` & `showUploadedInDrive` (`Media/Images`, etc.) always passing `force: true` to `Drive.list()` so uploaded photos/files immediately appear inside the target Drive folder without stale cache, and fixed `Drive.createFolder()` invalidating `listCache`.
- Restored `loopback`/`custom_scheme` PKCE OAuth support inside `Drive.redirectUri()` and `Drive.connect()`, plus `Drive.scanDownloadClientJson?.()` fallback on sign-in click and auto-dismissing cancelled `#jarvisLoading` on focus return.
- Updated OAuth completion flow: sign-in overlay hides cleanly and opens `JARVIS STORAGE` directly into the inline `.fm-prepare-panel` ("CREATING STORAGE FOLDERS"), which hides if you leave `JARVIS STORAGE` while continuing folder setup + `window.__jarvisMirrorDrive()` (`App Data` & `Projects` mirror) in background.
- Unified **Mobile Storage** and **JARVIS Storage** headers/summaries/chips/breadcrumbs/action toolbar (`+ FOLDER`, `UPLOAD`, `SYNC APP`, `LOG OUT`) and fixed `act === 'drive-home'` + strict file-type routing so photos never land in `Media/Video`.

### 2026-12-14 — `2026-12-14-14` (Centered JARVIS STORAGE Login Card + 15 GB Free Drive Folder Chips & Quota Footer)
- Centered the unlinked **JARVIS STORAGE** (`renderDrivePanel`) card using `.fm-perm-wrap` to match the Mobile Storage permission box layout, with zero top bar clutter.
- Added quick-jump folder chips (`Projects`, `Models`, `Tools`, `App Data`, `Downloads`) and real 15 GB Drive usage summary in `renderJarvisFiles()`.

### 2026-12-14 — `2026-12-14-13` (Google Drive Loopback & `client_secret*.json`, 3-Slot TOOLS UI, Telemetry Sensor Fix, Storage Redesign & Auth Polish)
- **What was wrong**:
  1. `js/hud.js` hid `native.tempC` whenever `native.cpuLoad` was `null` (SELinux blocks `/proc/stat` on Android 8+), and line 561 overwrote initial temperature with `N/A` right after `tickSys()`.
  2. Google Drive Connect modal printed the `github.io` relay URL, had no `client_secret*.json` loader or Desktop loopback OAuth (`127.0.0.1`), and Storage kept unwanted manual `REFRESH` buttons while mixing `Storage` with folder Up navigation, showing an off-center permission box, and failing to highlight active `Internal` chips.
  3. `TOOLS` (`#btnTopTools`) lacked the 3-slot (`TOOLS` / `DOWNLOADED` / `SKILLS`) layout and showed an intrusive locked header.
  4. Login screen shifted horizontally on swipe (`overflow-x` on `.auth-screen`), wiped entered input on tab switches, lacked Confirm Password on Create Account, blocked 2400ms on Firestore check before entering, and stalled keyboard focus by tearing down background DOM synchronously on `focusin`.
- **Fixes implemented**:
  - **Telemetry (`android-native/JarvisNative.java`, `js/hud.js`)**: Separated `cpuLoad`, `gpuLoad`, and `tempC` evaluation cleanly, added Android `Process.getElapsedCpuTime()` fallback for CPU and reliable `BatteryManager.EXTRA_TEMPERATURE` fallback for `TEMP`, and removed the stale `paintTemp(null, true)` overwrite.
  - **Google Drive Cloud Storage (`android-native/JarvisNative.java`, `js/drive.js`, `index.html`, `js/app.js`)**: Added `JarvisNative.startLoopbackOAuth()` (`127.0.0.1` loopback redirecting back to `com.jarvis.agent://oauth2redirect`), `Drive.importClientJson()` + auto-scan of `/sdcard/Download/client_secret*.json`, file-picker import inside `#driveConnect`, and removed all `github.io` links from Drive Connect UI.
  - **Storage UI & Navigation (`css/hud.css`, `js/app.js`)**: Removed all `REFRESH` buttons, added touch **Pull-to-Refresh** on `#toolBody`, centered the Mobile Permission box with zero header clutter, separated folder `‹ Back` (up one level) from top-right `Storage` root switcher, and fixed active `Internal`/`Download` chip states.
  - **3-Slot TOOLS UI (`js/tool-server.js`, `css/hud.css`, `js/app.js`)**: Redesigned `#btnTopTools` around **TOOLS** (latest online), **DOWNLOADED** (saved on Google Drive), and **SKILLS** (extracted AI skills) tabs with scoped event binding.
  - **Auth & Performance (`index.html`, `css/agent.css`, `js/app.js`, `js/hud.js`)**: Added Confirm Password (`#authPass2`) in Create Account mode, removed OTP clutter from Login, kept per-tab input drafts (`authDraftId`), locked horizontal swipe drift on `.auth-screen`, cut login blocking delay (`knownAccount` fast path + `700ms` cap), and debounced `kb-open` (`180ms`) for crisp keyboard opening.

### 2026-12-14 — `2026-12-14-12` (Private GitHub Tool Server & In-App TOOLS Panel UI)
- Created private repository `https://github.com/mdshagor36779-star/jarvis-tools-server` (`isPrivate: true`, empty `tools: []` in `registry.json`, `schemas/tool-manifest.schema.json`, standalone `index.html` UI, `tools/.gitkeep`).
- Added `#btnTopTools` in the home top bar (`index.html`, `css/hud.css`), `js/tool-server.js` (empty-state Private Tool Server UI, private GitHub Token setup synced per user in Firestore settings `ghToolRepo`/`ghToolToken`, Google Drive `JARVIS STORAGE/Tools/<id>/` delivery pipeline via `Drive.ensureSubfolder` + `Drive.uploadBinary`), and `Store` settings fields (`js/store.js`).

### 2026-12-14 — `2026-12-14-11` (Auto-Connect API Key, Faster Voice/Live Pipeline, Clean MYRAA/ARLO/FINN Voices, Phone SMS OTP Panel & Storage UI Polish)
- **What was wrong**:
  1. Logging in or switching accounts restored the API key, but users had to manually tap Connect and `testGeminiConnection()` fetched all 200 models (`listModels`) before testing generation (~10s).
  2. Voice replies waited too long on silence (`1600ms` post-speech, `resolveLiveModel()` before WebSocket connect), `GeminiTTS` tried flaky Android WebView `speechSynthesis` before neural voices, `LiveTts` used deprecated `'gemini-2.5-flash-live'` and didn't reconnect when switching `JARVIS`/`MYRAA`/`ARLO`/`FINN`, `gemini-3.8-live` rejected `thinkingConfig`, tiny phrase chunking caused end-of-reply stuttering, and `GeminiTTS.onError` spammed transient TTS warnings to the HUD Command Panel.
  3. Storage root folder icons (`Mobile Storage` / `JARVIS Storage`) and top navigation pills (`.fm-path`, `.fm-chip`) were small/plain, the Mobile Storage permission box floated awkwardly at the top, and `/Android/data` appeared blank with no explanation of Android 11+ OS restrictions.
  4. Mobile Number Sign-Up created synthetic local email accounts without an SMS OTP entry screen (`#authOtpBox`).
- **Fixes implemented**:
  - **Auto-connect & 500ms API probe** (`js/gemini-engine.js`, `js/app.js`): `testGeminiConnection()` now probes `postGenerateContent` directly first (`maxOutputTokens: 2`, `5000ms` timeout) before falling back to `listModels(true)`; `refreshFromStore()` and `init()` auto-run `runApiTest(true)` silently whenever a saved API key is loaded or changed.
  - **Low-latency voice & clean personas** (`js/live-tts.js`, `js/gemini-live.js`, `js/gemini-engine.js`, `js/app.js`): Replaced `gemini-2.5-flash-live` with `gemini-3.8-live` / `gemini-3.1-flash-live-preview`, omitted `thinkingConfig` on `gemini-3.8-live`, removed redundant pre-connect REST `resolveLiveModel()` / `Interactions` roundtrips, set Live VAD (`START_SENSITIVITY_HIGH`, `END_SENSITIVITY_HIGH`, `320ms` prefix, `420ms` silence) and dictation silence cutoff (`650ms` after `500ms`), routed TTS to neural Gemini/Live first whenever an API key exists with voice-aware `LiveTts` reconnection, enlarged subsequent TTS flush bounds (`14/140`) to prevent tail stuttering, and muted non-fatal TTS fallback noise in `GeminiTTS.onError`.
  - **Phone SMS OTP UI & Firebase Auth flow** (`index.html`, `js/auth.js`, `js/app.js`): Added `#authOtpBox` (6-digit OTP input, `VERIFY OTP`, `RESEND OTP`, `CHANGE NUMBER`), `#authRecaptcha`, and `Log in with SMS OTP instead` (`#btnAuthOtpLogin`), wiring `RecaptchaVerifier` + `signInWithPhoneNumber` and linking password credential onto the verified phone user (`linkWithCredential`).
  - **Storage UI polish** (`css/hud.css`, `js/app.js`): Added layered glowing SVG folder icons, larger touch-friendly `.fm-path` and `.fm-chip` pills, bottom-anchored Mobile Storage permission hero (`.fm-perm-wrap`), and an honest Android 11+ restriction notice inside `/Android/data` and `/Android/obb`.

### 2026-12-14 — `11c8cc2` (Boot Sequence, Email OTP Verification, Account Cloud Sync, ARLO/FINN Voices, Bangla STT & Persistent APK Signing)
- **What was wrong**:
  1. `firebase-auth.js` `getAuth()` loaded `apis.google.com/js/api.js` and `jarvis-3f038.firebaseapp.com/__/auth/iframe` (~3.3s delay + OAuth console warning), while `#boot` progress bar (`2.8s`) was cut off at `450ms` and had a `SKIP` button.
  2. Signing up with fake/mistyped Gmail logged users straight in without verifying email ownership.
  3. Switching accounts or reinstalling left previous user's `apiKey`/workspace in `localStorage` (`data.settings.apiKey || cur.apiKey`), API key saves waited `1500ms` before writing Firestore, and `refreshFromStore()` forgot to re-render Settings/status/LiveTts after cloud restore.
  4. First-time keyboard tap lagged due to `.auth-aurora { filter: blur(8px) }` and background animation painting while focused.
  5. Every GitHub Actions APK used a random `~/.android/debug.keystore`, forcing users to uninstall before updating.
  6. Voice persona list lacked **ARLO** / **FINN** and clipped soft Bangla words.
- **Fixes implemented**:
  - Switched `js/auth.js` to `initializeAuth` (`0` browser console warnings/errors verified).
  - Removed `#skipIntroBtn` (`SKIP`), aligned `.boot-lines` + `.pg` (`1.85s`) with `MIN_BOOT_MS = 2100` so loading always finishes 100% cleanly before Home or Login appears.
  - Added mandatory Gmail verification (`sendEmailVerification` + `#authVerifyBox`) and blocked common domain typos (`gmial.com`, etc.).
  - Added `Store.resetAccountWorkspace()`, `resetWorkspaceForSwitch(uid)`, and `flushCloudSave()` so API keys, chats, tasks, memories, and settings strictly stay isolated per Firebase `uid` and sync immediately to Firestore.
  - Removed `filter: blur(8px)` on `.auth-aurora` and added `html.kb-open` background pause on input focus.
  - Added **ARLO** (`Orus`) and **FINN** (`Fenrir`) personas alongside **JARVIS** (`Charon`) and **MYRAA** (`Kore`), plus `bn-BD`/`bn-IN`/`en-US` speech transcription hints and `START_SENSITIVITY_HIGH` (`450ms` prefix pad).
  - Configured persistent APK signing in `.github/workflows/build-apk.yml` using GitHub Secrets (`JARVIS_SIGN_KEY_PEM`, `JARVIS_SIGN_CERT_PEM`) and incrementing `versionCode`.

### 2026-12-14 — `575fcd6` (Performance, GPU Blur Removal, Storage UI Redesign & Cleanup)
- **What was wrong**: Empty/unstyled `#boot` flash before `hud.css`, `HUD.initBootAndLock()` removing `#introHost` before `render*()`, `backdrop-filter: blur(...)` slowing Android WebView panes & keyboard open, dangling `${chips}` ReferenceError in `renderJarvisFiles()`, duplicate `STORAGE` header, and verbose filler notes.
- **Fixes implemented**: Matched `<head>` inline `#boot` styles to `hud.css`; removed all `backdrop-filter: blur(...)`; paused `rainCanvas` behind open panes/sheets/auth/inputs; removed JS `--app-h` keyboard thrashing; cleaned Storage cards/badges (`APK`/`ZIP`/`IMG`/`DOC`) and removed filler text.

### 2026-12-14 — `8a390bf` (Storage Tabs/Bar Removal, Blank-Frame Fix, Phone/Password Auth Errors)
- Removed `[JARVIS STORAGE | MOBILE STORAGE]` tabs and `PHONE STORAGE ... %` bar inside Storage folders; added `‹ STORAGE` breadcrumb & fixed `‹ UP` at rootDir; added `#authHost` reveal before `#boot` fade; updated `authErrorText` + SHA-256 `jarvis_known_ids` for proper `mobile number` vs `Gmail` vs `password` errors.

### 2026-12-14 — `af86619` (Permission Crash Fix, Double-Back Exit, Google Drive OAuth Client Flow)
- Fixed `SuperNotCalledException` crash on mic/storage permission dialogs by calling `super.onPause()` in `MainActivity.onPause()`; added `OnBackPressedCallback` double-back exit (`window.__jarvisBack`); added Android external-browser Google Drive OAuth flow (`JarvisNative.openExternal` + `com.jarvis.agent://oauth2redirect` + PKCE) and `StatFs`/binary file bridge methods.

### Earlier Core Milestones (`599dac7` .. `b64cfe1`)
- Word-synchronized TTS & streaming text (`863c38b`), real hardware telemetry via `JarvisNative` without fake values (`99c3b0c`, `ebe6ad0`), GitHub Actions APK pipeline (`eefa930`, `d48d543`), Owner Voice ID & Home tool bar (`6237596`), fast login/restore (`599dac7`).

---

## 4. Planned Next Work (User's Roadmap)

1. **Google Drive Cloud Storage & Downloadable Cloud Tools Server** (after verifying this APK):
   - Set up user's Google Cloud OAuth Client ID (`jarvis-3f038`) + optional `Download/client_secret*.json` auto-detection (inspired by user's `/sdcard/Download/CloudPlayX-0.7.0-source.zip` `GoogleClientFile.cs` pattern) so **Open Browser** connects Google Drive in one tap with zero manual Client ID entry inside the app.
   - Build an optional/on-demand cloud tools & large-data storage workflow on Google Drive / free cloud server so Termux / 3D / heavy tool packages live in the cloud instead of filling phone storage.
