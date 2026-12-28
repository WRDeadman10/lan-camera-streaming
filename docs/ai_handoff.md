# LAN Camera Streaming — AI Handoff

Last updated: 2026-12-28. Another agent may continue from this file tomorrow: read it, then the docs listed under "Read before implementation". The Windows virtual camera driver is a separate repository mounted as the `vcam/` submodule; its handoff is `vcam/docs/ai_handoff.md`.

## Current status

The project is feature-complete across all 16 proposed ecosystem phases and verified on Windows with 219 automated tests passing without regression.

| Area | State |
|---|---|
| Browser sender/viewer, WebRTC (Mode A), tunnel relay (Mode B) | Working; LAN-direct path verified on the user's network |
| One sender + several viewers per room (ADR-018) | Working in tests and with 2-3 browser viewers |
| Quota-safe operation (on-demand MJPEG, localhost viewer, path indicator) | Implemented (ADR-015) |
| External receivers (Python/Unity), MJPEG endpoint | Documented and exercised with a Python receiver (ADR-016, `docs/receiver-guide.md`) |
| Standalone `lan-camera-streaming.exe`, CLI, build automation | Working (ADR-017); the exe serves its own pages, Socket.IO client and driver installer from any folder |
| UI/UX (single-screen responsive, orientation aware) | Delivered (ADR-019/020); viewer layout matches sender; footer vitals and studio switcher; clean element padding |
| Windows virtual webcam "LAN Phone Camera" (DirectShow + Media Foundation) | Implemented and verified on one PC: Windows lists it, Frame Server capture returns live upright 1280x720 at 30 fps (ADR-021/023) |
| One-file installer `lan-camera-setupv<version>.exe` (Inno Setup) | Install, uninstall, reinstall verified silently on this PC (ADR-024) |
| Shared-memory bridge for the DirectShow camera (ADR-022) | **Wired and working** (`VcamShmBridge` -> TCP 7779 -> `Local\LanCamSharedMemory_Video`) |
| Dynamic media source switching & multi-viewer reconnect (ADR-025) | Implemented and verified; `replaceTrack()` hot-swaps tracks without renegotiation |
| 14-Feature Ecosystem Expansion (ADR-026) | **All 14 features delivered**: Audio & Intercom, SHM Bridge, Unity Package (`com.vcam.lancamera`), Studio Switcher, RTSP 1.0 Server, Hardware Torch/Zoom, ABR, Recording/Snapshot Hub, mDNS Discovery, Standby Slate, Battery/OLED Saver, Quick-Join/QR, Stream Transforms, Windows Tray Companion & Auto-Start |
| Sender Auto-Reconnection & Stale Socket Eviction (ADR-027) | Implemented; distinguishes human button press vs non-human disconnects; auto-rejoin on connect/visibilitychange/online; background watchdog; server-side stale sender eviction; version v1.0.23 badge |
| Dynamic Daily Space Wallpaper System | Implemented; React `useWallpaper()` hook & `<WallpaperBackground>` + vanilla JS system; daily caching (`YYYY-MM-DD`); Unsplash optimization; 4-layer inert background |
| Content Security Policy (CSP) Fix | Resolved; full directives for `style-src 'unsafe-inline'`, `img-src`, `connect-src`, `media-src`, `font-src`; 0 console errors |
| Sender Source Selection Initial Visibility Fix | Implemented; CSS default `display: none` for `#fileInputGroup, #urlInputGroup` + `updateSourceInputsVisibility()` on startup |
| CameraManager withAudio ReferenceError Fix | Resolved; added `withAudio = false` parameter to `CameraManager.startCapture()` with audio fallback |
| Camera Focus Controls (Constant / Manual Focus) | Implemented; `applyFocusMode()`, `applyFocusDistance()`, Focus Mode selector, HUD toggle, and tap-to-focus |
| Sender Battery Percentage on Viewer | Implemented; `BatteryMonitor` + signaling relay + viewer vitals footer and HUD pill display |
| Screen Sharing Input Source (ADR-028) | Implemented; `getDisplayMedia()` with unconstrained full quality (`max`) and aspect-preserving proportional scaling (`1080p`, `720p`, `480p`) across landscape and portrait screens, dynamic `applyConstraints` without re-prompt, audio fallback, and native toolbar disconnect handling |
| Resilient Clipboard Copying | Implemented; universal `copyToClipboard()` in `src/public/js/ui-utils.js` with modern `navigator.clipboard` check + `document.execCommand('copy')` fallback for insecure HTTP / LAN IP contexts (`http://<IP>:<PORT>`); fixes `[WARN] Failed to copy diagnostics: Cannot read properties of undefined (reading 'writeText')` |
| Fullscreen HUD Auto-Hiding | Implemented; hides top-right `.video-hud` via `:fullscreen`, `:-webkit-full-screen`, and `.is-fullscreen` with `display: none !important;` in `style.css`; synchronized via `fullscreenchange` in `viewer.js` and `sender.js`; double-click on video toggles fullscreen |
| Screen Share Mouse Cursor Exclusion (ADR-030) | Implemented; `cursor: "never"` merged into `getDisplayMedia` constraints, automatic fallback if rejected, diagnostics reporting of effective setting (`track.getSettings().cursor`) with graceful explanation of Chromium/Windows compositor limitations, dynamic hot-swap without re-negotiation |
| Remote Desktop Control Integration (ADR-031) | **Fully implemented and verified** across all 5 phases: native MSVC C++17 helper (`remote-control-helper` submodule), `RemoteControlManager` with `crypto.scrypt` & 6-digit session PINs, `control-bridge.js` loopback TCP client, Socket.IO signaling events, `lancam-control` WebRTC DataChannel + fallback, normalized letterbox/pillarbox coordinate translation, sender management panel, and viewer HUD/modal controls |
| Distributed 3-System Topology & Helper Auto-Launch (ADR-032) | **Delivered**: HTTP/WebSocket loopback in native helper (`ws://127.0.0.1:8765`), single-instance mutex, automatic HKCU `lancam-control://` protocol registration, auto-launch deeplink via hidden iframe on System X, Inno Setup standalone installer (`control-helper-setup.exe`), server download route `/download/control-helper-setup`, and direct local helper input forwarding |
| Persistent and Resilient zrok Share Reservation (ADR-033) | **Delivered**: Pure JSON `zrok overview` parsing in `src/server/zrok-helper.js` and `start.ps1`; existing share detection and reuse with `zrok share reserved <shareToken> --override-endpoint <targetUrl> --headless`; candidate word generation (`lancam`, `lancamera`, `lancamstream`, `lancamlive`, `lancam<hex>`) with auto-generated fallback; eliminates `Could not bind to reserved 'public:lan'` and `createdAt` regex URL corruption (`1792164730133.shares.zrok.io`); persists reserved share across runs |
| zrok2 CLI Compatibility & Reserved Name Discovery (ADR-035) | **Delivered**: Dual-mode CLI detection (`isZrokV2`), `zrok2 overview --json` parsing, discovery of registered reserved names (`lan` -> `public:lan` / `https://lan.shares.zrok.io`), `share public <target> -n <nameSelection>` hosting, `create name` / `modify name -r` reservation, and `delete share <token>` teardown |
| In-Room Real-Time WhatsApp-Style Chat (ADR-036) | **Delivered**: Auto-generated & persistent display names (`lancam_chat_username`), editable in header; mute/unmute control (`lancam_chat_muted`); slide-out drawer with floating action button & unread notification badge dot; WhatsApp dark theme message bubbles (green/slate, tails, timestamps, checkmarks, sender color tags); dimmed atmospheric Unsplash wallpaper with dark obsidian overlay & shuffle button; Web Audio chime; full mobile responsive viewport (`100dvh`, VisualViewport keyboard pinning, swipe-to-dismiss); rejoin message deduplication & persistent client identity (`senderUserId`) |
| Dynamic Server-Derived Application Versioning (ADR-037) | **Delivered**: Dynamic single-source versioning via `getAppVersion()` reading `package.json` / `__APP_VERSION__`; exposed via `/api/version`, `/api/config`, `/api/discover`, `/health`; dynamic frontend badge hydration (`initializeVersionBadge()`) across sender, viewer, and hub |
| Mobile Zoom, Touch Interaction & TeamViewer-Style Remote Control (ADR-038) | **Delivered**: Universal pinch-to-zoom (1x-4x) and pan across all media sources, zoom-aware letterbox coordinate translation, touchpad Mouse mode, direct Touch mode, adaptive cursor overlay, collapsible mobile control toolbar, virtual keyboard IME text input, auxiliary modifier keys bar, special keys grid, and shortcuts |
| Ubuntu 24.04 & POSIX Linux Hosting Supervisor (`start.sh`, ADR-039) | **Delivered**: `start.sh` mirroring `start.ps1` with bash shebang, strict LF line endings, `--local-only` / `-LocalOnly` / `-l` flags, Ubuntu network discovery (`hostname -I`, `ip -4 addr`), safe `.env` loading, zrok tunnel management, terminal QR codes, and process cleanup traps |
| Mobile Viewport Gesture Isolation & Feed Panning (ADR-040) | **Delivered**: CSS `touch-action: none` on `.video-container`, `#videoWrapper`, `#remoteVideo`, and `#remoteCanvas`; active gesture listeners (`{ passive: false }`); `e.preventDefault()` on 2-finger pinch and drag; single-finger feed panning when `scale > 1.0`; touchpad pointer drag isolation; Safari gesture suppression |
| WebRTC mDNS Local IP Concealment Detection & Multi-Browser Guidance (ADR-041) | **Delivered**: Automatic detection of Windows mDNS local IP concealment; browser vendor & flag scheme detection (Comet, Edge, Brave, Opera, Vivaldi, Arc, Chrome); dismissible warning banner; interactive guidance modal with copyable flag URL & live retest; 233/233 tests passing |
| UX Streamlining & Progressive Disclosure (ADR-044) | **Delivered**: Reachable LAN pairing on localhost (`/api/lan-info`); 1-click viewer sharing with PIN handoff; centered inactive viewport join form; progressive disclosure for sender setup; reactive mDNS guidance; FPS/Resolution/Connection vitals; gated dev diagnostics; 247/247 tests passing |
| Viewport Controls Ribbon & Mobile Swipe Ribbon (ADR-043) | **Delivered**: Relocated `.video-hud` outside video wrapper to eliminate obstruction of Windows window controls; horizontal touch-scrollable ribbon on mobile (`overflow-x: auto; flex-shrink: 0`); eliminated duplicate charging icon (`⚡ 100%`); 237/237 tests passing |
| Mobile Touchpad Edge Auto-Pan & Gesture Disambiguation (ADR-042) | **Delivered**: Zoom-aware edge auto-pan ("push-to-pan") dragging viewport when cursor reaches screen boundary until host screen edges are reached; single-tap click in mouse mode without coordinate jumping; two-finger parallel vertical scroll isolated from pinch-to-zoom; browser double-tap viewport zoom suppression; 237/237 tests passing |
| Security Hardening & Transport Protocol Compliance (ADR-045) | **Delivered**: All 13 audit findings resolved (3 P0, 7 P1, 3 P2); DataChannel lease verification; `senderToken` anti-eviction; helper `POST /input` auth & loopback CORS; RTSP & VCAM PIN auth; IP+room PIN rate-limiting; RFC 2046 MJPEG & RFC 2435 RTSP Q=80; 252/252 tests passing |
| Single Shared Join Form & Inactive Control Gating (ADR-046) | **Delivered**: Consolidated viewer join to single inline form in video overlay; hid inactive sidebar until joined; suppressed 9 inactive sender icon buttons; eliminated Flip Camera duplication between setup and HUD; 254/254 tests passing |
| Abrupt Disconnect Overlay & Technical Diagnostics (ADR-047) | **Delivered**: Structured overlay on abrupt sender disconnects with bold plain-English reason, recovery guidance, collapsible technical bullet points (<details>), dynamic warning/error severity styling, and clean leave-room reset; 254/254 tests passing |
| Comprehensive UX Audit & Polish (ADR-048) | **Delivered**: Dual overlay error alert routing with shake animation, Enter key submission, connecting/starting loading states, universal toast system, shutter flash effect, backdrop/Escape modal dismissal, accessible :focus-visible rings, 36px mobile HUD touch targets; 254/254 tests passing |
| Native Screen Service stream hand-over + receiver keyboard capture (ADR-050) | **Fixed and verified against a real Chrome viewer** (isolated sender, 1920x1080 H.264): DTLS stack upgraded, single stream owner lock, config sync, join retry, SYSTEM-side `tscon` broker, DXGI multi-adapter capture, viewer Keyboard Lock + fullscreen indicator. Real `tscon` transfer and fullscreen Keyboard Lock in desktop Chrome **not** verified live |
| Hosted (Oracle) topology + full audit (ADR-051, ADR-052) | **Delivered and tested, not yet verified on the real VM.** The sender page reaches the helper directly on the user's PC (`helper-transport.js`), the server never dials a helper unless `ENABLE_CONTROL_BRIDGE=true`; `HOSTED=true` mode; helper gated by Host/Origin allow-list with a native consent dialog; ~25 server/browser/helper defects fixed (path traversal, control credential bypass, rate limit, room switching, double input, leaks). Board: `docs/kanban.md`; operations: `docs/deployment.md` |
| Video call for older people (ADR-064) | **Implemented and tested in Chrome with fake cameras**, not yet on real phones: page `/call`, up to four people, everybody can ask to turn the camera of somebody else, green OK and red Cancel |
| Automated tests | `npm test` 311/311 (was 177 pass / 3 fail / 10 cancelled at the start of the audit); `helper-tests.exe` passes; live probe of the helper exe 27/27 (script not in the repo, see "How to test the native sender" for the isolation method) |

Version: `package.json` is 1.0.52 (server only; helper and virtual camera stay at 1.0.50).

## Read before implementation

1. `AGENTS.md` — agent behavior, code style and documentation rules (section 16).
2. `docs/architecture.md` — components, routes (§3), receiver signaling contract (§4), multi-viewer (§11), virtual webcam (§12), build and distribution (§13).
3. `docs/roadmap.md` and `docs/tasks.md` — plan and backlog (open items are the unchecked boxes).
4. `docs/decisions.md` — ADR-001 to ADR-036 and the open decisions at the end.
5. `docs/project-overview.md` — goals, scope, MVP definition.
6. `docs/receiver-guide.md` — how to connect any receiver.
7. `vcam/docs/` — the driver repository (overview, architecture, decisions, tasks, handoff).

## Key facts a new agent needs

- **Run:** `npm start` (source server, port from `.env`, default 3000; the user's `.env` uses 7777). `npm run cli -- --local` or the exe for the console app. `powershell -File start.ps1` runs the zrok tunnel mode.
- **Test:** `npm test` (Node `node:test`; `postinstall` and the tests rely on the generated `src/server/embedded-assets.js`).
- **Build:** `build.bat` (bump version, build driver + installer in `vcam/`, then the exe). `npm run build:exe` alone rebuilds the exe and embeds the newest `dist/lan-camera-setupv*.exe`. After editing anything under `src/public/`, run `node scripts/build-embedded-assets.js`.
- **Tunnel:** zrok carries only page loads and signaling in Mode A; WebRTC media is UDP and never goes through zrok. Mode B (tunnel relay) consumes zrok quota.
- **Rooms:** one sender; viewers unlimited; a room's `mediaMode` is fixed by its creator. The sender must name the recipient of each offer (`targetId`); an untargeted offer is rejected when two or more viewers are present, which is what happens when a phone keeps an old sender page open (hard-refresh it).
- **Virtual webcam data path:** the PC viewer page posts JPEG frames to `POST /api/vcam/bridge-frame`; the server republishes them at `/stream/<room>?pin=<pin>`; both camera components read that stream over loopback HTTP. The room/PIN come from `%LOCALAPPDATA%/LanCamera/session.ini` (DirectShow) or `%ProgramData%/LanCamera/session.ini` (Media Foundation, runs as LocalService), written by the `lancam://` link (Set as Webcam) without UAC.
- **Windows Camera app:** needs the Media Foundation camera (Windows 11). DirectShow cameras are invisible to it. Verify with WinRT `DeviceInformation.FindAllAsync(DeviceClass.VideoCapture)`.
- **Logs:** `%ProgramData%/LanCamera/setup.log` (installer) and `mfsource.log` (camera inside the Frame Server).
- **Security:** de-prioritised by the user for now (default PIN `123456`). The PIN is not in viewer links; do not log it.
- **Environment quirks:** real environment variables now win over a discovered `.env` (an explicit `--env` file still overrides); `src/server/embedded-assets.js` and `dist/` are git-ignored build outputs; line endings in the repo are mixed (LF/CRLF), preserve what each file uses.

## Known issues and risks

- **A personal access token is stored in the local git remote URLs** of this checkout and of the `vcam` submodule (`.git/config` and `.git/modules/vcam/config`). It is not committed, but anyone with the folder can read it. Revoke or rotate it on GitHub and use Git Credential Manager instead. It is deliberately not reproduced here.
- Each extra viewer costs the phone one more video encoder; the default "Full Maximum Resolution" (4K) capture can overload a phone with 2+ viewers. A viewer whose ICE fails is not retried automatically (reload it).
- When several viewer tabs share one Chrome with a mock camera, a reused tab can stick at "Negotiating connection..." (stale mDNS candidates); this is a test artifact, reload the tab.
- The installer and DLLs are unsigned (SmartScreen/antivirus may warn). The Windows camera needs Windows 11; Windows N editions need the Media Feature Pack.
- Chrome, Claude and other Electron apps keep `LanCamFilter.dll` loaded; the installer renames the old file aside and Windows deletes `*.old*` files in `C:/Program Files/LanCamera` at the next reboot. That is expected.
- ADR-022 shared-memory path is now wired via `VcamShmBridge` on TCP 7779 -> `Local\LanCamSharedMemory_Video`.

### Verified and not verified

- **Verified (2026-10-18):**
  - Verified backend chat signaling events (`chat:message`, `chat:history`, `chat:name-change`) in `src/server/signaling.js`.
  - Verified room authorization gating, payload validation, max length clamping, and bounded history buffer (50 messages).
  - Verified auto-generation of usernames with persistence to `localStorage` (`lancam_chat_username`).
  - Verified user name editing with real-time room notification.
  - Verified mute state persistence (`lancam_chat_muted`) and suppression of audio chimes.
  - Verified slide-out panel transition, unread notification badge dot behavior, and auto-scroll.
  - Verified WhatsApp bubble aesthetics (outgoing emerald green, incoming slate, tails, checkmarks, sender tags).
  - Verified dimmed Unsplash wallpaper background with dark obsidian overlay and one-click shuffle.
  - Verified mobile responsive layout: `100dvh` dynamic height, safe-area insets (`env(safe-area-inset-*)`), 16px font size preventing iOS Safari auto-zoom on focus, touch swipe-to-dismiss gesture (`setupSwipeToDismiss`), background body scroll locking (`body.chat-drawer-open`), and VisualViewport API keyboard pinning (`setupMobileViewport`).
  - Verified compact landscape mobile layout (`orientation: landscape and max-height: 500px`) keeping video and chat drawer simultaneously accessible.
  - Verified 21/21 chat test suite passing (`tests/chat-signaling.test.js` and `tests/chat-ui.test.js`).
  - Verified embedded asset generation with 23 embedded files (`npm run build:assets`).
- **Not verified:** Live manual end-to-end chat across two physical devices on separate Wi-Fi networks.

## Modified files (2026-12-28: ADR-065 floating remote control buttons)

- New: `src/public/js/floating-bar.js`. Changed: `mobile-control.js` (`openKeyBar`, `openKeyboard`, `hideKeyboard`, `closeKeyBar`), `viewer.html`, `viewer.js` (comment), `style.css`; `tests/mobile-control-ui.test.js`, `tests/viewer-ux.test.js`.
- `npm test`: 756 tests pass. Checked in Chrome at phone size with a simulated keyboard. **Not verified:** real phones. Released as 1.0.52.
- Next recommended: the live check of P4.37.

## Modified files (2026-12-28: ADR-064 video call)

- New: `src/server/call-signaling.js`, `call-links.js`; `src/public/call.html`, `css/call.css`, `js/call.js`, `call-media.js`, `call-peers.js`, `call-texts.js`; `tests/call-signaling.test.js`, `tests/call-client.test.js`.
- Changed: `signaling.js` (starts the namespace), `server.js` (`/call`), `index.js` and `cli.js` (path of the link secret), `index.html` and `style.css` (card on the hub), `.gitignore`.
- Super admin: `admin.html`, `admin.js`, `signaling.js` (`admin:enter-call`, `admin:kick-caller`, `admin:end-call`), `visitor-log.js`, `theme-texts.js`.
- `npm test`: 752 tests pass. Checked in Chrome with fake cameras only. **Not verified:** real phones, iPhone, different networks. Released as 1.0.52.
- Next recommended: the live checks of P4.36.

## Modified files (2026-12-28, after 1.0.50: automatic return after a kick)

- `src/server/expulsion-list.js` (new), `signaling.js`, `sender.js`, `viewer.js`, `admin.html`, `admin.js`; `tests/super-admin.test.js`, `tests/admin-page.test.js`. See ADR-061.
- Released as 1.0.51 (server only). Next recommended: deploy it to the hosted server.

## Modified files (2026-12-28: ADR-063 automatic updates)

- `remote-control-helper/` (submodule, own commit needed): `include/ReleaseUpdater.h`, `InUseMarker.h`, `HelperVersion.h`, `src/version.rc.in` (new); `ServiceHost`, `main.cpp`, `InputInjector`, `WebRtcSender`, `LoopbackServer`, `CMakeLists.txt`, `build.bat`, installer, release workflow, tests.
- `vcam/` (submodule, own commit needed): `include/release_updater.h` (new), `src/lancam_setup.cpp`, installer.
- Server and pages: `server.js` (`/api/component-releases`), `component-versions.js` (new), `sender.js`, `sender.html`, `viewer.js`, `style.css`; `tests/component-versions.test.js` (new).
- Not verified: a real installation and update (needs administrator rights), and Windows 11.
- Released as 1.0.50 in all three repositories.
- Next recommended: the open items of P4.35.

## Modified files (2026-12-28: ADR-061 super admin, ADR-062 themes)

- New: `src/server/super-admin.js`, `src/server/visitor-log.js`, `src/public/admin.html`, `src/public/js/admin.js`, `src/public/js/super-admin-session.js`, `src/public/js/theme.js`, `theme-boot.js`, `theme-texts.js`, `src/public/css/themes.css`, `src/public/assets/hall-*.svg`, `icon-*.svg`, `tests/super-admin.test.js`, `tests/admin-page.test.js`, `tests/theme.test.js`.
- Server: `config.js` (`SUPER_ADMIN_PASSWORD`), `server.js` (`/admin`, visitor log), `signaling.js` (admin state and actions, `room:expelled`), `rtsp-server.js` (reader count, close a room).
- Pages: `index.html`, `sender.html`, `viewer.html`, `css/style.css`, `sender.js`, `viewer.js`, `chat.js`, `participants-roster.js`, `wallpaper.js`, `ui-utils.js`, `keyboard-capture.js`, icons. Write new texts normally inside `themeText()` (architecture section 28). Most tests run with the default theme and expect the Slytherin wording.
- `tests/mjpeg.test.js` "the phone stops uploading while a viewer page feeds the virtual camera ..." also fails on the code before this change (timing).
- Next recommended: the live checks of P4.33 and P4.34.

## Modified files (2026-12-25: ADR-060 typing and touch on phones)

- `src/public/js/mobile-control.js` (typing layout, `diffTypedText()`, touch fixes), `zoom-controller.js`, `viewer.js` (`getFullscreenTarget()`), `ui-utils.js` (dialogs follow the visible part of the page), `viewer.html` (hidden input inside `#videoWrapper`, more keys in the bar), `css/style.css`.
- Tests: `mobile-control-ui`, `shared-ux`, `viewer-ux`. The whole suite passes (690).
- Released as 1.0.49 (server only; the helper and the driver stay at 1.0.48).
- Checked in Chrome with a simulated phone keyboard (390x844, 844x390, 320x568, fullscreen). **Next task:** the same on a real Android phone and iPhone.

## Modified files (2026-12-25: ADR-059 remote control and RDP audit)

- `remote-control-helper` (branch `fix/rdp-handover-and-control`): `WebRtcSender` (join by token, lease check, eviction, repair), `ServiceHost` (keepScreen, user helper, server approval, request owner), `LoopbackServer`, `main.cpp` (hook, DPI), `InputInjector`, `SafetyManager`, `KeycodeMapper`, `ScreenCapturer`, `H264Encoder` (rotation), `HostStreamConfig.h`, `DataPaths.h`.
- `signaling.js`, `remote-control-manager.js`, `control-bridge.js`, `server.js`; `sender.js` (`handOverToBackgroundService`, `takeRoomBackFromBackgroundService`), `viewer.js`, `mobile-control.js`, `ui-utils.js`, `sender.html`.
- Screen capture fails with 0x80070005 for a helper started from the Claude desktop app; start it from a normal terminal to test it.
- `npm test`: 675 tests pass. Released as 1.0.48 in all three repositories.
- Next recommended: the live checks of P4.31.

## Modified files (2026-12-25: ADR-057 virtual camera frame rate, ADR-058 UX audit)

- New `src/public/js/vcam-worker.js`, `vcam-uploader.js`, `vcam-pump.js`, `background-timer.js`; `signaling.js` (`syncMjpegDemand`), `server.js` (late frames), `vcam-shm-bridge.js` (no queue). `vcam` submodule: released as 1.0.48.
- UX: `viewer.js`/`viewer.html`, `mobile-control.js`, `zoom-controller.js`, `sender.js`/`sender.html`, `camera-manager.js`, `chat.js`, `ui-utils.js` (`openModal`, `closeModal`, `showInfo(message, timeoutMs)`), `index.html`, `style.css`.
- Tests: `vcam-uploader`, `viewer-ux`, `sender-ux`, `shared-ux` (new).
- Push the submodules before the parent, otherwise the submodule pointers cannot be fetched.
- Next recommended: deploy to the hosted server, check the webcam in Teams or Zoom with the viewer tab covered, then the live checks of P4.30.

## Modified files (2026-12-24: ADR-056, access PIN limits)

- New `src/server/access-pin-guard.js`; used by `server.js` (`getPinRefusal`, `requireBridgePin`), `rtsp-server.js` and `signaling.js` (`control:enable`). `src/public/js/viewer.js` pauses the virtual camera upload on `429`.
- Tests: `access-pin-guard`, `viewer-vcam-pump` (new). `npm test`: 583 tests pass.

## Modified files (2026-12-24: ADR-055, session lifecycle audit)

- `src/public/js/sender.js` (`sessionGeneration`, `isCurrentSession`, `discardStaleStream`, `stopOnPermanentJoinError`, `scheduleFailedViewerRepair`, `pagehide`/`pageshow`), `viewer.js` (`rejoinRoomAsViewer`, `resumeControlLease`, `connectedSenderId`, `pagehide`), `ui-utils.js` (`closeSocketOnPageLeave`).
- `src/server/signaling.js` (heartbeat, `announceDeparture`, `announceLeaseExpiry`, studio offers, `control:enable` rule), `room-manager.js` (error codes, token ownership, `promotedSenderId`), `remote-control-manager.js` (empty credential is not a guess).
- Tests: `room-lifecycle`, `sender-lifecycle` (new); `start-script` (longer bash deadline).
- These edits share `sender.js`, `viewer.js` and `signaling.js` with the uncommitted clipboard sync work (ADR-054). Nothing is committed; the standalone exe has not been rebuilt.
- Next recommended: live check on a phone and on the hosted server, then the open items of P4.28.

## Modified files (2026-12-11: ADR-053, GitHub release downloads)

- `src/server/release-downloads.js` (new), `src/server/server.js` (redirect routes before the local-file handlers, CSP `frame-src`), `src/server/config.js` and `.env.example` (`DOWNLOADS_FROM_GITHUB`, `DRIVER_RELEASE_REPO`, `HELPER_RELEASE_REPO`), `tests/release-downloads.test.js` (new), `tests/server.test.js` (pins `DOWNLOADS_FROM_GITHUB=false`), `docs/decisions.md` (ADR-053), `docs/tasks.md` (P4.26).
- Next recommended: publish new installers as assets of the latest release of both repos on every release; check the viewer "Download Driver" button in real Chrome.

## Modified files (2026-12-11: ADR-051 / ADR-052)

- `src/public/js/helper-transport.js` (new): route detection, port scan, authorize. `sender.js`: uses it, `serverUrl` pinned to 127.0.0.1 for loopback, `releaseHostInputs`, controller event whitelist, rejoin ack timeout, ghost-sender reset, `recoverCaptureAfterFailedSwitch`, volatile frame emits, `roomViewerCount`. `viewer.js`: `postVcamFrame` (deadline, stop on repeated 4xx), verified local origin, remote throttle. `ui-utils.js`: `fetchLocalServerOrigin` verifies `instanceId`. `index.html`: hosted viewer address.
- `src/server/server.js`: `instanceId`, hosted-aware routes, static path containment, bridge-frame validation, keep-alive, proxy 503. `signaling.js`: `teardownMembership`, control credential rules, throttle by address, XFF right-most, `injected` flag, whitelist, tunnel backpressure, per-room cleanup. `room-manager.js`: admission before leave, `previousMembership`. `config.js`: `HOSTED`, `ENABLE_CONTROL_BRIDGE`, env precedence. `control-bridge.js`: backoff, boolean return. `mjpeg-streamer.js`, `index.js`.
- `remote-control-helper` (submodule, uncommitted): `include/HttpGuard.h` (new), `include/JsonLite.h`, `include/LoopbackServer.h`, `src/LoopbackServer.cpp` (rewritten), `src/WebRtcSender.cpp`, `src/main.cpp` (`--allow-origin`), `CMakeLists.txt`, `tests/test_main.cpp`, `README.md`.
- Tests (new): `helper-transport`, `hosted-topology`, `server-hardening`, `client-hardening-source`; fixed: `server`, `phase-b-features`, `viewer-layout-reconnect`. Others: `package.json` (test timeout), `.gitattributes` (new), `.env.example`.
- Docs: `docs/deployment.md` (new), `docs/kanban.md` (new), ADR-051/052, architecture §25, tasks P4.25, README index, helper README.
- Rebuilt `remote-control-helper.exe`, `dist/control-helper-setup.exe` and `src/server/embedded-assets.js` (git-ignored outputs).

## Modified files (earlier iteration, 2026-12-10: ADR-050)

- `remote-control-helper/CMakeLists.txt`: MbedTLS v3.6.8, libdatachannel v0.25.0, new headers.
- `remote-control-helper/include/DataPaths.h`, `JsonLite.h`, `HostStreamConfig.h` (new): data dir with `LANCAM_DATA_DIR` override, flat-JSON helpers, testable `host-stream.json` parsing.
- `remote-control-helper/src/WebRtcSender.cpp` / `include/WebRtcSender.h`: ownership lock, `SyncWithPersistedConfig()`, join retry, reconnect, PLI handler, RTC logging, status fields.
- `remote-control-helper/src/main.cpp`: worker mutex, 1s config sync instead of launch-time autostart.
- `remote-control-helper/src/ServiceHost.cpp` / `include/ServiceHost.h`: session stickiness + debounce, SYSTEM `tscon` broker (`RequestRdpTransfer`, `ProcessRdpTransferRequest`).
- `remote-control-helper/src/ScreenCapturer.cpp` / `include/ScreenCapturer.h`: all-adapter output selection, failure logging. `H264Encoder.h`: atomic keyframe flag.
- `remote-control-helper/src/LoopbackServer.cpp`: real `/rdp/disconnect-to-console` result, `/screen/start` accepts "owned by other instance", data dir for `helper-port.json`.
- `remote-control-helper/tests/test_main.cpp`: host-stream config tests (always-on `Check`, because `assert` is compiled out in Release).
- `src/public/js/keyboard-capture.js` (new), `viewer.js`, `viewer.html`, `css/style.css`: keyboard capture controller + HUD indicator. `sender.js`: safer `Disconnect RDP` sequence.
- `src/server/server.js` (15s proxy timeout for RDP transfer), `src/server/control-bridge.js` (dynamic port only replaces the default), `src/server/embedded-assets.js` (regenerated), `tests/keyboard-capture.test.js` (new).
- Rebuilt `dist/control-helper-setup.exe`.

Earlier iteration (ADR-049): service host, DXGI capturer, H.264 encoder, native WebRTC sender, installer with MttVDD, sender page buttons.

## How to test the native sender without touching the installed service

Run a server on a spare port (a small script that calls `loadConfig`/`createServer`/`setupSignaling` with explicit values, because `.env` overrides environment variables), set `LANCAM_DATA_DIR` to a temp folder holding a `host-stream.json` (`serverUrl` `http://127.0.0.1:<port>`, `autoStart: true`), start `remote-control-helper.exe --port 18765 --no-auth` with `LANCAM_RTC_LOG=info`, open `/viewer?room=...&pin=...&autostart=1` in Chrome and read `GET http://127.0.0.1:18765/screen/status` (`owner`, `openTracks`, `framesSent`). Do not run `/rdp/disconnect-to-console` from inside the RDP session you are using: it ends that session.

**Next recommended task (2026-12-11):** (1) reinstall `dist/control-helper-setup.exe` on the user's PC (UAC) so the installed helper and the service run the gated build; (2) deploy to the Oracle VM following `docs/deployment.md` (`HOSTED=true`, copy the installers into `dist/`), open `/sender` there, enable Remote control, answer the helper dialog once, and check the sender log line `Helper found on this PC at 127.0.0.1:...`; (3) commit the `remote-control-helper` submodule first, then the parent; (4) open items in `docs/kanban.md` (backlog) and the decisions listed under ADR-052 "Not changed".

Previous next task: reinstall `dist/control-helper-setup.exe` (UAC), then from a second machine start `/sender` screen share on the host, click `Disconnect RDP (Keep Screen)` and confirm the viewer keeps playing (`/screen/status` -> `owner:"self"`, `framesSent` rising); then verify Ctrl+W / Ctrl+T / Alt+Tab capture in fullscreen on desktop Chrome over `localhost` or the https tunnel. Fix the three hard-coded `1.0.37` test assertions.
