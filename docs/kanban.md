# Kanban — Full Audit and Deployment-Topology Hardening

Owner: Claude (sole developer). Started 2026-12-11. Columns: Backlog → Todo → In progress → Review → Done.
Update this file whenever a card moves. Decisions are in `decisions.md` (ADR-051, ADR-052), status in `ai_handoff.md`, operations in `deployment.md`.

Goal: the app must work whether the server runs locally (same PC as the helper) or remotely (Oracle VM behind `lan-camera.duckdns.org`) while the helper, virtual camera and browser stay on the user's PC.

## Topology matrix (the scenarios under test)

| # | Server | Sender page origin | Helper | Expected | Verified by |
|---|---|---|---|---|---|
| T1 | Local PC, `npm start` | `http://localhost:PORT` | same PC | direct to `127.0.0.1:<helperPort>` | `helper-transport.test.js` T1/T1b |
| T2 | Local PC | `http://<LAN IP>:PORT` | same PC | direct (browser-local helper) | T2 |
| T3 | Local PC + zrok | `https://*.zrok.io` | same PC | direct; server proxy only if the browser blocks loopback | T3 |
| T4 | Oracle (Linux) | `https://lan-camera.duckdns.org` | user's PC | direct to browser-local `127.0.0.1`; the server is never asked | T4, T4b, T4c, T4d, `hosted-topology.test.js` |
| T5 | Oracle | viewer on another PC/phone | n/a | viewing works without any helper | no helper code on the viewer path (unchanged) |
| T6 | Oracle | PC viewer "Set as Webcam" | driver on PC | JPEG over HTTPS (443), no raw fast path to an unrelated local port | `client-hardening-source`, `hosted-topology` (instanceId) |
| Live | helper exe on an isolated port | allowed / unknown / loopback / no Origin | — | gate, framing, limits | 27/27 live probe |
| Not run | the real Oracle VM; a real phone; Chrome's local-network prompt; the consent dialog | | | | open cards below |

## Backlog

- **K-30 (low)** Driver uses TLS only when the port is 443; an HTTPS server on another port fails. Needs a `tls` flag in the `lancam://` link, `session.ini` and `mjpeg_decoder.h` (vcam submodule).
- **K-31 (med)** Decide the product defaults for a public server: random default room id and no prefilled PIN (`generateRandomRoomId()` returns `'123'`, pages prefill `123456`), TURN credentials served by `/api/config`, PIN in URLs (`/stream?pin=`, `/api/qr?text=`).
- **K-33 (med)** Service worker (`--worker`, SYSTEM) serves the same HTTP API as the user helper; `TerminateProcess` on the worker skips `ReleaseAll`; the 1 s config sync accepts a config written by any local user (ProgramData ACL).
- **K-34 (med)** RTSP: unbounded request buffer, interleaved RTCP corrupts requests, a URL without a room receives every room, RTP/JPEG payload is a whole JFIF with fixed Q (not RFC 2435), no sender demand for RTSP-only consumers. Off by default when `HOSTED`.
- **K-35 (low)** Mobile touch input: `insertCompositionText` handling, no `touchcancel`; keyboard-capture unload guard removed too early. Needs a real phone.
- **K-36 (low)** Chat identity shared across tabs (`localStorage`), chat fetches Unsplash on first load, intercom creates an AudioContext per message, recorder keeps the whole recording in RAM.
- **K-37 (low)** `isWindowsPlatform()` default-to-screen-share is never imported (inactive); decide whether to enable it.
- **K-38 (low)** A remote controller's lease never expires while its socket stays connected (`lastActiveAt` is not enforced); `scryptSync` on the event loop per lease attempt when a permanent password is set.
- **K-39 (low)** `fetchLocalServerOrigin` treats a loopback page as local without the `instanceId` check (an `ssh -L` tunnel to the VM looks local unless `HOSTED=true` is set on the VM).

## Todo

- **K-50 (owner action)** Reinstall `dist/control-helper-setup.exe` on the user's PC (UAC). Until then the installed helper and `LanCamRemoteService` still accept requests from any website.
- **K-51 (owner action)** Deploy per `docs/deployment.md` and run the T4 live check: sender log shows `Helper found on this PC at 127.0.0.1:<port>`, the consent dialog appears once, input / drag / hold / Start-Stop Background Screen Service work.
- **K-52 (owner action)** Commit the `remote-control-helper` submodule first, then the parent (pointer + changes). Rotate the GitHub token that sits in the local git config (flagged earlier).

## In progress

## Review

- **K-10 / K-11** helper changes are built, unit-tested and probed live (27/27), but the consent dialog and the interaction with the installed service have not been exercised by a person.

## Done

- **K-01** Browser reaches the helper directly (`helper-transport.js`): stored port → 8765 → scan 8765-8785 → server proxy. Root cause of "health becomes lan-camera.duckdns.org/health".
- **K-02** `control:input` relay: wrong field (`socketId` vs `controllerSocketId`) disabled host forwarding; server and sender page both injected the same event (double click). Server marks `injected`; sender skips it.
- **K-03** `HOSTED` flag and per-process `instanceId` on `/health` and `/api/network-info`; `fetchLocalServerOrigin()` reports only a verified local server; hub shows the real origin when hosted; `/api/lan-info` and `/api/discover` advertise nothing on a hosted server.
- **K-04** Virtual camera on a hosted server: no raw fast path for LAN/cloud origins; JPEG upload ~15 fps / q0.75; deadline per upload and stop after 5 rejected frames; driver link uses `127.0.0.1`.
- **K-05** Server does not dial a helper unless `ENABLE_CONTROL_BRIDGE=true` (off by default); reconnect backoff 2→30 s; proxy answers 503 at once; `control:local-input` requires control enabled.
- **K-06** Test health: versions read from `package.json`, timeout 10 → 60 s (10 jsdom suites were cancelled), `.gitattributes` keeps `start.sh` LF (CRLF breaks bash on the VM). Suite 177/3/10 → **311/311**.
- **K-07 (critical)** Static catch-all path traversal (`/../../package.json`, `.git/config`, `/proc/self/environ` on Linux). Verified exploitable against the old code, fixed, regression test.
- **K-08 (high)** Control credentials: access-PIN holder could enable control, read the session PIN, set the global permanent password.
- **K-09 (high)** Rate limiting: keyed by address, only wrong PINs count, swept, proxy-correct client address (`TRUST_PROXY` default on when hosted, right-most `X-Forwarded-For`).
- **K-12** Room switching: refused join no longer ejects; successful move tears down the old room; sender reconnect keeps control PIN and controller; last member leaving frees chat/tunnel/control/MJPEG state.
- **K-13** `.env` no longer overrides real environment variables (explicit `--env` still does); `HOSTED` defaults for proxy, mDNS, RTSP; keep-alive 65 s; `X-Accel-Buffering: no`; `unhandledRejection` logged; tunnel fan-out backpressure; bridge-frame validation, TTL and size cap.
- **K-10** Helper gate: Host check, Origin allow-list + native consent, JSON-only POST, `serverUrl` valid and bound to the page's origin, cross-site no-Origin refused, PUT/DELETE no longer reach the raw input path.
- **K-11** Helper robustness: WebSocket replies framed (browsers dropped the socket after the first reply), `ReleaseAll` only for persistent input connections (HTTP closes used to cancel held keys/drags), size caps, timeouts, connection cap, exceptions contained, exclusive bind, strict JSON, atomic config save, invalid `serverUrl` cannot crash libdatachannel.
- **K-14** Browser: rejoin ack timeout (a lost ack wedged `isRejoining`), ghost sender after failed start, `currentAccessPin` ReferenceError, default camera restored after a failed switch, frames not queued offline (`volatile`), tunnel loop idles without viewers, keys released on the host when a controller leaves, controller events whitelisted.
- **K-40** `docs/deployment.md`. **K-41** ADR-051, ADR-052, architecture §25, tasks P4.25, handoff, README, helper README.
