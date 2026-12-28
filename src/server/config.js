import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_ENV_TEMPLATE = `# LAN Camera Streaming Configuration
# Server network configuration
PORT=3000
HOST=0.0.0.0

# Security & Access Control (PIN required to stream and view)
ACCESS_PIN=123456

# Password of the super admin page (/admin, role "Lord Voldemort"). Leave empty to switch the role off.
# Whoever knows it can enter and close every room, so use HTTPS and a hard-to-guess password on a public server.
SUPER_ADMIN_PASSWORD=

# CORS & Trust Proxy settings
CORS_ORIGIN=*
TRUST_PROXY=false

# Set HOSTED=true when this server runs on another machine than its users (cloud VM behind a domain).
# It turns on TRUST_PROXY and turns off mDNS and RTSP unless you set them explicitly.
HOSTED=false

# Installer downloads (/download/lan-camera-setup, /download/control-helper-setup) redirect to the latest GitHub release.
# This is the default, the three lines below are only needed to change it.
# Set DOWNLOADS_FROM_GITHUB=false to serve only the copy in dist/ or embedded in the exe.
# DOWNLOADS_FROM_GITHUB=true
# DRIVER_RELEASE_REPO=WRDeadman10/DirectShow
# HELPER_RELEASE_REPO=WRDeadman10/remote-control-helper

# STUN / TURN Configuration
STUN_SERVERS=stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302
TURN_SERVERS=
TURN_USERNAME=
TURN_CREDENTIAL=

# zrok public tunnel configuration (leave blank for local mode)
ZROK_TOKEN=

# Optional: TLS certificate and key for HTTPS mode
HTTPS_CERT_PATH=
HTTPS_KEY_PATH=

# Logging level: info, debug, warn, error
LOG_LEVEL=info
`;

export function parseEnvContent(content) {
  const parsed = {};
  const lines = content.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith('#') && trimmed.includes('=')) {
      const idx = trimmed.indexOf('=');
      const key = trimmed.slice(0, idx).trim();
      let val = trimmed.slice(idx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key) {
        parsed[key] = val;
      }
    }
  }
  return parsed;
}

/**
 * Copy parsed .env values into the target environment. Real environment variables (systemd Environment=, docker -e,
 * a shell export) win over a discovered .env file, as with every dotenv implementation; otherwise a deployment could
 * never change ACCESS_PIN or TRUST_PROXY without editing the file. An explicitly named env file (--env) does override.
 */
function applyEnv(targetEnv, parsed, override) {
  for (const [key, val] of Object.entries(parsed)) {
    if (override || targetEnv[key] === undefined) {
      targetEnv[key] = val;
    }
  }
}

export function loadEnvFile(customEnvPath = null, options = {}) {
  const targetEnv = options.targetEnv || process.env;
  const createIfMissing = options.createIfMissing ?? true;
  const override = Boolean(customEnvPath) || options.override === true;

  if (customEnvPath) {
    const resolvedPath = path.resolve(customEnvPath);
    if (!fs.existsSync(resolvedPath)) {
      throw new Error(`Specified environment file does not exist: ${resolvedPath}`);
    }
    const content = fs.readFileSync(resolvedPath, 'utf8');
    const parsed = parseEnvContent(content);
    applyEnv(targetEnv, parsed, override);
    return { loaded: true, path: resolvedPath, created: false, parsed };
  }

  const searchDirs = [
    path.dirname(process.execPath),
    process.cwd()
  ];

  for (const dir of searchDirs) {
    const candidate = path.join(dir, '.env');
    if (fs.existsSync(candidate)) {
      try {
        const content = fs.readFileSync(candidate, 'utf8');
        const parsed = parseEnvContent(content);
        applyEnv(targetEnv, parsed, override);
        return { loaded: true, path: candidate, created: false, parsed };
      } catch {
        // Continue searching
      }
    }
  }

  if (createIfMissing) {
    const isNodeBinary = process.execPath.toLowerCase().endsWith('node.exe') || process.execPath.toLowerCase().endsWith('node');
    const targetDir = isNodeBinary ? process.cwd() : path.dirname(process.execPath);
    const targetFile = path.join(targetDir, '.env');
    try {
      fs.writeFileSync(targetFile, DEFAULT_ENV_TEMPLATE, 'utf8');
      const parsed = parseEnvContent(DEFAULT_ENV_TEMPLATE);
      applyEnv(targetEnv, parsed, override);
      return { loaded: true, path: targetFile, created: true, parsed };
    } catch {
      // Ignore write errors (e.g. read-only filesystem)
    }
  }

  return { loaded: false, path: null, created: false, parsed: {} };
}


function parseInteger(val, defaultVal, min = 1, max = 65535) {
  if (val === undefined || val === null || val === '') {
    return defaultVal;
  }
  const parsed = parseInt(val, 10);
  if (isNaN(parsed) || parsed < min || parsed > max) {
    throw new Error(`Invalid configuration: expected integer between ${min} and ${max}, got "${val}"`);
  }
  return parsed;
}

function parseBool(val, defaultVal = false) {
  if (val === undefined || val === null || val === '') {
    return defaultVal;
  }
  const str = String(val).trim().toLowerCase();
  return str === 'true' || str === '1' || str === 'yes';
}

function parseString(val, defaultVal) {
  if (val === undefined || val === null || val === '') {
    return defaultVal;
  }
  return String(val).trim();
}

function parseIceServers(env = process.env) {
  const iceServers = [];

  const rawStun = env.STUN_SERVERS;
  if (rawStun && rawStun.trim().length > 0) {
    const stunUrls = rawStun.split(',').map((u) => u.trim()).filter(Boolean);
    if (stunUrls.length > 0) {
      iceServers.push({ urls: stunUrls });
    }
  } else {
    // Standard STUN default for NAT resolution
    iceServers.push({
      urls: [
        'stun:stun.l.google.com:19302',
        'stun:stun1.l.google.com:19302',
        'stun:stun2.l.google.com:19302'
      ]
    });
  }

  const rawTurn = env.TURN_SERVERS;
  if (rawTurn && rawTurn.trim().length > 0) {
    if (rawTurn.includes('openrelay.metered.ca')) {
      console.warn('[WARN] Notice: openrelay.metered.ca is deprecated by Metered and resolves to non-routable IP 192.0.2.1. WebRTC cannot gather relay candidates from it. Please use active credentials from metered.ca (e.g. global.relay.metered.ca) or use Mode B (tunnel-relay).');
    }
    const turnUrls = rawTurn.split(',').map((u) => u.trim()).filter(Boolean);
    const turnConfig = {
      urls: turnUrls
    };
    if (env.TURN_USERNAME) {
      turnConfig.username = env.TURN_USERNAME;
    }
    if (env.TURN_CREDENTIAL) {
      turnConfig.credential = env.TURN_CREDENTIAL;
    }
    iceServers.push(turnConfig);
  }

  return iceServers;
}

export function loadConfig(env = process.env) {
  const port = parseInteger(env.PORT, 3000, 1, 65535);
  const host = parseString(env.HOST, '0.0.0.0');
  const accessPin = parseString(env.ACCESS_PIN, '123456');
  const superAdminPassword = parseString(env.SUPER_ADMIN_PASSWORD, '');
  const corsOrigin = parseString(env.CORS_ORIGIN, '*');
  // HOSTED=true on a server that runs on another machine than its users (e.g. a cloud VM behind a domain). Pages then
  // never offer "localhost" viewer links or a local virtual-camera fast path that would point at the wrong machine, and
  // the server assumes a reverse proxy in front of it and no LAN to advertise on.
  const hosted = parseBool(env.HOSTED, false);
  const trustProxy = parseBool(env.TRUST_PROXY, hosted);
  const logLevel = parseString(env.LOG_LEVEL, 'info').toLowerCase();
  const zrokToken = parseString(env.ZROK_TOKEN, '');
  const httpsCertPath = parseString(env.HTTPS_CERT_PATH, '');
  const httpsKeyPath = parseString(env.HTTPS_KEY_PATH, '');

  if (accessPin.length < 4) {
    throw new Error('Invalid configuration: ACCESS_PIN must be at least 4 characters long.');
  }

  if (superAdminPassword !== '' && (superAdminPassword.length < 8 || superAdminPassword === accessPin)) {
    throw new Error('Invalid configuration: SUPER_ADMIN_PASSWORD must be at least 8 characters long and differ from ACCESS_PIN.');
  }

  if ((httpsCertPath === '') !== (httpsKeyPath === '')) {
    throw new Error('Invalid configuration: HTTPS_CERT_PATH and HTTPS_KEY_PATH must be set together.');
  }

  const iceServers = parseIceServers(env);
  const enableMdns = parseBool(env.ENABLE_MDNS, !hosted);
  const enableRtsp = parseBool(env.ENABLE_RTSP, !hosted);
  const rtspPort = parseInteger(env.RTSP_PORT, 8554, 1, 65535);
  const rtspHost = parseString(env.RTSP_HOST, '0.0.0.0');
  const enableVcamShmBridge = parseBool(env.ENABLE_VCAM_SHM_BRIDGE, process.platform === 'win32');
  const vcamShmPort = parseInteger(env.VCAM_SHM_PORT, 7779, 1, 65535);
  const vcamShmHost = parseString(env.VCAM_SHM_HOST, '127.0.0.1');
  const controlHelperHost = parseString(env.CONTROL_HELPER_HOST, '127.0.0.1');
  const controlHelperPort = parseInteger(env.CONTROL_HELPER_PORT, 8765, 1, 65535);
  const controlHelperToken = parseString(env.CONTROL_HELPER_TOKEN, '');
  // Optional: let THIS server drive a helper on its own loopback (only meaningful when server and helper share a PC, and
  // it lets anyone holding the access PIN reach that helper, so it is off by default). The browser normally talks to the
  // helper on its own PC directly, which works for local and hosted servers alike.
  const enableControlBridge = parseBool(env.ENABLE_CONTROL_BRIDGE, false);
  // The installer download links redirect to the latest GitHub release of these repos; when GitHub cannot be reached (or
  // DOWNLOADS_FROM_GITHUB=false) the server falls back to the copy in dist/ or embedded in the exe.
  const downloadsFromGithub = parseBool(env.DOWNLOADS_FROM_GITHUB, true);
  const driverReleaseRepo = parseString(env.DRIVER_RELEASE_REPO, 'WRDeadman10/DirectShow');
  const helperReleaseRepo = parseString(env.HELPER_RELEASE_REPO, 'WRDeadman10/remote-control-helper');

  return {
    port,
    host,
    accessPin,
    superAdminPassword,
    corsOrigin,
    trustProxy,
    logLevel,
    iceServers,
    zrokToken,
    httpsCertPath,
    httpsKeyPath,
    useHttps: httpsCertPath !== '',
    enableMdns,
    enableRtsp,
    rtspPort,
    rtspHost,
    enableVcamShmBridge,
    vcamShmPort,
    vcamShmHost,
    controlHelperHost,
    controlHelperPort,
    controlHelperToken,
    enableControlBridge,
    downloadsFromGithub,
    driverReleaseRepo,
    helperReleaseRepo,
    hosted
  };
}
