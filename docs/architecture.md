# LAN Camera Streaming — Architecture

## 1. System context

The Windows PC hosts the application. Browsers use it for the sender/viewer UI and signaling. The server does not process or store video in the normal path.

```mermaid
flowchart TB
    Host[Windows PC\nNode.js + Express + Socket.IO]
    Tunnel[Public HTTPS tunnel\nzrok proxy]
    Sender[Browser Camera Sender\ngetUserMedia + WebRTC / Canvas JPEG]
    BrowserViewer[Browser Viewer\nWebRTC video element / Canvas renderer]
    ExtReceiver[External Receiver / Python Inference\naiortc WebRTC OR HTTP MJPEG]
    Turn[Optional TURN relay]

    Sender <-->|HTTPS / Socket.IO signaling| Tunnel
    BrowserViewer <-->|HTTPS / Socket.IO signaling| Tunnel
    ExtReceiver <-->|HTTPS / Socket.IO signaling| Tunnel
    Tunnel <--> Host

    %% Mode A: WebRTC Direct Media
    Sender <-->|Mode A: Direct WebRTC P2P Media| BrowserViewer
    Sender <-->|Mode A: Direct WebRTC P2P Media| ExtReceiver
    Sender -.->|Mode A: Fallback if direct ICE fails| Turn
    Turn -.-> ExtReceiver

    %% Mode B: Experimental Tunneled Binary Video Relay
    Sender -->|Mode B: Binary JPEG via Socket.IO| Host
    Host -->|Mode B: Relayed Binary JPEG via Socket.IO| BrowserViewer

    %% Alternative MJPEG stream
    Host -->|HTTP /stream/:roomId| ExtReceiver
```

This Node.js repository provides two distinct, selectable media transport modes:
1. **Mode A: WebRTC Mode (Direct/ICE Media)**: Camera video travels directly peer-to-peer between browsers or via TURN relay. The Windows server and zrok tunnel carry signaling only.
2. **Mode B: Experimental zrok-Tunneled Video Mode (Application Relay)**: Camera frames are downscaled via Canvas, binary JPEG encoded, and deliberately routed through the Windows Node.js server to the authorized viewer to test throughput and latency against the zrok free transfer allowance (5 GB daily).

Any external receiving application (such as an external Python `aiortc` client running OpenCV, PyTorch, or YOLO in a separate project) connects via:
1. **WebRTC (`aiortc`)**: Negotiates directly through Socket.IO signaling to receive the camera media track peer-to-peer.
2. **HTTP MJPEG**: Reads standard multipart/x-mixed-replace stream from `/stream/:roomId?pin=...`.

A room supports one sender and several viewers at once (section 11), and the phone camera can also be exposed to Windows applications as a virtual webcam (section 12).

## 2. Components and responsibilities

### 2.1 Node.js application server

- Starts the Express HTTP server and attaches Socket.IO to the same HTTP server.
- Serves the sender and viewer HTML/CSS/JavaScript assets.
- Creates and tracks temporary rooms and peer membership in memory for the MVP.
- Validates room IDs, pairing secrets, membership, and signaling message sender/recipient.
- Relays small WebRTC signaling payloads only; it must not accept or forward raw video frames.
- Removes stale peers and rooms after disconnects and timeouts.
- Does not persist camera content or room secrets to disk.

### 2.2 Sender browser

- Requests camera permission only after a user gesture.
- Calls `navigator.mediaDevices.getUserMedia()` with a video-only constraint for MVP.
- Displays a local preview and stream status.
- Creates an `RTCPeerConnection`, adds the video track, and exchanges SDP/ICE information through Socket.IO.
- Calls `MediaStreamTrack.stop()` and closes the peer connection on Stop, page teardown, or unrecoverable failure.
- Reports actual track settings and connection state for diagnostics.

### 2.3 Viewer browser

- Joins a room using the room ID and secret/PIN.
- Creates an `RTCPeerConnection` and responds to an offer with an answer.
- Adds received tracks to a `MediaStream` and assigns it to the viewer `<video>` element.
- Provides mute/unmute audio controls only if audio is added in a future scope; the MVP is video-only.
- Shows meaningful states such as Waiting for sender, Connecting, Live, Reconnecting, and Disconnected.
- Closes its peer connection and removes listeners when leaving a room.

### 2.4 Socket.IO signaling & Experimental Tunnel Relay

Socket.IO acts as:
1. **Control & Signaling Channel**: Exchanges room join requests, peer notifications, SDP offer/answer, ICE candidates, and lifecycle state.
2. **Experimental Tunnel Relay (Mode B)**: In `tunnel-relay` mode, accepts raw binary JPEG buffers (`tunnel:frame`), validates magic bytes and frame sizes (<=600KB), drops stale frames under backpressure when incoming rate exceeds max FPS, routes directly to the authorized viewer in the room, and records throughput statistics.

Validate every event on the server. A client must not be allowed to send signaling or video payloads to peers outside its authorized room.

### 2.5 zrok Tunnel Provider

`zrok` publishes the local Express application over a secure public HTTPS URL (`https://<hash>.share.zrok.io`).
- In **Mode A**, zrok carries the initial web page delivery and Socket.IO signaling. WebRTC media flows directly peer-to-peer or via TURN.
- In **Mode B**, zrok proxies all web traffic, Socket.IO connections, and binary video frame relays, enabling direct experimentation against zrok's free daily quota (5 GB).

### 2.6 Optional TURN server

TURN is not required for same-LAN WebRTC streaming. Add it if testing shows that direct connectivity fails on restrictive networks. Mode B (tunneled relay) serves as an alternative application-level relay through the Windows server.

### 2.7 Standalone Executable & Embedded Asset System

To allow zero-dependency portable deployment on Windows, the application can be compiled into a single executable binary (`dist/lan-camera-streaming.exe`).
- **Node.js SEA (Single Executable Application)**: Uses official Node 20+ SEA injection with `postject` and `esbuild`.
- **Embedded Asset Registry**: Frontend assets from `src/public` are inlined into `src/server/embedded-assets.js` at build time. Express routes check disk paths first (allowing local customizations) and fall back to in-memory embedded assets when deployed as an isolated `.exe`.
- **CLI & Supervision**: The console executable (`src/server/cli.js`) handles flag parsing, private LAN IP detection, terminal QR code rendering, and automated zrok lifecycle management.


## 3. Routes and pages

| Path | Purpose |
|---|---|
| `/` | Role selection hub (sender / viewer), mobile QR card, protocol guide |
| `/sender` | Camera preview, room creation/join, Start/Stop controls, share links |
| `/viewer` | Room join form, remote video player, "Set as Webcam" and "Download Driver" actions |
| `/health` | Simple server health check; do not return secrets or internal details |
| `/api/config` | ICE servers (STUN, and TURN when configured); never returns the PIN |
| `/api/network-info` | `{ protocol, port }` only, so a page can build a `localhost` viewer link (no LAN IPs: the route is public through a tunnel) |
| `/api/qr?text=` | QR code data URL for share links |
| `/vendor/socket.io.js` | Socket.IO browser client, served by the app so it also works inside the exe |
| `/stream/:roomId?pin=` | MJPEG stream for OpenCV/ffmpeg and the Windows virtual camera (section 4.5) |
| `/snapshot/:roomId?pin=` | One fresh JPEG; asks the sender for a frame if none is recent |
| `POST /api/vcam/bridge-frame?room=` | Viewer page uploads JPEG frames for the virtual camera (section 12) |
| `/download/lan-camera-setup` | The driver installer `lan-camera-setupv<version>.exe` (aliases `/download/lancam-vcam`, `.exe`, `.zip`) |

The public tunnel should expose only the intended app routes. The MVP has no unauthenticated admin dashboard.

## 4. External WebRTC Receiver Signaling Contract (Version 1.0)

This contract defines the exact Socket.IO event protocol for any external client (such as an external Python `aiortc` client, a Unity app, a Go or Rust service) connecting to this Node.js signaling server. It is language-neutral. For how to *use* it (sequence, error handling, the mistakes that cost the most time) read [`receiver-guide.md`](receiver-guide.md); this section is the formal reference.

### 4.1 Connection & Authentication
- **Transport**: Socket.IO client (v4.x compatible over WebSocket/Polling).
- **Endpoint**: Base server URL (e.g., `http://<host>:3000` or `https://<zrok-subdomain>.share.zrok.io`).
- **Namespace**: Default (`/`).
- **Authorization**: Required `pin` (matching server `ACCESS_PIN`, minimum 4 characters).
- **Room ID Format**: `^[a-zA-Z0-9_-]{3,32}$`.
- **ICE configuration**: `GET /api/config` returns `{ "iceServers": [ { "urls": [...] }, { "urls": [...], "username", "credential" } ] }` (STUN, plus TURN when the server has one). A receiver builds its peer connection from it and falls back to public STUN if the request fails. `GET /api/network-info` returns only `{ protocol, port }`.
- **Membership is per socket.** The server removes a socket from its room when it disconnects, so a receiver must emit `room:join` again on **every** `connect` event, including automatic reconnects.
- **Join rate limit.** Five failed `room:join` attempts on one socket block that socket for 30 seconds.

### 4.2 Participant Roles
The server enforces a 1-sender model with support for **multiple concurrent viewers/receivers** per room. A second sender is refused (`Room already has an active sender.`), but multiple viewers (browser tabs, laptops, Python sidecars) can join concurrently and receive peer-to-peer WebRTC feeds from the camera sender via multi-peer mesh. Canonical role identifiers:
- `camera-sender` (or `sender`): captures and publishes camera stream.
- `webrtc-receiver` (or `viewer`): receives the remote camera stream.

### 4.3 Supported Socket.IO Events

#### 1. `room:join` (Client → Server)
Requests room registration and authentication.
```json
{
  "roomId": "room-abc123",
  "role": "webrtc-receiver",
  "pin": "123456",
  "mediaMode": "webrtc"
}
```
`mediaMode` is `"webrtc"` (default) or `"tunnel-relay"`. A room's mode is fixed by whoever created it; joining with the other mode is refused.

**Server Ack Callback Response**:
```json
{
  "success": true,
  "roomId": "room-abc123",
  "role": "viewer",
  "mediaMode": "webrtc",
  "hasPeer": true,
  "peerSocketId": "socket_xyz",
  "peerSocketIds": ["socket_xyz"]
}
```
For a viewer, `peerSocketId` is the sender. For a sender, `peerSocketIds` lists every viewer already in the room and `peerSocketId` is the first of them (see section 11).

If failed:
```json
{
  "success": false,
  "error": "Invalid access PIN"
}
```
Error strings (see [`receiver-guide.md` section 5](receiver-guide.md#5-errors-and-limits) for which can be retried): `Invalid access PIN`; `Invalid Room ID. Must be 3-32 alphanumeric characters.`; `Invalid role. ...`; `Media mode mismatch. This room is configured for "<mode>" mode.`; `Room already has an active sender.`; `Too many failed attempts. Please wait N seconds before retrying.`; `Invalid payload format.`; `Internal server error`.

#### 2. `peer:joined` (Server → Peer)
Emitted to a participant **already in the room** when another joins: the sender is told about each new viewer (`peerId` = that viewer's socket id), and, when a sender joins a room that already has viewers, the **first** viewer is told the sender arrived. A participant that joins second does **not** receive it; it learns who is present from its own join ack (`hasPeer`, `peerSocketId`, and for a sender `peerSocketIds`). The sender creates one offer per viewer, on `peer:joined` or from its ack when it joined second.
```json
{
  "role": "viewer",
  "mediaMode": "webrtc",
  "peerId": "socket_abc"
}
```

#### 3. `webrtc:offer` (Bidirectional: Peer ↔ Server ↔ Peer)
Relays an SDP offer. The sender creates one offer per viewer and names the recipient with `targetId` (the viewer's socket id; section 11). The relayed event carries the id of the socket that sent it:
```json
{
  "sdp": "v=0\r\no=- 1234567 2 IN IP4 127.0.0.1...",
  "type": "offer",
  "senderId": "socket_abc"
}
```
The offer has one video m-line and no audio. A receiver builds a **new** peer connection for every offer. (The shipped sender page also answers an offer it receives, i.e. a receiver-initiated flow, but no test here exercises it.)

#### 4. `webrtc:answer` (Bidirectional: Peer ↔ Server ↔ Peer)
A viewer's answer goes to the sender; the relayed event carries `senderId` = the answering **viewer's** socket id so the sender can match it to the right peer connection:
```json
{
  "sdp": "v=0\r\no=- 7654321 2 IN IP4 127.0.0.1...",
  "type": "answer"
}
```

#### 5. `webrtc:ice-candidate` (Bidirectional: Peer ↔ Server ↔ Peer)
Relays an ICE candidate. From the sender, `targetId` selects one viewer (without it the candidate is broadcast to all viewers); from a viewer it goes to the sender with `senderId` = the viewer's socket id:
```json
{
  "candidate": "candidate:1 1 UDP 2130706431 ...",
  "sdpMid": "0",
  "sdpMLineIndex": 0
}
```
The sender trickles candidates **after** its offer; they can reach a receiver before it has finished applying the offer, so a receiver queues them until the remote description is set. An empty `candidate` string is end-of-candidates. A candidate may use an mDNS `.local` host that not every stack can resolve; a receiver ignores a candidate it cannot add rather than ending the session. A receiver whose WebRTC stack does not trickle (for example `aiortc`) embeds its candidates in the answer SDP and sends none.

#### 6. `stream:state` (Sender → Server → Receiver)
Notifies of explicit stream lifecycle changes:
```json
{
  "state": "live" | "stopped"
}
```

#### 7. `peer:left` (Server → Peer)
Notifies when a counterpart leaves or disconnects. A leaving viewer notifies the sender; a leaving sender notifies every viewer. `peerId` is the socket id that left:
```json
{
  "role": "sender" | "viewer",
  "peerId": "socket_abc"
}
```

#### 8a. `mjpeg:demand` (Server → Sender)
Tells the sender whether any HTTP MJPEG/snapshot consumer is waiting. The sender uploads `mjpeg:frame` buffers only while `active` is `true` (also emitted right after the sender joins if a consumer is already waiting); the server drops frames received without demand.
```json
{
  "active": true
}
```

#### 8b. `tunnel:frame` (Sender → Server → Receiver, relay mode only)
A binary JPEG buffer. The server accepts it only from a sender in a `tunnel-relay` room, rejects anything that is not a JPEG (`0xFF 0xD8` header) or exceeds 600 000 bytes, drops frames beyond 30 per second, and forwards the buffer unchanged to the room's receiver.

#### 8. `room:leave` (Client → Server)
Explicit departure from the room. Triggers cleanup and notifies peer.

#### 9. `room:error` (Server → Client)
Returns safe error notification if an unauthorized or malformed event is sent:
```json
{
  "message": "Unauthorized: Not in a room."
}
```

### 4.4 External Receiver Connection Sequence
1. External client reads `GET /api/config` and builds its ICE configuration.
2. It establishes a Socket.IO connection to `https://<host-or-zrok-url>`.
3. On **every** `connect` it emits `room:join` with `{ roomId, role: "webrtc-receiver", pin, mediaMode: "webrtc" }` and checks the ack.
4. Acknowledged with `hasPeer: true`, or it simply waits (the sender, joining later, sees `hasPeer: true` in its own ack and offers).
5. Sender creates the SDP offer and transmits `webrtc:offer` through Socket.IO.
6. Receiver creates a new peer connection, sets the remote description, applies any queued candidates, generates the SDP answer, and emits `webrtc:answer`.
7. The sender's `webrtc:ice-candidate` events are applied as they arrive (queued before step 6 completes).
8. WebRTC establishes the media path: direct on a LAN, TURN relay if the server has one and direct fails. A zrok tunnel never carries WebRTC media.
9. The remote video track is consumed by the receiver. `peer:left` closes the connection and the receiver waits for a fresh offer.

### 4.5 Optional HTTP MJPEG Ingestion
As an alternative to WebRTC, external applications can read:
```text
GET /stream/:roomId?pin=<accessPin>
```
Response format: `multipart/x-mixed-replace; boundary=--frame`.
Each part is a complete standard JPEG image with its own `Content-Length`. `401` for a missing or wrong PIN. This route does **not** join the room, so it works while a browser viewer is open.

The server writes the delimiter as `--frame` while the header declares `boundary=--frame`; a strictly RFC-conforming parser would expect `----frame`. OpenCV and ffmpeg tolerate it; a hand-written parser should rely on each part's `Content-Length`. Frames flow only while at least one consumer is connected (the server tells the sender through `mjpeg:demand`), and the PIN is part of the URL, so the URL must not be logged. `GET /snapshot/:roomId?pin=<accessPin>` returns a single fresh JPEG.

### 4.6 Writing a receiver
[`receiver-guide.md`](receiver-guide.md) is the practical companion to this section: choosing a transport, the sequence with message examples, the error and retry table, when WebRTC will not connect, a receiver checklist, and a reference integration (a Unity app with a Python sidecar).

## 6. HTTPS and LAN topology

- Camera access requires a secure context in supported browsers. Use a trusted HTTPS origin for the sender page.
- For quick development, run one HTTPS tunnel to the local web server. The public URL is internet-reachable unless the tunnel provider/access configuration restricts it; pairing authorization is still required.
- For deployment restricted to a LAN, use a stable private IP or local DNS name and a certificate trusted by every client device. Installing a local CA on mobile devices requires device-specific steps. The server serves HTTPS directly when `HTTPS_CERT_PATH` and `HTTPS_KEY_PATH` are set; `start.ps1 -LocalOnly` (Windows) or `./start.sh --local-only` (Ubuntu / Linux) runs with no zrok involvement over plain HTTP (phone uses the Chrome "treat insecure origin as secure" flag) or over HTTPS when the user supplies a certificate; no certificate tooling is bundled.
- Recommended viewer placement: the Windows PC opens `/viewer` on `localhost` (a secure context, no camera needed) so only the phone's page load and signaling use the tunnel; WebRTC media stays on the LAN as a host-to-host UDP path.
- A host firewall rule may be needed for local access. Do not disable the firewall globally.
- Wi-Fi client isolation, guest networks, VPN routing, browser privacy policies, and restrictive NAT can prevent direct media connectivity even when the web page loads.

## 7. Security and privacy requirements

- Use unguessable room identifiers and a secret/PIN; do not treat a public URL as authentication.
- Keep room authorization on the server. Avoid trusting room IDs supplied by a peer without verifying membership.
- Use HTTPS/WSS for the web application and signaling.
- Do not log SDP, ICE candidates, pairing secrets, or sensitive URLs in production logs unless carefully redacted and justified.
- Validate payload types and maximum sizes; rate-limit join/create attempts.
- Expire inactive rooms and remove stale socket memberships.
- Never enable camera capture automatically on page load.
- Stop every acquired media track when the sender stops or leaves.
- Do not record, store, or proxy video in the MVP.
- Do not add router port forwarding as a default setup step.

## 8. Observability and diagnostics

Both sender and viewer clients incorporate a live on-screen diagnostics panel with clipboard copy and clear controls:
- Server health and Socket.IO connected/disconnected state with socket ID;
- Room join state, canonical participant roles, and agreed media transport mode (`webrtc` vs `tunnel-relay`);
- Real-time ICE lifecycle events:
  - Local candidate gathering with human-readable type breakdown (`HOST`, `SRFLX`, `RELAY`), protocol, and IP/mDNS status;
  - Remote candidate arrival logging and early queueing (`pendingRemoteCandidates`);
  - ICE gathering state transitions (`new` → `gathering` → `complete`);
  - Signaling state transitions (`stable` → `have-local-offer` → etc.);
  - Candidate error events (`onicecandidateerror`) detailing errorCode and STUN/TURN host;
  - `RTCPeerConnection.connectionState` and `iceConnectionState`;
- WebRTC active stats polling:
  - Active nominated candidate pair: local candidate type/address vs remote candidate type/address, and RTT (round-trip time in milliseconds);
  - Inbound/outbound frame rate (FPS), dimensions (width x height), and bytes transferred;
- Mode B (Tunnel Relay) diagnostics:
  - Frames sent/received, dropped frames count, average FPS, encode latency in ms, and data consumption rate (MB and projected MB/hr).

Never report `Live` simply because a room was joined. Confirm that a remote track is received and rendered.

## 9. Project layout

```text
lan-camera-streaming/
├── AGENTS.md               # agent rules (read first)
├── docs/                   # project-overview, architecture, roadmap, tasks, decisions, ai_handoff, receiver-guide
├── src/
│   ├── server/             # Express, Socket.IO, rooms, MJPEG streamer, tunnel relay, CLI, embedded-assets (generated)
│   └── public/             # sender/viewer/index pages, css, js modules
├── scripts/                # build-embedded-assets, build-exe, bump-version
├── tests/                  # node:test suites (signaling, rooms, MJPEG, CLI, server routes, path classification)
├── vcam/                   # git submodule: Windows virtual camera driver + Inno Setup installer (own docs/)
├── assets/                 # icon.ico / icon.png
├── dist/                   # build output (git-ignored): exe, driver installer, .env
├── start.ps1               # development supervisor (Windows PowerShell)
├── start.sh                # development supervisor (Ubuntu 24.04 / Linux bash)
├── build.bat               # version bump + vcam driver/installer + exe
├── .env.example            # non-secret configuration template
└── package.json
```

## 10. Failure handling

- **Camera denied/not available**: show a clear message and leave the sender stopped.
- **Room invalid/expired/full**: reject the join with an actionable message.
- **Peer leaves**: clear the remote video and show Disconnected; allow an explicit retry.
- **ICE fails on Same-LAN with zrok**:
  - *Diagnosis*: Same Wi-Fi connections via public tunnel (e.g. Android + Windows) often fail direct WebRTC when:
    1. Android Chrome obfuscates host candidates with mDNS (`<uuid>.local`), which Windows cannot resolve if multicast UDP 5353 is blocked by router AP isolation or Windows Firewall.
    2. STUN server-reflexive (`srflx`) fallback fails because both devices share the router's public WAN IP, and consumer routers lack NAT Loopback / Hairpinning for UDP.
    3. Windows Defender Firewall classifies the Wi-Fi network as "Public" and blocks unsolicited incoming UDP packets.
  - *Update (ADR-015)*: causes 1 and 2 above are unlikely for a host-to-host pair (a camera-permitted sender exposes its real LAN IP and ICE checks work in both directions). The on-screen diagnosis now lists AP/client isolation, Windows Firewall profile and VPN adapters, and the path indicator shows whether the nominated pair is LAN direct.
  - *Mitigation*: Client directs the user to **Mode B (Fallback zrok Tunnel Relay)** as a last resort; it transmits frames through the authenticated server WebSocket, works on any topology, and consumes zrok quota.
- **Server restarts**: all in-memory rooms are lost in the MVP; both peers must create/join a new room.
- **Tunnel URL changes**: clients must reopen the current URL; document this development limitation.

## 11. Multiple viewers per room (ADR-018)

A room has exactly one sender and any number of viewers/receivers. The sender page keeps one `RTCPeerConnection` per viewer (a mesh, not an SFU), so every extra viewer costs the camera device one more video encoder and upload.

| Concern | Behavior |
|---|---|
| Capacity | One sender (`Room already has an active sender.` for a second one). Viewers are unlimited by the server; practical limit is the phone's encode power (about 2-4 viewers). |
| Room state | `RoomManager` keeps `senderSocketId` and `viewerSocketIds: Set`. The room is deleted when the sender and every viewer have left. |
| Join ack | A viewer gets `peerSocketId` = the sender. A sender gets `peerSocketIds` = every viewer already present (and `peerSocketId` = the first one for old clients). |
| `peer:joined` | A new viewer: the sender receives `{ role: "viewer", peerId: <viewer socket id> }` and creates one offer **for that viewer**. A sender joining a room that already has viewers: only the **first** viewer receives `{ role: "sender" }`; the sender offers to every viewer in `peerSocketIds` from its own ack. |
| Offers | The sender must name the recipient: `webrtc:offer` carries `targetId` (the viewer socket id). The server forwards it to that viewer only. An offer with no `targetId` is accepted only while exactly one viewer is present; with two or more the server answers the sender with `room:error` "This sender page is outdated and cannot serve several viewers. Reload the sender page..." and drops it (a sender page loaded before multi-viewer support would otherwise give every offer to the first viewer). |
| Answers and candidates (viewer to sender) | Forwarded to the sender. The relayed event carries `senderId` = the **viewer's** socket id (the name is historical), which the sender uses to find the right peer connection. |
| Candidates (sender to viewer) | `webrtc:ice-candidate` with `targetId` goes to that viewer; without it, it is broadcast to all viewers. |
| `peer:left` | Viewer leaves: the sender receives `{ role: "viewer", peerId }` and closes only that peer connection. Sender leaves: every viewer receives `{ role: "sender", peerId }`. |
| `stream:state`, `tunnel:frame` | Broadcast to every viewer in the room. |
| Media mode | Still one per room, fixed by its creator; every participant must use the same mode. |

Receivers written against the contract need no changes: they still wait for an offer and answer it; only the sender side changed.

## 12. Windows virtual webcam (ADR-021, ADR-022, ADR-023)

Goal: a phone camera that appears as a normal camera ("LAN Phone Camera") to Windows applications. The driver lives in its own repository, mounted as the git submodule `vcam/` (documented in `vcam/docs/`).

```mermaid
flowchart LR
    Phone[Phone browser sender] -- WebRTC, LAN direct --> Viewer[PC browser viewer page]
    Viewer -- "Set as Webcam: lancam:// deeplink (room, pin, host, port)" --> Setup[lancam-setup.exe]
    Setup -- writes --> Ini[session.ini: user + ProgramData]
    Viewer -- "canvas JPEG, POST /api/vcam/bridge-frame" --> Server[Node server]
    Server -- "MJPEG /stream/room?pin" --> Source
    Ini -- room, pin, host, port --> Source
    subgraph Windows
      Source[LanCamMfSource.dll in Frame Server] --> Apps1[Camera app, Teams, Zoom, Chrome, Unity]
      Filter[LanCamFilter.dll DirectShow] --> Apps2[OBS, ffmpeg, older apps]
    end
    Server -- MJPEG --> Filter
```

- **Frame path (as built).** The viewer page that is already receiving the WebRTC stream hands pictures of the video to a worker (`vcam-worker.js`, ADR-057), which POSTs them at up to 24 FPS, also while the tab is hidden, to `POST /api/vcam/bridge-frame?room=<id>`. The server hands the JPEG to the MJPEG streamer, which serves it at `/stream/<roomId>?pin=<pin>`. Both driver components read that MJPEG stream over loopback HTTP. While the viewer is pumping frames (a POST within the last 3 seconds), the server does **not** ask the phone to upload its own MJPEG frames (`mjpeg:demand` is suppressed), so the phone sends WebRTC only. If no viewer pumps, the driver's connection to `/stream/...` triggers `mjpeg:demand` and the phone uploads MJPEG instead.
- **The shared-memory design in ADR-022 is wired.** `vcam-shm-bridge.js` maintains a persistent TCP bridge client to `lancam-setup.exe --bridge` on 127.0.0.1:7779, writing directly to `Local\LanCamSharedMemory_Video`. The DirectShow filter prioritizes shared memory before falling back to loopback HTTP.
- **Two cameras, two stacks.** The DirectShow filter is seen by DirectShow clients (OBS, ffmpeg, Chrome/Electron apps). The Windows Camera app, Teams and other Media Foundation / WinRT consumers only see Media Foundation or kernel-streaming cameras, so `LanCamMfSource.dll` registers a Media Foundation virtual camera (Windows 11, `MFCreateVirtualCamera`, system lifetime). Both read the same MJPEG stream.
- **Session.** `Set as Webcam` runs `lancam://stream?room=..&pin=..&host=..&port=..`; `lancam-setup.exe` (as the normal user, no UAC) stores it in `%LOCALAPPDATA%/LanCamera/session.ini` for the DirectShow filter and `%ProgramData%/LanCamera/session.ini` for the Frame Server (which runs as LocalService and cannot read the user's profile).
- **Output.** Both cameras deliver 1280x720 at 30 FPS; incoming frames of any size or orientation are letterboxed (DirectShow: RGB24 bottom-up; Media Foundation: NV12).
- **Install and download.** The driver ships as one Inno Setup installer, `dist/lan-camera-setupv<version>.exe`, built by `vcam/build.bat` (called from the root `build.bat`). The server serves it at `/download/lan-camera-setup` from disk (next to the exe, `dist/`, or the working directory) or from the copy embedded in the exe at build time. The viewer's "Download Driver" link starts the download through a hidden iframe so the page never navigates away from a live stream.
- **Diagnostics.** `%ProgramData%/LanCamera/setup.log` (installer, HRESULTs) and `mfsource.log` (the Media Foundation source inside the Frame Server).

## 13. Build and distribution

- `npm start` / `npm run dev`: source server (`src/server/index.js`). `npm run cli -- --local|--zrok`: console app (`src/server/cli.js`). `start.ps1` (Windows PowerShell) / `start.sh` (Ubuntu 24.04 / Linux bash): development supervisor for zrok and local modes.
- `build.bat` (repo root): bumps the patch version, builds the vcam driver and installer (`vcam/build.bat`), then runs `npm run build:exe`.
- `npm run build:exe`: embeds `src/public`, the Socket.IO browser client (`/vendor/socket.io.js`) and the newest driver installer into `src/server/embedded-assets.js`, bundles with esbuild, and produces the Node SEA executable `dist/lan-camera-streaming.exe` with icon and version resources.
- `postinstall` regenerates the git-ignored `embedded-assets.js`, so a fresh clone can start.
- Outputs in `dist/` (git-ignored): `lan-camera-streaming.exe`, `lan-camera-setupv<version>.exe`, `.env`.
 
## 14. Embedded RTSP 1.0 IP-Camera Server (`src/server/rtsp-server.js`)

Implements zero-dependency native RTSP 1.0 (RFC 2326) and RTP JPEG (RFC 2435) streaming over TCP:
- Listens on `rtsp://<host>:8554/live/<roomId>`.
- Supports standard `OPTIONS`, `DESCRIBE`, `SETUP`, `PLAY`, `TEARDOWN` handshakes.
- Streams interleaved TCP RTP packets (`$`, channel 0) to standard surveillance software (VLC, OBS Media Source, ffmpeg, Milestone, Synology).

## 15. Native Unity Integration (`unity-package/`)

A dedicated Unity Package Manager (UPM) package (`com.vcam.lancamera`):
- `LanCameraReceiver`: High-performance MonoBehaviour streaming multipart JPEGs directly into reusable `Texture2D` instances via `ImageConversion.LoadImage` without GC allocations.
- Supports binding to UI `RawImage` or 3D material `Renderer`.
- Strictly compliant with `AGENTS.md`: explicit typing, no `var`, no `new()`, K&R braces, full property bodies.

## 16. Windows System Tray Companion & Auto-Start

- `scripts/lan-camera-tray.ps1`: Docks LAN Camera into the Windows Notification Area with quick links to local viewer, phone sender, and RTSP stream info.
- `scripts/register-autostart.ps1`: Configures `HKCU:\Software\Microsoft\Windows\CurrentVersion\Run` for auto-boot with `-Enable` and `-Disable` flags.

## 17. Remote Desktop Control System & Native Helper Integration

### 17.1 System Topology & Control Flow

Remote desktop control operates exclusively during active desktop screen sharing sessions. Viewers watch the shared Windows screen feed and may request control by supplying either the host machine's permanent control password or the current screen-sharing session PIN.

```mermaid
flowchart TB
    Viewer[Viewer Browser\nWebRTC Video + Mouse/Keyboard Event Capture]
    Signaling[Node.js Server\nSignaling + RemoteControlManager]
    Sender[Windows Sender Browser\nScreen Capture + Control DataChannel]
    Helper[remote-control-helper\nNative C++ Daemon (SendInput)]

    Viewer -->|1. control:request-lease (pwd or PIN)| Signaling
    Signaling -->|2. Authorize lease & assign controller| Viewer
    Signaling -->|3. control:lease-granted broadcast| Sender

    Viewer <-->|4. Low-latency input: WebRTC DataChannel (lancam-control)| Sender
    Viewer -.->|4b. Fallback: control:input via Socket.IO| Signaling
    Signaling -.->|4b. Relay fallback input| Sender

    Sender -->|5. Authenticated Loopback IPC (ws://127.0.0.1:8765)| Helper
    Helper -->|6. Validated OS Input (SendInput)| WindowsOS[Windows Desktop OS]
```

### 17.2 Credential & Authorization Architecture

Two distinct credentials can authorize remote control:
1. **Permanent Control Password:**
   - Configured on the sender's computer or server profile.
   - Hashed using cryptographic `scrypt` with a cryptographically secure 16-byte salt; plaintext is never stored or transmitted in URLs/logs.
   - Persisted across screen-sharing sessions and application restarts in `.control-auth.json` (or `%LOCALAPPDATA%/LanCamera/control-auth.json`).
   - Reconfigurable via authenticated sender action with rate limiting against online guessing (5 failed attempts = 30s block).
2. **Temporary Screen-Sharing Session PIN:**
   - Automatically generated on-demand whenever a new screen-sharing session starts (`crypto.randomInt(100000, 1000000)`).
   - Displayed in the sender interface with a quick copy button.
   - Bound strictly to the active screen-sharing session; invalidated immediately upon stopping screen sharing or session reset.

### 17.3 Single-Controller Lease State Machine

1. **View-Only Default:** All joining viewers default to view-only mode. Remote input is ignored without an active lease.
2. **Single Active Controller:** Exactly one viewer can own the control lease at any given time. Competing requests while a lease is active are rejected with a descriptive busy status.
3. **Reconnection Grace Period (60 Seconds):**
   - If the active controller disconnects unexpectedly, held keys and buttons are immediately released in the native helper to prevent stuck inputs.
   - A 60-second reservation holds the lease. If the same viewer reconnects within 60 seconds, control resumes without re-authenticating.
   - If the grace period expires, the reservation is released and becomes available to other viewers.
4. **Immediate Revocation & Emergency Stop:**
   - The sender UI provides instant "Revoke Control" and "Disable Remote Control" toggles.
   - Terminating screen sharing revokes all leases, invalidates the session PIN, and instructs the native helper to release all inputs.

### 17.4 Native Helper Submodule (`remote-control-helper`)

A standalone C++ Windows desktop application mounted as a Git submodule:
- **Zero Elevation:** Runs under normal user permissions without administrator elevation. Does not bypass secure desktop screens (UAC, Ctrl+Alt+Del, login screen).
- **Loopback IPC:** Binds strictly to `127.0.0.1:8765`, protected by session token handshake; never exposed on LAN or public interfaces.
- **Input Validation:** Enforces normalized coordinate bounds `[0.0, 1.0]`, valid mouse button enumerations (`left`, `right`, `middle`), and validated key codes.
- **Safety Tracking:** Tracks all currently depressed keys and buttons; guarantees complete release upon client disconnect, session termination, revocation, or emergency stop.

### 17.5 Coordinate Mapping & Input Transport

- **Normalized Video Mapping:** The viewer translates mouse coordinates relative to the actual rendered video content rectangle (compensating for letterboxing, aspect ratios, and CSS scaling) into normalized `[0.0, 1.0]` floats.
- **WebRTC DataChannel (`lancam-control`):** Input messages (movement, clicks, drags, key presses) travel directly between controller viewer and sender peer via an ordered, low-latency DataChannel with Socket.IO relay fallback.



## 18. Mobile Zoom, Touch Interaction & TeamViewer-Style Remote Architecture

```mermaid
flowchart TB
    subgraph Mobile Viewer
        Gestures[Gesture Recognizer\nPinch / Pan / Tap / LongPress / 2-Finger Scroll]
        ZoomEngine[ZoomController\n1x-4x Smooth CSS Transform + Boundary Clamping]
        CoordEngine[control-coords.js\nZoom & Letterbox Aware Matrix]
        CursorOverlay[Adaptive Cursor Overlay\nStable CSS Pixels + Inverse Hotspot Position]
        Toolbar[Remote Control Toolbar\nFloating Bar + Modals]
        InputLayer[Mobile Keyboard Input Layer\nIME Text + Auxiliary Modifiers + Special Keys]
    end

    subgraph Transports
        DataChannel[WebRTC DataChannel: lancam-control]
        SocketRelay[Socket.IO Signaling Fallback: control:input]
    end

    subgraph Host Machine
        SenderClient[Browser Sender]
        NativeHelper[remote-control-helper\nC++17 SendInput Daemon]
        WinOS[Windows OS Desktop]
    end

    Gestures -->|Pinch / Pan| ZoomEngine
    Gestures -->|Mouse / Touch Actions| CoordEngine
    CoordEngine -->|Normalized Coordinates [0, 1]| CursorOverlay
    CoordEngine -->|Input Events| DataChannel
    Toolbar -->|Modifier / Special / Shortcuts| DataChannel
    InputLayer -->|Committed Unicode Text| DataChannel
    DataChannel -.->|Fallback if DC closed| SocketRelay
    DataChannel --> SenderClient
    SocketRelay --> SenderClient
    SenderClient -->|ws://127.0.0.1:8765| NativeHelper
    NativeHelper -->|SendInput + KEYEVENTF_UNICODE| WinOS
```

### 18.1 Universal Viewport Zoom and Pan Engine
- **Independent Local Presentation:** Zoom operates strictly locally on the viewer canvas or video element using CSS `transform: translate(panX, panY) scale(scale)`. WebRTC peer connections, bitrates, resolutions, and video decoders remain uninterrupted.
- **Midpoint Pinch Geometry:** When a two-finger pinch occurs, the zoom transformation updates around the dynamic midpoint between the two touches, keeping the focal point steady under the user's fingers.
- **Pan Clamping:** Translation is bounded so that content cannot drift completely outside the visible viewport: `maxPanX = (renderWidth * (scale - 1)) / 2 + ...`.
- **Floating Controls:** Floating circular `+` and `-` zoom buttons on the viewport right margin provide one-touch zooming and Fit Screen resetting without obstructing video controls.

### 18.2 Zoom-Aware Coordinate Mapping Pipeline
Coordinate translation maps from mobile viewport client pixels `(clientX, clientY)` to normalized host coordinates `(normX, normY) in [0.0, 1.0]`:
1. Calculate letterbox/pillarbox offset and dimension `(box.left, box.top, box.width, box.height)` inside the container.
2. Calculate local touch position relative to the centered box.
3. Invert current zoom and pan: `contentX = (touchX - panX - box.left - box.width / 2) / scale + box.width / 2`.
4. Normalize against `box.width` and `box.height` and clamp to `[0.0, 1.0]`.
5. Reverse calculation positions the adaptive cursor overlay `#remoteCursorOverlay` at the exact screen pixel corresponding to the remote pointer location.

### 18.3 Mouse Mode vs Touch Mode
- **Mouse Mode (Touchpad):** The entire viewer surface acts as a trackpad. Relative pointer movements with sensitivity accumulation move the cursor overlay and host pointer. Single tap left-clicks; long press (>500ms) right-clicks; two-finger vertical dragging scrolls; double-tap-and-drag performs click-and-drag.
- **Touch Mode (Direct Tap):** Tapping any point on the video translates directly to the corresponding host coordinate and performs an immediate left-click.
- **Gesture Disambiguation:** Multi-finger pinch gestures are dedicated to zoom and pan, completely suppressing mouse injection events to prevent unintended clicks while navigating.

### 18.4 Mobile Remote-Control Toolbar & Special Input
- **Floating toolbar (ADR-065):** Hide, Keyboard, Mode Switcher, Shortcuts, Special Keys, Settings and Disconnect. `floating-bar.js` lets it and the round button that replaces it while it is hidden be dragged anywhere, and remembers the place.
- **Auxiliary Modifier Row:** Positioned above the mobile keyboard with `Shift`, `Ctrl`, `Alt`, and `Win` keys with latching/held visual states.
- **Special Keys & Shortcuts:** Matrix grid with function keys (`F1`-`F12`), navigation (`Ins`, `Del`, `Home`, `End`, `PgUp`, `PgDn`), arrows, and working shortcuts (`Ctrl+C`, `Ctrl+V`, `Win+PrtScn`, `Win+Tab`, `Ctrl+S`).
- **Typing layout (ADR-060, ADR-065):** The keyboard button opens the key bar (`body.control-keys-open`), a second press the phone keyboard (`body.control-keyboard-open`). On touch devices `body.control-typing` fits `#videoWrapper` and the key bar next to each other into `window.visualViewport` for as long as the key bar is open. The page, not `#videoWrapper`, is the fullscreen element there.
- **Unicode Text Injection:** Typed text is the difference between two states of the input (`diffTypedText()`). An invisible mobile `<input>` captures committed IME text, sending `{"type":"text", "text":"..."}` packets executed via Windows `KEYEVENTF_UNICODE`.

### 18.5 Mobile Viewport Gesture Isolation & Feed Panning (ADR-040)
- **Touch Action & Boundary Isolation:** .video-container, #videoWrapper, #remoteVideo, and #remoteCanvas enforce 	ouch-action: none and overscroll-behavior: none, completely isolating user gestures on the feed from document body scroll and browser-level pinch-to-zoom.
- **Active Gesture Event Model:** Event listeners for 	ouchstart and 	ouchmove in ZoomController and MobileRemoteController operate with { passive: false }, calling .preventDefault() on two-finger pinches and feed drag movements.
- **Feed Panning (View Mode):** When remote control is inactive and scale > 1.0, single-finger drags pan the zoomed video feed smoothly within boundary clamps (panBy(deltaX, deltaY)).
- **Subordinate Scroll Surfaces:** .control-bottom-sheet explicitly defines 	ouch-action: pan-y; overscroll-behavior: contain;, guaranteeing smooth internal vertical scrolling of shortcuts and keys without leaking gestures to the document.

## 19. WebRTC mDNS Local IP Concealment Detection & Browser Flag Guidance (ADR-041)

### 19.1 Background & mDNS Anonymization Problem
Chromium-based desktop browsers (Chrome, Edge, Comet, Brave, Opera, Vivaldi, Arc) anonymize private LAN IPv4 addresses by default, replacing WebRTC host candidates with UUID mDNS hostnames (`<uuid>.local`). While beneficial on public networks, in local LAN peer-to-peer streaming:
- Mobile phones (Android, iOS) typically lack local mDNS resolvers capable of resolving ephemeral Chromium UUIDs.
- Without STUN/TURN traversal over LAN, peer-to-peer connection establishment between the Windows sender and mobile viewer fails or reverts to high-latency relays.
- Setting `#enable-webrtc-hide-local-ips-with-mdns` to **Disabled** in the browser flags immediately restores direct LAN IPv4 host candidate publication (`192.168.x.x`, `10.x.x.x`).

### 19.2 Multi-Browser Flag Scheme Resolution
Browsers enforce security barriers preventing web applications from directly navigating or hyperlinking to internal flag pages. The application dynamically inspects the host user agent and resolves the exact vendor scheme:
- **Comet:** `comet://flags/#enable-webrtc-hide-local-ips-with-mdns`
- **Microsoft Edge:** `edge://flags/#enable-webrtc-hide-local-ips-with-mdns`
- **Brave:** `brave://flags/#enable-webrtc-hide-local-ips-with-mdns`
- **Opera / Opera GX:** `opera://flags/#enable-webrtc-hide-local-ips-with-mdns`
- **Vivaldi:** `vivaldi://flags/#enable-webrtc-hide-local-ips-with-mdns`
- **Yandex:** `ybrowser://flags/#enable-webrtc-hide-local-ips-with-mdns`
- **Arc:** `arc://flags/#enable-webrtc-hide-local-ips-with-mdns`
- **Google Chrome / Chromium:** `chrome://flags/#enable-webrtc-hide-local-ips-with-mdns`

### 19.3 Automated Probing & Guidance Architecture
- **Proactive Probe (`probeMdnsLocalIpHiding`):** A zero-server local `RTCPeerConnection` probe with a loopback data channel evaluates gathered host candidates on Windows sender startup in ~50ms. If candidates end with `.local` and no private IPv4 is gathered, concealment is flagged as active.
- **Visual Warning Banner (`#mdnsWarningBanner`):** Surfaced above the session setup card, presenting the detected browser name, one-click "Copy Flag URL" action, and interactive guidance trigger.
- **Interactive Guidance Modal (`#mdnsGuidanceModal`):** Provides step-by-step instructions matching the browser flags UI and a live "Test Setting Again" button that re-runs the probe to verify settings without restarting the server.
- **Reactive Stream Detection:** If candidate gathering during a live streaming session detects `.local` candidates on connection failure, diagnostic logs and the warning banner are dynamically surfaced with the exact browser flag URL.

## 20. Mobile Touchpad Edge Auto-Pan & Gesture Disambiguation

### 20.1 Edge Auto-Pan (Push-to-Pan) Architecture
When zoomed in (`scale > 1.0`), the mobile viewport renders a localized sub-region of the remote Windows desktop. When the user navigates in touchpad Mouse mode (`MobileRemoteController`):
1. Cursor coordinates are translated to container-relative screen pixels via `getScreenCoordinatesFromNormalized`.
2. An edge margin boundary (`28px`) monitors proximity to left, right, top, and bottom viewport borders.
3. If the cursor approaches a border in the direction of finger travel AND the underlying host screen has unrevealed area in that direction (`normX < 1.0`, `normX > 0.0`, `normY < 1.0`, `normY > 0.0`), `zoomController.panBy(panDeltaX, panDeltaY)` shifts the content smoothly.
4. When the remote desktop edge is reached, panning halts. Visual cursor overlay coordinates are clamped (`clampedRelX, clampedRelY`) to maintain pointer visibility on screen edges.

### 20.2 Tap Click Disambiguation (Zero Pointer Jump)
- To prevent mobile browser synthetic mouse event leaks (`mousedown`, `mouseup`), `touchstart` and `touchend` handlers invoke `e.preventDefault()` on non-interactive regions.
- On tap release in Mouse mode, `{ type: 'mouse_click', button: 'left' }` is dispatched without altering `normX`/`normY`.
- Desktop pointer listeners in `viewer.js` inspect `isTouchOrSynthetic(e)`, discarding events where `pointerType === 'touch'`, `pointerType === 'pen'`, or `firesTouchEvents === true`.

### 20.3 Pinch vs Two-Finger Scroll Disambiguation
- Multi-touch starts in `twoFingerMode = 'pending'`.
- If finger separation delta `|currentDist - initialDist| > 20px`, locks to `pinch` (`ZoomController` scales feed; wheel events suppressed).
- If fingers travel vertically in parallel in the same direction (`> 10px`, distance variation `< 18px`), locks to `scroll` (`MobileRemoteController` dispatches `mouse_wheel` packets while zoom scale remains constant).

## 21. Viewport Controls Ribbon & Mobile Action Bar Architecture (ADR-043)

### 21.1 Unobstructed Remote Desktop Feed Placement
Previous iterations positioned the floating `.video-hud` within `#videoWrapper` at `top: 10px; right: 10px`. When streaming a Windows desktop or controlling windows remotely, the floating HUD directly covered the Windows window control buttons (Close `X`, Maximize, Minimize), impeding remote window operations. In ADR-043, `.video-hud` is relocated outside `#videoWrapper` directly into `.viewport-pane` as an independent ribbon underneath the video display.

### 21.2 Mobile Horizontal Ribbon Scrolling
With up to 10 action buttons (flip horizontal/vertical, rotate, grid, torch, zoom, focus, snapshot, record, audio) plus sender battery status and remote control status pills, the toolbar exceeds 470px in width. On mobile displays (360px–412px viewport width):
- `.viewport-pane > .video-hud` is configured with `overflow-x: auto; overflow-y: hidden; -webkit-overflow-scrolling: touch; scrollbar-width: none; flex-shrink: 0; width: 100%;`.
- Every button and pill enforces `flex-shrink: 0; white-space: nowrap;` to prevent deformation or multi-row distortion.
- On mobile (`max-width: 768px`), `justify-content: flex-start; padding: 6px 10px; gap: 6px;` enables smooth horizontal touch swiping.

### 21.3 Single Charging Symbol Normalization
In `src/public/js/viewer.js`, `socket.on('sender:battery')` previously appended `${chargingIcon}` to `hudBatteryText` while `#hudBatteryIcon` also rendered `⚡`. This produced duplicate lightning symbols (`⚡ 100% ⚡`). Removing redundant symbol appending ensures clean single-icon rendering (`⚡ 100%`).

## 22. User Experience Architecture & Progressive Disclosure (ADR-044)

### 22.1 Reachable LAN Discovery & Pairing Engine
When a host machine opens `index.html` over `localhost` or `127.0.0.1`, a phone scanning the QR code cannot access `localhost`. The server provides `/api/lan-info`, which dynamically inspects active network interfaces via `os.networkInterfaces()` and returns private RFC 1918 IPv4 addresses (`10.x`, `192.168.x`, `172.16-31.x`). `index.html` binds the QR code to `http://<lan-ip>:<port>/sender`, annotates the UI with `LAN: <ip>`, and displays an informative fallback if the computer has no network interfaces.

### 22.2 One-Click Viewer Sharing & Credential Handoff
When a sender joins a room, `updateViewerShareCard` renders both the Room ID and Access PIN prominently. By default, the generated share link and QR code encode `?room=...&pin=...&autostart=1`, enabling seamless 1-click joining without requiring manual PIN entry. A toggle checkbox permits generating a room-only link explicitly labeled "Room only — send PIN separately".

### 22.3 Centered Inactive Viewport Join Form
To eliminate eye travel between the empty video viewport and the distant right sidebar on desktop, `viewer.html` embeds `#overlayJoinForm` directly inside `#videoOverlay`. Inputs synchronize bidirectionally with `#roomId` and `#accessPin` in the sidebar. When the stream goes live, `#videoOverlay` hides automatically to reveal the live feed.

### 22.4 Progressive Disclosure & Reactive Guidance
- **Sender Setup:** The initial setup card is reduced to core essentials (Source, Camera, Room ID, PIN, Start Streaming, and Flip Camera). Secondary settings (Resolution, Focus, Audio, Transport, and Remote Desktop Control) are organized inside an expandable `<details id="advancedSettingsSection">`.
- **Reactive mDNS Guidance:** The technical mDNS warning banner is suppressed on startup and only surfaces when a direct LAN connection actually fails (`state === 'failed'`).
- **Metrics & Tools:** Vitals are labeled FPS, Resolution, and Connection, remaining hidden until live. HUD buttons are hidden while inactive. Chat is hidden until connected, and diagnostics are gated behind Developer Mode.

## 23. Security Hardening, Transport Compliance & Authorization Architecture (ADR-045)

### 23.1 Remote Control Zero-Trust Lease Enforcement
- **DataChannel Controller Verification:** In `src/public/js/sender.js`, every incoming WebRTC DataChannel control message is validated against the active controller lease holder (`viewerId === activeControllerId`) and verified that the remote control master toggle is enabled. Unauthenticated or non-leaseholder input packets are immediately discarded and logged.
- **Immediate Input Release on Disconnect/Leave:** When an active controller leaves the room (`room:leave`) or disconnects, `src/server/signaling.js` releases the controller lease in `remoteControlManager`, dispatches `control:controller-left` to the sender, issues `controlBridge.releaseAll()` to release all held modifier keys and mouse buttons, and clears active controller references.

### 23.2 Native Helper Authentication & Origin Isolation
- **Loopback Token Authentication:** In `remote-control-helper/src/LoopbackServer.cpp`, `POST /input` mandates token validation when `m_requireAuth` is enabled. Requests must provide a valid token via `Authorization: Bearer <token>`, `X-Auth-Token: <token>`, or JSON `{ "token": "..." }`. Unauthorized requests receive HTTP `401 Unauthorized`.
- **CORS Origin Restriction:** `LoopbackServer` restricts `Access-Control-Allow-Origin` strictly to loopback origins (`localhost`, `127.0.0.1`, `[::1]`) rather than wildcard `*`, preventing external websites from injecting local input via Private Network Access (PNA).

### 23.3 Cryptographic Sender Reconnection Guard
- **Sender Token Authority:** Upon first sender join, `RoomManager` generates a cryptographically random `senderToken` (`crypto.randomBytes(24).toString('hex')`).
- **Token ownership (ADR-055):** The token belongs to the sender that currently owns the room. When the slot was free and another sender takes it, a new token is issued, so a departed sender cannot evict its successor. The page keeps its token in `sessionStorage` per room, which lets a reloaded tab reclaim its own room.
- **Anti-Eviction Protection:** When a sender connects with `reconnect: true`, `joinRoom` enforces `options.senderToken === room.senderToken`. Unauthorized reconnect attempts without a valid token are rejected with `Unauthorized sender eviction: invalid sender token.`, preventing rogue clients from hijacking active camera or screen streams.

### 23.4 Endpoint Protection & Signaling Scope Isolation
- **Virtual Camera Bridge Authentication:** `POST /api/vcam/bridge-frame` enforces access PIN verification (`req.query.pin` or `req.headers['x-access-pin']`), blocking unauthenticated frame injection into the virtual webcam pipeline.
- **RTSP 1.0 Server Authentication:** `src/server/rtsp-server.js` mandates room validation and PIN authorization (`?pin=...` or HTTP Basic Auth) for `DESCRIBE`, `SETUP`, `PLAY`, and `TEARDOWN`, returning `401 Unauthorized` with `WWW-Authenticate: Basic realm="LAN Camera Streaming"` when credentials are missing or invalid.
- **WebRTC Signaling Validation:** In `webrtc:answer` and `webrtc:ice-candidate`, `signaling.js` verifies that viewer-targeted sender IDs strictly belong to the room's registered sender (`room.senderSocketId` or `room.senderSocketIds`), preventing message injection across disparate sockets.
- **Join Rate-Limiting:** 5 failed joins from one client address (proxy-aware, `X-Forwarded-For`) block that address for 30 s, across sockets and room names.
- **PIN Guessing on HTTP and RTSP (ADR-056):** `src/server/access-pin-guard.js` counts different wrong PINs per address over `/stream`, `/snapshot`, `/api/helper/*`, `/api/vcam/bridge-frame`, RTSP and pre-join `control:enable`. Five within 60 s refuse the address for 30 s (HTTP `429`, RTSP `503`, both with `Retry-After`). Every new route that takes the access PIN must go through it.

### 23.5 Protocol RFC Compliance & Stream Quality
- **MJPEG RFC 2046 Compliance:** Multipart MIME boundary in `mjpeg-streamer.js` is standardized to `boundary=frame`, correctly pairing with `--frame\r\n` boundary delimiters in payload bodies. Backpressure checks (`res.writableNeedDrain || res.destroyed`) drop frames to prevent heap exhaustion.
- **RTP JPEG RFC 2435 Standard Quantization:** `rtsp-server.js` dynamically extracts frame dimensions from JPEG SOF markers and adopts standard RFC 2435 table index `Q=80`, eliminating decoder failures and dropped frames in VLC, OBS, and ffmpeg.
- **Centralized Environment Configuration:** `src/server/config.js` provides comprehensive parsing with type validation and defaults for `ENABLE_MDNS`, `ENABLE_RTSP`, `RTSP_PORT`, `RTSP_HOST`, `ENABLE_VCAM_SHM_BRIDGE`, `VCAM_SHM_PORT`, `VCAM_SHM_HOST`, `CONTROL_HELPER_HOST`, `CONTROL_HELPER_PORT`, and `CONTROL_HELPER_TOKEN`.

## 24. UX Architecture: Single Shared Join Form & Inactive HUD Gating (ADR-046)

### 24.1 Viewer Single Authoritative Join Form Lifecycle
To eliminate user confusion from simultaneous inline and sidebar join forms, the viewer adopts a two-phase layout lifecycle:
1. **Inactive State:** The right sidebar (`#viewerSidebarPane`) and sidebar join card (`#joinCard`) are hidden (`display: none;`). The centered `#overlayJoinForm` inside `#videoOverlay` serves as the sole, authoritative form for room entry. It includes inline error messaging (`#overlayErrorAlert`) and collapsible advanced settings (`#overlayMediaMode`, `#overlayQualityPriority`, `#overlayAutoControlPinInput`) synchronized bidirectionally via `syncOverlayInputs()`.
2. **Active Streaming State:** When `room:join` succeeds, `#videoOverlay` hides and `#viewerSidebarPane` is revealed (`style.display = 'flex'`), displaying `#viewerSessionActivePanel` (virtual webcam driver, remote desktop control panel, share links, and leave stream button).
3. **Disconnect / Leave State:** Upon `leaveRoom()`, the sidebar is hidden again and the inline join form re-appears.

### 24.2 Inactive Sender HUD & Flip Camera State Machine
Before streaming starts, the camera preview remains clean and uncluttered:
1. **HUD Gating:** `#senderVideoHud` is hidden by default (`style.display = 'none'`), suppressing all 9 unlabeled action buttons until capture begins.
2. **Flip Camera Normalization:** Flip camera is exposed before capture as a clearly labelled button (`#btnToggleFacing`) within the setup card. Once capture starts, `#btnToggleFacing` is hidden and the floating HUD icon button (`#btnHudFacing`) becomes active in `#senderVideoHud`, eliminating UI duplication across all viewports.

## 25. Deployment Topologies and Helper Access (ADR-051, ADR-052)

```mermaid
flowchart LR
    subgraph PC["User PC"]
        B[Browser: sender page] -- "http://127.0.0.1:8765-8785 (direct)" --> H[remote-control-helper.exe]
        D[Virtual camera driver]
    end
    B -- "wss / https" --> S[(Server)]
    S -. "local server only: same PC" .- PC
    subgraph VM["Oracle VM (HOSTED=true)"]
        S2[(Server behind nginx)]
    end
    B -- "https://lan-camera.duckdns.org" --> S2
    D -- "GET /stream/room?pin (HTTPS 443)" --> S2
```

- **Helper route** (`helper-transport.js`): direct to the browser's own `127.0.0.1` in every topology; the server proxy (`/api/helper/*`) exists only as a fallback and answers 503 unless `ENABLE_CONTROL_BRIDGE=true` and not `HOSTED`.
- **Server identity:** `/api/network-info` -> `{ protocol, port, hosted, controlBridge, instanceId }`; `/health` -> `{ status, instanceId, version, uptime }`. Pages use `instanceId` to decide whether `localhost:<port>` is the server that served them.
- **Helper endpoints** (all on `127.0.0.1`, `Host` checked): `GET /health` (open; stream details only for allowed pages), `POST /authorize` (asks the user), `GET /screen/status`, `POST /screen/start|prepare|stop`, `POST /rdp/disconnect-to-console`, `POST /input`, WebSocket (input fast path, framed replies), raw TCP JSON lines (Node bridge).
- **Input paths:** viewer -> DataChannel -> sender page -> helper (WebSocket, else HTTP); socket.io fallback -> server -> sender page (`control:input`, `injected` flag prevents replay when a co-located server already delivered it); optional server relay `control:local-input` only when the server shares the PC and has the bridge enabled.
- **Virtual camera:** local server -> raw shared-memory fast path; hosted/LAN-other-machine -> JPEG upload (`POST /api/vcam/bridge-frame`, ~15 fps) and the driver pulls `/stream/<room>`.
- Operational guide: `docs/deployment.md`.

## 26. Clipboard Sync During Remote Control (ADR-054)

Text and images are copied between the controlling viewer PC and the controlled host PC, in both directions, automatically, only while a viewer holds the control lease. No toast, no host switch (internal tool). Nothing is stored or logged on the server; the server and the sender page only relay opaque chunks.

### 26.1 Wire message (identical on every hop)

One JSON object per message, at most 64 KB:

```json
{ "type": "clipboard", "id": "k3f9a2", "kind": "text", "mime": "text/plain", "index": 0, "total": 3, "size": 70211, "data": "<base64 of this chunk's raw bytes>" }
```

- `kind` / `mime`: `text` -> `text/plain` (UTF-8 bytes) or `image` -> `image/png` (PNG file bytes).
- `id`: transfer id, 1-32 characters from `[A-Za-z0-9_-]`, unique per transfer from one sender.
- `index` (0-based) / `total`: chunk position and count (`total` 1..256). `size`: decoded size of the whole payload in bytes.
- Raw chunk size is 32 KiB (so `data` is at most 43,692 base64 characters). All channels are ordered; receivers still accept chunks by `index`.
- Limits (decoded): text <= 1 MiB, image <= 8 MiB, `total` <= 256, and the sum of chunk sizes must equal `size`. A violating transfer is dropped silently.
- One open transfer per direction and sender: a chunk with a new `id` discards the unfinished older one; a transfer idle for 15 s is discarded.
- Only the two ends reassemble (viewer page, helper). Relays (server, sender page) validate shape and forward unchanged.
- Subscription message (control plane): `{ "type": "clipboard_subscribe", "enabled": true|false }`. The helper streams host clipboard changes only to connections that subscribed, and only changes made after subscribing (the existing host clipboard is never pushed on subscribe).

### 26.2 Paths

```mermaid
flowchart LR
    V[Viewer page] -- "DataChannel lancam-control (preferred)" --> SP[Sender page]
    V -- "socket.io clipboard:sync (fallback)" --> SRV[(Server)] --> SP
    SP -- "helper WebSocket (type clipboard)" --> H[remote-control-helper]
    H -- "clipboard changes" --> SP
    V -- "DataChannel (background screen service, no sender page)" --> H
```

- **Path A (sender page open):** viewer <-> sender page over the DataChannel, else `clipboard:sync` through the server (server accepts it only from the active controller towards the room's sender, and from the sender towards the active controller). The sender page forwards to/from the helper WebSocket and sends `clipboard_subscribe` itself from the lease events (it ignores `clipboard_subscribe` sent by the viewer).
- **Path B (helper's own WebRTC sender, no page):** viewer <-> helper over the DataChannel; the viewer sends `clipboard_subscribe` when it acquires control and `enabled:false` when it releases.
- Not supported: the HTTP-only helper fallback (proxy route) has no push channel, so no clipboard sync there.

### 26.3 Host side (helper)

- One process-wide clipboard service polls `GetClipboardSequenceNumber` (about every 250 ms) only while at least one connection is subscribed. It reads text (`CF_UNICODETEXT`) or, when no text exists, an image (registered `PNG` format, else `CF_DIBV5`/`CF_DIB` converted to PNG with WIC). Text wins when both exist.
- Remote content is written back as `CF_UNICODETEXT`, or as registered `PNG` plus `CF_DIB`. The sequence number after the helper's own write is remembered so the write is not echoed back, and a content hash (FNV-1a 64) suppresses re-sending identical content.
- Clipboard calls attach to the active input desktop first (same as input injection) so the background service works while the PC is locked or on a secure desktop where Windows allows it.

### 26.4 Viewer side

- `src/public/js/clipboard-sync.js` holds the shared protocol code (chunking, base64, reassembly with limits, hashing) used by the viewer and the sender page.
- Active while `isControlActive`. Sends the local clipboard once when control is acquired (if non-empty), then whenever it changes: read on window focus, before forwarding a Ctrl/Cmd+C/X/V keystroke, and by a 1 s poll while the page is focused. Reads use the async Clipboard API, which needs a secure context (https, `localhost`, `127.0.0.1`) and the browser's clipboard permission; on plain `http://<LAN IP>` the viewer can still receive (via a hidden-textarea copy) but cannot read its own clipboard.
- Incoming host content is written with the async Clipboard API; when the page is not focused the newest item is held and written on the next focus. The hash of what was just written is remembered so it is not sent back.

### 26.5 Relay and lease contract

- **Socket event `clipboard:sync`** (Socket.IO, both directions, payload carries one wire message from 26.1):
  - viewer -> server: `{ roomId, msg }`. Accepted only when the socket is a member of `roomId` and is the current control-lease holder (`remoteControlManager.isController`). The server forwards `{ msg, controllerId }` to the room's sender socket.
  - sender -> server: `{ roomId, msg }`. Accepted only from the room's sender and only while a controller is active. The server forwards `{ msg }` to the active controller's socket.
  - The server validates the message shape (`type`, `id`, `kind`/`mime` pairing, integer `index`/`total`/`size` within the limits of 26.1, base64 `data` of at most 43,692 characters), forwards a sanitized copy containing only the known fields, rate-limits each socket by bytes per minute, never stores or logs payloads, and never relays `clipboard_subscribe`.
- **Sender page rules:** a clipboard message from the viewer (DataChannel or `clipboard:sync`) is forwarded to the helper only while `controlToggle.checked`, a controller lease is active, and the sender id equals `activeControllerId`. Helper -> viewer messages go over the active controller's DataChannel when open, else `clipboard:sync`. The page sends `clipboard_subscribe{enabled:true}` to the helper WebSocket when a controller becomes active (and whenever the WebSocket (re)opens while one is), and `enabled:false` when the controller leaves, disconnects, control is disabled, or the page unloads.
- **Native helper sender (path B) lease rule:** the helper tracks the active controller from the server events `control:controller-joined`, `control:controller-left` and `control:state`. A `clipboard` or `clipboard_subscribe` message on a viewer's DataChannel is honoured only when that viewer is the active controller; otherwise it is dropped. (Pointer and keyboard on this channel are unchanged.) Losing the lease unsubscribes that connection.
- **Ordering:** clipboard messages of one transfer travel on one ordered channel; the receiver tolerates out-of-order `index` values within a transfer. Mixed paths are fine because a transfer is never split across channels.

### 26.6 Browser capability rules (viewer)

- Automatic local clipboard reads run only where the browser grants silent reads after one permission: Chromium (`navigator.permissions.query({ name: 'clipboard-read' })` resolves to `granted` or `prompt`). Firefox and Safari show a paste prompt on every programmatic read, and touch-primary devices (phones, tablets) do the same, so there the viewer only receives host content (best-effort write) and never polls its own clipboard.
- **Paste-time sync:** pressing a paste shortcut (Ctrl/Cmd+V, Shift+Insert) while control is active first syncs the local clipboard: the viewer holds that key and every later event in order, reads the local clipboard, sends it if changed, waits until the transfer is on the wire (or 4 s), then releases the queued events, so the host never pastes stale content.
- On `http://<LAN IP>` (not a secure context) `navigator.clipboard` is missing: receiving falls back to a hidden-textarea copy that needs a user gesture, and the viewer cannot read its own clipboard. The guide recommends `https://` or `http://localhost` for full sync.

## 27. Super Admin (ADR-061)

- **Files:** `src/server/super-admin.js` (password, sessions, namespace), `src/server/visitor-log.js`, actions and state in `src/server/signaling.js`; `src/public/admin.html`, `js/admin.js`, `js/super-admin-session.js`.
- **Namespace `/admin`:** `handshake.auth` is `{ password }` or `{ token }`. A refusal arrives as `connect_error` with `data.code`: `NOT_CONFIGURED`, `AUTH_REQUIRED`, `WRONG_PASSWORD` or `LOCKED_OUT` (with `retryAfterSeconds`).
- **Server -> page:** `admin:session { token }`, `admin:state` (at once, every 2 s and after every action), `admin:session-expired`.
- **Page -> server (acknowledged with `{ success, error }`):** `admin:enter-room { roomId }` (answer has `mediaMode` and `accessPin`), `admin:kick { socketId }`, `admin:close-room { roomId }`, `admin:end-control { roomId }`; `admin:logout` without an answer. The token is checked again for every action.
- **Default namespace:** `room:join` takes an optional `adminToken`. A valid one gives the fixed name and `isSuperAdmin` in `room:participants`; it never replaces the PIN. `room:expelled { reason: 'kicked' | 'room-closed', roomId }` comes before the server closes the connection; clients must not reconnect by themselves then.
- **Closing a room** also ends its MJPEG and RTSP readers.
- **Video calls (section 30):** `admin:state.calls`; `admin:enter-call { callId }` (answer has `key`), `admin:kick-caller { socketId }`, `admin:end-call { callId }`.
- **Automatic return:** `room:join` with `isManual: true` means that a person asked for it. Without it, a removed member that is back within 15 seconds gets `code: 'EXPELLED'`. `admin:state.keptOut` lists those that keep trying; `admin:let-in { id }` lets one in.

## 28. Themes (ADR-062)

- **`js/theme-boot.js`** runs in the page head and sets `data-theme` on the root element before the first paint. In a house theme the page stays hidden until `theme.js` has replaced the wording (2 seconds at most).
- **`js/theme.js`:** `themeText(text, ...values)`, `getTheme()`, `getThemeNicknames()`, `getThemeAsset(name)` and the list in the header.
- **`js/theme-texts.js`:** `WizardTexts` (normal text -> wizard text) and `Houses`. Placeholders: `{0}`, `{1}` for values, `{brand}`, `{sender}`, `{viewer}`, `{room}`, `{Room}`, `{start}` for the words of the house.
- **New text:** write it normally, wrap it in `themeText()`, and add an entry only if it should differ. **New colour:** a variable in `:root` of `style.css` and in every block of `css/themes.css`.
- **New house:** an entry in `Houses`, its name in `theme-boot.js`, a symbol in `theme.js`, a block in `themes.css`, and `assets/icon-<name>.svg` and `assets/hall-<name>.svg`.

## 29. Automatic Updates (ADR-063)

- **Shared code:** `remote-control-helper/include/ReleaseUpdater.h` and `vcam/include/release_updater.h` are the same file; change both.
- **Steps:** `HEAD github.com/<repo>/releases/latest` -> tag from the redirect -> newer than the installed version? -> download into `<program folder>\update` (writable for administrators only) -> check product name, version and publisher -> wait until unused -> start the installer with `/VERYSILENT /AUTOUPDATE=1`.
- **Helper:** `ServiceHost::UpdateLoop`; service control code 128 asks for a check; `InUseMarker` is held while there are viewers or recent input. `HELPER_VERSION` (CMake) is the version of the exe.
- **Camera:** `lancam-setup.exe --update`, scheduled task "LAN Phone Camera Update" (SYSTEM; signed-in users may start it). The installed version is `DisplayVersion` of the installer.
- **Making a release:** the version in `package.json` (or `LANCAM_VERSION`), the installer and the tag must be the same, so change the version before building. File names: `control-helper-setup.exe`, `lan-camera-setupv<version>.exe`. The release must be marked as the latest one.

## 30. Video Call (ADR-064)

- **Files:** `src/server/call-signaling.js` (namespace `/call`), `src/server/call-links.js` (keys of the links); `src/public/call.html`, `css/call.css`, `js/call.js` (page), `js/call-media.js` (camera and microphone), `js/call-peers.js` (connections), `js/call-texts.js` (sentences).
- **Link:** `/call?call=<name>#key=<key>`. The secret is in `CALL_LINK_SECRET_FILE`, or `%LOCALAPPDATA%\LanCamera\call-link-secret`, or `.call-link-secret` in the working directory (Linux). It is created with the first call. Keep it when the server moves, otherwise all links end.
- **Joining:** `call:join { callId, key | pin, clientId, name, media }`. The answer has `selfId`, `key` and `participants`. Wrong PINs count in the same `AccessPinGuard` as the HTTP routes. A page that comes back with the same `clientId` replaces its old connection.
- **Connections:** a mesh of `WebRtcPeer`. Whoever joins later makes the offer, and only that side tries again after a failure. `attempt` is in every `call:signal`, so late messages of an earlier attempt are ignored. Another camera is sent with `replaceTrack()`.
- **Questions:** `call:ask { targetId, kind }` (`flip-camera` or `unmute`) -> `call:request` to that person -> `call:answer { requestId, isAccepted }` -> the page does it -> `call:answer-done { requestId, isDone }`. The asking person receives `call:request-result` with `accepted`, `done`, `failed`, `declined`, `expired`, `cancelled` or `left`.
- **Super admin:** `call:join` takes an optional `adminToken` (sessionStorage of a tab opened from the admin page). A valid one gives the fixed name, `isSuperAdmin`, a place outside the limit of four, and allows `isWatching: true` (no camera, no microphone); the others then see a permanent notice instead of a picture. The token does not replace key or PIN. `call:expelled { reason: 'removed' | 'ended' }` comes before the server closes the connection.
- **Turning a camera:** the camera in use is stopped first, because most phones cannot open two at once. If the other one fails, the first is opened again.
- **Testing in Chrome:** the second camera of `--use-fake-device-for-media-stream` never arrives over WebRTC (also without this app). Use `device-count=3` and hide it.
