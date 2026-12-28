/**
 * @file sender.js
 * Sender client controller: handles camera capture, Socket.IO signaling,
 * and WebRTC peer connection to viewer.
 */

import { showError, clearError, showInfo, clearInfo, showToast, updateStatus, logDiagnostic, parseCandidateSummary, setupDiagnosticsControls, setPathIndicator, describePath, isLocalHostname, fetchLocalServerOrigin, updateVitals, captureFrameSnapshot, copyTextToClipboard, setupCollapsibleDrawer, setupPasswordToggle, StreamRecorder, WakeLockController, StreamTransformController, parseUrlStreamParams, buildShareUrl, closeSocketOnPageLeave, openModal, closeModal } from './ui-utils.js';
import { CameraManager } from './camera-manager.js';
import { WebRtcPeer } from './webrtc-peer.js';
import { BatteryMonitor } from './battery-monitor.js';
import { AbrLevel, createAbrState, getAbrLimits, stepAbr } from './abr-policy.js';
import { getRecommendedBitrateHints, isQualityMode, readVideoBitrateParams } from './sdp-bitrate.js';
import { classifyEncoder } from './encoder-info.js';
import { formatSenderStats } from './sender-stats.js';
import { getChatManager } from './chat.js';
import { themeText } from './theme.js';
import { fetchLatestVersions, isUpdateAvailable } from './component-versions.js';
import { renderRoster } from './participants-roster.js';
import { setupMdnsWarningAndGuidance } from './mdns-detector.js';
import { HelperStoredPortKey, HelperTransport } from './helper-transport.js';
import { startBackgroundInterval } from './background-timer.js';
import { ClipboardMessageType, ClipboardRelay, ClipboardSubscribeType, createClipboardTransport, createSubscribeMessage, sanitizeClipboardMessage } from './clipboard-sync.js';

let mdnsController = null;

const cameraManager = new CameraManager();
let socket = null;
let currentRoomId = null;
let currentMediaMode = 'webrtc';
let statsInterval = null;
let mjpegInterval = null;
let tunnelInterval = null;
let tunnelIsEncoding = false;
let tunnelStartTime = 0;
let tunnelFramesSent = 0;
let tunnelBytesSent = 0;
let tunnelEncodeTimes = [];
let cachedIceServers = null;
let mjpegIsEncoding = false;
let lastLoggedPathKind = null;
let torchActive = false;

// Auto-reconnect state management (distinguish human stop vs network/device drop)
let isStreamingRequested = false;
let hasJoinedRoom = false;
let isRejoining = false;
// Number of the current start/stop cycle. Opening a camera, the screen picker and joining a room all take time; every such
// step remembers the number and gives up when the user has stopped, left the page or started again meanwhile. Without it a
// start that was cancelled half-way still joined the room: the page said "stopped" while viewers saw a sender.
let sessionGeneration = 0;
// Viewers in the room according to the last roster; null until the first roster arrives (treated as "someone may watch").
let roomViewerCount = null;
let autoRejoinTimer = null;
let watchdogInterval = null;
let activeRoomId = null;
let activePin = null;
let isStudioSender = false;
let activeSenderToken = null;
let activeControllerId = null;

// Per-viewer choice of what stays constant: 'fps' (default), 'resolution' or 'both'. Bitrate ceilings live in sdp-bitrate.js.
const DefaultQualityMode = 'fps';
const viewerQualityPriority = new Map();
const viewerAbrState = new Map();

// Declared here (not with the other DOM lookups) because the encoder logic below runs at module load.
const encoderPreferenceSelect = document.getElementById('encoderPreference');
const screenContentHintSelect = document.getElementById('screenContentHint');

// Hardware H.264: offered first only when Chrome reports a GPU encoder (MediaCapabilities powerEfficient). If a software H.264
// encoder is detected later we fall back to VP8 and remember it. Viewers that cannot decode H.264 still get VP8 in the same offer.
const HardwareH264StorageKey = 'lancam_hw_h264_unsupported';
const HardwareH264LatchTtlMs = 24 * 60 * 60 * 1000;
const encoderEvaluatedViewers = new Set();
let hardwareH264Unsupported = false;
let hardwareH264Available = false;
try {
  // The flag stores the time it was set and expires, so a driver update or a misjudgement cannot disable the GPU path forever.
  const latchedAt = Number(localStorage.getItem(HardwareH264StorageKey));
  hardwareH264Unsupported = Number.isFinite(latchedAt) && latchedAt > 1 && (Date.now() - latchedAt) < HardwareH264LatchTtlMs;
  if (!hardwareH264Unsupported) {
    localStorage.removeItem(HardwareH264StorageKey);
  }
} catch (err) {
  console.warn('Hardware encoder flag storage is unavailable; the check repeats each session:', err);
}

function setHardwareH264Unsupported(value) {
  hardwareH264Unsupported = value;
  try {
    if (value) {
      localStorage.setItem(HardwareH264StorageKey, String(Date.now()));
    } else {
      localStorage.removeItem(HardwareH264StorageKey);
    }
  } catch (err) {
    console.warn('Could not store the hardware encoder flag; it applies to this session only:', err);
  }
}

// Chrome reports hardware encode per H.264 profile: on an RTX 3060 the constrained-baseline id (42e01f) says false while
// baseline (42001f), main (4d001f) and high (640028) say true, and the GPU encoder is then really used. So ask for several.
const HardwareH264ProbeProfiles = ['42001f', '4d001f', '640028'];

async function detectHardwareH264() {
  try {
    if (!navigator.mediaCapabilities || typeof navigator.mediaCapabilities.encodingInfo !== 'function') {
      hardwareH264Available = false;
    } else {
      const results = await Promise.all(HardwareH264ProbeProfiles.map(async (profileLevelId) => {
        try {
          const info = await navigator.mediaCapabilities.encodingInfo({
            type: 'webrtc',
            video: {
              contentType: `video/H264;level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=${profileLevelId}`,
              width: 1920,
              height: 1080,
              bitrate: getRecommendedBitrateHints(DefaultQualityMode).encodingMaxBitrateBps,
              framerate: 30
            }
          });
          return Boolean(info.supported && info.powerEfficient);
        } catch (err) {
          return false;
        }
      }));
      hardwareH264Available = results.some(Boolean);
    }
  } catch (err) {
    hardwareH264Available = false;
  }
  logDiagnostic(hardwareH264Available
    ? '[ENCODER] GPU H.264 encoder detected. Auto mode will use it (VP8 stays as fallback for viewers that cannot decode H.264).'
    : '[ENCODER] No GPU H.264 encoder detected by this browser. Auto mode keeps VP8 (software).', 'INFO');
  return hardwareH264Available;
}

const hardwareH264Detection = detectHardwareH264();

function getEncoderChoice() {
  return encoderPreferenceSelect ? encoderPreferenceSelect.value : 'auto';
}

function getPreferredVideoMime() {
  const choice = getEncoderChoice();
  if (choice === 'h264') {
    return 'video/H264';
  }
  if (choice === 'vp8' || hardwareH264Unsupported || !hardwareH264Available) {
    return null;
  }
  return 'video/H264';
}

// Runs once per viewer connection, after the first frames were encoded and Chrome reports which encoder it picked.
function evaluateVideoEncoder(viewerId, stats) {
  if (encoderEvaluatedViewers.has(viewerId) || !stats.encoderImplementation || !stats.framesEncoded) {
    return;
  }
  // Chrome only exposes the encoder name to capturing pages; when it does, use it to double-check the GPU claim.
  const forced = getEncoderChoice() === 'h264';
  encoderEvaluatedViewers.add(viewerId);

  if (stats.codec !== 'H264') {
    logDiagnostic(`[ENCODER:${viewerId}] Using ${stats.codec || 'unknown codec'} (${stats.encoderImplementation}); this viewer or browser did not take H.264.`, 'INFO');
    return;
  }
  const encoderClass = classifyEncoder(stats);
  if (encoderClass === 'hardware') {
    logDiagnostic(`[ENCODER:${viewerId}] Hardware H.264 active (${stats.encoderImplementation}). GPU is doing the encoding.`, 'INFO');
    return;
  }
  if (encoderClass === 'unknown') {
    logDiagnostic(`[ENCODER:${viewerId}] H.264 encoder "${stats.encoderImplementation}" is not recognised; keeping H.264 and not switching to VP8.`, 'WARN');
    return;
  }

  if (forced) {
    logDiagnostic(`[ENCODER:${viewerId}] H.264 is running on a software encoder (${stats.encoderImplementation}); kept because H.264 is forced.`, 'WARN');
    return;
  }
  logDiagnostic(`[ENCODER:${viewerId}] H.264 fell back to a software encoder (${stats.encoderImplementation}). Switching to VP8 and remembering this for this machine.`, 'WARN');
  setHardwareH264Unsupported(true);
  setTimeout(() => {
    if (viewerPeers.has(viewerId)) {
      initiateWebRtcConnectionForViewer(viewerId);
    }
  }, 0);
}

if (encoderPreferenceSelect) {
  encoderPreferenceSelect.addEventListener('change', () => {
    if (encoderPreferenceSelect.value === 'auto') {
      setHardwareH264Unsupported(false);
    }
    logDiagnostic(`[ENCODER] Video encoder preference set to "${encoderPreferenceSelect.value}". Applies to the next viewer connection.`, 'INFO');
    if (isStreamingActive()) {
      showInfo(themeText('The video encoder applies to the next viewer that connects.'), 3500);
    }
  });
}

// Chrome treats a screen track marked 'motion' like camera video, which allows automatic resolution scaling; 'detail'
// keeps screen-share handling. The hint belongs to the track (shared by all viewers), so it follows the source, not a viewer.
function getContentHintForCurrentSource() {
  const wantsDetail = screenContentHintSelect && screenContentHintSelect.value === 'detail';
  return sourceSelect && sourceSelect.value === 'screen' && wantsDetail ? 'detail' : 'motion';
}

if (screenContentHintSelect) {
  screenContentHintSelect.addEventListener('change', () => {
    const videoTrack = isStreamingActive() ? cameraManager.currentStream.getVideoTracks()[0] : null;
    if (videoTrack) {
      const hint = getContentHintForCurrentSource();
      videoTrack.contentHint = hint;
    }
  });
}

function describeQualityMode(mode) {
  if (mode === 'both') {
    return 'FPS and resolution';
  }
  return mode === 'resolution' ? 'resolution' : 'FPS';
}

async function applyViewerQualityPriority(viewerId, peer, { armGrace = false } = {}) {
  try {
    const mode = viewerQualityPriority.get(viewerId) || DefaultQualityMode;
    const applied = await peer.applyQualityPriority(mode, { armGrace });
    const ceilingMbps = getRecommendedBitrateHints(mode).encodingMaxBitrateBps / 1000000;
    if (applied) {
      const hold = peer.isInGracePeriod() ? ', holding resolution while the bandwidth estimate ramps up' : '';
      logDiagnostic(`[MEDIA:${viewerId}] Quality priority "${mode}" applied (${applied}, up to ${ceilingMbps} Mbps${hold}).`, 'INFO');
    } else {
      logDiagnostic(`[MEDIA:${viewerId}] Could not apply quality priority "${mode}" yet; will retry once connected.`, 'WARN');
    }
  } catch (err) {
    logDiagnostic(`[MEDIA:${viewerId}] Applying the quality priority failed: ${err.message}`, 'WARN');
  }
}

// Viewers that chose a mode before this sender joined are listed in the join acknowledgement.
function seedViewerQuality(response) {
  const modes = response && response.viewerQuality;
  if (!modes || typeof modes !== 'object') {
    return;
  }
  for (const [viewerId, mode] of Object.entries(modes)) {
    if (isQualityMode(mode)) {
      viewerQualityPriority.set(viewerId, mode);
    }
  }
}

function getAbrState(viewerId) {
  if (!viewerAbrState.has(viewerId)) {
    viewerAbrState.set(viewerId, createAbrState());
  }
  return viewerAbrState.get(viewerId);
}

function logSenderStats(tag, viewerId, peer, stats) {
  const pairInfo = `${stats.localCandidateType || '?'} (${stats.localAddress || '?'}) <-> ${stats.remoteCandidateType || '?'} (${stats.remoteAddress || '?'})`;
  const line = formatSenderStats({
    stats,
    diagnostics: peer.getSenderDiagnostics(),
    mode: viewerQualityPriority.get(viewerId) || DefaultQualityMode,
    abrLevel: getAbrState(viewerId).level,
    pairInfo
  });
  logDiagnostic(`[${tag}:${viewerId}] ${line}`, 'INFO');
}

// Snapshots shortly after connecting show whether the resolution drop happens during the bandwidth ramp-up.
function scheduleDiagnosticSnapshots(viewerId, peer) {
  for (const delayMs of [3000, 8000, 15000]) {
    setTimeout(async () => {
      if (viewerPeers.get(viewerId) !== peer) {
        return;
      }
      const stats = await peer.getStatsReport();
      if (!stats) {
        return;
      }
      logSenderStats(`DIAG +${delayMs / 1000}s`, viewerId, peer, stats);
      if (delayMs === 3000 && peer.peerConnection && peer.peerConnection.remoteDescription) {
        const hints = readVideoBitrateParams(peer.peerConnection.remoteDescription.sdp)
          .map((entry) => `${entry.codec}#${entry.payload} ${JSON.stringify(entry.params)}`);
        logDiagnostic(`[SDP:${viewerId}] Bitrate hints in the viewer answer: ${hints.length > 0 ? hints.join('; ') : 'none'}`, 'INFO');
      }
    }, delayMs);
  }
}

const MjpegMaxWidth = 1280;
const MjpegMaxFrameBytes = 900000;
const TunnelMaxFrameBytes = 600000;

const mjpegCanvas = document.createElement('canvas');
const mjpegContext = mjpegCanvas.getContext('2d');
const tunnelCanvas = document.createElement('canvas');
const tunnelContext = tunnelCanvas.getContext('2d');

// DOM Elements
const accessPinInput = document.getElementById('accessPin');
const roomIdInput = document.getElementById('roomId');
const btnGenRoom = document.getElementById('btnGenRoom');
const mediaModeSelect = document.getElementById('mediaMode');
const tunnelConfigPanel = document.getElementById('tunnelConfigPanel');
const tunnelResolutionSelect = document.getElementById('tunnelResolution');
const tunnelFpsSelect = document.getElementById('tunnelFps');
const tunnelQualitySelect = document.getElementById('tunnelQuality');
const cameraSelect = document.getElementById('cameraSelect');
const cameraResolutionSelect = document.getElementById('cameraResolution');
const btnStart = document.getElementById('btnStart');
const btnStop = document.getElementById('btnStop');
const btnToggleFacing = document.getElementById('btnToggleFacing');
const localVideo = document.getElementById('localVideo');
const videoOverlay = document.getElementById('videoOverlay');
const videoContainer = document.getElementById('videoContainer');
const appWorkspace = document.getElementById('appWorkspace');
const shareQrCard = document.getElementById('shareQrCard');
const viewerQrImg = document.getElementById('viewerQrImg');
const viewerQrLink = document.getElementById('viewerQrLink');
const viewerQrLinkInput = document.getElementById('viewerQrLinkInput');
const btnCopyViewerLink = document.getElementById('btnCopyViewerLink');
const btnToggleQrPreview = document.getElementById('btnToggleQrPreview');
const qrDropdownMount = document.getElementById('qrDropdownMount');
// Source selection elements
const sourceSelect = document.getElementById('sourceSelect');
const fileInput = document.getElementById('fileInput');
const urlInput = document.getElementById('urlInput');
const fileInputGroup = document.getElementById('fileInputGroup');
const urlInputGroup = document.getElementById('urlInputGroup');
const screenCursorGroup = document.getElementById('screenCursorGroup');
const screenCursorToggle = document.getElementById('screenCursorToggle');
const cameraSelectGroup = document.getElementById('cameraSelectGroup');
const focusModeGroup = document.getElementById('focusModeGroup');
const focusDistanceGroup = document.getElementById('focusDistanceGroup');
const resolutionGroup = document.getElementById('resolutionGroup');
const resolutionLabel = document.querySelector('label[for="cameraResolution"]');
const audioToggle = document.getElementById('audioToggle');
const audioToggleGroup = document.getElementById('audioToggleGroup');
const audioToggleLabel = document.getElementById('audioToggleLabel');

// Remote Desktop Control DOM Elements
const controlToggle = document.getElementById('controlToggle');
const controlDetailsPanel = document.getElementById('controlDetailsPanel');
const controlStatusBadge = document.getElementById('controlStatusBadge');
const controlPinDisplay = document.getElementById('controlPinDisplay');
const btnCopyControlPin = document.getElementById('btnCopyControlPin');
const btnRegenControlPin = document.getElementById('btnRegenControlPin');
const btnOpenPasswordModal = document.getElementById('btnOpenPasswordModal');
const btnRevokeControl = document.getElementById('btnRevokeControl');

// Control Helper DOM Elements
const controlHelperAlert = document.getElementById('controlHelperAlert');
const btnLaunchControlHelper = document.getElementById('btnLaunchControlHelper');
const btnDownloadControlHelper = document.getElementById('btnDownloadControlHelper');
const controlHelperRunningIndicator = document.getElementById('controlHelperRunningIndicator');
const controlHelperRunningText = document.getElementById('controlHelperRunningText');
const nativeHostControls = document.getElementById('nativeHostControls');
const btnNativeScreenService = document.getElementById('btnNativeScreenService');
const btnDisconnectRdp = document.getElementById('btnDisconnectRdp');

const passwordModal = document.getElementById('passwordModal');
const btnClosePasswordModal = document.getElementById('btnClosePasswordModal');
const btnCancelPasswordModal = document.getElementById('btnCancelPasswordModal');
const btnSavePassword = document.getElementById('btnSavePassword');
const btnClearPassword = document.getElementById('btnClearPassword');
const permPasswordInput = document.getElementById('permPasswordInput');
const permPasswordConfirm = document.getElementById('permPasswordConfirm');
const passwordModalStatus = document.getElementById('passwordModalStatus');

// Show/hide appropriate input based on selected source and apply dynamic switch
function isCurrentSession(generation) {
  return isStreamingRequested && generation === sessionGeneration;
}

/**
 * Release a capture that was opened for a session that no longer exists.
 * @param {MediaStream|null} stream
 */
function discardStaleStream(stream) {
  if (stream) {
    stream.getTracks().forEach((track) => track.stop());
    if (cameraManager.currentStream === stream) {
      cameraManager.stopCapture();
    }
  }
  if (!isStreamingRequested) {
    cleanupSourceVideoElement();
  }
  logDiagnostic('[Lifecycle] Start cancelled before it finished; the capture was released.', 'INFO');
}

// The server hands each sender a private token that lets it take its room back after a lost connection. Kept per tab and
// room so a reloaded page can still replace its own former connection instead of being told the room is busy.
const SenderTokenKeyPrefix = 'lancam_sender_token:';

function loadSenderToken(roomId) {
  try {
    return sessionStorage.getItem(SenderTokenKeyPrefix + roomId);
  } catch {
    return null; // storage can be blocked (private mode)
  }
}

function rememberSenderToken(roomId, token) {
  if (!token) {
    return;
  }
  activeSenderToken = token;
  try {
    sessionStorage.setItem(SenderTokenKeyPrefix + roomId, token);
  } catch {
    // Reclaiming the room after a reload is then not possible; everything else still works.
  }
}

// Join refusals that a retry can never fix. Retrying a wrong PIN every 3 s also locked out everyone behind the same address.
const PermanentJoinErrors = new Map([
  ['EXPELLED', themeText('The super admin removed you from this room.')],
  ['SENDER_BUSY', themeText('Another sender is already streaming in this room. It can be a page on another device, or the background screen service of a PC, which shows no window. Stop it there, or use a different Room ID.')],
  ['INVALID_PIN', themeText('Wrong access PIN. Correct it and press Start again.')],
  ['INVALID_ROOM_ID', themeText('Invalid Room ID. Use 3-32 letters, digits, "-" or "_".')],
  ['MODE_MISMATCH', themeText('Viewers are waiting in this room with another Transport Mode. Select the same mode, or use a different Room ID.')]
]);

/**
 * @param {Object|null} response room:join acknowledgement
 * @returns {boolean} true when the refusal is final and the session was stopped
 */
function stopOnPermanentJoinError(response) {
  const message = response ? PermanentJoinErrors.get(response.code) : undefined;
  if (!message) {
    return false;
  }
  logDiagnostic(`Join refused: ${response.error} Stopping local capture.`, 'WARN');
  stopSession();
  showError(message);
  return true;
}

function updateSourceInputsVisibility() {
  const value = sourceSelect ? sourceSelect.value : 'webcam';
  if (value === 'file') {
    if (fileInputGroup) { fileInputGroup.style.display = 'block'; }
    if (urlInputGroup) { urlInputGroup.style.display = 'none'; }
    if (screenCursorGroup) { screenCursorGroup.style.display = 'none'; }
    if (cameraSelectGroup) { cameraSelectGroup.style.display = 'none'; }
    if (focusModeGroup) { focusModeGroup.style.display = 'none'; }
    if (focusDistanceGroup) { focusDistanceGroup.style.display = 'none'; }
    if (resolutionGroup) { resolutionGroup.style.display = 'none'; }
    if (audioToggleGroup) { audioToggleGroup.style.display = 'none'; }
  } else if (value === 'url') {
    if (fileInputGroup) { fileInputGroup.style.display = 'none'; }
    if (urlInputGroup) { urlInputGroup.style.display = 'block'; }
    if (screenCursorGroup) { screenCursorGroup.style.display = 'none'; }
    if (cameraSelectGroup) { cameraSelectGroup.style.display = 'none'; }
    if (focusModeGroup) { focusModeGroup.style.display = 'none'; }
    if (focusDistanceGroup) { focusDistanceGroup.style.display = 'none'; }
    if (resolutionGroup) { resolutionGroup.style.display = 'none'; }
    if (audioToggleGroup) { audioToggleGroup.style.display = 'none'; }
  } else if (value === 'screen') {
    if (fileInputGroup) { fileInputGroup.style.display = 'none'; }
    if (urlInputGroup) { urlInputGroup.style.display = 'none'; }
    if (screenCursorGroup) { screenCursorGroup.style.display = 'block'; }
    if (cameraSelectGroup) { cameraSelectGroup.style.display = 'none'; }
    if (focusModeGroup) { focusModeGroup.style.display = 'none'; }
    if (focusDistanceGroup) { focusDistanceGroup.style.display = 'none'; }
    if (resolutionGroup) { resolutionGroup.style.display = 'block'; }
    if (resolutionLabel) { resolutionLabel.textContent = 'Quality / Resolution'; }
    if (audioToggleGroup) { audioToggleGroup.style.display = 'block'; }
    if (audioToggleLabel) { audioToggleLabel.textContent = 'Share computer sound'; }
  } else {
    // webcam
    if (fileInputGroup) { fileInputGroup.style.display = 'none'; }
    if (urlInputGroup) { urlInputGroup.style.display = 'none'; }
    if (screenCursorGroup) { screenCursorGroup.style.display = 'none'; }
    if (cameraSelectGroup) { cameraSelectGroup.style.display = 'block'; }
    if (focusModeGroup) { focusModeGroup.style.display = 'block'; }
    if (resolutionGroup) { resolutionGroup.style.display = 'block'; }
    if (resolutionLabel) { resolutionLabel.textContent = 'Quality / Resolution'; }
    if (audioToggleGroup) { audioToggleGroup.style.display = 'block'; }
    if (audioToggleLabel) { audioToggleLabel.textContent = 'Enable microphone audio broadcast'; }
  }
  if (btnToggleFacing) {
    btnToggleFacing.style.display = (value === 'webcam' && !isStreamingRequested) ? 'inline-flex' : 'none';
  }
}

// Default to Screen Share on Windows desktops; keep Webcam on mobile/other OS
if (sourceSelect && typeof isWindowsPlatform === 'function' && isWindowsPlatform()) {
  if (sourceSelect.querySelector('option[value="screen"]')) {
    sourceSelect.value = 'screen';
  }
}

// Initialize input visibility immediately on page load
updateSourceInputsVisibility();

if (sourceSelect) {
  sourceSelect.addEventListener('change', async () => {
    updateSourceInputsVisibility();
    if (isStreamingActive()) {
      await applyDynamicSourceChange();
    }
  });
}

if (screenCursorToggle) {
  screenCursorToggle.addEventListener('change', async () => {
    if (isStreamingActive() && sourceSelect && sourceSelect.value === 'screen') {
      logDiagnostic(`[SCREEN] Screen cursor setting changed to ${screenCursorToggle.checked ? 'hidden (never)' : 'visible (always)'}; updating screen capture...`, 'INFO');
      await applyDynamicSourceChange();
    }
  });
}

if (fileInput) {
  fileInput.addEventListener('change', async () => {
    if (isStreamingActive() && sourceSelect && sourceSelect.value === 'file') {
      await applyDynamicSourceChange();
    }
  });
}

if (urlInput) {
  urlInput.addEventListener('change', async () => {
    if (isStreamingActive() && sourceSelect && sourceSelect.value === 'url') {
      await applyDynamicSourceChange();
    }
  });
  urlInput.addEventListener('keydown', async (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (isStreamingActive() && sourceSelect && sourceSelect.value === 'url') {
        await applyDynamicSourceChange();
      }
    }
  });
}

if (cameraSelect) {
  cameraSelect.addEventListener('change', async () => {
    if (isStreamingActive() && (!sourceSelect || sourceSelect.value === 'webcam')) {
      await applyDynamicSourceChange();
    }
  });
}

if (cameraResolutionSelect) {
  cameraResolutionSelect.addEventListener('change', async () => {
    if (isStreamingActive()) {
      if (!sourceSelect || sourceSelect.value === 'webcam') {
        await applyDynamicSourceChange();
      } else if (sourceSelect.value === 'screen') {
        await applyScreenResolutionChange();
      }
    }
  });
}

if (audioToggle) {
  audioToggle.addEventListener('change', async () => {
    if (!isStreamingActive()) {
      return;
    }
    if (!audioToggle.checked) {
      // Only stop the track: removing it from the stream would break a recording that is running on it.
      cameraManager.currentStream.getAudioTracks().forEach((track) => track.stop());
      logDiagnostic('[AUDIO] Sound switched off for all viewers.', 'INFO');
      return;
    }
    if (sourceSelect && sourceSelect.value !== 'webcam') {
      // Capturing the screen again would reopen the browser's screen picker.
      showInfo('Sound is added the next time you share the screen.', 5000);
      return;
    }

    const generation = sessionGeneration;
    audioToggle.disabled = true;
    try {
      await applyDynamicSourceChange();
      if (!isCurrentSession(generation)) {
        return;
      }
      const hasLiveAudio = Boolean(cameraManager.currentStream) &&
        cameraManager.currentStream.getAudioTracks().some((track) => track.readyState === 'live');
      if (!hasLiveAudio) {
        audioToggle.checked = false;
        clearInfo();
        showError('The microphone could not be opened. Allow microphone access in the browser and try again.');
        return;
      }
      // replaceTrack() covers viewers that already receive sound; the others need a new offer with an audio line.
      for (const [viewerId, peer] of Array.from(viewerPeers.entries())) {
        const hasAudioSender = peer.peerConnection &&
          peer.peerConnection.getSenders().some((candidate) => candidate.track && candidate.track.kind === 'audio');
        if (!hasAudioSender) {
          await initiateWebRtcConnectionForViewer(viewerId);
        }
      }
    } finally {
      audioToggle.disabled = false;
    }
  });
}

// Native Remote Desktop Control Helper Client (runs on System X, the PC that owns this browser).
// The helper is always reached from the browser: directly at http://127.0.0.1:<port> (works for a local server and for a
// remote one such as https://lan-camera.duckdns.org) or, only when the server shares this PC, through /api/helper/*.
const helperTransport = new HelperTransport({
  hostname: window.location.hostname,
  fetchFn: (url, init) => window.fetch(url, init),
  storage: (() => {
    try {
      return window.localStorage;
    } catch {
      return null;
    }
  })(),
  getPin: () => (typeof accessPinInput !== 'undefined' && accessPinInput && accessPinInput.value.trim()) || (typeof activePin !== 'undefined' && activePin) || ''
});
function getHelperHttpUrl(path) {
  return helperTransport.httpUrl(path);
}
function getHelperHeaders(includeJson = true) {
  return helperTransport.headers(includeJson);
}
function getHelperFetchMode() {
  return helperTransport.fetchMode();
}
function getHelperWsUrl() {
  return helperTransport.wsUrl();
}
let nativeScreenServiceRunning = false;
let backgroundTakeoverGeneration = -1;
let finishHandover = null; // set while this page waits for the background service to take its place

/** Says that this PC streams its screen without any page: it occupies the room and shows no window of its own. */
function renderBackgroundScreenNotice(nativeStream) {
  const notice = document.getElementById('backgroundScreenNotice');
  const text = document.getElementById('backgroundScreenText');
  if (!notice || !text) {
    return;
  }
  const isShown = Boolean(nativeScreenServiceRunning && !isStreamingRequested);
  const room = nativeStream && nativeStream.roomId ? themeText(' in room "{0}"', nativeStream.roomId) : '';
  text.textContent = isShown ? `This PC is streaming its screen in the background${room}. It keeps running when this page is closed.` : '';
  notice.classList.toggle('visible', isShown);
}

async function stopNativeScreenService() {
  const res = await fetch(getHelperHttpUrl('/screen/stop'), {
    method: 'POST',
    headers: getHelperHeaders(false),
    mode: getHelperFetchMode()
  });
  if (res.ok) {
    nativeScreenServiceRunning = false;
    if (btnNativeScreenService) {
      btnNativeScreenService.textContent = '▶ Start Background Screen Service';
    }
    renderBackgroundScreenNotice(null);
  }
  return res.ok;
}

/**
 * The room is taken: when it is this PC's own background service, pressing Start means "I want the page instead".
 * @returns {Promise<boolean>} true when the service was asked to leave and joining again makes sense
 */
async function takeRoomBackFromBackgroundService(generation) {
  if (backgroundTakeoverGeneration === generation) {
    return false; // already tried for this start: somebody else has the room
  }
  backgroundTakeoverGeneration = generation;
  try {
    if (!(await checkControlHelperRunning(true))) {
      return false;
    }
    const native = helperTransport.lastHealth ? helperTransport.lastHealth.nativeStream : null;
    const isSameRoom = Boolean(native && (native.roomId === activeRoomId || (!native.handover && native.owner === 'other')));
    if (!native || !native.running || !isSameRoom) {
      return false;
    }
    logDiagnostic('[CONTROL-HELPER] The background screen service of this PC has the room. Asking it to leave...', 'INFO');
    return await stopNativeScreenService();
  } catch (err) {
    logDiagnostic(`[CONTROL-HELPER] Could not stop the background screen service: ${err.message}`, 'WARN');
    return false;
  }
}

let helperWs = null;
let helperDetected = false;
let helperCheckInProgress = false;

function launchControlHelperDeeplink(userGesture = false) {
  let iframe = document.getElementById('lancam-control-frame');
  if (!iframe) {
    iframe = document.createElement('iframe');
    iframe.id = 'lancam-control-frame';
    iframe.style.display = 'none';
    document.body.appendChild(iframe);
  }
  iframe.src = 'lancam-control://start';
  if (userGesture) {
    try {
      const a = document.createElement('a');
      a.href = 'lancam-control://start';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        try {
          if (a.parentNode) {
            a.parentNode.removeChild(a);
          }
        } catch {}
      }, 500);
    } catch {}
  }
  logDiagnostic('[CONTROL-HELPER] Invoked lancam-control://start deeplink to launch local helper.', 'INFO');
}

// The helper can stop or restart while somebody controls this PC. Until it answers again the input is dropped (a click
// delivered seconds later would hit something else), both people are told, and this page looks for the helper by itself.
const HelperRetryDelaysMs = [1000, 2000, 4000, 8000, 15000];
const HelperNoticeMs = 6000;
let isHelperLost = false;
let helperRetryTimer = null;
let helperRetryCount = 0;
const helperAlertTitle = document.getElementById('controlHelperAlertTitle');
const helperAlertMsg = document.getElementById('controlHelperAlertMsg');
const HelperMissingTitle = helperAlertTitle ? helperAlertTitle.textContent : '';
const HelperMissingText = helperAlertMsg ? helperAlertMsg.textContent : '';

function announceHelperState(available) {
  if (activeControllerId && socket && socket.connected && hasJoinedRoom) {
    socket.emit('control:helper-state', { roomId: activeRoomId, available });
  }
}

function clearHelperLoss() {
  isHelperLost = false;
  helperRetryCount = 0;
  clearTimeout(helperRetryTimer);
  helperRetryTimer = null;
}

function markHelperLost() {
  if (isHelperLost || !controlToggle || !controlToggle.checked) {
    return;
  }
  isHelperLost = true;
  helperTransport.reset();
  logDiagnostic('[CONTROL-HELPER] The helper is not answering. Looking for it again...', 'WARN');
  showToast('The control helper on this PC is not answering. Remote control pauses until it is back.', 'warn', HelperNoticeMs);
  updateHelperUIState(false);
  announceHelperState(false);
  scheduleHelperRetry();
}

function scheduleHelperRetry() {
  const delayMs = HelperRetryDelaysMs[Math.min(helperRetryCount, HelperRetryDelaysMs.length - 1)];
  helperRetryCount += 1;
  clearTimeout(helperRetryTimer);
  helperRetryTimer = setTimeout(async () => {
    const isRunning = await checkControlHelperRunning();
    if (!isHelperLost) {
      return; // found by another check, or remote control was switched off meanwhile
    }
    if (isRunning) {
      updateHelperUIState(true);
      connectHelperWebSocket();
    } else {
      scheduleHelperRetry();
    }
  }, delayMs);
}

/** The emergency stop is set and lifted by the person at this PC only; a viewer has no message for it. */
function renderEmergencyStopNotice(isStopped) {
  const notice = document.getElementById('emergencyStopNotice');
  if (notice) {
    notice.classList.toggle('visible', isStopped);
  }
}

async function resumeRemoteInput() {
  const message = { type: 'reset_emergency_stop' };
  let isAccepted = sendToHelperSocket(message);
  if (!isAccepted) {
    const res = await fetch(getHelperHttpUrl('/input'), {
      method: 'POST',
      headers: getHelperHeaders(true),
      body: JSON.stringify(message),
      mode: getHelperFetchMode()
    });
    isAccepted = res.ok;
  }
  if (!isAccepted) {
    showToast('The helper did not accept this from here. Open this page on this PC at http://localhost, or restart the helper.', 'error', HelperNoticeMs);
    return;
  }
  setTimeout(() => checkControlHelperRunning(true), EmergencyStopRecheckMs);
}

const EmergencyStopRecheckMs = 500;
const RejectedInputCheckIntervalMs = 3000;
let lastRejectedInputCheckAt = 0;

/** @param {Object} frame a helper WebSocket message that is not about the clipboard */
function handleHelperStatusFrame(frame) {
  if (typeof frame.emergencyStop === 'boolean') {
    renderEmergencyStopNotice(frame.emergencyStop);
    return;
  }
  // The helper refuses every single event while it is stopped, so asking for the reason must not happen for each of them.
  const now = Date.now();
  if (frame.status === 'error' && frame.error === 'Injection failed or rejected' && now - lastRejectedInputCheckAt >= RejectedInputCheckIntervalMs) {
    lastRejectedInputCheckAt = now;
    checkControlHelperRunning(true);
  }
}

const helperUpdateNotice = document.getElementById('controlHelperUpdate');
const helperUpdateText = document.getElementById('controlHelperUpdateText');

const LastHelperWithoutVersion = '1.0.48'; // later ones report their version and update themselves

function hideHelperUpdate() {
  if (helperUpdateNotice) {
    helperUpdateNotice.style.display = 'none';
  }
}

/** Offers the installer when the helper that runs on this PC is older than the latest release. */
async function showHelperUpdate() {
  const installed = helperTransport.lastHealth ? helperTransport.lastHealth.version : undefined;
  const { helper: latest } = await fetchLatestVersions();
  if (!helperUpdateNotice || !helperDetected || !controlToggle || !controlToggle.checked || !isUpdateAvailable(installed, latest)) {
    hideHelperUpdate();
    return;
  }
  if (installed) {
    helperUpdateText.textContent = `Control Helper ${latest} is available, ${installed} is installed. It updates itself when nobody uses it, or install it now.`;
  } else if (isUpdateAvailable(LastHelperWithoutVersion, latest)) {
    helperUpdateText.textContent = `Control Helper ${latest} is available. The installed one is older; install the new one once, after that it updates itself.`;
  } else {
    helperUpdateText.textContent = `The latest Control Helper is ${latest}. The installed one does not report its version; install the latest if yours is older.`;
  }
  helperUpdateNotice.style.display = 'flex';
}

function updateHelperUIState(isRunning) {
  helperDetected = isRunning;
  if (isRunning) {
    showHelperUpdate();
  } else {
    hideHelperUpdate();
  }
  if (!controlToggle || !controlToggle.checked) {
    hideHelperUpdate();
    clearHelperLoss();
    if (controlHelperAlert) {
      controlHelperAlert.style.display = 'none';
    }
    if (controlHelperRunningIndicator) {
      controlHelperRunningIndicator.style.display = 'none';
    }
    if (nativeHostControls) {
      nativeHostControls.style.display = 'none';
    }
    return;
  }

  if (isRunning && isHelperLost) {
    clearHelperLoss();
    showToast('The control helper on this PC is back.', 'success', HelperNoticeMs);
    announceHelperState(true);
  }
  if (helperAlertTitle && helperAlertMsg) {
    helperAlertTitle.textContent = isHelperLost ? 'Control Helper Not Answering' : HelperMissingTitle;
    helperAlertMsg.textContent = isHelperLost
      ? 'Remote control is paused: the helper was closed, is restarting, or does not allow this page. This page connects again by itself when it is back.'
      : HelperMissingText;
  }

  if (isRunning) {
    if (controlHelperAlert) {
      controlHelperAlert.style.display = 'none';
    }
    if (controlHelperRunningIndicator) {
      controlHelperRunningIndicator.style.display = 'inline-flex';
    }
    if (nativeHostControls) {
      nativeHostControls.style.display = 'flex';
    }
  } else {
    if (controlHelperAlert) {
      controlHelperAlert.style.display = 'block';
    }
    if (controlHelperRunningIndicator) {
      controlHelperRunningIndicator.style.display = 'none';
    }
    if (nativeHostControls) {
      nativeHostControls.style.display = 'none';
    }
  }
}

let lastHelperRouteLogged = '';
let colocationChecked = false;
let helperAuthRequested = false;

async function determineServerRelay() {
  try {
    const res = await fetch('/api/network-info');
    if (!res.ok) {
      return false;
    }
    const info = await res.json();
    if (!info || info.hosted === true || info.controlBridge !== true) {
      return false;
    }
    return Boolean(await fetchLocalServerOrigin());
  } catch {
    return false;
  }
}

async function checkControlHelperRunning(force = false) {
  const route = await helperTransport.detect({ force });
  const routeKey = `${route.mode}:${route.port}`;
  if (routeKey !== lastHelperRouteLogged) {
    lastHelperRouteLogged = routeKey;
    if (route.mode === 'direct') {
      logDiagnostic(`[CONTROL-HELPER] Helper found on this PC at 127.0.0.1:${route.port} (the page talks to it directly, so the server can be anywhere).`, 'INFO');
    } else if (route.mode === 'proxy') {
      logDiagnostic('[CONTROL-HELPER] Helper reached through the server on this PC (direct loopback access is blocked by the browser).', 'INFO');
    } else {
      logDiagnostic('[CONTROL-HELPER] No helper answered on 127.0.0.1:8765-8785 of this PC. Start it with "Launch Helper", or allow this site to access local network devices in the browser.', 'WARN');
    }
  }
  renderEmergencyStopNotice(Boolean(route.authorized && route.health && route.health.emergencyStop === true));
  if (route.mode !== 'direct' && route.mode !== 'proxy') {
    return false;
  }
  if (!route.authorized) {
    // The helper is running but has not been told this site may use it. Ask once; the helper shows a dialog on this PC.
    if (!helperAuthRequested) {
      helperAuthRequested = true;
      showToast('Approve the request in the LAN Camera helper window on this PC to let this page use it.', 'info');
      logDiagnostic(`[CONTROL-HELPER] The helper has not allowed ${window.location.origin} yet; waiting for approval on this PC.`, 'WARN');
      const outcome = await helperTransport.authorize();
      if (outcome.authorized) {
        logDiagnostic('[CONTROL-HELPER] Helper access approved.', 'INFO');
        return checkControlHelperRunning(true);
      }
      showToast(outcome.retryAfterSeconds > 0
        ? `You refused this site in the helper window. You can be asked again in ${outcome.retryAfterSeconds} s.`
        : 'The helper did not allow this site. Click "Launch Helper" to ask again.', 'error', HelperNoticeMs);
      logDiagnostic('[CONTROL-HELPER] Helper access was refused or timed out.', 'ERROR');
    }
    return false;
  }
  if (!colocationChecked) {
    colocationChecked = true;
    // May the server relay input to this PC's helper? Only if it runs on this PC and has its helper bridge enabled.
    determineServerRelay().then((allowed) => helperTransport.markServerColocated(allowed)).catch(() => {});
  }
  const data = route.health;
  if (data && data.nativeStream) {
    nativeScreenServiceRunning = Boolean(data.nativeStream.running && (data.nativeStream.roomJoined || data.nativeStream.owner === 'other'));
    if (btnNativeScreenService) {
      btnNativeScreenService.textContent = nativeScreenServiceRunning
        ? '⏹ Stop Background Screen Service'
        : '▶ Start Background Screen Service';
    }
    renderBackgroundScreenNotice(data.nativeStream);
  }
  return true;
}

function connectHelperWebSocket() {
  // The WebSocket is a strictly ordered fast path to a helper on this PC; the proxy route has no WebSocket.
  if (!helperTransport.isDirect()) {
    return;
  }
  if (helperWs && (helperWs.readyState === WebSocket.OPEN || helperWs.readyState === WebSocket.CONNECTING)) {
    return;
  }
  try {
    const helperSocket = new WebSocket(getHelperWsUrl());
    helperWs = helperSocket;
    let wasOpen = false;
    helperSocket.onopen = () => {
      wasOpen = true;
      logDiagnostic('[CONTROL-HELPER] Connected to local helper via WebSocket.', 'INFO');
      updateHelperUIState(true);
      // (Re)connected while a controller is active: the helper only streams its clipboard to connections that subscribed.
      reconcileClipboardSubscription();
    };
    helperSocket.onmessage = (event) => {
      handleHelperFrame(event.data);
    };
    helperSocket.onclose = () => {
      // A socket that was already replaced must not clear the reference to its successor.
      const isCurrent = helperWs === helperSocket;
      if (isCurrent) {
        helperWs = null;
      }
      reconcileClipboardSubscription();
      if (isCurrent && wasOpen) {
        markHelperLost(); // one that never opened is a browser that blocks it; input then goes over HTTP
      }
    };
    helperSocket.onerror = () => {
      // Will fallback to HTTP POST if WebSocket connection drops
    };
  } catch (err) {
    logDiagnostic(`[CONTROL-HELPER] WebSocket connection error: ${err.message}`, 'WARN');
  }
}

async function probeControlHelper(autoLaunch = false) {
  if (helperCheckInProgress) {
    return;
  }
  helperCheckInProgress = true;

  const isRunning = await checkControlHelperRunning();
  if (isRunning) {
    helperCheckInProgress = false;
    updateHelperUIState(true);
    connectHelperWebSocket();
    return;
  }

  // Not running
  if (autoLaunch) {
    launchControlHelperDeeplink();
    const pollIntervals = [1000, 1500, 2000];
    let attempt = 0;
    const pollNext = async () => {
      const active = await checkControlHelperRunning(true);
      if (active) {
        helperCheckInProgress = false;
        updateHelperUIState(true);
        connectHelperWebSocket();
        return;
      }
      attempt += 1;
      if (attempt < pollIntervals.length) {
        setTimeout(pollNext, pollIntervals[attempt]);
      } else {
        helperCheckInProgress = false;
        reportHelperMissing();
      }
    };
    setTimeout(pollNext, pollIntervals[0]);
    return;
  }

  helperCheckInProgress = false;
  reportHelperMissing();
}

function reportHelperMissing() {
  updateHelperUIState(false);
  if (activeControllerId) {
    markHelperLost(); // somebody is moving the mouse and nothing happens
  }
}

let helperHttpQueue = Promise.resolve();
let pendingHttpMouseMove = null;

function flushHttpInput(inputEvent) {
  return fetch(getHelperHttpUrl('/input'), {
    method: 'POST',
    headers: getHelperHeaders(true),
    body: JSON.stringify(inputEvent),
    mode: getHelperFetchMode(),
    keepalive: inputEvent.type === 'release_all' // it is also sent while the page is closing
  }).then((res) => {
    // 503/504: the server's proxy found no helper. 403 from the helper itself: it no longer allows this page.
    if (res.status >= 500 || (res.status === 403 && helperTransport.isDirect())) {
      markHelperLost();
    }
  }, markHelperLost);
}

// What a remote controller may do on this PC: pointer and keyboard only. Emergency stop belongs to the person sitting
// here, and typed text is bounded.
const ControllerEventTypes = new Set([
  'mouse_move', 'mouse_move_relative', 'mouse_down', 'mouse_up', 'mouse_click', 'mouse_wheel',
  'key_down', 'key_up', 'key_tap', 'text', 'release_all', 'set_display_bounds'
]);

/**
 * Let go of every key and mouse button the remote controller may be holding. The server cannot do this on a hosted
 * deployment (it has no helper), so the page that owns the helper does it when the controller leaves or drops. It does not
 * depend on the switch: switching remote control off is one of the moments when something may still be held.
 */
function releaseHostInputs() {
  const isHelperKnown = helperTransport.isDirect() ||
    (helperTransport.canRelayThroughServer() && socket && socket.connected && hasJoinedRoom);
  if (isHelperKnown && helperTransport.authorized) {
    deliverToHelper({ type: 'release_all' });
  }
}

function forwardInputToLocalHelper(inputEvent) {
  if (!inputEvent || !controlToggle || !controlToggle.checked) {
    return;
  }
  if (typeof inputEvent.type !== 'string' || !ControllerEventTypes.has(inputEvent.type) ||
    (inputEvent.type === 'text' && (typeof inputEvent.text !== 'string' || inputEvent.text.length > 1000))) {
    return;
  }
  // The helper reads flat JSON: an object inside an allowed event could smuggle in a second "type" that is not allowed.
  deliverToHelper(Object.fromEntries(Object.entries(inputEvent).filter(([, value]) => typeof value !== 'object')));
}

function deliverToHelper(inputEvent) {
  if (isHelperLost) {
    return;
  }

  // Fast path: local WebSocket (strictly ordered)
  if (helperWs && helperWs.readyState === WebSocket.OPEN) {
    try {
      helperWs.send(JSON.stringify(inputEvent));
      return;
    } catch (err) {
      logDiagnostic(`[CONTROL-HELPER] WebSocket send failed: ${err.message}`, 'WARN');
    }
  }

  // Fast path 2: already-open Socket.IO WebSocket avoids per-event HTTP round-trips. The server forwards it to ITS
  // loopback helper, so it is only valid when the server runs on this PC (loopback page, tunnel to this PC, proxy
  // route). On a remote server that loopback is the VM, which has no helper, and the input would be lost.
  if (helperTransport.canRelayThroughServer() && socket && socket.connected && hasJoinedRoom) {
    socket.emit('control:local-input', inputEvent);
    return;
  }

  // Fallback path: strictly ordered FIFO queue over HTTP POST (coalescing redundant mouse_move)
  if (inputEvent.type === 'mouse_move') {
    const alreadyScheduled = pendingHttpMouseMove !== null;
    pendingHttpMouseMove = inputEvent;
    if (alreadyScheduled) {
      return;
    }
    helperHttpQueue = helperHttpQueue.then(() => {
      const latest = pendingHttpMouseMove;
      pendingHttpMouseMove = null;
      return latest ? flushHttpInput(latest) : undefined;
    });
    return;
  }

  helperHttpQueue = helperHttpQueue.then(() => flushHttpInput(inputEvent));
}

// Clipboard sync (ADR-054, architecture section 26.5). This page only relays opaque chunks between the controlling viewer
// and the helper on this PC (the helper and the viewer reassemble) and tells the helper when to stream its clipboard. It
// relays nothing unless remote control is on, a controller holds the lease and the chunk comes from that controller. The
// helper WebSocket is the only way in or out: the HTTP/proxy helper route has no clipboard. Contents are never logged.
let clipboardControllerOnline = false;
let clipboardSubscribedController = null;
const clipboardDropLogTimes = new Map();
const ClipboardDropLogIntervalMs = 30000;

function getActiveControllerPeer() {
  return activeControllerId ? viewerPeers.get(activeControllerId) || null : null;
}

// Helper -> controller: over the controller's DataChannel when open, else through the server (clipboard:sync).
const clipboardRelay = new ClipboardRelay({
  transport: createClipboardTransport({
    routes: [
      {
        name: 'datachannel',
        isAvailable: () => {
          const peer = getActiveControllerPeer();
          return Boolean(peer && peer.isControlDataChannelOpen());
        },
        send: (message) => {
          const peer = getActiveControllerPeer();
          return Boolean(peer && peer.sendControlInput(message));
        },
        getBufferedAmount: () => {
          const peer = getActiveControllerPeer();
          return peer ? peer.getControlBufferedAmount() : 0;
        }
      },
      {
        name: 'socket',
        isAvailable: () => Boolean(socket && socket.connected && (activeRoomId || currentRoomId)),
        send: (message) => {
          socket.emit('clipboard:sync', { roomId: activeRoomId || currentRoomId, msg: message });
          return true;
        }
      }
    ]
  }),
  log: (message, level) => logDiagnostic(message, level)
});

function logClipboardDrop(reason, message) {
  const now = Date.now();
  if (now - (clipboardDropLogTimes.get(reason) || 0) < ClipboardDropLogIntervalMs) {
    return;
  }
  clipboardDropLogTimes.set(reason, now);
  logDiagnostic(message, 'WARN');
}

function sendToHelperSocket(payload) {
  if (!helperWs || helperWs.readyState !== WebSocket.OPEN) {
    return false;
  }
  try {
    helperWs.send(JSON.stringify(payload));
    return true;
  } catch (err) {
    logClipboardDrop('helper-send', `[CLIPBOARD] Sending to the helper failed: ${err.message}`);
    return false;
  }
}

function isActiveClipboardController(controllerId) {
  return Boolean(controlToggle && controlToggle.checked && activeControllerId && controllerId === activeControllerId);
}

/**
 * Viewer -> helper. Reached from the controller's DataChannel and from the server's clipboard:sync event. A
 * clipboard_subscribe from a viewer is never forwarded: this page decides when the helper streams.
 * @param {*} rawMessage
 * @param {string} controllerId Who sent it (the DataChannel's viewer id, or the id the server attached).
 */
function handleViewerClipboardMessage(rawMessage, controllerId) {
  if (!rawMessage || typeof rawMessage !== 'object' || rawMessage.type !== ClipboardMessageType) {
    return;
  }
  if (!isActiveClipboardController(controllerId)) {
    logClipboardDrop('no-lease', '[CLIPBOARD] Dropped clipboard data: its sender does not hold the control lease or remote control is off.');
    return;
  }
  const message = sanitizeClipboardMessage(rawMessage);
  if (!message) {
    logClipboardDrop('invalid', '[CLIPBOARD] Dropped a malformed clipboard chunk from the controller.');
    return;
  }
  if (!sendToHelperSocket(message)) {
    logClipboardDrop('helper-offline', '[CLIPBOARD] Dropped clipboard data from the controller: the helper WebSocket is not open.');
  }
}

/**
 * Everything the helper says: its own state, and clipboard chunks for the controller.
 * @param {*} data WebSocket frame payload.
 */
function handleHelperFrame(data) {
  if (typeof data !== 'string') {
    return;
  }
  let parsed = null;
  try {
    parsed = JSON.parse(data);
  } catch {
    return;
  }
  if (!parsed) {
    return;
  }
  if (parsed.type !== ClipboardMessageType) {
    handleHelperStatusFrame(parsed);
    return;
  }
  const message = sanitizeClipboardMessage(parsed);
  if (!message) {
    logClipboardDrop('helper-invalid', '[CLIPBOARD] Dropped a malformed clipboard chunk from the helper.');
    return;
  }
  if (!isActiveClipboardController(activeControllerId) || clipboardSubscribedController !== activeControllerId) {
    return;
  }
  clipboardRelay.forward(message);
}

/**
 * The controller the helper should stream its clipboard to: only while remote control is on, that controller is
 * connected (not in its reconnect grace period) and the helper WebSocket is open.
 * @returns {string|null}
 */
function getWantedClipboardController() {
  const helperOpen = Boolean(helperWs && helperWs.readyState === WebSocket.OPEN);
  if (controlToggle && controlToggle.checked && clipboardControllerOnline && activeControllerId && helperOpen) {
    return activeControllerId;
  }
  return null;
}

/**
 * Brings the helper's clipboard subscription in line with the lease: subscribe when a controller becomes active (and whenever
 * the WebSocket reopens while one is), unsubscribe when it leaves or disconnects, remote control is switched off, the lease
 * changes owner, the WebSocket closes or the page unloads. A new subscription also starts the helper's "only changes made
 * after subscribing" baseline, so the host's existing clipboard is never pushed to a controller that just arrived.
 */
function reconcileClipboardSubscription() {
  const wanted = getWantedClipboardController();
  if (wanted === clipboardSubscribedController) {
    return;
  }
  if (clipboardSubscribedController !== null) {
    sendToHelperSocket(createSubscribeMessage(false));
    clipboardSubscribedController = null;
    clipboardRelay.clear();
  }
  if (wanted !== null && sendToHelperSocket(createSubscribeMessage(true))) {
    clipboardSubscribedController = wanted;
    logDiagnostic('[CLIPBOARD] Clipboard sync enabled: the helper streams host clipboard changes to the controller.', 'INFO');
  }
}

/** After (re)joining: the lease may have outlived this page's connection, and only its holder's input is let through. */
function adoptController(controlState) {
  const previousControllerId = activeControllerId;
  activeControllerId = (controlState && controlState.controllerId) || null;
  clipboardControllerOnline = Boolean(activeControllerId && !controlState.inGrace);
  if (previousControllerId && previousControllerId !== activeControllerId) {
    releaseHostInputs();
  }
  reconcileClipboardSubscription();
}

function updateControlUIState(data = {}) {
  if (!controlToggle || !controlStatusBadge) {
    return;
  }

  // The Control PIN and the permanent password only exist while this page is the sender of a room.
  for (const button of [btnCopyControlPin, btnRegenControlPin, btnOpenPasswordModal]) {
    if (button) {
      button.disabled = !hasJoinedRoom;
    }
  }

  const isEnabled = controlToggle.checked;
  if (!isEnabled) {
    if (controlDetailsPanel) {
      controlDetailsPanel.style.display = 'none';
    }
    controlStatusBadge.textContent = 'Disabled';
    controlStatusBadge.style.background = 'rgba(255, 255, 255, 0.1)';
    controlStatusBadge.style.color = 'var(--text-muted)';
    if (btnRevokeControl) {
      btnRevokeControl.style.display = 'none';
    }
    updateHelperUIState(false);
    return;
  }

  if (controlDetailsPanel) {
    controlDetailsPanel.style.display = 'block';
  }

  if (data.sessionPin && controlPinDisplay) {
    controlPinDisplay.value = data.sessionPin;
  }

  if (!hasJoinedRoom) {
    controlStatusBadge.textContent = 'Starts with the stream';
    controlStatusBadge.style.background = 'rgba(255, 255, 255, 0.1)';
    controlStatusBadge.style.color = 'var(--text-muted)';
    if (btnRevokeControl) {
      btnRevokeControl.style.display = 'none';
    }
  } else if (data.hasController) {
    if (data.inGrace) {
      controlStatusBadge.textContent = 'Reconnecting (Grace 60s)';
      controlStatusBadge.style.background = 'rgba(245, 158, 11, 0.2)';
      controlStatusBadge.style.color = 'var(--accent-amber)';
    } else {
      controlStatusBadge.textContent = 'Controlled';
      controlStatusBadge.style.background = 'rgba(var(--rgb-ok), 0.2)';
      controlStatusBadge.style.color = 'var(--tone-ok)';
    }
    if (btnRevokeControl) {
      btnRevokeControl.style.display = 'inline-block';
    }
  } else {
    controlStatusBadge.textContent = 'Ready (No Controller)';
    controlStatusBadge.style.background = 'rgba(var(--rgb-focus), 0.2)';
    controlStatusBadge.style.color = 'var(--accent-cyan)';
    if (btnRevokeControl) {
      btnRevokeControl.style.display = 'none';
    }
  }

  // Check helper status when control is enabled
  probeControlHelper(false);
}

const HandoverTimeoutMs = 60000; // the first time, the person at the PC has to allow this server in a window of the service

// While live, control requests must name the room that is streamed, whatever the input fields say.
function getControlRoomId() {
  if (isStreamingRequested && activeRoomId) {
    return activeRoomId;
  }
  return roomIdInput ? roomIdInput.value.trim() : (activeRoomId || currentRoomId);
}

function getControlAccessPin() {
  if (isStreamingRequested && activePin) {
    return activePin;
  }
  return accessPinInput ? accessPinInput.value.trim() : (activePin || '123456');
}

/**
 * @param {boolean} enabled
 * @param {Object} [options]
 * @param {boolean} [options.keepSessionPin=false] ask the server to keep the PIN this page already shows
 */
function requestControlEnable(enabled, { keepSessionPin = false } = {}) {
  const s = ensureSocket();
  const roomId = getControlRoomId();
  const pin = getControlAccessPin();

  if (enabled) {
    probeControlHelper(true);
  } else {
    updateHelperUIState(false);
  }

  if (!roomId) {
    updateControlUIState();
    return;
  }

  const shownPin = keepSessionPin && controlPinDisplay && /^\d{6}$/.test(controlPinDisplay.value) ? controlPinDisplay.value : undefined;
  const doEmit = () => {
    s.emit('control:enable', { roomId, pin, enabled, sessionPin: shownPin }, (res) => {
      if (res && res.success) {
        if (res.sessionPin && controlPinDisplay) {
          controlPinDisplay.value = res.sessionPin;
        }
        logDiagnostic(`[CONTROL] Remote control ${res.enabled ? 'enabled (PIN active)' : 'disabled'}.`, 'INFO');
        updateControlUIState(res);
      } else {
        showError(res && res.error ? res.error : 'Failed to update remote control state.');
        if (controlToggle) {
          controlToggle.checked = !enabled;
        }
        reconcileClipboardSubscription();
        updateControlUIState();
      }
    });
  };

  if (s.connected) {
    doEmit();
  } else {
    s.once('connect', doEmit);
  }
}

/**
 * On opening the page: tell the user when this PC already streams in the background. Only for a PC where a helper answered
 * before, because looking for one makes the browser ask for access to the local network.
 */
async function showRunningBackgroundService() {
  if (!localStorage.getItem(HelperStoredPortKey)) {
    return;
  }
  const route = await helperTransport.detect();
  const native = route.authorized && route.health ? route.health.nativeStream : null;
  renderEmergencyStopNotice(Boolean(route.authorized && route.health && route.health.emergencyStop === true));
  if (native && native.running) {
    nativeScreenServiceRunning = true;
    renderBackgroundScreenNotice(native);
  }
}

function setupRemoteControlHandlers() {
  showRunningBackgroundService().catch(() => {});
  const btnResetEmergencyStop = document.getElementById('btnResetEmergencyStop');
  if (btnResetEmergencyStop) {
    btnResetEmergencyStop.addEventListener('click', () => {
      resumeRemoteInput().catch((err) => showToast(`Helper error: ${err.message}`, 'error', HelperNoticeMs));
    });
  }
  if (controlToggle) {
    controlToggle.addEventListener('change', () => {
      if (!controlToggle.checked) {
        releaseHostInputs(); // before the server hears of it: it relays nothing to a helper once control is off
      }
      requestControlEnable(controlToggle.checked);
      // Switching remote control off must stop the helper's clipboard stream at once.
      reconcileClipboardSubscription();
    });
  }

  if (btnLaunchControlHelper) {
    btnLaunchControlHelper.addEventListener('click', () => {
      helperAuthRequested = false; // a deliberate click may ask the helper for permission again
      launchControlHelperDeeplink(true);
      probeControlHelper(false);
      setTimeout(() => probeControlHelper(false), 1200);
      setTimeout(() => probeControlHelper(false), 2500);
    });
  }

/**
 * Server address the native sender must use. The helper is not a browser: "localhost" can resolve to ::1 there while
 * the server only listens on IPv4, so loopback names are pinned to 127.0.0.1. A remote origin is passed through.
 * @returns {string}
 */
function getServerUrlForHelper() {
  try {
    const url = new URL(window.location.origin);
    if (url.hostname === 'localhost' || url.hostname === '[::1]') {
      url.hostname = '127.0.0.1';
    }
    return url.origin;
  } catch {
    return window.location.origin;
  }
}

/**
 * Make sure the helper route is known before an action that needs it; tells the user when no helper answers.
 * @returns {Promise<boolean>}
 */
async function ensureHelperRoute() {
  if (!helperTransport.isDirect() && !helperTransport.isProxy()) {
    await checkControlHelperRunning(true);
  }
  if (helperTransport.isDirect() || helperTransport.isProxy()) {
    return true;
  }
  updateHelperUIState(false);
  showToast('The control helper is not running on this PC. Click "Launch Helper" first (and allow local network access for this site if the browser asks).', 'error');
  return false;
}

function buildIceUrlsForHelper(iceServers) {
  if (!Array.isArray(iceServers)) return [];
  const out = [];
  for (const entry of iceServers) {
    if (!entry || !entry.urls) continue;
    const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
    for (const rawUrl of urls) {
      if (typeof rawUrl !== 'string') continue;
      if ((rawUrl.startsWith('turn:') || rawUrl.startsWith('turns:')) && entry.username && entry.credential) {
        const schemeEnd = rawUrl.indexOf(':') + 1;
        const user = encodeURIComponent(entry.username);
        const pass = encodeURIComponent(entry.credential);
        out.push(`${rawUrl.slice(0, schemeEnd)}${user}:${pass}@${rawUrl.slice(schemeEnd)}`);
      } else {
        out.push(rawUrl);
      }
    }
  }
  return out;
}

/** The Control PIN on this page also works for the background service, which has no window to show one. */
function ensureControlPin() {
  if (!controlPinDisplay) {
    return '';
  }
  if (!/^\d{6}$/.test(controlPinDisplay.value)) {
    controlPinDisplay.value = String(100000 + crypto.getRandomValues(new Uint32Array(1))[0] % 900000);
  }
  return controlPinDisplay.value;
}

function postNativeStream(path, isHandover) {
  const roomId = isHandover ? activeRoomId : ((roomIdInput && roomIdInput.value.trim()) || 'desktop-host');
  const pin = isHandover ? activePin : ((accessPinInput && accessPinInput.value.trim()) || activePin || '123456');
  return fetch(getHelperHttpUrl(path), {
    method: 'POST',
    mode: getHelperFetchMode(),
    headers: getHelperHeaders(true),
    body: JSON.stringify({
      serverUrl: getServerUrlForHelper(),
      roomId,
      pin,
      iceUrls: buildIceUrlsForHelper(cachedIceServers),
      fps: 30,
      bitrateBps: 4000000,
      autoStart: true,
      controlPin: ensureControlPin(),
      senderToken: isHandover ? activeSenderToken : ''
    })
  }).then(async (res) => {
    const data = await res.json().catch(() => ({}));
    return Boolean(res.ok && data.success);
  });
}

/**
 * Let the background service of this PC take this page's place in the room. It replaces the page in one step, so
 * viewers keep their place, the Control PIN stays the same and whoever is in control stays in control.
 * @returns {Promise<boolean>} false when it did not happen; this page then keeps streaming
 */
async function handOverToBackgroundService() {
  const native = helperTransport.lastHealth ? helperTransport.lastHealth.nativeStream : null;
  if (!native || !native.handover) {
    // An older helper only joins a free room: leave first and give it time to notice.
    if (!(await postNativeStream('/screen/prepare', true))) {
      return false;
    }
    stopSession();
    await new Promise((resolve) => setTimeout(resolve, 3500));
    showToast(themeText('Install the latest Control Helper: it takes over without interrupting the viewers.'), 'info');
  } else {
    const replaced = new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), HandoverTimeoutMs);
      finishHandover = () => {
        clearTimeout(timer);
        resolve(true);
      };
    });
    showToast('Handing the stream to the background service. If a window asks for permission on this PC, choose Yes.', 'info', 8000);
    const isAccepted = await postNativeStream('/screen/start', true).catch(() => false);
    const isReplaced = isAccepted && await replaced;
    finishHandover = null;
    if (!isReplaced) {
      await stopNativeScreenService().catch(() => {}); // it must not take the room later, when nobody expects it
      return false;
    }
  }
  nativeScreenServiceRunning = true;
  if (btnNativeScreenService) {
    btnNativeScreenService.textContent = '⏹ Stop Background Screen Service';
  }
  renderBackgroundScreenNotice({ roomId: currentRoomId || (roomIdInput && roomIdInput.value.trim()) });
  return true;
}

  const btnStopBackgroundScreen = document.getElementById('btnStopBackgroundScreen');
  if (btnStopBackgroundScreen) {
    btnStopBackgroundScreen.addEventListener('click', () => {
      stopNativeScreenService()
        .then((ok) => showToast(ok ? 'Background streaming stopped.' : 'The helper did not stop the stream.', ok ? 'info' : 'error'))
        .catch((err) => showToast(`Helper error: ${err.message}`, 'error'));
    });
  }

  if (btnNativeScreenService) {
    btnNativeScreenService.addEventListener('click', async () => {
      try {
        if (!(await ensureHelperRoute())) {
          return;
        }
        if (nativeScreenServiceRunning) {
          if (await stopNativeScreenService()) {
            showToast('Background Screen Service stopped.', 'info');
          }
        } else if (isStreamingActive()) {
          const isHandedOver = await handOverToBackgroundService();
          showToast(isHandedOver ? 'The background service streams this screen now. You can close this page.'
            : 'The background service could not take over. This page keeps streaming.', isHandedOver ? 'success' : 'error');
        } else if (await postNativeStream('/screen/start', false)) {
          nativeScreenServiceRunning = true;
          btnNativeScreenService.textContent = '⏹ Stop Background Screen Service';
          const roomId = (roomIdInput && roomIdInput.value.trim()) || 'desktop-host';
          renderBackgroundScreenNotice({ roomId });
          showToast(themeText('Background Screen Service streaming room "{0}". Control PIN: {1}', roomId, ensureControlPin()), 'success', 8000);
        } else {
          showToast('Failed to start Background Screen Service.', 'error');
        }
      } catch (err) {
        showToast(`Helper error: ${err.message}`, 'error');
      }
    });
  }

  if (btnDisconnectRdp) {
    btnDisconnectRdp.addEventListener('click', async () => {
      try {
        if (!(await ensureHelperRoute())) {
          return;
        }
        await checkControlHelperRunning(true); // which abilities this helper has, and what it streams now
        if (isStreamingActive() && sourceSelect && sourceSelect.value === 'screen') {
          if (!(await handOverToBackgroundService())) {
            // Never drop the RDP session while nothing is able to keep the stream alive afterwards.
            showToast('Could not hand the stream to the background service. The RDP session stays connected and this page keeps streaming.', 'error');
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 1500)); // let the first pictures out before the display changes
        }
        const res = await fetch(getHelperHttpUrl('/rdp/disconnect-to-console'), {
          method: 'POST',
          headers: getHelperHeaders(false),
          mode: getHelperFetchMode()
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.success) {
          showToast(data.message || 'RDP session transferred to console.', 'success');
        } else {
          showToast(data.message || 'Failed to disconnect RDP to console.', 'error');
        }
      } catch (err) {
        showToast(`RDP transfer error: ${err.message}`, 'error');
      }
    });
  }

  if (btnRegenControlPin) {
    btnRegenControlPin.addEventListener('click', () => {
      const s = ensureSocket();
      const roomId = getControlRoomId();
      const pin = getControlAccessPin();
      if (!roomId) {
        return;
      }
      const doEmit = () => {
        s.emit('control:pin:regenerate', { roomId, pin }, (res) => {
          if (res && res.success && res.sessionPin && controlPinDisplay) {
            controlPinDisplay.value = res.sessionPin;
            showInfo('Created a new Control PIN.', 2500);
          } else {
            showError(res && res.error ? res.error : 'Could not create a new Control PIN.');
          }
        });
      };
      if (s.connected) {
        doEmit();
      } else {
        s.once('connect', doEmit);
      }
    });
  }

  if (btnCopyControlPin && controlPinDisplay) {
    btnCopyControlPin.addEventListener('click', async () => {
      const pin = controlPinDisplay.value;
      if (pin && pin !== '------') {
        const ok = await copyTextToClipboard(pin, btnCopyControlPin, '✓ Copied!');
        if (ok) {
          showInfo('Copied the Control PIN to the clipboard.', 2500);
        }
      }
    });
  }

  if (btnRevokeControl) {
    btnRevokeControl.addEventListener('click', () => {
      const s = ensureSocket();
      const roomId = getControlRoomId();
      const pin = getControlAccessPin();
      if (!roomId) {
        return;
      }
      const doEmit = () => {
        s.emit('control:revoke', { roomId, pin }, (res) => {
          if (res && res.success) {
            showInfo(res.revoked === false ? themeText('No viewer was in control.') : 'Revoked controller access.', 2500);
            updateControlUIState({ hasController: false });
          } else {
            showError(res && res.error ? res.error : 'Could not revoke remote control.');
          }
        });
      };
      if (s.connected) {
        doEmit();
      } else {
        s.once('connect', doEmit);
      }
    });
  }

  // Password Modal
  const showPermanentPasswordState = () => {
    const s = ensureSocket();
    if (!s || !s.connected) {
      return;
    }
    s.emit('control:password:has', (res) => {
      if (!res) {
        return;
      }
      if (btnClearPassword) {
        btnClearPassword.disabled = !res.hasPassword;
      }
      // A text that is already there answers something the user did meanwhile (saving, a validation error).
      if (passwordModalStatus && !passwordModalStatus.textContent) {
        passwordModalStatus.textContent = res.hasPassword ? 'A permanent password is set.' : 'No permanent password is set.';
      }
    });
  };

  if (btnOpenPasswordModal && passwordModal) {
    btnOpenPasswordModal.addEventListener('click', () => {
      if (permPasswordInput) {
        permPasswordInput.value = '';
      }
      if (permPasswordConfirm) {
        permPasswordConfirm.value = '';
      }
      if (passwordModalStatus) {
        passwordModalStatus.textContent = '';
        passwordModalStatus.style.color = 'var(--text-muted)';
      }
      openModal(passwordModal, permPasswordInput);
      showPermanentPasswordState();
    });
  }

  const closePassModal = () => {
    closeModal(passwordModal);
  };

  if (btnClosePasswordModal) {
    btnClosePasswordModal.addEventListener('click', closePassModal);
  }
  if (btnCancelPasswordModal) {
    btnCancelPasswordModal.addEventListener('click', closePassModal);
  }
  if (passwordModal) {
    passwordModal.addEventListener('click', (e) => {
      if (e.target === passwordModal) {
        closePassModal();
      }
    });
  }
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && passwordModal && passwordModal.style.display === 'flex') {
      closePassModal();
    }
  });

  const submitPasswordOnEnter = (e) => {
    if (e.key !== 'Enter' || !btnSavePassword) {
      return;
    }
    e.preventDefault();
    if (e.target === permPasswordInput && permPasswordConfirm && !permPasswordConfirm.value) {
      permPasswordConfirm.focus();
      return;
    }
    btnSavePassword.click();
  };
  if (permPasswordInput) {
    permPasswordInput.addEventListener('keydown', submitPasswordOnEnter);
  }
  if (permPasswordConfirm) {
    permPasswordConfirm.addEventListener('keydown', submitPasswordOnEnter);
  }

  if (btnSavePassword) {
    btnSavePassword.addEventListener('click', () => {
      const p1 = permPasswordInput ? permPasswordInput.value : '';
      const p2 = permPasswordConfirm ? permPasswordConfirm.value : '';
      if (!p1 || p1.length < 6) {
        if (passwordModalStatus) {
          passwordModalStatus.textContent = 'Password must be at least 6 characters.';
          passwordModalStatus.style.color = 'var(--accent-red)';
        }
        return;
      }
      if (p1 !== p2) {
        if (passwordModalStatus) {
          passwordModalStatus.textContent = 'Passwords do not match.';
          passwordModalStatus.style.color = 'var(--accent-red)';
        }
        return;
      }

      const s = ensureSocket();
      const pin = getControlAccessPin();
      if (passwordModalStatus) {
        passwordModalStatus.textContent = 'Saving password...';
        passwordModalStatus.style.color = 'var(--text-muted)';
      }
      const doEmit = () => {
        s.emit('control:password:set', { password: p1, pin }, (res) => {
          if (res && res.success) {
            showInfo('Permanent control password saved.', 2500);
            closePassModal();
          } else {
            if (passwordModalStatus) {
              passwordModalStatus.textContent = res && res.error ? res.error : 'Failed to save password.';
              passwordModalStatus.style.color = 'var(--accent-red)';
            }
          }
        });
      };
      if (s.connected) {
        doEmit();
      } else {
        s.once('connect', doEmit);
      }
    });
  }

  if (btnClearPassword) {
    btnClearPassword.addEventListener('click', () => {
      const s = ensureSocket();
      const pin = getControlAccessPin();
      const doEmit = () => {
        s.emit('control:password:clear', { pin }, (res) => {
          if (res && res.success) {
            showInfo('Permanent control password cleared.', 2500);
            closePassModal();
          } else if (passwordModalStatus) {
            passwordModalStatus.textContent = res && res.error ? res.error : 'Failed to clear the password.';
            passwordModalStatus.style.color = 'var(--accent-red)';
          }
        });
      };
      if (s.connected) {
        doEmit();
      } else {
        s.once('connect', doEmit);
      }
    });
  }

  if (controlToggle && controlToggle.checked) {
    requestControlEnable(true);
  }
}

setupRemoteControlHandlers();

const pythonLinkCard = document.getElementById('pythonLinkCard');
const pythonStreamUrl = document.getElementById('pythonStreamUrl');
const btnCopyPythonUrl = document.getElementById('btnCopyPythonUrl');
const localViewerCard = document.getElementById('localViewerCard');
const localViewerLink = document.getElementById('localViewerLink');
const localViewerLinkInput = document.getElementById('localViewerLinkInput');
const btnCopyLocalLink = document.getElementById('btnCopyLocalLink');
const tunnelQuotaWarning = document.getElementById('tunnelQuotaWarning');
const btnToggleSetup = document.getElementById('btnToggleSetup');
const sessionSetupCard = document.getElementById('sessionSetupCard');
const btnHudFacing = document.getElementById('btnHudFacing');
const btnHudTorch = document.getElementById('btnHudTorch');
const btnHudSnapshot = document.getElementById('btnHudSnapshot');
const btnHudFullscreen = document.getElementById('btnHudFullscreen');

if (mediaModeSelect) {
  mediaModeSelect.addEventListener('change', () => {
    const isTunnelMode = mediaModeSelect.value === 'tunnel-relay';
    if (tunnelConfigPanel) {
      tunnelConfigPanel.style.display = isTunnelMode ? 'block' : 'none';
    }
    if (tunnelQuotaWarning) {
      tunnelQuotaWarning.style.display = isTunnelMode ? 'block' : 'none';
    }
  });
}

for (const tunnelSelect of [tunnelResolutionSelect, tunnelFpsSelect, tunnelQualitySelect]) {
  if (tunnelSelect) {
    tunnelSelect.addEventListener('change', () => {
      if (tunnelInterval) {
        startTunnelFrameLoop();
      }
    });
  }
}

if (btnCopyPythonUrl) {
  btnCopyPythonUrl.addEventListener('click', () => {
    if (pythonStreamUrl && pythonStreamUrl.value) {
      copyTextToClipboard(pythonStreamUrl.value, btnCopyPythonUrl, '✓ Copied!');
    }
  });
}

if (btnCopyViewerLink) {
  btnCopyViewerLink.addEventListener('click', () => {
    const val = (viewerQrLinkInput && viewerQrLinkInput.value) || (viewerQrLink && viewerQrLink.href);
    if (val) {
      copyTextToClipboard(val, btnCopyViewerLink, '✓ Link Copied!');
    }
  });
}

if (btnCopyLocalLink) {
  btnCopyLocalLink.addEventListener('click', () => {
    const val = (localViewerLinkInput && localViewerLinkInput.value) || (localViewerLink && localViewerLink.href);
    if (val) {
      copyTextToClipboard(val, btnCopyLocalLink, '✓ PC Link Copied!');
    }
  });
}

if (btnToggleQrPreview && qrDropdownMount) {
  btnToggleQrPreview.addEventListener('click', () => {
    const isHidden = qrDropdownMount.style.display === 'none' || !qrDropdownMount.style.display;
    qrDropdownMount.style.display = isHidden ? 'block' : 'none';
    btnToggleQrPreview.textContent = isHidden ? 'Hide QR' : 'Show QR';
  });
}

setupPasswordToggle('btnTogglePin', 'accessPin');

// The collapsed card still shows its buttons (style.css), so Stop Streaming stays reachable.
function setSetupCollapsed(isCollapsed) {
  if (sessionSetupCard) {
    sessionSetupCard.classList.toggle('setup-collapsed', isCollapsed);
  }
  if (btnToggleSetup) {
    btnToggleSetup.textContent = isCollapsed ? 'Settings' : 'Collapse';
  }
}

if (btnToggleSetup && sessionSetupCard) {
  btnToggleSetup.addEventListener('click', () => {
    setSetupCollapsed(!sessionSetupCard.classList.contains('setup-collapsed'));
  });
}

const wakeLockController = new WakeLockController();
const gridOverlay = document.getElementById('gridOverlay');
const transformController = new StreamTransformController(localVideo, gridOverlay);
const btnHudFlipH = document.getElementById('btnHudFlipH');
const btnHudRotate = document.getElementById('btnHudRotate');
const btnHudGrid = document.getElementById('btnHudGrid');
const btnHudBatterySaver = document.getElementById('btnHudBatterySaver');
const oledSaverOverlay = document.getElementById('oledSaverOverlay');
const btnHudRecord = document.getElementById('btnHudRecord');
const recIndicator = document.getElementById('recIndicator');
const recTimerText = document.getElementById('recTimerText');
const zoomControlBar = document.getElementById('zoomControlBar');
const zoomSlider = document.getElementById('zoomSlider');
const zoomValText = document.getElementById('zoomValText');
const btnSharePreLink = document.getElementById('btnSharePreLink');

// Focus controls
const focusModeSelect = document.getElementById('focusModeSelect');
const focusDistanceSlider = document.getElementById('focusDistanceSlider');
const focusDistanceValText = document.getElementById('focusDistanceValText');
const focusControlBar = document.getElementById('focusControlBar');
const focusSlider = document.getElementById('focusSlider');
const focusValText = document.getElementById('focusValText');
const btnHudFocus = document.getElementById('btnHudFocus');

// Battery monitoring
const vitalSenderBatteryItem = document.getElementById('vitalSenderBatteryItem');
const vitalSenderBattery = document.getElementById('vitalSenderBattery');

let latestBatteryData = null;
const batteryMonitor = new BatteryMonitor((batteryData) => {
  latestBatteryData = batteryData;
  if (vitalSenderBatteryItem && vitalSenderBattery && batteryData && batteryData.level !== null) {
    vitalSenderBatteryItem.style.display = 'flex';
    const chargingIcon = batteryData.charging ? ' ⚡' : '';
    vitalSenderBattery.textContent = `${batteryData.level}%${chargingIcon}`;
    if (batteryData.level <= 20) {
      vitalSenderBattery.style.color = '#ef4444';
    } else if (batteryData.level <= 50) {
      vitalSenderBattery.style.color = '#eab308';
    } else {
      vitalSenderBattery.style.color = '#22c55e';
    }
  }
  broadcastBatteryToViewers();
});

function broadcastBatteryToViewers() {
  if (socket && socket.connected && currentRoomId && latestBatteryData) {
    socket.emit('sender:battery', latestBatteryData);
  }
}

function updateFocusUI() {
  const currentMode = focusModeSelect ? focusModeSelect.value : 'continuous';
  const isLocked = currentMode === 'manual' || currentMode === 'single-shot';
  if (btnHudFocus) {
    btnHudFocus.style.color = isLocked ? 'var(--accent-cyan)' : 'inherit';
    btnHudFocus.title = isLocked
      ? 'Focus is Constant / Locked (Click for Auto-Focus)'
      : 'Focus is Auto (Click to Lock Constant Focus)';
  }
  const caps = cameraManager.getCapabilities();
  const hasDistance = Boolean(caps && caps.focusDistance);
  if (focusDistanceGroup) {
    focusDistanceGroup.style.display = (currentMode === 'manual' && hasDistance) ? 'block' : 'none';
  }
  if (focusControlBar) {
    if (currentMode === 'manual' && hasDistance) {
      focusControlBar.classList.add('active');
    } else {
      focusControlBar.classList.remove('active');
    }
  }
}

async function applyCurrentFocusSettings() {
  if (!cameraManager || !cameraManager.currentStream) return;
  const mode = focusModeSelect ? focusModeSelect.value : 'continuous';
  const ok = await cameraManager.applyFocusMode(mode);
  if (ok) {
    logDiagnostic(`[Camera] Focus mode applied: ${mode}`, 'INFO');
  }
  if (mode === 'manual' && focusDistanceSlider) {
    const dist = parseFloat(focusDistanceSlider.value);
    if (!isNaN(dist)) {
      await cameraManager.applyFocusDistance(dist);
    }
  }
}

if (focusModeSelect) {
  focusModeSelect.addEventListener('change', async () => {
    updateFocusUI();
    await applyCurrentFocusSettings();
  });
}

if (focusDistanceSlider) {
  focusDistanceSlider.addEventListener('input', async () => {
    const val = parseFloat(focusDistanceSlider.value);
    if (focusDistanceValText) {
      focusDistanceValText.textContent = `${val.toFixed(2)}m`;
    }
    if (focusSlider) {
      focusSlider.value = val;
    }
    if (focusValText) {
      focusValText.textContent = `${val.toFixed(2)}m`;
    }
    await cameraManager.applyFocusDistance(val);
  });
}

if (focusSlider) {
  focusSlider.addEventListener('input', async () => {
    const val = parseFloat(focusSlider.value);
    if (focusValText) {
      focusValText.textContent = `${val.toFixed(2)}m`;
    }
    if (focusDistanceSlider) {
      focusDistanceSlider.value = val;
    }
    if (focusDistanceValText) {
      focusDistanceValText.textContent = `${val.toFixed(2)}m`;
    }
    await cameraManager.applyFocusDistance(val);
  });
}

if (btnHudFocus) {
  btnHudFocus.addEventListener('click', async () => {
    const currentMode = focusModeSelect ? focusModeSelect.value : 'continuous';
    const newMode = (currentMode === 'continuous') ? 'manual' : 'continuous';
    if (focusModeSelect) {
      focusModeSelect.value = newMode;
    }
    updateFocusUI();
    const ok = await cameraManager.applyFocusMode(newMode);
    if (ok) {
      logDiagnostic(`[HUD] Focus mode toggled to ${newMode === 'manual' ? 'Constant / Locked' : 'Continuous Auto-Focus'}.`, 'INFO');
    } else {
      if (focusModeSelect) {
        focusModeSelect.value = currentMode;
      }
      updateFocusUI();
      showToast('This camera cannot lock focus.', 'warn');
    }
  });
}

if (localVideo) {
  localVideo.addEventListener('click', async () => {
    if (!isStreamingActive()) return;
    const ok = await cameraManager.applyFocusMode('single-shot');
    if (ok) {
      if (focusModeSelect) focusModeSelect.value = 'single-shot';
      updateFocusUI();
      logDiagnostic('[Camera] Focus locked via tap on preview.', 'INFO');
    }
  });
}

if (btnHudFacing) {
  btnHudFacing.addEventListener('click', () => {
    btnToggleFacing.click();
  });
}

if (btnHudFlipH) {
  btnHudFlipH.addEventListener('click', () => {
    const isMirrored = transformController.toggleMirror();
    btnHudFlipH.style.color = isMirrored ? 'var(--accent-cyan)' : 'inherit';
  });
}

if (btnHudRotate) {
  btnHudRotate.addEventListener('click', () => {
    transformController.rotate();
  });
}

if (btnHudGrid) {
  btnHudGrid.addEventListener('click', () => {
    const isActive = transformController.toggleGrid();
    btnHudGrid.style.color = isActive ? 'var(--accent-cyan)' : 'inherit';
  });
}

if (btnHudBatterySaver && oledSaverOverlay) {
  btnHudBatterySaver.addEventListener('click', () => {
    oledSaverOverlay.classList.toggle('active');
  });
  oledSaverOverlay.addEventListener('click', () => {
    oledSaverOverlay.classList.remove('active');
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      oledSaverOverlay.classList.remove('active');
    }
  });
}

let streamRecorder = null;
if (btnHudRecord && localVideo) {
  streamRecorder = new StreamRecorder(localVideo, {
    onStart: () => {
      if (recIndicator) { recIndicator.classList.add('active'); }
      btnHudRecord.style.color = '#ef4444';
      logDiagnostic('[Record] Video recording started on sender.', 'INFO');
    },
    onStop: () => {
      if (recIndicator) { recIndicator.classList.remove('active'); }
      btnHudRecord.style.color = 'inherit';
      logDiagnostic('[Record] Video recording completed and file downloaded.', 'INFO');
    },
    onTimeUpdate: (timeStr) => {
      if (recTimerText) { recTimerText.textContent = `REC ${timeStr}`; }
    }
  });

  btnHudRecord.addEventListener('click', () => {
    if (streamRecorder.isRecording) {
      streamRecorder.stop();
    } else {
      if (isStreamingActive()) {
        streamRecorder.start();
      } else {
        showError(themeText('Start streaming before recording video.'));
      }
    }
  });
}

if (btnHudSnapshot) {
  btnHudSnapshot.addEventListener('click', () => {
    if (localVideo && localVideo.readyState >= 2) {
      if (captureFrameSnapshot(localVideo, 'sender-stream-snapshot')) {
        logDiagnostic('[HUD] Captured stream snapshot image.', 'INFO');
      }
    }
  });
}

if (btnHudFullscreen && videoContainer) {
  btnHudFullscreen.addEventListener('click', () => {
    if (!document.fullscreenElement) {
      videoContainer.requestFullscreen().catch(() => {});
    } else {
      document.exitFullscreen();
    }
  });
}

function handleSenderFullscreenChange() {
  const isFs = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
  document.body.classList.toggle('is-fullscreen', isFs);
  if (videoContainer) {
    videoContainer.classList.toggle('is-fullscreen', isFs);
  }
}

document.addEventListener('fullscreenchange', handleSenderFullscreenChange);
document.addEventListener('webkitfullscreenchange', handleSenderFullscreenChange);

if (videoContainer) {
  videoContainer.addEventListener('dblclick', (e) => {
    if (e.target && e.target.closest('button, a, input, select')) {
      return;
    }
    if (btnHudFullscreen) {
      btnHudFullscreen.click();
    }
  });
}

if (btnHudTorch) {
  btnHudTorch.addEventListener('click', async () => {
    torchActive = !torchActive;
    const ok = await cameraManager.applyTorch(torchActive);
    if (ok) {
      btnHudTorch.style.color = torchActive ? '#facc15' : 'inherit';
      logDiagnostic(`[HUD] Torch flashlight ${torchActive ? 'enabled' : 'disabled'}.`, 'INFO');
    } else {
      torchActive = false;
    }
  });
}

// Some webcams report zoom as a percentage (100-500); the label then shows it relative to the smallest value.
let zoomBase = 1;

function updateZoomLabel(value) {
  if (zoomValText) {
    zoomValText.textContent = `${(value / zoomBase).toFixed(1)}x`;
  }
}

if (zoomSlider) {
  zoomSlider.addEventListener('input', async () => {
    const val = parseFloat(zoomSlider.value);
    updateZoomLabel(val);
    await cameraManager.applyZoom(val);
  });
}

function updateHardwareCapabilitiesUI() {
  const sourceChoice = sourceSelect ? sourceSelect.value : 'webcam';
  if (sourceChoice !== 'webcam') {
    if (btnHudTorch) btnHudTorch.style.display = 'none';
    if (btnHudFacing) btnHudFacing.style.display = 'none';
    if (btnHudFocus) btnHudFocus.style.display = 'none';
    if (zoomControlBar) zoomControlBar.classList.remove('active');
    if (focusControlBar) focusControlBar.classList.remove('active');
    if (focusDistanceGroup) focusDistanceGroup.style.display = 'none';
    return;
  }
  if (btnHudFacing) btnHudFacing.style.display = 'inline-flex';

  const caps = cameraManager.getCapabilities();
  if (btnHudFocus) {
    const canSetFocusMode = Boolean(caps && Array.isArray(caps.focusMode) && caps.focusMode.length > 0);
    btnHudFocus.style.display = canSetFocusMode ? 'inline-flex' : 'none';
  }
  if (!caps) {
    if (btnHudTorch) btnHudTorch.style.display = 'none';
    if (zoomControlBar) zoomControlBar.classList.remove('active');
    if (focusControlBar) focusControlBar.classList.remove('active');
    if (focusDistanceGroup) focusDistanceGroup.style.display = 'none';
    return;
  }
  if (btnHudTorch) {
    btnHudTorch.style.display = caps.torch ? 'inline-flex' : 'none';
  }
  if (caps.zoom && zoomControlBar && zoomSlider) {
    zoomControlBar.classList.add('active');
    const minZoom = caps.zoom.min || 1;
    const maxZoom = caps.zoom.max || 5;
    zoomSlider.min = minZoom;
    zoomSlider.max = maxZoom;
    zoomSlider.step = caps.zoom.step || 0.1;
    zoomBase = minZoom >= 10 ? minZoom : 1;
    const zoomTrack = cameraManager.currentStream.getVideoTracks()[0];
    const activeZoom = zoomTrack.getSettings ? zoomTrack.getSettings().zoom : undefined;
    const startZoom = Number.isFinite(activeZoom) ? activeZoom : Math.min(Math.max(1, minZoom), maxZoom);
    zoomSlider.value = startZoom;
    updateZoomLabel(startZoom);
  } else if (zoomControlBar) {
    zoomControlBar.classList.remove('active');
  }

  if (caps.focusDistance) {
    const min = caps.focusDistance.min !== undefined ? caps.focusDistance.min : 0;
    const max = caps.focusDistance.max !== undefined ? caps.focusDistance.max : 1;
    const step = caps.focusDistance.step !== undefined ? caps.focusDistance.step : 0.05;
    if (focusDistanceSlider) {
      focusDistanceSlider.min = min;
      focusDistanceSlider.max = max;
      focusDistanceSlider.step = step;
    }
    if (focusSlider) {
      focusSlider.min = min;
      focusSlider.max = max;
      focusSlider.step = step;
    }
  }
  updateFocusUI();
}

if (btnSharePreLink) {
  btnSharePreLink.addEventListener('click', () => {
    const url = buildShareUrl('/viewer', {
      roomId: roomIdInput?.value || '',
      pin: accessPinInput?.value || '',
      mode: mediaModeSelect?.value,
      autostart: true
    });
    copyTextToClipboard(url, btnSharePreLink, '✓ Link Copied!');
  });
}

const DefaultRoomId = '123';
const RandomRoomIdLength = 6;

function generateRandomRoomId() {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  const randomBytes = crypto.getRandomValues(new Uint8Array(RandomRoomIdLength));
  return Array.from(randomBytes, (byte) => chars[byte % chars.length]).join('');
}

if (btnGenRoom) {
  btnGenRoom.addEventListener('click', () => {
    if (roomIdInput) {
      roomIdInput.value = generateRandomRoomId();
    }
  });
}

async function populateCameraDevices() {
  try {
    const devices = await cameraManager.enumerateCameras();
    if (devices.length > 0) {
      const selectedDeviceId = cameraSelect.value;
      cameraSelect.innerHTML = '<option value="">Default (Auto / Facing)</option>';
      devices.forEach((device, index) => {
        const option = document.createElement('option');
        option.value = device.deviceId;
        option.textContent = device.label || `Camera ${index + 1}`;
        cameraSelect.appendChild(option);
      });
      if (devices.some((device) => device.deviceId === selectedDeviceId)) {
        cameraSelect.value = selectedDeviceId;
      }
    }
  } catch (err) {
    logDiagnostic(`Could not enumerate devices: ${err.message}`);
  }
}

async function fetchIceServers() {
  if (cachedIceServers) {
    return cachedIceServers;
  }
  try {
    const res = await fetch('/api/config');
    if (res.ok) {
      const data = await res.json();
      if (data && data.version) {
        const badges = document.querySelectorAll('.brand-version, #appVersionBadge');
        badges.forEach((b) => {
          b.textContent = `v${data.version}`;
          b.setAttribute('title', `LAN Camera Streaming v${data.version}`);
        });
      }
      cachedIceServers = data.iceServers;
      if (Array.isArray(cachedIceServers) && cachedIceServers.length > 0) {
        const summary = cachedIceServers.map((s) => {
          const urls = Array.isArray(s.urls) ? s.urls.join(', ') : s.urls;
          return s.username ? `TURN(${urls})` : `STUN(${urls})`;
        }).join('; ');
        logDiagnostic(`[ICE] Loaded servers: ${summary}`, 'INFO');
      }
      return cachedIceServers;
    }
  } catch (err) {
    logDiagnostic(`Failed to load ICE servers config: ${err.message}`, 'WARN');
  }
  return undefined;
}

let isSwitchingSource = false;
let currentSourceVideoElement = null;

function isStreamingActive() {
  return Boolean(cameraManager.currentStream && btnStop && btnStop.style.display !== 'none');
}

function cleanupSourceVideoElement() {
  if (currentSourceVideoElement) {
    try {
      currentSourceVideoElement.pause();
      if (currentSourceVideoElement.src && currentSourceVideoElement.src.startsWith('blob:')) {
        URL.revokeObjectURL(currentSourceVideoElement.src);
      }
      currentSourceVideoElement.src = '';
      currentSourceVideoElement.load();
    } catch {
      // Ignore cleanup error
    }
    currentSourceVideoElement = null;
  }
}

// The running source element is only released once the new one plays, so a file or URL that fails keeps the old picture.
function releaseFailedSourceElement(video) {
  video.onerror = null;
  if (video.src.startsWith('blob:')) {
    URL.revokeObjectURL(video.src);
  }
  video.removeAttribute('src');
  video.load();
}

// Helper to obtain stream from a local video file
async function getLocalFileStream(file) {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    const fail = (err) => {
      releaseFailedSourceElement(video);
      reject(err);
    };
    video.src = URL.createObjectURL(file);
    video.muted = true;
    video.playsInline = true;
    video.loop = true;
    video.onloadedmetadata = () => {
      video.width = video.videoWidth;
      video.height = video.videoHeight;
      video.play().then(() => {
        const captureFn = video.captureStream || video.mozCaptureStream;
        if (!captureFn) {
          fail(new Error('captureStream() is not supported in this browser.'));
          return;
        }
        cleanupSourceVideoElement();
        currentSourceVideoElement = video;
        const stream = captureFn.call(video);
        resolve(stream);
      }).catch(fail);
    };
    video.onerror = () => fail(new Error('Failed to load local video file.'));
  });
}

// Helper to obtain stream from a remote video URL
async function getRemoteUrlStream(url) {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    const fail = (err) => {
      releaseFailedSourceElement(video);
      reject(err);
    };
    video.src = url;
    video.crossOrigin = 'anonymous';
    video.muted = true;
    video.playsInline = true;
    video.loop = true;
    video.onloadedmetadata = () => {
      video.play().then(() => {
        const captureFn = video.captureStream || video.mozCaptureStream;
        if (!captureFn) {
          fail(new Error('captureStream() is not supported in this browser.'));
          return;
        }
        cleanupSourceVideoElement();
        currentSourceVideoElement = video;
        const stream = captureFn.call(video);
        resolve(stream);
      }).catch(fail);
    };
    video.onerror = () => fail(new Error('Failed to load remote video URL.'));
  });
}

let lastSuccessfulSource = 'webcam';

async function applyScreenResolutionChange() {
  const resChoice = cameraResolutionSelect ? cameraResolutionSelect.value : 'max';
  logDiagnostic(`[SCREEN] Adjusting screen share resolution to "${resChoice}" (aspect preserved)...`, 'INFO');
  const ok = await cameraManager.applyScreenResolution(resChoice);
  if (ok) {
    const track = cameraManager.currentStream && cameraManager.currentStream.getVideoTracks()[0];
    const settings = track && track.getSettings ? track.getSettings() : {};
    const actualWidth = settings.width || localVideo.videoWidth || 0;
    const actualHeight = settings.height || localVideo.videoHeight || 0;
    const actualFps = Math.round(settings.frameRate || 30);
    logDiagnostic(`[SCREEN] Dynamic resolution applied: ${actualWidth}x${actualHeight} @ ${actualFps} FPS (${resChoice}).`, 'INFO');
    updateVitals({
      fps: actualFps,
      resolution: (actualWidth && actualHeight) ? `${actualWidth} × ${actualHeight}` : null
    });
    if (socket) {
      socket.emit('stream:state', { state: 'source-changed' });
    }
    showInfo(`Screen resolution adjusted to ${resChoice} (aspect preserved).`, 2500);
  } else {
    await applyDynamicSourceChange();
  }
}

// The box can be unticked while the camera or the screen picker is still opening.
function stopAudioIfUnticked(stream) {
  if (audioToggle && !audioToggle.checked) {
    stream.getAudioTracks().forEach((track) => track.stop());
  }
  return stream;
}

async function obtainStreamForCurrentSource() {
  const sourceChoice = sourceSelect ? sourceSelect.value : 'webcam';
  if (sourceChoice === 'webcam') {
    const selectedDeviceId = (cameraSelect && cameraSelect.value) || null;
    const resChoice = cameraResolutionSelect ? cameraResolutionSelect.value : 'max';
    let targetWidth = 'max';
    let targetHeight = 'max';
    if (resChoice === '1080p') {
      targetWidth = 1920;
      targetHeight = 1080;
    } else if (resChoice === '720p') {
      targetWidth = 1280;
      targetHeight = 720;
    } else if (resChoice === '480p') {
      targetWidth = 854;
      targetHeight = 480;
    }
    const withAudio = Boolean(audioToggle && audioToggle.checked);
    logDiagnostic(`Requesting camera capture (mode: ${resChoice}, audio: ${withAudio})...`, 'INFO');
    return stopAudioIfUnticked(await cameraManager.startCapture({
      deviceId: selectedDeviceId,
      width: targetWidth,
      height: targetHeight,
      frameRate: 30,
      withAudio
    }));
  } else if (sourceChoice === 'screen') {
    const resChoice = cameraResolutionSelect ? cameraResolutionSelect.value : 'max';
    const withAudio = Boolean(audioToggle && audioToggle.checked);
    const hideCursor = Boolean(screenCursorToggle && screenCursorToggle.checked);
    const cursorConstraint = hideCursor ? 'never' : 'always';
    logDiagnostic(`Requesting screen capture (quality: ${resChoice}, audio: ${withAudio}, cursor: ${cursorConstraint})...`, 'INFO');
    const stream = await cameraManager.startScreenCapture({
      resolution: resChoice,
      frameRate: 30,
      withAudio,
      cursor: cursorConstraint
    });
    stopAudioIfUnticked(stream);
    const videoTrack = stream.getVideoTracks()[0];
    if (videoTrack) {
      const effectiveCursor = CameraManager.getEffectiveCursorSetting(videoTrack);
      if (hideCursor) {
        if (effectiveCursor === 'never') {
          logDiagnostic('[SCREEN] Cursor hiding requested (\'never\'); browser confirmed effective cursor setting is \'never\' (cursor excluded from capture).', 'INFO');
        } else if (effectiveCursor === 'always' || effectiveCursor === 'motion') {
          logDiagnostic(`[SCREEN] Cursor hiding requested ('never'), but browser reports effective cursor setting as '${effectiveCursor}' (cursor remains visible in captured stream).`, 'WARN');
        } else {
          logDiagnostic('[SCREEN] Cursor constraint \'never\' requested; browser does not expose cursor in track settings (Chromium/Windows limitation; mouse cursor may remain visible in captured stream).', 'WARN');
        }
      } else {
        if (effectiveCursor) {
          logDiagnostic(`[SCREEN] Screen capture active with effective cursor setting '${effectiveCursor}'.`, 'INFO');
        } else {
          logDiagnostic('[SCREEN] Screen capture active (browser does not report cursor setting).', 'INFO');
        }
      }

      videoTrack.addEventListener('ended', () => {
        logDiagnostic('[SCREEN] Screen sharing stopped via browser UI.', 'WARN');
        if (isStreamingActive()) {
          stopSession();
          showInfo('Screen sharing was ended.', 3000);
        }
      });
    }
    return stream;
  } else if (sourceChoice === 'file') {
    const file = fileInput && fileInput.files && fileInput.files[0];
    if (!file) {
      throw new Error('No video file selected. Please select a file.');
    }
    return await getLocalFileStream(file);
  } else if (sourceChoice === 'url') {
    const url = urlInput ? urlInput.value.trim() : '';
    if (!url) {
      throw new Error('No video URL provided. Please enter a URL.');
    }
    return await getRemoteUrlStream(url);
  }
  throw new Error(`Unknown source choice: ${sourceChoice}`);
}

/**
 * Opening a new camera stops the old one first, so when the new one cannot be opened (unplugged, in use, permission)
 * the stream would stay dead while the page still says Live. Put the default camera back and hand its track to the
 * viewers. Screen capture cannot be re-requested without a click, so only a webcam is restored.
 */
async function recoverCaptureAfterFailedSwitch() {
  const sourceChoice = sourceSelect ? sourceSelect.value : 'webcam';
  if (cameraManager.currentStream || sourceChoice !== 'webcam') {
    return;
  }
  logDiagnostic('[RECOVERY] The requested camera could not be opened; restoring the default camera so the stream keeps running.', 'WARN');
  const generation = sessionGeneration;
  try {
    const stream = await cameraManager.startCapture({ deviceId: null, width: 1280, height: 720, frameRate: 30, withAudio: false });
    if (cameraSelect) {
      cameraSelect.value = '';
    }
    if (!isCurrentSession(generation)) {
      discardStaleStream(stream);
      return;
    }
    localVideo.srcObject = stream;
    await localVideo.play().catch(() => {});
    const videoTrack = stream.getVideoTracks()[0];
    if (videoTrack) {
      for (const peer of viewerPeers.values()) {
        const videoSender = peer.peerConnection && peer.peerConnection.getSenders()
          .find((candidate) => (candidate.track && candidate.track.kind === 'video') || candidate.track === null);
        if (videoSender) {
          await videoSender.replaceTrack(videoTrack).catch(() => {});
        }
      }
    }
    const lostSound = Boolean(audioToggle && audioToggle.checked);
    if (lostSound) {
      audioToggle.checked = false; // the default camera is reopened without the microphone
    }
    showInfo(`The requested camera is unavailable; using the default camera instead${lostSound ? ', without sound' : ''}.`, 5000);
  } catch (err) {
    showError(`Could not restore a camera: ${err.message}`);
    logDiagnostic(`[RECOVERY] Restoring the default camera failed: ${err.message}`, 'ERROR');
  }
}

async function applyDynamicSourceChange() {
  if (!isStreamingActive() || isSwitchingSource) {
    return;
  }

  const sourceChoice = sourceSelect ? sourceSelect.value : 'webcam';
  if (sourceChoice === 'file' && (!fileInput || !fileInput.files || !fileInput.files[0])) {
    return;
  }
  if (sourceChoice === 'url' && (!urlInput || !urlInput.value.trim())) {
    return;
  }

  isSwitchingSource = true;
  clearError();
  logDiagnostic(`Applying media source change to "${sourceChoice}"...`, 'INFO');

  const prevStream = cameraManager.currentStream;
  const generation = sessionGeneration;
  try {
    const newStream = await obtainStreamForCurrentSource();
    if (!isCurrentSession(generation)) {
      discardStaleStream(newStream);
      return;
    }

    if (sourceChoice === 'webcam') {
      cleanupSourceVideoElement();
    }
    lastSuccessfulSource = sourceChoice;

    localVideo.srcObject = newStream;
    videoOverlay.style.display = 'none';
    await localVideo.play().catch(() => {});

    cameraManager.currentStream = newStream;

    const newVideoTrack = newStream.getVideoTracks()[0];
    const newAudioTrack = newStream.getAudioTracks()[0];
    if (newVideoTrack) {
      newVideoTrack.contentHint = getContentHintForCurrentSource();
    }

    // Replace tracks on all active viewer peer connections
    if (viewerPeers.size > 0 && newVideoTrack) {
      for (const [viewerId, peer] of viewerPeers.entries()) {
        if (peer && peer.peerConnection) {
          const senders = peer.peerConnection.getSenders();
          const videoSender = senders.find((s) => s.track && s.track.kind === 'video') ||
                              senders.find((s) => s.track === null);
          if (videoSender) {
            try {
              await videoSender.replaceTrack(newVideoTrack);
              logDiagnostic(`[MEDIA:${viewerId}] Successfully replaced video track with new source.`, 'INFO');
              await applyViewerQualityPriority(viewerId, peer, { armGrace: true });
            } catch (err) {
              logDiagnostic(`[MEDIA:${viewerId}] Failed to replace video track: ${err.message}`, 'WARN');
            }
          } else {
            peer.addTrack(newVideoTrack, newStream);
          }

          if (newAudioTrack) {
            const audioSender = senders.find((s) => s.track && s.track.kind === 'audio');
            if (audioSender) {
              audioSender.replaceTrack(newAudioTrack).catch(() => {});
            }
          }
        }
      }
    }

    // Safely stop old tracks after replacement
    if (prevStream && prevStream !== newStream) {
      prevStream.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          // Ignore
        }
      });
    }

    let actualWidth = 0;
    let actualHeight = 0;
    let actualFps = 30;
    if (newVideoTrack) {
      const settings = newVideoTrack.getSettings ? newVideoTrack.getSettings() : {};
      actualWidth = settings.width || localVideo.videoWidth || 0;
      actualHeight = settings.height || localVideo.videoHeight || 0;
      actualFps = Math.round(settings.frameRate || 30);
      logDiagnostic(`Media source active: ${actualWidth}x${actualHeight} @ ${actualFps} FPS.`, 'INFO');

      const capabilities = newVideoTrack.getCapabilities ? newVideoTrack.getCapabilities() : {};
      if (capabilities.torch && btnHudTorch) {
        btnHudTorch.style.display = 'inline-flex';
      } else if (btnHudTorch) {
        btnHudTorch.style.display = 'none';
      }
    }

    await applyCurrentFocusSettings();
    updateHardwareCapabilitiesUI();

    updateVitals({
      fps: actualFps,
      resolution: (actualWidth && actualHeight) ? `${actualWidth} × ${actualHeight}` : null
    });

    if (socket) {
      socket.emit('stream:state', { state: 'source-changed' });
    }

    showInfo(`Stream source changed to ${sourceChoice}.`, 2500);
  } catch (err) {
    if (generation !== sessionGeneration) {
      return; // stopped while switching: stopSession() already reset the page
    }
    if (sourceSelect) {
      sourceSelect.value = lastSuccessfulSource;
      updateSourceInputsVisibility();
    }
    clearInfo();
    showError(`Failed to switch source: ${err.message}`);
    logDiagnostic(`Source switch failed: ${err.message}`, 'ERROR');
    // starting a capture stops the previous one first, so a failed switch can leave viewers with a frozen picture
    if (!cameraManager.currentStream && isStreamingRequested) {
      setTimeout(() => {
        recoverCaptureAfterFailedSwitch().catch(() => {});
      }, 0);
    }
  } finally {
    isSwitchingSource = false;
  }
}

// Room, PIN and transport mode belong to the running session; a change would only take effect after Stop.
function setSessionFieldsLocked(isLocked) {
  for (const field of [roomIdInput, accessPinInput, btnGenRoom, mediaModeSelect]) {
    if (field) {
      field.disabled = isLocked;
    }
  }
}

// Modified startSession to use selected source
async function startSession() {
  clearError();
  clearInfo();

  const pin = accessPinInput.value.trim();
  const roomId = roomIdInput.value.trim();

  if (!pin) {
    showError('Please enter an Access PIN.');
    return;
  }
  if (!roomId) {
    showError(themeText('Please enter or generate a Room ID.'));
    return;
  }

  setSessionFieldsLocked(true);
  isStreamingRequested = true;
  sessionGeneration += 1;
  const generation = sessionGeneration;
  activeRoomId = roomId;
  activePin = pin;
  activeSenderToken = loadSenderToken(roomId);
  isStudioSender = Boolean(streamParams.role === 'studio-sender' || streamParams.studio === '1');

  btnStart.disabled = true;
  btnStart.textContent = themeText('⏳ Starting...');
  updateStatus('connecting', themeText('Starting capture...'));
  logDiagnostic('Requesting camera permissions...');

  let stream = null;
  try {
    const sourceChoice = sourceSelect ? sourceSelect.value : 'webcam';
    stream = await obtainStreamForCurrentSource();
    if (!isCurrentSession(generation)) {
      discardStaleStream(stream);
      return;
    }

    if (sourceChoice === 'webcam') {
      cleanupSourceVideoElement();
    }
    lastSuccessfulSource = sourceChoice;

    localVideo.srcObject = stream;
    videoOverlay.style.display = 'none';
    await localVideo.play().catch(() => {});
    if (!isCurrentSession(generation)) {
      discardStaleStream(stream);
      return;
    }

    // Store stream in cameraManager for compatibility with downstream code
    cameraManager.currentStream = stream;
    


if (viewerPeers.size > 0) {
  for (const [viewerId, peer] of viewerPeers.entries()) {
    if (peer.peerConnection) {
      const senders = peer.peerConnection.getSenders();
      // Replace video track if present
      const videoTrack = stream.getVideoTracks()[0];
      if (videoTrack) {
        const videoSender = senders.find(s => s.track && s.track.kind === 'video');
        if (videoSender) {
          videoTrack.contentHint = getContentHintForCurrentSource();
          videoSender.replaceTrack(videoTrack).then(() => {
            return applyViewerQualityPriority(viewerId, peer, { armGrace: true });
          }).catch(err => {
            logDiagnostic(`[MEDIA:${viewerId}] Failed to replace video track: ${err.message}`, 'WARN');
          });
        } else {
          peer.addTrack(videoTrack, stream);
        }
      }
      // Replace audio track if present
      const audioTrack = stream.getAudioTracks()[0];
      if (audioTrack) {
        const audioSender = senders.find(s => s.track && s.track.kind === 'audio');
        if (audioSender) {
          audioSender.replaceTrack(audioTrack).catch(err => {
            logDiagnostic(`[MEDIA:${viewerId}] Failed to replace audio track: ${err.message}`, 'WARN');
          });
        } else {
          peer.addTrack(audioTrack, stream);
        }
      }
    }
  }
}
    const videoTrack = stream.getVideoTracks()[0];
    let actualWidth = 0;
    let actualHeight = 0;
    let actualFps = 30;
    if (videoTrack) {
      const settings = videoTrack.getSettings ? videoTrack.getSettings() : {};
      actualWidth = settings.width || localVideo.videoWidth || 0;
      actualHeight = settings.height || localVideo.videoHeight || 0;
      actualFps = Math.round(settings.frameRate || 30);
      logDiagnostic(`Camera capture active: ${actualWidth}x${actualHeight} @ ${actualFps} FPS (${videoTrack.label || 'Default Camera'}).`, 'INFO');
    } else {
      logDiagnostic('Camera capture started.', 'INFO');
    }

    await applyCurrentFocusSettings();
    if (!isCurrentSession(generation)) {
      discardStaleStream(stream);
      return;
    }
    updateHardwareCapabilitiesUI();
    wakeLockController.request().catch(() => {});

    updateVitals({
      fps: actualFps,
      resolution: (actualWidth && actualHeight) ? `${actualWidth} × ${actualHeight}` : null,
      viewers: 0,
      path: currentMediaMode === 'tunnel-relay' ? 'tunnel-relay' : '--'
    });

    if (appWorkspace) {
      appWorkspace.classList.add('streaming-active');
    }
    const senderVideoHud = document.getElementById('senderVideoHud');
    if (senderVideoHud) {
      senderVideoHud.style.display = 'flex';
    }
    if (btnToggleFacing) {
      btnToggleFacing.style.display = 'none';
    }
    btnStart.style.display = 'none';
    btnStop.style.display = 'inline-flex';
    btnStop.disabled = false;

    if (btnToggleSetup) {
      btnToggleSetup.style.display = 'inline-flex';
      setSetupCollapsed(window.innerWidth <= 768);
    }

    // Once permission is granted, populate detailed device labels if available
    await populateCameraDevices();
    if (!isCurrentSession(generation)) {
      discardStaleStream(stream);
      return;
    }
  } catch (err) {
    if (generation !== sessionGeneration) {
      return; // cancelled while the camera was opening: stopSession() already reset the page
    }
    // Capture failed: this page is not streaming. Leaving the flag set made a later tab-focus or "online" event rejoin the
    // room as a sender with no media (viewers saw a black stream).
    isStreamingRequested = false;
    updateStatus('error', 'Camera Error');
    if (sourceSelect && sourceSelect.value !== 'webcam') {
      updateStatus('error', 'Could not start');
    }
    setSessionFieldsLocked(false);
    showError(err.message);
    logDiagnostic(`Camera capture failed: ${err.message}`, 'ERROR');
    const senderVideoHudCatch = document.getElementById('senderVideoHud');
    if (senderVideoHudCatch) {
      senderVideoHudCatch.style.display = 'none';
    }
    updateSourceInputsVisibility();
    btnStart.disabled = false;
    btnStart.textContent = themeText('Start Streaming');
    btnStart.style.display = 'inline-flex';
    btnStop.style.display = 'none';
    return;
  }

  currentRoomId = roomId;
  currentMediaMode = mediaModeSelect ? mediaModeSelect.value : 'webrtc';

  // Initialize Socket.IO connection
  ensureSocket();

  startWatchdog();

  const role = isStudioSender ? 'studio-sender' : 'sender';
  logDiagnostic(`Joining room "${roomId}" as ${role} [mode: ${currentMediaMode}]...`);
  updateStatus('connecting', themeText('Joining Room...'));

  // A stored token means this tab already owned the room: replace its former connection if the server still lists it.
  const canReclaimRoom = Boolean(activeSenderToken);
  socket.emit('room:join', { roomId, role, pin, mediaMode: currentMediaMode, reconnect: canReclaimRoom, senderToken: activeSenderToken, displayName: getChatManager().username, isManual: true }, async (response) => {
    if (!isCurrentSession(generation)) {
      return; // stopped before the answer arrived; stopSession() has already left the room
    }
    if (!response || !response.success) {
      const errMsg = response ? response.error : themeText('Connection to room failed');
      if (response && response.code === 'SENDER_BUSY' && await takeRoomBackFromBackgroundService(generation)) {
        if (isCurrentSession(generation)) {
          updateStatus('connecting', themeText('Taking the room back...'));
          scheduleAutoRejoin(1000);
        }
        return;
      }
      if (!isCurrentSession(generation) || stopOnPermanentJoinError(response)) {
        return;
      }
      showError(errMsg);
      logDiagnostic(`Join failed: ${errMsg}. Will automatically retry in 3 seconds...`, 'WARN');
      updateStatus('connecting', `Join failed (${errMsg}) - Retrying...`);
      scheduleAutoRejoin(3000);
      return;
    }

    hasJoinedRoom = true;
    if (autoRejoinTimer) {
      // Left over from a slow first connection: rejoining now would only disconnect and re-offer every viewer.
      clearTimeout(autoRejoinTimer);
      autoRejoinTimer = null;
    }
    rememberSenderToken(roomId, response.senderToken);
    seedViewerQuality(response);
    logDiagnostic(`Joined room "${roomId}" as ${role} [mode: ${response.mediaMode}].`);
    getChatManager().setSocket(socket);
    getChatManager().setRoom(roomId, role);
    broadcastBatteryToViewers();

    showSharePanels(roomId, pin);
    adoptController(response.controlState);

    if (controlToggle && controlToggle.checked) {
      probeControlHelper(true);
      requestControlEnable(true);
    }
    updateControlUIState(response.controlState);

    if (currentMediaMode === 'tunnel-relay') {
      logDiagnostic('Operating in Mode B: Experimental zrok-tunneled binary video.');
      if (response.hasPeer) {
        updateStatus('live', themeText('Live (zrok Tunnel Relay)'));
        startTunnelFrameLoop();
      } else {
        updateStatus('waiting', themeText('Waiting for viewers...'));
        logDiagnostic('Waiting for viewer to connect in tunnel mode.');
      }
    } else {
      if (response.hasPeer) {
        updateStatus('connecting', themeText('Viewers present. Connecting WebRTC...'));
        const peerList = response.peerSocketIds || (response.peerSocketId ? [response.peerSocketId] : []);
        for (const pId of peerList) {
          await initiateWebRtcConnectionForViewer(pId);
        }
      } else {
        updateStatus('waiting', themeText('Waiting for viewers...'));
        logDiagnostic('Waiting for viewer or Python consumer to connect.');
      }
    }
  });
}

// Everything the owner hands out once the room is joined; also needed when only a retry of the first join succeeds.
function showSharePanels(roomId, pin) {
  updateViewerShareCard(roomId, pin);
  showLocalViewerLink(roomId);

  const streamUrl = `${window.location.origin}/stream/${roomId}?pin=${encodeURIComponent(pin)}`;
  if (pythonStreamUrl) {
    pythonStreamUrl.value = streamUrl;
  }
  if (pythonLinkCard) {
    pythonLinkCard.style.display = 'block';
  }
  logDiagnostic(`Python stream available at: ${streamUrl} (frames are uploaded only while a client is connected to it)`);
}

async function rejoinRoomAsSender() {
  if (!isStreamingRequested || !activeRoomId || !activePin) {
    return;
  }
  if (isRejoining) {
    return;
  }

  if (autoRejoinTimer) {
    clearTimeout(autoRejoinTimer);
    autoRejoinTimer = null;
  }

  isRejoining = true;
  const generation = sessionGeneration;

  // 1. Ensure socket exists and is connected
  if (!socket) {
    socket = io();
    setupSocketListeners();
  }

  if (!socket.connected) {
    logDiagnostic('[AutoReconnect] Socket not connected yet. Waiting for socket connect event...', 'INFO');
    socket.connect();
    isRejoining = false;
    scheduleAutoRejoin(3000); // the connect event only rejoins once a first join was acknowledged
    return;
  }

  // 2. Ensure camera stream is still active
  const hasLiveVideoTrack = cameraManager.currentStream &&
    cameraManager.currentStream.getVideoTracks().some((t) => t.readyState === 'live');
  if (!hasLiveVideoTrack && (!sourceSelect || sourceSelect.value === 'webcam')) {
    logDiagnostic('[AutoReconnect] Camera capture ended or interrupted while backgrounded; re-acquiring capture...', 'WARN');
    try {
      await applyDynamicSourceChange();
    } catch (err) {
      logDiagnostic(`[AutoReconnect] Failed to re-acquire camera: ${err.message}`, 'WARN');
    }
    if (!isCurrentSession(generation)) {
      return; // stopped while the camera was reopening: joining now would leave a sender nobody can stop
    }
    if (!socket || !socket.connected) {
      isRejoining = false;
      scheduleAutoRejoin(2000);
      return;
    }
  }

  // 3. Clear stale viewer peer connections
  for (const peer of viewerPeers.values()) {
    try {
      peer.close();
    } catch {
      // Ignore
    }
  }
  viewerPeers.clear();
  pendingCandidatesByViewer.clear();

  updateStatus('connecting', themeText('Rejoining room...'));
  logDiagnostic(`[AutoReconnect] Automatically re-joining room "${activeRoomId}"...`, 'INFO');

  const role = isStudioSender ? 'studio-sender' : 'sender';
  const joinPayload = {
    displayName: getChatManager().username,
    roomId: activeRoomId,
    role,
    pin: activePin,
    mediaMode: currentMediaMode,
    reconnect: true,
    senderToken: activeSenderToken
  };

  // Socket.IO never calls the acknowledgement of an emit that was sent just before the connection dropped, which used to
  // leave isRejoining set forever and every later rejoin silently ignored. A timeout turns that into a normal failure.
  socket.timeout(8000).emit('room:join', joinPayload, async (timeoutError, response) => {
    if (!isCurrentSession(generation)) {
      return;
    }
    isRejoining = false;
    if (timeoutError) {
      response = null;
    }

    if (!response || !response.success) {
      const errMsg = response ? response.error : themeText('Connection to room failed');
      if (response && response.code === 'SENDER_BUSY' && await takeRoomBackFromBackgroundService(generation)) {
        if (isCurrentSession(generation)) {
          scheduleAutoRejoin(1000);
        }
        return;
      }
      if (!isCurrentSession(generation) || stopOnPermanentJoinError(response)) {
        return;
      }
      logDiagnostic(`[AutoReconnect] Rejoin room failed: ${errMsg}. Retrying in 3 seconds...`, 'WARN');
      updateStatus('connecting', `Reconnecting (${errMsg})...`);
      scheduleAutoRejoin(3000);
      return;
    }

    hasJoinedRoom = true;
    rememberSenderToken(activeRoomId, response.senderToken);
    seedViewerQuality(response);
    adoptController(response.controlState);
    if (controlToggle && controlToggle.checked && !(response.controlState && response.controlState.enabled)) {
      // The server forgets remote control when it notices the sender leaving; this page still shows it as switched on.
      requestControlEnable(true, { keepSessionPin: true });
    }
    updateControlUIState(response.controlState);
    clearError();
    showSharePanels(activeRoomId, activePin);
    logDiagnostic(`[AutoReconnect] Successfully rejoined room "${activeRoomId}" as ${role} [mode: ${response.mediaMode}].`, 'INFO');
    getChatManager().setSocket(socket);
    getChatManager().setRoom(activeRoomId, role);
    showInfo(themeText('✓ Stream reconnected to room'), 2500);

    socket.emit('stream:state', { state: 'live' });

    if (currentMediaMode === 'tunnel-relay') {
      if (response.hasPeer) {
        updateStatus('live', themeText('Live (zrok Tunnel Relay)'));
        startTunnelFrameLoop();
      } else {
        updateStatus('waiting', themeText('Waiting for viewers...'));
        logDiagnostic('Waiting for viewer to connect in tunnel mode.');
      }
    } else {
      if (response.hasPeer) {
        updateStatus('connecting', themeText('Viewers present. Connecting WebRTC...'));
        const peerList = response.peerSocketIds || (response.peerSocketId ? [response.peerSocketId] : []);
        for (const pId of peerList) {
          await initiateWebRtcConnectionForViewer(pId);
        }
      } else {
        updateStatus('waiting', themeText('Waiting for viewers...'));
        logDiagnostic('Waiting for viewer or Python consumer to connect.');
      }
    }
  });
}

function scheduleAutoRejoin(delayMs = 3000) {
  if (!isStreamingRequested) {
    return;
  }
  if (autoRejoinTimer) {
    clearTimeout(autoRejoinTimer);
  }
  autoRejoinTimer = setTimeout(() => {
    rejoinRoomAsSender();
  }, delayMs);
}

function startWatchdog() {
  stopWatchdog();
  watchdogInterval = setInterval(async () => {
    if (!isStreamingRequested) {
      stopWatchdog();
      return;
    }

    // Check socket connection
    if (!socket || !socket.connected) {
      logDiagnostic('[Watchdog] Socket disconnected while streaming active. Reconnecting...', 'INFO');
      if (socket) {
        socket.connect();
      } else {
        rejoinRoomAsSender();
      }
      return;
    }

    // Refresh Screen WakeLock
    wakeLockController.request().catch(() => {});

    // Check camera track health
    const stream = cameraManager.currentStream;
    if (stream && (!sourceSelect || sourceSelect.value === 'webcam')) {
      const liveTracks = stream.getVideoTracks().filter((t) => t.readyState === 'live');
      if (liveTracks.length === 0 && !isSwitchingSource) {
        logDiagnostic('[Watchdog] Video track ended. Re-acquiring camera...', 'WARN');
        try {
          await applyDynamicSourceChange();
        } catch (err) {
          logDiagnostic(`[Watchdog] Camera recovery failed: ${err.message}`, 'WARN');
        }
      }
    }
  }, 5000);
}

function stopWatchdog() {
  if (watchdogInterval) {
    clearInterval(watchdogInterval);
    watchdogInterval = null;
  }
}




async function showLocalViewerLink(roomId) {
  if (!localViewerCard || !localViewerLink) {
    return;
  }
  const localOrigin = await fetchLocalServerOrigin();
  if (!localOrigin || roomId !== currentRoomId) {
    return;
  }
  const modeParam = currentMediaMode === 'tunnel-relay' ? '&mode=tunnel-relay' : '';
  const localViewerUrl = `${localOrigin}/viewer?room=${encodeURIComponent(roomId)}${modeParam}`;
  localViewerLink.href = localViewerUrl;
  localViewerLink.textContent = localViewerUrl;
  if (localViewerLinkInput) {
    localViewerLinkInput.value = localViewerUrl;
  }
  localViewerCard.style.display = 'block';
  if (!isLocalHostname(window.location.hostname)) {
    logDiagnostic('[HINT] Open the viewer on the PC via the localhost link above so only the phone page and signaling use zrok.', 'INFO');
  }
}

const viewerPeers = new Map(); // viewerId -> WebRtcPeer
const pendingCandidatesByViewer = new Map(); // viewerId -> Array of candidates

function getConnectedViewerCount() {
  let count = 0;
  for (const peer of viewerPeers.values()) {
    if (peer.peerConnection && (peer.peerConnection.connectionState === 'connected' || peer.peerConnection.iceConnectionState === 'connected' || peer.peerConnection.iceConnectionState === 'completed')) {
      count++;
    }
  }
  return count;
}

function viewerPeerCountForTunnel() {
  return roomViewerCount === null ? 1 : roomViewerCount;
}

function updateStreamingStatus() {
  const count = getConnectedViewerCount();
  const total = viewerPeers.size;
  if (count > 0) {
    updateStatus('live', themeText('Live ({0} viewer{1})', count, count > 1 ? 's' : ''));
    socket.emit('stream:state', { state: 'live' });
  } else if (total > 0) {
    updateStatus('connecting', themeText('Connecting ({0} viewer{1})...', total, total > 1 ? 's' : ''));
  } else {
    updateStatus('waiting', themeText('Waiting for viewers...'));
    setPathIndicator(null);
    lastLoggedPathKind = null;
  }
  updateVitals({ viewers: count });
}

// Viewers whose peer connection gathered a Chrome mDNS-obfuscated host candidate on this sender (used to explain ICE failures).
const viewerPeerHidesLanAddress = new Set();

function createSenderPeerForViewer(viewerId, iceServers) {
  if (viewerPeers.has(viewerId)) {
    const existing = viewerPeers.get(viewerId);
    existing.close();
    viewerPeers.delete(viewerId);
  }

  logDiagnostic(`[P2P] Initializing RTCPeerConnection for viewer ${viewerId}...`, 'INFO');

  const peer = new WebRtcPeer({
    iceServers,
    onIceCandidate: (candidate) => {
      if (candidate) {
        if (candidate.type === 'host' && /\.local/.test(candidate.candidate)) {
          viewerPeerHidesLanAddress.add(viewerId);
        }
        logDiagnostic(`[ICE:${viewerId}] Local candidate gathered: ${parseCandidateSummary(candidate)}`, 'INFO');
        socket.emit('webrtc:ice-candidate', {
          candidate: candidate.candidate,
          sdpMid: candidate.sdpMid,
          sdpMLineIndex: candidate.sdpMLineIndex,
          targetId: viewerId
        });
      } else {
        logDiagnostic(`[ICE:${viewerId}] Local candidate gathering finished (null end-of-candidates).`, 'INFO');
      }
    },
    onIceCandidateError: (event) => {
      logDiagnostic(`[ICE:${viewerId}] Candidate error (${event.errorCode}): ${event.errorText || 'STUN/TURN query error'} at ${event.url || 'host'}`, 'WARN');
    },
    onIceGatheringStateChange: (state) => {
      logDiagnostic(`[ICE:${viewerId}] Gathering state changed to: ${state}`, 'INFO');
    },
    onSignalingStateChange: (state) => {
      logDiagnostic(`[SDP:${viewerId}] Signaling state changed to: ${state}`, 'INFO');
    },
    onConnectionStateChange: (state) => {
      logDiagnostic(`[P2P:${viewerId}] Peer connection state: ${state}`, 'INFO');
      updateStreamingStatus();
      if (state === 'connected') {
        applyViewerQualityPriority(viewerId, peer, { armGrace: true });
        failedRepairAttempts.delete(viewerId);
        scheduleDiagnosticSnapshots(viewerId, peer);
        startStatsPolling();
      } else if (state === 'failed') {
        logDiagnostic(`[P2P:${viewerId}] Connection failed.`, 'ERROR');
        scheduleFailedViewerRepair(viewerId, peer);
        if (viewerPeerHidesLanAddress.has(viewerId)) {
          const flagUrl = mdnsController ? mdnsController.browserInfo.flagUrl : 'chrome://flags/#enable-webrtc-hide-local-ips-with-mdns';
          logDiagnostic(`[DIAGNOSIS:${viewerId}] Browser conceals its LAN IP behind an mDNS name (*.local). Viewers on mobile phones cannot reach this stream. Fix: Open ${flagUrl}, set "Anonymize local IPs exposed by WebRTC" to Disabled, and relaunch your browser.`, 'WARN');
          const banner = document.getElementById('mdnsWarningBanner');
          if (banner) {
            banner.style.display = 'block';
          }
        }
      }
    },
    onIceConnectionStateChange: (state) => {
      logDiagnostic(`[ICE:${viewerId}] ICE Connection State: ${state}`, 'INFO');
      if (state === 'connected' || state === 'completed') {
        logDiagnostic(`[ICE:${viewerId}] ✓ WebRTC media connection established successfully!`, 'INFO');
        updateStreamingStatus();
      } else if (state === 'failed') {
        logDiagnostic(`[ICE:${viewerId}] ❌ ICE connection failed! Direct P2P media could not connect.`, 'ERROR');
        logDiagnostic('[DIAGNOSIS] Most likely causes on the same Wi-Fi:', 'WARN');
        logDiagnostic('1. Router "AP / client isolation" (or a guest network) blocks phone-to-PC traffic.', 'WARN');
        logDiagnostic('2. Windows Firewall blocks inbound UDP for the viewer browser (Wi-Fi profile set to Public).', 'WARN');
        logDiagnostic('3. A VPN or virtual adapter on the PC hides the real LAN route.', 'WARN');
        logDiagnostic('LAST RESORT: switch Transport Mode to "Fallback - Video through zrok" (Mode B). It works anywhere but consumes zrok quota.', 'INFO');
      }
    },
    onControlInput: (inputEvent) => {
      // Clipboard chunks are relayed to the helper under their own lease rules and never reach the input whitelist below.
      if (inputEvent && (inputEvent.type === ClipboardMessageType || inputEvent.type === ClipboardSubscribeType)) {
        handleViewerClipboardMessage(inputEvent, viewerId);
        return;
      }
      if (!controlToggle || !controlToggle.checked) {
        return;
      }
      if (!activeControllerId || activeControllerId !== viewerId) {
        logDiagnostic(`[CONTROL:${viewerId}] Blocked control input: viewer is not active controller lease holder (active=${activeControllerId}).`, 'WARN');
        return;
      }
      forwardInputToLocalHelper(inputEvent);
    },
    onControlChannelStateChange: (state) => {
      logDiagnostic(`[CONTROL:${viewerId}] DataChannel state: ${state}`, 'INFO');
    }
  });

  peer.createPeerConnection();
  peer.createControlDataChannel();

  // Add captured tracks
    // Add captured tracks and enforce full‑resolution encoding
    if (cameraManager.currentStream) {
      cameraManager.currentStream.getTracks().forEach((track) => {
        logDiagnostic(`[MEDIA:${viewerId}] Added local ${track.kind} track to peer (${track.label || 'camera'}).`, 'INFO');
        const sender = peer.addTrack(track, cameraManager.currentStream);
        if (track.kind === 'video') {
          track.contentHint = getContentHintForCurrentSource();
        }
        if (track.kind === 'video' && sender) {
          encoderEvaluatedViewers.delete(viewerId);
          const preferredMime = getPreferredVideoMime();
          if (preferredMime && peer.preferVideoCodec(preferredMime)) {
            logDiagnostic(`[ENCODER:${viewerId}] Offering ${preferredMime.replace('video/', '')} first (GPU encode when available), other codecs kept as fallback.`, 'INFO');
          }
          applyViewerQualityPriority(viewerId, peer);
        }
      });
    }

  // Flush any remote candidates that arrived before peer was ready for this viewer
  const queuedCandidates = pendingCandidatesByViewer.get(viewerId);
  if (queuedCandidates && queuedCandidates.length > 0) {
    logDiagnostic(`[ICE:${viewerId}] Flushing ${queuedCandidates.length} queued remote candidate(s)...`, 'INFO');
    while (queuedCandidates.length > 0) {
      const cand = queuedCandidates.shift();
      peer.addIceCandidate(cand);
    }
  }

  viewerPeers.set(viewerId, peer);
  return peer;
}

async function initiateWebRtcConnectionForViewer(viewerId) {
  logDiagnostic(`[SDP] Creating WebRTC offer for viewer ${viewerId}...`, 'INFO');
  const generation = sessionGeneration;
  const iceServers = await fetchIceServers();
  await hardwareH264Detection;
  if (!isCurrentSession(generation)) {
    return;
  }
  const peer = createSenderPeerForViewer(viewerId, iceServers);

  try {
    const offer = await peer.createOffer();
    if (viewerPeers.get(viewerId) !== peer) {
      return; // replaced or closed meanwhile; a second offer from the old connection would confuse the viewer
    }
    logDiagnostic(`[SDP] Local SDP offer created for ${viewerId}. Emitting via Socket.IO...`, 'INFO');
    socket.emit('webrtc:offer', {
      sdp: offer.sdp,
      type: offer.type,
      targetId: viewerId
    });
    logDiagnostic(`[SDP] Sent SDP offer to viewer ${viewerId}.`, 'INFO');
  } catch (err) {
    logDiagnostic(`[SDP:${viewerId}] Error creating offer: ${err.message}`, 'ERROR');
  }
}

// Hides the viewer roster once this sender leaves the room.
function resetViewersCard() {
  const viewersCard = document.getElementById('viewersCard');
  if (viewersCard) {
    viewersCard.style.display = 'none';
  }
}

function ensureSocket() {
  if (typeof io !== 'function') {
    return null;
  }
  if (!socket) {
    socket = io();
    setupSocketListeners();
  } else if (!socket.connected) {
    socket.connect();
  }
  if (socket) {
    getChatManager().setSocket(socket);
  }
  return socket;
}

function setupSocketListeners() {
  socket.on('connect', () => {
    logDiagnostic(`[SOCKET] Connected to signaling server (ID: ${socket.id})`, 'INFO');
    // The very first connect is already covered by startSession()'s room:join; rejoining here would send every viewer two offers.
    if (isStreamingRequested && activeRoomId && hasJoinedRoom) {
      logDiagnostic(`[AutoReconnect] Socket connected while streaming active. Automatically rejoining room "${activeRoomId}"...`, 'INFO');
      rejoinRoomAsSender();
    }
    if (!isStreamingRequested) {
      updateStatus('stopped', themeText('Stopped'));
    }
  });

  socket.on('disconnect', (reason) => {
    logDiagnostic(`[SOCKET] Disconnected from signaling server (${reason})`, 'WARN');
    isRejoining = false;
    stopStatsPolling();
    releaseHostInputs(); // the direct connections end below, so nobody could lift a held key any more
    if (isStreamingRequested) {
      logDiagnostic(`[AutoReconnect] Unexpected disconnection (${reason}). Auto-reconnecting in background...`, 'WARN');
      updateStatus('connecting', 'Connection Lost - Reconnecting...');
      for (const peer of viewerPeers.values()) {
        try { peer.close(); } catch {}
      }
      viewerPeers.clear();
      pendingCandidatesByViewer.clear();
      scheduleAutoRejoin(2000);
    } else {
      updateStatus('disconnected', 'Server Disconnected');
    }
  });

  socket.on('room:expelled', (data) => {
    const isRoomClosed = Boolean(data && data.reason === 'room-closed');
    logDiagnostic(isRoomClosed ? '[ROOM] The super admin closed this room.' : '[ROOM] The super admin removed this sender.', 'WARN');
    const expelledSocket = socket;
    stopSession();
    expelledSocket.off(); // also drops the sender:evicted that follows for the native helper
    expelledSocket.disconnect();
    socket = null;
    updateStatus('stopped', themeText(isRoomClosed ? 'Room closed' : 'Removed'));
    showError(themeText(isRoomClosed ? 'The super admin closed this room.' : 'The super admin removed you from this room.'));
  });

  socket.on('sender:evicted', () => {
    logDiagnostic('[ROOM] Another sender took over this room. Stopping this sender to avoid a reconnect loop.', 'WARN');
    const evictedSocket = socket;
    stopSession();
    if (evictedSocket) {
      evictedSocket.off();
      evictedSocket.disconnect();
    }
    socket = null;
    if (finishHandover) {
      finishHandover();
      return;
    }
    showError(themeText('Another sender joined this room and replaced this one. Close the other sender page, or use a different Room ID, then press Start again.'));
  });

  socket.on('connect_error', (err) => {
    logDiagnostic(`[SOCKET] Connection error: ${err.message}`, 'ERROR');
    if (isStreamingRequested) {
      updateStatus('connecting', 'Reconnecting to Server...');
      scheduleAutoRejoin(3000);
    }
  });

  socket.on('mjpeg:demand', (data) => {
    if (data && data.active) {
      logDiagnostic('[MJPEG] Python/HTTP consumer connected - uploading JPEG frames.', 'INFO');
      startMjpegFrameLoop();
    } else {
      logDiagnostic('[MJPEG] No Python/HTTP consumer - frame upload paused.', 'INFO');
      stopMjpegFrameLoop();
    }
  });

  socket.on('room:participants', (payload) => {
    if (!isStreamingRequested) {
      return; // sent just before this page left the room
    }
    const viewersCard = document.getElementById('viewersCard');
    const viewersRoster = document.getElementById('viewersRoster');
    const viewersCount = document.getElementById('viewersCount');
    const viewerCount = renderRoster(viewersRoster, payload, socket.id, 'sender');
    roomViewerCount = viewerCount;
    if (currentMediaMode === 'tunnel-relay' && viewerCount > 0) {
      updateVitals({ viewers: viewerCount });
    }
    if (viewersCount) {
      viewersCount.textContent = String(viewerCount);
    }
    if (viewersCard) {
      viewersCard.style.display = 'block';
    }
  });

  socket.on('peer:joined', async (data) => {
    if (!isStreamingRequested) {
      return; // sent just before this page left the room
    }
    const joinedId = data.peerId;
    broadcastBatteryToViewers();
    logDiagnostic(`[ROOM] Viewer joined (${joinedId}) [mode: ${data.mediaMode || currentMediaMode}].`, 'INFO');
    if (currentMediaMode === 'tunnel-relay') {
      updateStatus('live', themeText('Live (zrok Tunnel Relay)'));
      if (!tunnelInterval || !statsInterval) {
        startTunnelFrameLoop();
      }
    } else {
      if (isRejoining) {
        // Rejoining is in progress; the rejoin callback will initiate the WebRTC connection
        // after it completes. Initiating here would create a duplicate-offer race condition.
        logDiagnostic('[ROOM] Viewer joined while rejoin is in progress; WebRTC will be initiated by the rejoin callback.', 'INFO');
        return;
      }
      updateStatus('connecting', themeText('Viewer Joined. Connecting WebRTC...'));
      await initiateWebRtcConnectionForViewer(joinedId);
    }
  });

  socket.on('webrtc:offer', async (data) => {
    const senderId = data.senderId;
    logDiagnostic(`[SDP] Received SDP offer from receiver ${senderId || 'unknown'}. Creating answer...`, 'INFO');
    const iceServers = await fetchIceServers();
    const peer = createSenderPeerForViewer(senderId || 'default', iceServers);

    try {
      const answer = await peer.handleOffer(data);
      socket.emit('webrtc:answer', {
        sdp: answer.sdp,
        type: answer.type,
        targetId: senderId
      });
      logDiagnostic(`[SDP] Sent SDP answer to receiver ${senderId || 'unknown'}.`, 'INFO');
    } catch (err) {
      logDiagnostic(`[SDP] Error answering offer: ${err.message}`, 'ERROR');
    }
  });

  socket.on('webrtc:answer', async (data) => {
    const viewerId = data.senderId;
    logDiagnostic(`[SDP] Received SDP answer from viewer ${viewerId || 'default'}. Setting remote description...`, 'INFO');
    let peer = viewerId ? viewerPeers.get(viewerId) : null;
    if (!peer && viewerPeers.size === 1) {
      peer = viewerPeers.values().next().value;
    }

    if (peer) {
      try {
        await peer.handleAnswer(data);
        logDiagnostic(`[SDP] Remote description set successfully for viewer ${viewerId || 'default'}.`, 'INFO');
      } catch (err) {
        logDiagnostic(`[SDP] Error setting remote answer: ${err.message}`, 'ERROR');
      }
    } else {
      logDiagnostic('[SDP] Warning: received answer but no peer connection active for this viewer.', 'WARN');
    }
  });

  socket.on('webrtc:ice-candidate', async (data) => {
    const viewerId = data.senderId;
    logDiagnostic(`[ICE] Received remote candidate from ${viewerId || 'default'}: ${parseCandidateSummary(data.candidate)}`, 'INFO');
    let peer = viewerId ? viewerPeers.get(viewerId) : null;
    if (!peer && viewerPeers.size === 1) {
      peer = viewerPeers.values().next().value;
    }

    if (peer) {
      await peer.addIceCandidate(data);
    } else {
      const key = viewerId || 'default';
      if (!pendingCandidatesByViewer.has(key)) {
        pendingCandidatesByViewer.set(key, []);
      }
      pendingCandidatesByViewer.get(key).push(data);
      logDiagnostic(`[ICE] Queued remote candidate for viewer ${key}: ${parseCandidateSummary(data.candidate)}`, 'INFO');
    }
  });

  socket.on('viewer:quality-priority', async (data) => {
    if (!data || !data.viewerId || !isQualityMode(data.mode)) {
      return;
    }
    if (viewerQualityPriority.get(data.viewerId) === data.mode) {
      return;
    }
    viewerQualityPriority.set(data.viewerId, data.mode);
    logDiagnostic(`[ROOM] Viewer ${data.viewerId} requested constant ${describeQualityMode(data.mode)}.`, 'INFO');
    const peer = viewerPeers.get(data.viewerId);
    if (peer) {
      await applyViewerQualityPriority(data.viewerId, peer, { armGrace: true });
    }
  });

  socket.on('peer:left', (data) => {
    if (!isStreamingRequested) {
      return; // stopSession() has already cleaned up
    }
    const leftId = data ? data.peerId : null;
    logDiagnostic(`[ROOM] Viewer ${leftId || ''} left the room.`, 'INFO');

    if (leftId) {
      if (viewerPeers.has(leftId)) {
        viewerPeers.get(leftId).close();
        viewerPeers.delete(leftId);
      }
      pendingCandidatesByViewer.delete(leftId);
      viewerQualityPriority.delete(leftId);
      viewerAbrState.delete(leftId);
      encoderEvaluatedViewers.delete(leftId);
      failedRepairAttempts.delete(leftId);
    } else {
      // Clear all
      for (const peer of viewerPeers.values()) {
        peer.close();
      }
      viewerPeers.clear();
      pendingCandidatesByViewer.clear();
      viewerQualityPriority.clear();
      viewerAbrState.clear();
      encoderEvaluatedViewers.clear();
    }

    if (currentMediaMode === 'tunnel-relay' && roomViewerCount > 0) {
      updateStatus('live', themeText('Live (zrok Tunnel Relay)'));
      return;
    }
    updateStreamingStatus();
    if (viewerPeers.size === 0) {
      stopStatsPolling();
    }
  });

  socket.on('room:error', (data) => {
    showError(data.message);
    logDiagnostic(`[ROOM] Signaling error: ${data.message}`, 'ERROR');
  });

  socket.on('intercom:message', (data) => {
    logDiagnostic(`[INTERCOM] Received message from viewer: ${data.message}`, 'INFO');
    playIntercomChime();
    showInfo(themeText('🔔 Intercom chime from viewer!'), 3500);
  });

  socket.on('control:controller-joined', (data) => {
    logDiagnostic(`[CONTROL] Controller joined: ${data.controllerId} (reconnected: ${Boolean(data.reconnected)})`, 'INFO');
    if (activeControllerId && activeControllerId !== data.controllerId) {
      releaseHostInputs(); // the same viewer on a new connection; what it held on the old one is never lifted
    }
    activeControllerId = data.controllerId;
    if (isHelperLost) {
      announceHelperState(false);
    }
    clipboardControllerOnline = true;
    reconcileClipboardSubscription();
    updateControlUIState({
      hasController: true,
      controllerId: data.controllerId,
      inGrace: false
    });
    if (!data.reconnected) {
      // Whoever sits at this PC must notice it and find Revoke Control at once.
      showToast(themeText('A viewer now controls this PC.'), 'info');
      setSetupCollapsed(false);
      const advancedSettingsSection = document.getElementById('advancedSettingsSection');
      if (advancedSettingsSection) {
        advancedSettingsSection.open = true;
      }
    }
    probeControlHelper(true);
  });

  socket.on('control:controller-left', (data) => {
    logDiagnostic(`[CONTROL] Controller left: ${data.controllerId} (${data.reason})`, 'INFO');
    releaseHostInputs();
    if (activeControllerId === data.controllerId) {
      activeControllerId = null;
    }
    if (activeControllerId === null) {
      clipboardControllerOnline = false;
    }
    reconcileClipboardSubscription();
    updateControlUIState({
      hasController: false,
      controllerId: null,
      inGrace: false
    });
  });

  socket.on('control:controller-disconnected', (data) => {
    logDiagnostic(`[CONTROL] Controller disconnected: ${data.controllerId} (inGrace: ${Boolean(data.inGrace)})`, 'WARN');
    releaseHostInputs();
    if (data.controllerId === activeControllerId) {
      clipboardControllerOnline = false;
      reconcileClipboardSubscription();
    }
    updateControlUIState({
      hasController: true,
      controllerId: data.controllerId,
      inGrace: Boolean(data.inGrace)
    });
  });

  socket.on('control:state', (data) => {
    if (data.enabled && data.senderId && data.senderId !== socket.id) {
      return; // another camera of this studio room is the PC under control
    }
    if (typeof data.enabled === 'boolean' && controlToggle) {
      controlToggle.checked = data.enabled;
    }
    if (data.controllerId !== undefined) {
      activeControllerId = data.controllerId;
    } else if (data.hasController === false) {
      activeControllerId = null;
    }
    if (data.enabled === false || data.hasController === false) {
      releaseHostInputs();
    }
    if (data.hasController === false) {
      clipboardControllerOnline = false;
    } else if (data.hasController === true && data.controllerId) {
      clipboardControllerOnline = true;
    }
    reconcileClipboardSubscription();
    updateControlUIState(data);
    if (data.enabled) {
      probeControlHelper(true);
    }
  });

  // Controller -> helper clipboard through the server; the server only relays it from the active controller of this room.
  socket.on('clipboard:sync', (data) => {
    handleViewerClipboardMessage(data ? data.msg : null, data ? data.controllerId : null);
  });

  socket.on('control:input', (data) => {
    const inputEvent = data && data.event ? data.event : data;
    const controllerId = data && data.controllerId ? data.controllerId : null;
    if (!controlToggle || !controlToggle.checked) {
      return;
    }
    if (controllerId && controllerId !== activeControllerId) {
      logDiagnostic(`[CONTROL] Blocked signaling input from non-leaseholder ${controllerId}.`, 'WARN');
      return;
    }
    if (!activeControllerId) {
      logDiagnostic('[CONTROL] Blocked signaling input: no active controller lease.', 'WARN');
      return;
    }
    if (data && data.injected === true) {
      // The server shares this PC with the helper and already delivered the event; replaying it would double every click.
      return;
    }
    forwardInputToLocalHelper(inputEvent);
  });

  socket.on('studio:activate', (data) => {
    const viewerId = data && data.viewerId;
    if (viewerId) {
      logDiagnostic(`[Studio] Activated as primary broadcast camera. Connecting to viewer ${viewerId}...`, 'INFO');
      initiateWebRtcConnectionForViewer(viewerId);
    }
  });
}

function playIntercomChime() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, ctx.currentTime);
    osc.frequency.setValueAtTime(587.33, ctx.currentTime + 0.15);
    gain.gain.setValueAtTime(0.25, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.45);
    osc.start(ctx.currentTime);
    osc.stop(ctx.currentTime + 0.45);
  } catch {
    // Non-fatal
  }
}

function startStatsPolling() {
  stopStatsPolling();
  statsInterval = setInterval(async () => {
    if (viewerPeers.size > 0) {
      let aggregatedFps = 0;
      let primaryPath = null;
      let primaryRtt = null;
      for (const [vId, peer] of viewerPeers.entries()) {
        const stats = await peer.getStatsReport();
        if (stats) {
          if (stats.framesPerSecond) {
            aggregatedFps = Math.max(aggregatedFps, stats.framesPerSecond);
          }
          if (stats.pathKind && !primaryPath) {
            primaryPath = stats.pathKind;
          }
          if (stats.rtt && !primaryRtt) {
            primaryRtt = stats.rtt;
          }
          evaluateVideoEncoder(vId, stats);
          if (stats.rtt) {
            logSenderStats('STATS', vId, peer, stats);
          }

          // Adaptive bitrate: a level change needs two consecutive RTT samples; only 'fps' viewers get a smaller picture
          const abrStep = stepAbr(getAbrState(vId), stats.rawRttMs);
          if (abrStep.changed) {
            const viewerMode = viewerQualityPriority.get(vId) || DefaultQualityMode;
            const ceilingBps = peer.qualityCeilingBps || getRecommendedBitrateHints(viewerMode).encodingMaxBitrateBps;
            const limits = getAbrLimits(abrStep.level, viewerMode, ceilingBps);
            await peer.applyBitrateLimit(limits.maxBitrateBps, limits.scaleResolutionDownBy);
            logDiagnostic(`[ABR:${vId}] RTT ${stats.rawRttMs} ms: ${abrStep.previousLevel} -> ${abrStep.level} (max ${(limits.maxBitrateBps / 1000000).toFixed(1)} Mbps, scale ${limits.scaleResolutionDownBy}).`, abrStep.level === AbrLevel.Ok ? 'INFO' : 'WARN');
            if (abrStep.level === AbrLevel.Ok) {
              await applyViewerQualityPriority(vId, peer, { armGrace: true });
            }
          }
        }
      }

      if (primaryPath) {
        setPathIndicator(primaryPath);
        if (primaryPath !== lastLoggedPathKind) {
          lastLoggedPathKind = primaryPath;
          const description = describePath(primaryPath);
          logDiagnostic(`[PATH] ${description ? description.text : primaryPath}`, primaryPath === 'lan' ? 'INFO' : 'WARN');
        }
      }

      updateVitals({
        fps: aggregatedFps ? Math.round(aggregatedFps) : null,
        resolution: (localVideo.videoWidth && localVideo.videoHeight) ? `${localVideo.videoWidth} × ${localVideo.videoHeight}` : null,
        path: primaryPath,
        viewers: getConnectedViewerCount(),
        rtt: primaryRtt
      });
    }
  }, 4000);
}

function stopStatsPolling() {
  if (statsInterval) {
    clearInterval(statsInterval);
    statsInterval = null;
  }
}

function startMjpegFrameLoop() {
  stopMjpegFrameLoop();
  // Capture frame every 66ms (~15 FPS), only while an HTTP/Python consumer is connected
  mjpegInterval = startBackgroundInterval(() => {
    if (!socket || !localVideo || !cameraManager.currentStream || localVideo.readyState < 2 || mjpegIsEncoding) {
      return;
    }

    const sourceWidth = localVideo.videoWidth || 640;
    const sourceHeight = localVideo.videoHeight || 480;
    const scale = Math.min(1, MjpegMaxWidth / sourceWidth);
    const videoWidth = Math.round(sourceWidth * scale);
    const videoHeight = Math.round(sourceHeight * scale);

    // Resize canvas if dimensions changed
    if (mjpegCanvas.width !== videoWidth || mjpegCanvas.height !== videoHeight) {
      mjpegCanvas.width = videoWidth;
      mjpegCanvas.height = videoHeight;
    }

    mjpegIsEncoding = true;
    mjpegContext.drawImage(localVideo, 0, 0, videoWidth, videoHeight);
    mjpegCanvas.toBlob((blob) => {
      if (!blob || !socket) {
        mjpegIsEncoding = false;
        return;
      }
      blob.arrayBuffer().then((buffer) => {
        if (buffer.byteLength <= MjpegMaxFrameBytes) {
          socket.volatile.emit('mjpeg:frame', buffer);
        } else {
          logDiagnostic(`[MJPEG] Skipped oversized frame (${Math.round(buffer.byteLength / 1024)} KB).`, 'WARN');
        }
        mjpegIsEncoding = false;
      }).catch(() => {
        mjpegIsEncoding = false;
      });
    }, 'image/jpeg', 0.7);
  }, 66);
}

function stopMjpegFrameLoop() {
  if (mjpegInterval) {
    mjpegInterval.stop();
    mjpegInterval = null;
  }
  mjpegIsEncoding = false;
}

function startTunnelFrameLoop() {
  stopTunnelFrameLoop();
  stopStatsPolling();

  tunnelStartTime = Date.now();
  tunnelFramesSent = 0;
  tunnelBytesSent = 0;
  tunnelEncodeTimes = [];

  const resVal = tunnelResolutionSelect ? tunnelResolutionSelect.value : '640x360';
  let targetWidth = 640;
  let targetHeight = 360;
  if (resVal === 'native') {
    targetWidth = localVideo.videoWidth || 1280;
    targetHeight = localVideo.videoHeight || 720;
  } else {
    const parts = resVal.split('x').map((n) => parseInt(n, 10));
    const boundW = parts[0] || 640;
    const boundH = parts[1] || 360;
    const srcW = localVideo.videoWidth || boundW;
    const srcH = localVideo.videoHeight || boundH;
    const scale = Math.min(boundW / srcW, boundH / srcH, 1);
    targetWidth = Math.round(srcW * scale) || boundW;
    targetHeight = Math.round(srcH * scale) || boundH;
  }
  const targetFps = parseInt(tunnelFpsSelect ? tunnelFpsSelect.value : '10', 10);
  const targetQuality = parseFloat(tunnelQualitySelect ? tunnelQualitySelect.value : '0.6');
  const intervalMs = Math.floor(1000 / targetFps);

  tunnelCanvas.width = targetWidth;
  tunnelCanvas.height = targetHeight;

  logDiagnostic(`Starting experimental tunnel relay loop: ${targetWidth}x${targetHeight} @ ${targetFps} FPS (Q=${targetQuality})`);

  tunnelInterval = startBackgroundInterval(() => {
    // Nothing is queued while offline (a backlog of frames used to flush on reconnect), and nothing is uploaded
    // when no viewer is present, which would otherwise keep consuming tunnel quota.
    if (!socket || !socket.connected || !localVideo || !cameraManager.currentStream || localVideo.readyState < 2 || tunnelIsEncoding || viewerPeerCountForTunnel() === 0) {
      return;
    }

    tunnelIsEncoding = true;
    const encodeStart = performance.now();

    tunnelContext.drawImage(localVideo, 0, 0, targetWidth, targetHeight);
    tunnelCanvas.toBlob((blob) => {
      const encodeDuration = performance.now() - encodeStart;
      tunnelEncodeTimes.push(encodeDuration);
      if (tunnelEncodeTimes.length > 30) tunnelEncodeTimes.shift();

      if (blob && socket) {
        blob.arrayBuffer().then((buffer) => {
          if (buffer.byteLength > TunnelMaxFrameBytes) {
            logDiagnostic(`[Tunnel] Skipped frame of ${Math.round(buffer.byteLength / 1024)} KB (limit ${Math.round(TunnelMaxFrameBytes / 1024)} KB). Lower the tunnel resolution or JPEG quality.`, 'WARN');
          } else {
            socket.volatile.emit('tunnel:frame', buffer);
            tunnelFramesSent += 1;
            tunnelBytesSent += buffer.byteLength;
          }
          tunnelIsEncoding = false;
        }).catch(() => {
          tunnelIsEncoding = false;
        });
      } else {
        tunnelIsEncoding = false;
      }
    }, 'image/jpeg', targetQuality);
  }, intervalMs);

  // Poll diagnostics for tunnel mode
  statsInterval = setInterval(() => {
    const elapsedSecs = Math.max(1, Math.round((Date.now() - tunnelStartTime) / 1000));
    const avgFps = (tunnelFramesSent / elapsedSecs).toFixed(1);
    const avgEncodeMs = tunnelEncodeTimes.length > 0
      ? (tunnelEncodeTimes.reduce((a, b) => a + b, 0) / tunnelEncodeTimes.length).toFixed(1)
      : '0.0';
    const mbSent = (tunnelBytesSent / (1024 * 1024)).toFixed(2);
    const estMbPerHour = ((tunnelBytesSent / elapsedSecs) * 3600 / (1024 * 1024)).toFixed(1);

    logDiagnostic(
      `[Tunnel Stats] Elapsed: ${elapsedSecs}s | Sent: ${tunnelFramesSent} frames (${avgFps} FPS) | ` +
      `Data: ${mbSent} MB (Est: ${estMbPerHour} MB/hr) | Encode: ${avgEncodeMs}ms`
    );

    updateVitals({
      fps: Math.round(parseFloat(avgFps) || 0),
      resolution: (tunnelResolutionSelect && tunnelResolutionSelect.value !== 'native') ? tunnelResolutionSelect.value : (localVideo ? `${localVideo.videoWidth} × ${localVideo.videoHeight}` : null),
      path: 'tunnel-relay',
      viewers: viewerPeerCountForTunnel()
    });
  }, 4000);
}

function stopTunnelFrameLoop() {
  if (tunnelInterval) {
    tunnelInterval.stop();
    tunnelInterval = null;
  }
  tunnelIsEncoding = false;
}

function stopSession() {
  releaseHostInputs(); // first, while every way to the helper is still open
  clearInfo();
  roomViewerCount = null;
  // Leaving the room ends the lease: the helper must stop streaming its clipboard.
  clipboardControllerOnline = false;
  reconcileClipboardSubscription();
  logDiagnostic('Stopping stream and releasing camera...');
  stopWatchdog();
  if (autoRejoinTimer) {
    clearTimeout(autoRejoinTimer);
    autoRejoinTimer = null;
  }
  isRejoining = false;
  isStreamingRequested = false;
  sessionGeneration += 1;
  hasJoinedRoom = false;
  failedRepairAttempts.clear();
  getChatManager().setRoom(null);
  stopStatsPolling();
  stopMjpegFrameLoop();
  stopTunnelFrameLoop();

  updateVitals({
    fps: null,
    resolution: null,
    path: null,
    viewers: 0,
    rtt: null
  });

  if (appWorkspace) {
    appWorkspace.classList.remove('streaming-active');
  }
  const senderVideoHudStop = document.getElementById('senderVideoHud');
  if (senderVideoHudStop) {
    senderVideoHudStop.style.display = 'none';
  }
  updateSourceInputsVisibility();
  setSessionFieldsLocked(false);
  setSetupCollapsed(false);
  if (btnToggleSetup) {
    btnToggleSetup.style.display = 'none';
  }
  if (btnHudTorch) {
    btnHudTorch.style.display = 'none';
    btnHudTorch.style.color = 'inherit';
    torchActive = false;
  }

  if (pythonLinkCard) {
    pythonLinkCard.style.display = 'none';
  }
  if (shareQrCard) {
    shareQrCard.style.display = 'none';
  }
  if (localViewerCard) {
    localViewerCard.style.display = 'none';
  }
  setPathIndicator(null);
  lastLoggedPathKind = null;

  if (socket) {
    socket.emit('stream:state', { state: 'stopped' });
    socket.emit('room:leave');
    resetViewersCard();
  }

  for (const peer of viewerPeers.values()) {
    peer.close();
  }
  viewerPeers.clear();
  pendingCandidatesByViewer.clear();
  viewerQualityPriority.clear();
  viewerAbrState.clear();
  encoderEvaluatedViewers.clear();

  activeControllerId = null;
  if (controlPinDisplay) {
    controlPinDisplay.value = '------';
  }
  updateControlUIState({ hasController: false });

  cleanupSourceVideoElement();
  cameraManager.stopCapture();
  if (localVideo && localVideo.srcObject) {
    localVideo.srcObject = null;
  }
  if (videoOverlay) {
    videoOverlay.style.display = 'flex';
  }
  if (oledSaverOverlay) {
    oledSaverOverlay.classList.remove('active');
  }

  wakeLockController.release().catch(() => {});
  if (streamRecorder && streamRecorder.isRecording) {
    streamRecorder.stop();
  }
  updateHardwareCapabilitiesUI();

  if (btnStart) {
    btnStart.disabled = false;
    btnStart.textContent = themeText('Start Streaming');
    btnStart.style.display = 'inline-flex';
  }
  if (btnStop) {
    btnStop.disabled = true;
    btnStop.style.display = 'none';
  }
  updateStatus('stopped', themeText('Stopped'));
  logDiagnostic('Capture and session stopped.');
}

if (btnStart) {
  btnStart.addEventListener('click', startSession);
}
const handleSenderEnter = (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    if (btnStart && !btnStart.disabled && btnStart.style.display !== 'none') {
      btnStart.click();
    }
  }
};
if (roomIdInput) {
  roomIdInput.addEventListener('keydown', handleSenderEnter);
}
if (accessPinInput) {
  accessPinInput.addEventListener('keydown', handleSenderEnter);
}
if (btnStop) {
  btnStop.addEventListener('click', () => {
    logDiagnostic('User clicked "Stop Streaming" (manual stop).', 'INFO');
    isStreamingRequested = false;
    if (autoRejoinTimer) {
      clearTimeout(autoRejoinTimer);
      autoRejoinTimer = null;
    }
    stopSession();
  });
}

// Sharing a screen means switching to another window, which hides this tab. A full rejoin would tear down healthy
// viewer connections (and renegotiate every viewer), so only re-offer to viewers whose connection actually died.
const repairsInFlight = new Set();
const DisconnectedRepairDelayMs = 5000;

async function repairViewerPeer(viewerId, state) {
  if (repairsInFlight.has(viewerId)) {
    return;
  }
  repairsInFlight.add(viewerId);
  try {
    logDiagnostic(`[Lifecycle] Viewer ${viewerId} connection is ${state}; re-offering to this viewer only.`, 'INFO');
    await initiateWebRtcConnectionForViewer(viewerId);
  } finally {
    repairsInFlight.delete(viewerId);
  }
}

// A media path that failed (Wi-Fi roaming, a new IP address, sleep) never comes back by itself, and only the sender can
// offer a new one. The number of attempts is bounded: a viewer on an unreachable network must not be re-offered forever.
const FailedRepairDelaysMs = [1000, 5000, 15000];
const failedRepairAttempts = new Map(); // viewerId -> attempts since the last successful connection

function scheduleFailedViewerRepair(viewerId, peer) {
  const attempt = failedRepairAttempts.get(viewerId) || 0;
  if (attempt >= FailedRepairDelaysMs.length) {
    logDiagnostic(`[P2P:${viewerId}] Giving up after ${attempt} reconnection attempts; the viewer can still click Reconnect.`, 'WARN');
    return;
  }
  failedRepairAttempts.set(viewerId, attempt + 1);
  setTimeout(() => {
    const isStillFailed = viewerPeers.get(viewerId) === peer && peer.peerConnection && peer.peerConnection.connectionState === 'failed';
    if (isStreamingRequested && isStillFailed) {
      repairViewerPeer(viewerId, 'failed');
    }
  }, FailedRepairDelaysMs[attempt]);
}

// 'disconnected' often heals by itself within seconds after a tab switch, so it is only repaired if it persists.
async function repairUnhealthyViewerPeers() {
  for (const [viewerId, peer] of Array.from(viewerPeers.entries())) {
    const state = peer.peerConnection ? peer.peerConnection.connectionState : 'closed';
    if (state === 'failed' || state === 'closed') {
      await repairViewerPeer(viewerId, state);
    } else if (state === 'disconnected') {
      setTimeout(() => {
        const current = viewerPeers.get(viewerId);
        if (current === peer && current.peerConnection && current.peerConnection.connectionState !== 'connected') {
          repairViewerPeer(viewerId, 'disconnected');
        }
      }, DisconnectedRepairDelayMs);
    }
  }
}

function canRepairViewersInPlace() {
  if (!sourceSelect || sourceSelect.value !== 'screen' || viewerPeers.size === 0) {
    return false;
  }
  return Boolean(cameraManager.currentStream &&
    cameraManager.currentStream.getVideoTracks().some((t) => t.readyState === 'live'));
}

// Mobile screen wake / app return / network online listeners
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && isStreamingRequested) {
    logDiagnostic('[Lifecycle] Screen/tab became visible. Verifying stream health...', 'INFO');
    wakeLockController.request().catch(() => {});
    if (localVideo && localVideo.paused) {
      localVideo.play().catch(() => {});
    }
    if (!socket || !socket.connected) {
      if (socket) socket.connect();
    } else if (canRepairViewersInPlace()) {
      repairUnhealthyViewerPeers();
    } else if (!hasJoinedRoom) {
      rejoinRoomAsSender();
    }
  }
});

window.addEventListener('online', () => {
  if (isStreamingRequested) {
    logDiagnostic('[Lifecycle] Network connection restored (online). Re-establishing stream...', 'INFO');
    if (!socket || !socket.connected) {
      if (socket) socket.connect();
    } else {
      rejoinRoomAsSender();
    }
  }
});

if (btnToggleFacing) {
  btnToggleFacing.addEventListener('click', async () => {
    if (cameraSelect) {
      cameraSelect.value = ''; // a camera picked in the list would win over front/back
    }
    const newFacing = cameraManager.toggleFacingMode();
    logDiagnostic(`Switched facing mode to ${newFacing}`);
    if (isStreamingActive() && (!sourceSelect || sourceSelect.value === 'webcam')) {
      await applyDynamicSourceChange();
    } else if (!isStreamingRequested) {
      showToast(newFacing === 'user' ? 'Front camera will be used' : 'Back camera will be used', 'info');
    }
  });
}

// Leaving through the header ends the stream for every viewer. Not done with beforeunload, which also fires for downloads.
const headerLink = document.querySelector('.header-link');
if (headerLink) {
  headerLink.addEventListener('click', (e) => {
    const opensElsewhere = e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey;
    if (isStreamingRequested && !opensElsewhere && !window.confirm(themeText('Stop streaming and go to the start page?'))) {
      e.preventDefault();
    }
  });
}

// Window unload cleanup
window.addEventListener('beforeunload', () => {
  // Only the recording is saved here. This event also fires for links that never leave the page (a download, or the
  // lancam-control:// link behind "Launch Helper") and is not delivered by most mobile browsers, so it must not end the stream.
  if (streamRecorder && streamRecorder.isRecording) {
    streamRecorder.stop();
  }
});

// The page is really going away (Back, link, reload, tab closed), possibly into the back/forward cache where it stays
// alive but frozen: leave the room and close the connection now, so the room never keeps a sender that is gone.
window.addEventListener('pagehide', () => {
  // stopSession() first tells the helper to stop streaming its clipboard, while its WebSocket is still open.
  stopSession();
  closeSocketOnPageLeave(socket);
});

// Back from the back/forward cache: the page is as pagehide left it (stopped), it only needs its connection again.
window.addEventListener('pageshow', (event) => {
  if (event.persisted) {
    ensureSocket();
    updateStatus('stopped', themeText('Stopped'));
  }
});

// Initialize default state
setupDiagnosticsControls('btnCopyLogs', 'btnClearLogs', 'diagnosticsLog');
setupCollapsibleDrawer('btnToggleDiagnostics', 'diagnosticsLog', 'Expand', 'Collapse');
if (roomIdInput) {
  roomIdInput.value = DefaultRoomId;
}
populateCameraDevices();
fetchIceServers().catch(() => {});

mdnsController = setupMdnsWarningAndGuidance();
const btnOpenMdnsGuideFromCard = document.getElementById('btnOpenMdnsGuideFromCard');
if (btnOpenMdnsGuideFromCard && mdnsController) {
  btnOpenMdnsGuideFromCard.addEventListener('click', () => {
    mdnsController.openModal();
  });
}

// mdns-detector.js shows and hides this dialog. The focus handling is added in the capture phase, so it runs before that
// and still sees which button opened the dialog.
const mdnsGuidanceModal = document.getElementById('mdnsGuidanceModal');
if (mdnsGuidanceModal) {
  const openMdnsDialog = () => openModal(mdnsGuidanceModal, document.getElementById('btnModalCopyMdnsFlag'));
  const closeMdnsDialog = () => closeModal(mdnsGuidanceModal);
  for (const id of ['btnOpenMdnsGuide', 'btnOpenMdnsGuideFromCard']) {
    const button = document.getElementById(id);
    if (button) {
      button.addEventListener('click', openMdnsDialog, true);
    }
  }
  for (const id of ['btnCloseMdnsModal', 'btnCancelMdnsModal']) {
    const button = document.getElementById(id);
    if (button) {
      button.addEventListener('click', closeMdnsDialog, true);
    }
  }
  mdnsGuidanceModal.addEventListener('click', (e) => {
    if (e.target === mdnsGuidanceModal) {
      closeMdnsDialog();
    }
  }, true);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && mdnsGuidanceModal.style.display === 'flex') {
      closeMdnsDialog();
    }
  }, true);
}

// URL query parameters parsing for auto-connect & prefilling
const streamParams = parseUrlStreamParams();
if (streamParams.roomId && roomIdInput) {
  roomIdInput.value = streamParams.roomId;
}
if (streamParams.pin && accessPinInput) {
  accessPinInput.value = streamParams.pin;
}
if (streamParams.mode && mediaModeSelect) {
  mediaModeSelect.value = streamParams.mode;
  if (!mediaModeSelect.value) {
    mediaModeSelect.value = 'webrtc'; // unknown mode in the address
  }
  mediaModeSelect.dispatchEvent(new window.Event('change')); // shows the tunnel settings and the quota warning
}
if (streamParams.autostart) {
  logDiagnostic(`[AutoStart] Autostart query parameter detected. Launching capture for room "${streamParams.roomId}"...`, 'INFO');
  setTimeout(() => {
    startSession();
  }, 400);
}

ensureSocket();
logDiagnostic('Sender client ready. Click "Start Streaming" to begin.');


// The PC that runs the server opens this page on localhost, an address no other device can open.
function isLoopbackPage() {
  const host = window.location.hostname.toLowerCase();
  return host === 'localhost' || host === '[::1]' || host.endsWith('.localhost') || /^127\./.test(host);
}

let cachedLanOrigin = null;

/**
 * @returns {Promise<string|null>} address of this server for other devices, null when only this PC can reach it
 */
async function fetchShareOrigin() {
  if (!isLoopbackPage()) {
    return window.location.origin;
  }
  if (!cachedLanOrigin) {
    try {
      const res = await fetch('/api/lan-info');
      const data = res.ok ? await res.json() : null;
      cachedLanOrigin = (data && data.lanUrl) || null;
    } catch (err) {
      logDiagnostic(`Could not read the LAN address for the share link: ${err.message}`, 'WARN');
    }
  }
  return cachedLanOrigin;
}

async function updateViewerShareCard(targetRoomId, targetPin) {
  const shareOrigin = await fetchShareOrigin();
  if (!isStreamingRequested || targetRoomId !== currentRoomId) {
    return; // stopped or restarted meanwhile: the card must not come back
  }

  const shareRoomCode = document.getElementById('shareRoomCode');
  const sharePinCode = document.getElementById('sharePinCode');
  const chkIncludePin = document.getElementById('chkIncludePinInLink');
  const shareLinkModeLabel = document.getElementById('shareLinkModeLabel');

  if (shareRoomCode) {
    shareRoomCode.textContent = targetRoomId || '------';
  }
  if (sharePinCode) {
    sharePinCode.textContent = targetPin || '123456';
  }

  const shareQrDesc = document.getElementById('shareQrDesc');
  if (shareQrDesc) {
    shareQrDesc.textContent = shareOrigin
      ? themeText('Share this link or QR code to open the viewer live:')
      : 'This PC has no address that other devices can open. The link works only on this PC:';
  }

  const includePin = chkIncludePin ? chkIncludePin.checked : true;
  const viewerUrl = buildShareUrl(`${shareOrigin || window.location.origin}/viewer`, {
    roomId: targetRoomId,
    pin: includePin ? targetPin : '',
    mode: currentMediaMode,
    autostart: includePin
  });
  if (includePin) {
    if (shareLinkModeLabel) {
      shareLinkModeLabel.textContent = 'Auto-joins directly';
      shareLinkModeLabel.style.color = 'var(--accent-emerald)';
    }
  } else {
    if (shareLinkModeLabel) {
      shareLinkModeLabel.textContent = themeText('Room only — send PIN separately');
      shareLinkModeLabel.style.color = 'var(--accent-amber)';
    }
  }

  if (viewerQrLink) {
    viewerQrLink.href = viewerUrl;
    viewerQrLink.textContent = viewerUrl;
  }
  if (viewerQrLinkInput) {
    viewerQrLinkInput.value = viewerUrl;
  }
  if (shareQrCard) {
    shareQrCard.style.display = 'block';
  }

  fetch(`/api/qr?text=${encodeURIComponent(viewerUrl)}`)
    .then((res) => res.json())
    .then((data) => {
      if (viewerQrImg && data.dataUrl) {
        viewerQrImg.src = data.dataUrl;
      }
    })
    .catch(() => {});
}

const chkIncludePin = document.getElementById('chkIncludePinInLink');
if (chkIncludePin) {
  chkIncludePin.addEventListener('change', () => {
    if (hasJoinedRoom && currentRoomId) {
      updateViewerShareCard(currentRoomId, activePin);
    }
  });
}

// Gated Developer Mode Diagnostics for Sender
const devToolsSection = document.getElementById('devToolsSection');
const btnToggleDevMode = document.getElementById('btnToggleDevMode');
const isDevUrl = window.location.search.includes('dev=1') || window.location.search.includes('dev=true');
let isDevStored = false;
try {
  isDevStored = localStorage.getItem('lancam_dev_mode') === 'true';
} catch (_) {}

if (devToolsSection && (isDevUrl || isDevStored)) {
  devToolsSection.style.display = 'block';
  if (btnToggleDevMode) {
    btnToggleDevMode.textContent = themeText('⚙ Hide Developer Diagnostics');
  }
}
if (btnToggleDevMode && devToolsSection) {
  btnToggleDevMode.addEventListener('click', () => {
    const isCurrentlyShown = devToolsSection.style.display !== 'none';
    devToolsSection.style.display = isCurrentlyShown ? 'none' : 'block';
    btnToggleDevMode.textContent = isCurrentlyShown ? themeText('⚙ Developer Diagnostics') : themeText('⚙ Hide Developer Diagnostics');
    try {
      localStorage.setItem('lancam_dev_mode', isCurrentlyShown ? 'false' : 'true');
    } catch (_) {}
  });
}

const initSenderVideoHud = document.getElementById('senderVideoHud');
if (initSenderVideoHud) {
  initSenderVideoHud.style.display = 'none';
}
updateSourceInputsVisibility();
