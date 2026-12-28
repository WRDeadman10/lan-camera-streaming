/**
 * @file server.js
 * Express application factory setting up routes, static asset serving, and health checks.
 */

import express from 'express';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';

import { embeddedAssets } from './embedded-assets.js';
import { MdnsBeacon } from './mdns-beacon.js';
import { VcamShmBridge } from './vcam-shm-bridge.js';
import { resolveHelperPort } from './control-bridge.js';
import { RtspServer } from './rtsp-server.js';
import { AccessPinGuard } from './access-pin-guard.js';
import { VisitorLog } from './visitor-log.js';
import { getAppVersion } from './version.js';
import { LatestReleaseResolver, createLatestReleaseRedirect } from './release-downloads.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SocketClientPath = '/vendor/socket.io.js';
const DriverInstallerPattern = /^lan-camera-setupv.+\.exe$/i;
const HelperInstallerPattern = /^control-helper-setup\.exe$/i;

// Prefer the installed socket.io package (always matches the running server); fall back to the copy embedded
function loadSocketClientScript() {
  try {
    const requireFromHere = createRequire(import.meta.url);
    const clientPath = requireFromHere.resolve('socket.io-client/dist/socket.io.js');
    return fs.readFileSync(clientPath);
  } catch {
    try {
      const requireFromHere = createRequire(import.meta.url);
      const clientFile = path.join(path.dirname(requireFromHere.resolve('socket.io')), '..', 'client-dist', 'socket.io.js');
      return fs.readFileSync(clientFile);
    } catch {
      const embedded = embeddedAssets ? embeddedAssets[SocketClientPath] : null;
      return embedded ? Buffer.from(embedded.content, 'utf8') : null;
    }
  }
}

function createHttpServer(app, config) {
  if (!config.useHttps) {
    return http.createServer(app);
  }

  let cert = null;
  let key = null;
  try {
    cert = fs.readFileSync(config.httpsCertPath);
    key = fs.readFileSync(config.httpsKeyPath);
  } catch (err) {
    throw new Error(`Failed to read HTTPS certificate or key (${err.message}). Fix HTTPS_CERT_PATH / HTTPS_KEY_PATH or leave both empty.`);
  }
  return https.createServer({ cert, key }, app);
}

export function createServer(config, logger) {
  // Identifies this server process. Browsers compare it to tell "the server that served this page, running on this PC"
  // from a different service that merely answers on localhost.
  const instanceId = crypto.randomUUID();
  const app = express();
  const httpServer = createHttpServer(app, config);

  // Behind a reverse proxy (nginx, Caddy, a load balancer) the proxy keeps upstream connections alive for longer than
  // Node's 5 s default; when Node closes first the next proxied request fails with an intermittent 502.
  httpServer.keepAliveTimeout = 65000;
  httpServer.headersTimeout = 66000;

  if (config.trustProxy) {
    app.set('trust proxy', 1);
  }

  const accessPinGuard = new AccessPinGuard(logger);
  config.accessPinGuard = accessPinGuard;

  // Returns null when the PIN is right, otherwise the answer to send.
  function getPinRefusal(req, res, pin, wrongPinMessage) {
    const { ok, retryAfterSeconds } = accessPinGuard.verify(req.ip, pin, config.accessPin);
    if (ok) {
      return null;
    }
    if (retryAfterSeconds > 0) {
      res.setHeader('Retry-After', String(retryAfterSeconds));
      return { status: 429, message: `Too many failed attempts. Please wait ${retryAfterSeconds} seconds before retrying.` };
    }
    return { status: 401, message: wrongPinMessage };
  }

  // Security headers (including comprehensive Content Security Policy)
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; " +
      "script-src 'self' 'unsafe-inline' 'unsafe-eval'; " +
      "style-src 'self' 'unsafe-inline' https:; " +
      "img-src 'self' data: blob: https://images.unsplash.com https://*.unsplash.com https:; " +
      "connect-src 'self' ws: wss: http: https: https://api.unsplash.com https://*.unsplash.com http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*; " +
      "media-src 'self' blob: mediastream: data:; " +
      "font-src 'self' data: https:; " +
      "frame-src 'self' lancam-control: lancam: https://github.com https://*.githubusercontent.com; " +
      "worker-src 'self' blob:;"
    );
    next();
  });

  config.visitorLog = new VisitorLog();
  app.use((req, res, next) => {
    if (req.method === 'GET') {
      config.visitorLog.record(req.ip, req.headers['user-agent'], req.path);
    }
    next();
  });

  // Socket.IO browser client. Not under /socket.io/ because engine.io intercepts every request on that prefix.
  const socketClientScript = loadSocketClientScript();
  if (!socketClientScript) {
    logger.error('Socket.IO browser client script is unavailable; sender and viewer pages cannot connect. Run "npm run build:assets".');
  }
  app.get(SocketClientPath, (req, res) => {
    if (!socketClientScript) {
      res.status(500).send('Socket.IO client script unavailable');
      return;
    }
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.send(socketClientScript);
  });

  // Health check endpoint
  app.get('/health', (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.status(200).json({
      status: 'ok',
      instanceId,
      version: getAppVersion(),
      timestamp: new Date().toISOString(),
      uptime: Math.floor(process.uptime())
    });
  });

  // Safe client configuration endpoint (never returns ACCESS_PIN or secrets)
  app.get('/api/config', (req, res) => {
    res.status(200).json({
      iceServers: config.iceServers,
      version: getAppVersion()
    });
  });

  // Application version endpoint
  app.get('/api/version', (req, res) => {
    res.status(200).json({
      version: getAppVersion()
    });
  });

  function proxyToLocalHelper(method, helperPath, payloadObj, res, timeoutMs = 2000) {
    // A hosted/remote server has no helper on its own loopback; the browser reaches the user's helper directly.
    if (config.hosted || config.enableControlBridge === false) {
      res.status(503).json({ status: 'unavailable', running: false, reason: 'No helper runs on the server machine. The browser connects to the helper on its own PC.' });
      return;
    }
    const port = resolveHelperPort(config.controlHelperPort || 8765);
    const bodyStr = payloadObj ? JSON.stringify(payloadObj) : '';
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: helperPath,
      method,
      timeout: timeoutMs,
      headers: bodyStr
        ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bodyStr) }
        : {}
    }, (upstreamRes) => {
      let data = '';
      upstreamRes.on('data', (chunk) => { data += chunk; });
      upstreamRes.on('end', () => {
        res.status(upstreamRes.statusCode || 200);
        res.setHeader('Content-Type', 'application/json');
        res.send(data || '{}');
      });
    });
    req.on('timeout', () => {
      req.destroy();
      if (!res.headersSent) {
        res.status(504).json({ status: 'error', error: 'Native helper timeout' });
      }
    });
    req.on('error', () => {
      if (!res.headersSent) {
        res.status(503).json({ status: 'unavailable', running: false });
      }
    });
    if (bodyStr) {
      req.write(bodyStr);
    }
    req.end();
  }

  function requireHelperPin(req, res) {
    if (!config.accessPin) return true;
    const pin = req.headers['x-access-pin'] || req.query.pin;
    const refusal = getPinRefusal(req, res, pin, 'Unauthorized: invalid access PIN');
    if (refusal) {
      res.status(refusal.status).json({ success: false, error: refusal.message });
      return false;
    }
    return true;
  }

  // Dynamic native helper port discovery
  app.get('/api/helper-info', (req, res) => {
    res.status(200).json({ port: resolveHelperPort(config.controlHelperPort || 8765) });
  });

  // Same-origin proxy for native helper (avoids Chromium Private Network Access / loopback CORS blocks on HTTPS/zrok)
  app.get('/api/helper/health', (req, res) => {
    proxyToLocalHelper('GET', '/health', null, res);
  });

  const helperJsonParser = express.json({ limit: '64kb' });

  app.post('/api/helper/input', helperJsonParser, (req, res) => {
    if (!requireHelperPin(req, res)) return;
    // The emergency stop belongs to the person at the PC, and the access PIN does not prove that: every viewer has it.
    // The whole body is searched because the helper reads flat JSON and would also find a nested "type".
    if (/"(reset_)?emergency_stop"/.test(JSON.stringify(req.body || {}))) {
      res.status(403).json({ status: 'error', error: 'emergency_stop_is_local_only' });
      return;
    }
    proxyToLocalHelper('POST', '/input', req.body || {}, res);
  });

  function buildLocalScreenPayload(rawBody) {
    const payload = { ...(rawBody || {}) };
    const scheme = config.useHttps ? 'https' : 'http';
    const port = config.port || 7777;
    payload.serverUrl = `${scheme}://127.0.0.1:${port}`;
    if (!Array.isArray(payload.iceUrls) || payload.iceUrls.length === 0) {
      const urls = [];
      for (const entry of (config.iceServers || [])) {
        if (!entry || !entry.urls) continue;
        const list = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
        for (const u of list) {
          if (typeof u !== 'string') continue;
          if ((u.startsWith('turn:') || u.startsWith('turns:')) && entry.username && entry.credential) {
            const idx = u.indexOf(':') + 1;
            urls.push(`${u.slice(0, idx)}${encodeURIComponent(entry.username)}:${encodeURIComponent(entry.credential)}@${u.slice(idx)}`);
          } else {
            urls.push(u);
          }
        }
      }
      if (urls.length > 0) {
        payload.iceUrls = urls;
      }
    }
    return payload;
  }

  app.post('/api/helper/screen/start', helperJsonParser, (req, res) => {
    if (!requireHelperPin(req, res)) return;
    proxyToLocalHelper('POST', '/screen/start', buildLocalScreenPayload(req.body), res);
  });

  app.post('/api/helper/screen/prepare', helperJsonParser, (req, res) => {
    if (!requireHelperPin(req, res)) return;
    proxyToLocalHelper('POST', '/screen/prepare', buildLocalScreenPayload(req.body), res);
  });

  app.post('/api/helper/screen/stop', helperJsonParser, (req, res) => {
    if (!requireHelperPin(req, res)) return;
    proxyToLocalHelper('POST', '/screen/stop', req.body || {}, res);
  });

  app.post('/api/helper/rdp/disconnect-to-console', helperJsonParser, (req, res) => {
    if (!requireHelperPin(req, res)) return;
    // The helper waits for LanCamRemoteService (SYSTEM) to run tscon and reports the real result, up to ~10s.
    proxyToLocalHelper('POST', '/rdp/disconnect-to-console', req.body || {}, res, 15000);
  });

  // Scheme and port of this server, used by clients to build a "localhost" viewer link.
  // Deliberately excludes LAN IP addresses: this route is reachable through the public tunnel.
  app.get('/api/network-info', (req, res) => {
    res.status(200).json({
      protocol: config.useHttps ? 'https' : 'http',
      port: config.port,
      hosted: Boolean(config.hosted),
      controlBridge: Boolean(config.enableControlBridge) && !config.hosted,
      instanceId
    });
  });

  // Reachable LAN IPv4 addresses and pairing URL for mobile devices on the same Wi-Fi
  app.get('/api/lan-info', (req, res) => {
    const interfaces = os.networkInterfaces();
    const lanIps = [];
    const privateRegex = /^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/;

    for (const ifaceName of Object.keys(interfaces)) {
      const list = interfaces[ifaceName];
      if (!Array.isArray(list)) {
        continue;
      }
      for (const entry of list) {
        if (entry.family === 'IPv4' && !entry.internal && privateRegex.test(entry.address)) {
          lanIps.push(entry.address);
        }
      }
    }

    // A hosted server's private addresses (cloud VCN) are not reachable from any user's Wi-Fi: advertise none.
    if (config.hosted) {
      lanIps.length = 0;
    }
    const protocol = config.useHttps ? 'https' : 'http';
    const primaryLanIp = lanIps.length > 0 ? lanIps[0] : null;
    const lanUrl = primaryLanIp ? `${protocol}://${primaryLanIp}:${config.port}` : null;

    res.status(200).json({
      protocol,
      port: config.port,
      lanIps,
      primaryLanIp,
      lanUrl
    });
  });

  // Zero-conf / LAN auto-discovery endpoint
  app.get('/api/discover', (req, res) => {
    res.status(200).json({
      service: 'lan-camera-streaming',
      hostname: config.hosted ? '' : os.hostname(),
      port: config.port,
      protocol: config.useHttps ? 'https' : 'http',
      version: getAppVersion()
    });
  });

  const mdnsBeacon = new MdnsBeacon(config.port, logger);
  if (config.enableMdns) {
    mdnsBeacon.start();
  }

  // QR Code generation endpoint
  app.get('/api/qr', async (req, res) => {
    try {
      const text = req.query.text;
      if (!text || typeof text !== 'string') {
        res.status(400).send('Missing "text" query parameter');
        return;
      }
      const dataUrl = await QRCode.toDataURL(text, {
        margin: 1,
        width: 250,
        color: { dark: '#000000', light: '#ffffff' }
      });
      res.status(200).json({ dataUrl });
    } catch (err) {
      res.status(500).json({ error: 'Failed to generate QR code' });
    }
  });

  // MJPEG Video stream endpoint for Python / OpenCV / inference
  // Usage in Python: cap = cv2.VideoCapture("http://<host>:3000/stream/<roomId>?pin=123456")
  app.get('/stream/:roomId', (req, res) => {
    const { roomId } = req.params;
    const refusal = getPinRefusal(req, res, req.query.pin, 'Unauthorized: Invalid or missing access PIN (?pin=...)');
    if (refusal) {
      logger.warn(`Unauthorized MJPEG stream request for room "${roomId}"`);
      res.status(refusal.status).send(refusal.message);
      return;
    }

    if (!config.mjpegStreamer) {
      res.status(503).send('Streamer service unavailable');
      return;
    }

    logger.info(`New MJPEG subscriber connected for room "${roomId}" (remote IP: ${req.ip})`);
    config.mjpegStreamer.addSubscriber(roomId, res);
  });

  // Local WebRTC Virtual Camera Frame Bridge
  const activeVcamBridges = new Map(); // roomId -> timestamp
  const latestVcamFrameTimes = new Map(); // roomId -> capture time of the newest frame, sent by the page
  config.hasLocalVcamBridge = function(roomId) {
    const lastSeen = activeVcamBridges.get(roomId);
    return Boolean(lastSeen && (Date.now() - lastSeen < 3000));
  };

  const vcamShmBridge = new VcamShmBridge(7779, '127.0.0.1', logger);
  if (config.enableVcamShmBridge) {
    vcamShmBridge.start();
  }
  config.vcamShmBridge = vcamShmBridge;

  const rtspServer = new RtspServer(config.rtspPort || 8554, config.rtspHost || '0.0.0.0', logger, config.accessPin, null, accessPinGuard);
  if (config.enableRtsp) {
    rtspServer.start().catch((err) => {
      logger.warn(`Failed to start RTSP server: ${err.message}`);
    });
  }
  config.rtspServer = rtspServer;

  httpServer.on('close', () => {
    try {
      mdnsBeacon?.close();
    } catch {}
    try {
      vcamShmBridge?.close();
    } catch {}
    try {
      rtspServer?.close();
    } catch {}
  });

  let lastBridgeSpawnAttempt = 0;
  function ensureVcamBridgeDaemon() {
    if (process.platform !== 'win32') return;
    const now = Date.now();
    if (now - lastBridgeSpawnAttempt < 10000) return;
    lastBridgeSpawnAttempt = now;

    const candidates = [
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'LanCamera', 'lancam-setup.exe'),
      path.resolve(__dirname, '../../vcam/build/lancam-setup.exe')
    ];
    for (const exePath of candidates) {
      if (fs.existsSync(exePath)) {
        try {
          const child = spawn(exePath, ['--bridge'], {
            detached: true,
            stdio: 'ignore',
            windowsHide: true
          });
          child.unref();
        } catch {}
        break;
      }
    }
  }

  app.options('/api/vcam/bridge-frame', (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Access-Pin');
    res.setHeader('Access-Control-Max-Age', '600'); // otherwise the browser asks again every few seconds, between frames
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.status(204).end();
  });

  // Runs before the body is read, so a refused client cannot make the server buffer up to 16 MB per request.
  function requireBridgePin(req, res, next) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.setHeader('Access-Control-Expose-Headers', 'Retry-After');
    const pin = req.query.pin || req.headers['x-access-pin'];
    const refusal = config.accessPin ? getPinRefusal(req, res, pin, 'Unauthorized: Invalid PIN') : null;
    if (refusal) {
      res.status(refusal.status).send(refusal.message);
      return;
    }
    next();
  }

  app.post('/api/vcam/bridge-frame', requireBridgePin, express.raw({ type: ['image/jpeg', 'application/octet-stream'], limit: '16mb' }), (req, res) => {
    const roomId = req.query.room;
    const body = req.body;
    const format = req.query.format;
    const width = parseInt(req.query.w, 10) || 1280;
    const height = parseInt(req.query.h, 10) || 720;

    if (!body || !body.length) {
      res.status(400).send('Empty frame');
      return;
    }

    // Frames are JPEG (or raw RGBA of exactly w*h*4 bytes); anything else would only pollute the MJPEG/RTSP streams.
    const looksLikeJpeg = body.length >= 4 && body[0] === 0xFF && body[1] === 0xD8;
    const isRaw = format === 'raw';
    if ((isRaw && body.length !== width * height * 4) || (!isRaw && !looksLikeJpeg)) {
      res.status(400).send('Invalid frame');
      return;
    }

    if (typeof roomId === 'string' && roomId.length > 0 && roomId.length <= 64) {
      // Forget rooms that stopped posting, and cap the map: its keys come from the client.
      const nowMs = Date.now();
      if (activeVcamBridges.size > 256) {
        for (const [key, seenAt] of activeVcamBridges) {
          if (nowMs - seenAt > 60000) {
            activeVcamBridges.delete(key);
            latestVcamFrameTimes.delete(key);
          }
        }
      }
      const wasBridged = config.hasLocalVcamBridge(roomId);
      if (activeVcamBridges.size < 1024 || activeVcamBridges.has(roomId)) {
        activeVcamBridges.set(roomId, nowMs);
        if (!wasBridged && typeof config.onVcamBridgeStarted === 'function') {
          config.onVcamBridgeStarted(roomId);
        }

        // The page uploads several frames in parallel, so one can overtake another; showing it would jump back in time.
        const capturedAt = Number(req.query.t);
        if (Number.isFinite(capturedAt) && capturedAt > 0) {
          if (wasBridged && capturedAt < (latestVcamFrameTimes.get(roomId) || 0)) {
            res.status(200).send('Late frame skipped');
            return;
          }
          latestVcamFrameTimes.set(roomId, capturedAt);
        }
      }
      if (format === 'raw') {
        if (!vcamShmBridge.isConnected()) {
          ensureVcamBridgeDaemon();
          vcamShmBridge.connect();
        } else {
          vcamShmBridge.sendFrame(width, height, body);
        }
      } else {
        if (config.mjpegStreamer) {
          config.mjpegStreamer.broadcastFrame(roomId, body);
        }
        if (config.rtspServer) {
          config.rtspServer.broadcastFrame(roomId, body);
        }
      }
    }

    res.status(200).send('OK');
  });

  // Single JPEG frame snapshot endpoint
  app.get('/snapshot/:roomId', async (req, res) => {
    const { roomId } = req.params;
    const refusal = getPinRefusal(req, res, req.query.pin, 'Unauthorized: Invalid or missing access PIN (?pin=...)');
    if (refusal) {
      res.status(refusal.status).send(refusal.message);
      return;
    }

    if (!config.mjpegStreamer) {
      res.status(503).send('Streamer service unavailable');
      return;
    }

    try {
      const frame = await config.mjpegStreamer.getFreshFrame(roomId);
      if (!frame) {
        res.status(404).send('No frame available for this room (is the sender streaming?)');
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': frame.length,
        'Cache-Control': 'no-cache'
      });
      res.end(frame);
    } catch (err) {
      logger.error(`Snapshot request failed for room "${roomId}": ${err.message}`);
      res.status(500).send('Snapshot failed');
    }
  });

  // Download the virtual camera driver installer (lan-camera-setupv<version>.exe, built by vcam/build.bat)
  const driverInstallerRoutes = [
    '/download/lan-camera-setup',
    '/download/lan-camera-setup.exe',
    '/download/lancam-vcam',
    '/download/lancam-vcam.zip'
  ];
  // Preferred source: the newest GitHub release. The handlers below (dist/ or embedded copy) only answer when GitHub is
  // disabled, unreachable or the release has no matching asset.
  const releaseResolver = config.releaseResolver || new LatestReleaseResolver({ logger });
  if (config.downloadsFromGithub !== false) {
    app.get(driverInstallerRoutes, createLatestReleaseRedirect(
      releaseResolver,
      config.driverReleaseRepo || 'WRDeadman10/DirectShow',
      DriverInstallerPattern
    ));
  }
  app.get(driverInstallerRoutes, (req, res) => {
    const exeDir = path.dirname(process.execPath);
    const searchDirs = [
      exeDir,
      path.join(exeDir, 'dist'),
      process.cwd(),
      path.join(process.cwd(), 'dist'),
      path.resolve(__dirname, '../../dist')
    ];

    // Newest lan-camera-setupv*.exe wins when several versions are lying around
    let newest = null;
    for (const dir of searchDirs) {
      let names = [];
      try {
        names = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!DriverInstallerPattern.test(name)) {
          continue;
        }
        const fullPath = path.join(dir, name);
        const modified = fs.statSync(fullPath).mtimeMs;
        if (!newest || modified > newest.modified) {
          newest = { fullPath, name, modified };
        }
      }
    }

    if (newest) {
      res.download(newest.fullPath, newest.name);
      return;
    }

    // The standalone exe carries a copy embedded at build time, so it works from any folder.
    const embeddedInstaller = embeddedAssets ? embeddedAssets['/download/lan-camera-setup.exe'] : null;
    if (embeddedInstaller) {
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${embeddedInstaller.fileName || 'lan-camera-setup.exe'}"`);
      res.send(Buffer.from(embeddedInstaller.content, 'base64'));
      return;
    }

    logger.warn('Driver installer requested but no lan-camera-setupv*.exe was found next to the exe, in dist/, or embedded.');
    res.status(404).send('Driver installer not found. Run build.bat to build it.');
  });

  // Versions of the installers behind the download buttons, so a page can tell that an installed one is outdated. The
  // version of a copy in dist/ is not known, so without GitHub nothing is reported.
  app.get('/api/component-releases', async (req, res) => {
    const readVersion = async (repo, assetPattern) => {
      const asset = config.downloadsFromGithub === false ? null : await releaseResolver.resolve(repo, assetPattern);
      return asset ? asset.tag.replace(/^v/i, '') : null;
    };
    const [helper, driver] = await Promise.all([
      readVersion(config.helperReleaseRepo || 'WRDeadman10/remote-control-helper', HelperInstallerPattern),
      readVersion(config.driverReleaseRepo || 'WRDeadman10/DirectShow', DriverInstallerPattern)
    ]);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ helper, driver });
  });

  // Download the remote desktop control helper installer or portable executable
  const controlHelperRoutes = [
    '/download/control-helper-setup',
    '/download/control-helper-setup.exe',
    '/download/remote-control-helper',
    '/download/remote-control-helper.exe'
  ];
  if (config.downloadsFromGithub !== false) {
    app.get(controlHelperRoutes, createLatestReleaseRedirect(
      releaseResolver,
      config.helperReleaseRepo || 'WRDeadman10/remote-control-helper',
      HelperInstallerPattern
    ));
  }
  app.get(controlHelperRoutes, (req, res) => {
    const exeDir = path.dirname(process.execPath);
    const searchDirs = [
      path.resolve(__dirname, '../../remote-control-helper/build/installer'),
      path.resolve(__dirname, '../../remote-control-helper/build/Release'),
      path.resolve(__dirname, '../../remote-control-helper'),
      exeDir,
      path.join(exeDir, 'dist'),
      process.cwd(),
      path.join(process.cwd(), 'dist'),
      path.resolve(__dirname, '../../dist')
    ];

    let foundFile = null;
    // Priority 1: Inno setup installer
    for (const dir of searchDirs) {
      const installerPath = path.join(dir, 'control-helper-setup.exe');
      if (fs.existsSync(installerPath)) {
        foundFile = { fullPath: installerPath, name: 'control-helper-setup.exe' };
        break;
      }
    }
    // Priority 2: Standalone helper executable
    if (!foundFile) {
      for (const dir of searchDirs) {
        const helperPath = path.join(dir, 'remote-control-helper.exe');
        if (fs.existsSync(helperPath)) {
          foundFile = { fullPath: helperPath, name: 'remote-control-helper.exe' };
          break;
        }
      }
    }

    if (foundFile) {
      res.download(foundFile.fullPath, foundFile.name);
      return;
    }

    // Embedded fallback if available
    const embeddedHelper = embeddedAssets ? (embeddedAssets['/download/control-helper-setup.exe'] || embeddedAssets['/download/remote-control-helper.exe']) : null;
    if (embeddedHelper) {
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${embeddedHelper.fileName || 'control-helper-setup.exe'}"`);
      res.send(Buffer.from(embeddedHelper.content, 'base64'));
      return;
    }

    logger.warn('Remote control helper installer requested but neither control-helper-setup.exe nor remote-control-helper.exe was found.');
    res.status(404).send('Remote control helper not found. Build it in remote-control-helper/ first.');
  });

  // Static files directory: check filesystem locations, fallback to embedded assets
  const candidateDirs = [
    path.resolve(__dirname, '../public'),
    path.resolve(path.dirname(process.execPath), 'src/public'),
    path.resolve(path.dirname(process.execPath), 'public'),
    path.resolve(process.cwd(), 'src/public'),
    path.resolve(process.cwd(), 'public')
  ];

  const publicDir = candidateDirs.find((dir) => {
    try {
      return fs.existsSync(dir) && fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  });

  if (publicDir) {
    app.use(express.static(publicDir));
  }

  // Route handler for pages and fallback for embedded static assets
  app.get(['/', '/sender', '/viewer', '/admin', '/call', '*'], (req, res, next) => {
    let reqPath = req.path;
    if (reqPath === '/') {
      reqPath = '/index.html';
    } else if (reqPath === '/sender') {
      reqPath = '/sender.html';
    } else if (reqPath === '/viewer') {
      reqPath = '/viewer.html';
    } else if (reqPath === '/admin') {
      reqPath = '/admin.html';
    } else if (reqPath === '/call') {
      reqPath = '/call.html';
    }

    if (publicDir && !reqPath.includes('\0')) {
      // path.join/resolve collapse ".." AFTER express.static declined the request, so "/../../package.json" would
      // otherwise escape public/. Serve only files that really live inside it.
      const diskFile = path.resolve(publicDir, `.${reqPath}`);
      const insidePublicDir = diskFile === publicDir || diskFile.startsWith(publicDir + path.sep);
      if (insidePublicDir && fs.existsSync(diskFile) && fs.statSync(diskFile).isFile()) {
        res.sendFile(diskFile);
        return;
      }
    }

    if (embeddedAssets && embeddedAssets[reqPath]) {
      const asset = embeddedAssets[reqPath];
      res.setHeader('Content-Type', asset.mimeType);
      res.setHeader('Cache-Control', 'no-cache');
      if (asset.isBinary) {
        res.send(Buffer.from(asset.content, 'base64'));
      } else {
        res.send(asset.content);
      }
      return;
    }

    next();
  });

  // 404 handler
  app.use((req, res) => {
    res.status(404).send('Not Found');
  });

  return { app, httpServer, mdnsBeacon };
}
