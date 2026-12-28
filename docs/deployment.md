# Deployment guide: local PC or hosted server (Oracle VM)

The app works in two topologies. Pick by where the **server** runs; the helper, the virtual camera and the browsers always stay on the users' own PCs.

| | Local | Hosted |
|---|---|---|
| Server | the same Windows PC as the helper | a cloud VM (e.g. Oracle Linux behind `https://lan-camera.duckdns.org`) |
| Helper, virtual camera | same PC | the user's PC (never on the VM) |
| Config | defaults | `HOSTED=true` (see below) |
| How the sender page reaches the helper | directly: `http://127.0.0.1:<port>` from the browser | **the same**: directly from the browser |

The helper is reached **from the browser, on its own PC**, in both cases. The server is never asked to reach it (a VM's `127.0.0.1` is the VM). That is why the health check that used to appear as `https://lan-camera.duckdns.org/health` no longer exists: the page probes `http://127.0.0.1:8765-8785/health` on the user's PC.

## 1. Hosted server (Oracle VM)

### Environment (`.env` or the systemd unit)

```ini
PORT=3000
HOST=127.0.0.1            # let the reverse proxy be the only public entry
ACCESS_PIN=<a long secret>   # never leave the default 123456; wrong PINs are limited, but a short one can still be guessed
SUPER_ADMIN_PASSWORD=<another long secret>   # /admin page; leave it out to switch the super admin off
HOSTED=true               # turns on TRUST_PROXY, turns off mDNS and RTSP, stops "localhost" viewer links
CORS_ORIGIN=https://lan-camera.duckdns.org
STUN_SERVERS=stun:stun.l.google.com:19302
TURN_SERVERS=turn:<vm-public-ip>:3478?transport=udp,turn:<vm-public-ip>:3478?transport=tcp
TURN_USERNAME=<user>
TURN_CREDENTIAL=<secret>
LOG_LEVEL=info
```

* Real environment variables (systemd `Environment=`, docker `-e`) now win over a discovered `.env`; before, the file silently overrode them.
* `HOSTED=true` implies `TRUST_PROXY=true`. Behind a proxy this makes the per-client rate limit use the real client address instead of the proxy's (otherwise five wrong PINs from anyone lock out everybody).
* `ENABLE_CONTROL_BRIDGE` stays off. The server must not try to drive a helper on its own loopback.

### Reverse proxy (nginx example)

```nginx
server {
    listen 443 ssl http2;
    server_name lan-camera.duckdns.org;
    # ssl_certificate ... (Let's Encrypt / certbot)

    client_max_body_size 16m;                 # virtual-camera frames (raw 1080p is ~8 MB)

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;       # Socket.IO WebSocket
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 3600s;                     # long-lived signaling and MJPEG streams
        proxy_send_timeout 3600s;
        proxy_buffering off;                          # the MJPEG endpoint is an endless response
    }
}
```

### Firewall (Oracle: both the VCN security list **and** the VM's own firewall)

| Port | Why |
|---|---|
| 443/tcp | the site and signaling |
| 3478/udp and 3478/tcp, plus the TURN relay range (e.g. 49152-65535/udp) | TURN, needed when viewer and sender are on different networks |

### Run as a service

```ini
# /etc/systemd/system/lan-camera.service
[Unit]
Description=LAN Camera Streaming
After=network.target

[Service]
WorkingDirectory=/opt/lan-camera
EnvironmentFile=/opt/lan-camera/.env
ExecStart=/usr/bin/node src/server/index.js
Restart=always
User=lancam

[Install]
WantedBy=multi-user.target
```

`start.sh` must keep LF line endings (a `.gitattributes` rule enforces it); a CRLF copy fails with `bash\r: No such file or directory`.

### Installers on the VM

`/download/lan-camera-setup` (virtual camera driver) and `/download/control-helper-setup` (control helper) are Windows installers built on a Windows PC (`build.bat`). The VM has no `dist/` of its own, so copy the two files into `/opt/lan-camera/dist/` (`lan-camera-setupv<version>.exe`, `control-helper-setup.exe`). Without them the routes answer 404.

### What a user on a hosted server needs on their PC

1. Install `control-helper-setup.exe` (Remote Desktop Control) and/or `lan-camera-setupv<version>.exe` (virtual webcam).
2. Open `https://lan-camera.duckdns.org/sender` in Chrome/Edge, enable "Remote control". The page finds the helper on `127.0.0.1:8765-8785`.
3. **First use per site:** the helper shows a dialog on that PC, "The web page https://lan-camera.duckdns.org wants to use the LAN Camera helper ... Allow?". Answer Yes. The choice is stored in `%LOCALAPPDATA%\LanCamera\allowed-origins.txt`. Without it every other website open in the same browser could start a screen stream or press keys.
4. Current Chrome/Edge gate requests from a website to the user's own PC behind a browser permission ("local network" / "loopback network" access) and show a prompt the first time the sender page looks for the helper. Click Allow. If it was refused the page reports "No helper answered" and the site setting must be changed (lock icon next to the address). The scan of ports 8765-8785 needs only this one permission. Observed while testing in the Claude desktop pane, which cannot show the prompt: a page on a LAN address got `ERR_BLOCKED_BY_CLIENT` for every request to `127.0.0.1`, while a page on `127.0.0.1` worked.

Pre-approving a site (managed installs): put its origin on a line of `%ProgramData%\LanCamera\allowed-origins.txt`, start the helper with `--allow-origin https://lan-camera.duckdns.org`, or set `LANCAM_ALLOWED_ORIGINS=https://a.example;https://b.example`.

### Virtual webcam on a hosted server

The PC viewer page cannot use the local shared-memory fast path (the server is not on this PC), so "Set as Webcam" uploads JPEG frames to `POST /api/vcam/bridge-frame` (about 15 fps, quality 0.75) and the driver pulls `https://lan-camera.duckdns.org/stream/<room>?pin=...`. The driver uses TLS only on port 443, so serve HTTPS on 443. Expect roughly 5-8 Mbit/s up and down per active virtual camera.

## 2. Local server (same PC)

Nothing to set. `npm start`, `start.ps1` or the exe. The page on `http://localhost:<port>` reaches the helper at `127.0.0.1`, exactly as in the hosted case. A tunnel (zrok) or a LAN IP in front of the same server also works: the helper still lives next to the browser.

Optional, only on a trusted network: `ENABLE_CONTROL_BRIDGE=true` lets the server relay input to its own loopback helper (faster over a tunnel). It lets anyone who knows the access PIN reach that helper, which is why it is off by default.

## 3. Checklist before going live

- [ ] `ACCESS_PIN` changed; `HOSTED=true`; `HOST=127.0.0.1` behind the proxy.
- [ ] `SUPER_ADMIN_PASSWORD` is empty or hard to guess: it opens every room and shows the visitors' addresses.
- [ ] TLS certificate valid; `proxy_buffering off`; WebSocket upgrade headers present.
- [ ] TURN reachable (3478 and the relay range) and credentials set.
- [ ] `curl -s https://lan-camera.duckdns.org/api/network-info` shows `"hosted":true`.
- [ ] `curl -s https://lan-camera.duckdns.org/api/helper/health` answers `503` (no helper on the VM, by design).
- [ ] Installers copied to `dist/`; `/download/control-helper-setup` returns the file.
- [ ] From a user PC: helper installed, site allowed in the helper dialog, sender page log shows `Helper found on this PC at 127.0.0.1:8765`.
