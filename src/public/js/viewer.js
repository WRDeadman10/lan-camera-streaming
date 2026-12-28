/**
 * @file viewer.js
 * Viewer client controller: handles room join, Socket.IO signaling,
 * WebRTC answer creation, remote track rendering, and connection statistics.
 */

import { showError, clearError, showInfo, clearInfo, showToast, openModal, closeModal, updateStatus, logDiagnostic, parseCandidateSummary, setupDiagnosticsControls, setPathIndicator, describePath, isLocalHostname, fetchLocalServerOrigin, updateVitals, captureFrameSnapshot, copyTextToClipboard, setupCollapsibleDrawer, setupPasswordToggle, StreamRecorder, StreamTransformController, parseUrlStreamParams, buildShareUrl, closeSocketOnPageLeave } from './ui-utils.js';
import { WebRtcPeer } from './webrtc-peer.js';
import { isLoopbackHostname } from './helper-transport.js';
import { VcamPump } from './vcam-pump.js';
import { calculateVideoRenderBox, translateScreenCoordinates } from './control-coords.js';
import { ZoomController } from './zoom-controller.js';
import { MobileRemoteController } from './mobile-control.js';
import { getChatManager } from './chat.js';
import { getSuperAdminToken } from './super-admin-session.js';
import { themeText } from './theme.js';
import { fetchLatestVersions } from './component-versions.js';
import { renderRoster } from './participants-roster.js';
import { KeyboardCaptureController, KeyboardCaptureState, describeKeyboardCapture } from './keyboard-capture.js';
import { ClipboardCopyTimeoutMs, ClipboardMessageType, ClipboardPasteTimeoutMs, ClipboardShortcut, ClipboardSyncSession, PasteGate, createClipboardEnvironment, createClipboardTransport, createSubscribeMessage } from './clipboard-sync.js';

let webrtcPeer = null;
let socket = null;
let currentRoomId = null;
let currentMediaMode = 'webrtc';
let statsInterval = null;
let cachedIceServers = null;
let pendingRemoteCandidates = [];
let lastLoggedPathKind = null;
let statsStartTimer = null;
let isViewerSessionActive = false;
let isSenderStopped = false; // the sender pressed Stop: the leave and the closed connection that follow are not a failure
let isSenderGone = false; // tunnel frames still on the way must not bring back the picture of a sender that left
let sendersInRoom = 0;
let playbackMessage = '';
let isMutedByAutoplay = false;
let activeViewerPin = null;
let zoomController = null;
let mobileRemoteController = null;

// Tunnel rendering state
let tunnelIsRendering = false;
let tunnelNextFrameBlob = null;
let tunnelStartTime = 0;
let tunnelFramesReceived = 0;
let tunnelFramesDropped = 0;
let tunnelBytesReceived = 0;

// DOM Elements
const accessPinInput = document.getElementById('accessPin');
const roomIdInput = document.getElementById('roomId');
const mediaModeSelect = document.getElementById('mediaMode');
const qualityPrioritySelect = document.getElementById('qualityPriority');
const QualityPriorityStorageKey = 'lancam_quality_priority';
const btnJoin = document.getElementById('btnJoin');
const btnLeave = document.getElementById('btnLeave');
const btnFullscreen = document.getElementById('btnFullscreen');
const remoteVideo = document.getElementById('remoteVideo');
const remoteCanvas = document.getElementById('remoteCanvas');
const videoOverlay = document.getElementById('videoOverlay');
const streamVitalsBar = document.getElementById('streamVitalsBar');
const videoWrapper = document.getElementById('videoWrapper');
const appWorkspace = document.getElementById('appWorkspace');
const joinCard = document.getElementById('joinCard');
const viewerSessionActivePanel = document.getElementById('viewerSessionActivePanel');
const activeViewerRoomVal = document.getElementById('activeViewerRoomVal');
const pythonLinkCard = document.getElementById('pythonLinkCard');
const pythonStreamUrl = document.getElementById('pythonStreamUrl');
const btnCopyPythonUrl = document.getElementById('btnCopyPythonUrl');
const localViewerHint = document.getElementById('localViewerHint');
const localViewerHintLink = document.getElementById('localViewerHintLink');
const btnHudPip = document.getElementById('btnHudPip');
const btnHudSnapshot = document.getElementById('btnHudSnapshot');
const btnHudFullscreen = document.getElementById('btnHudFullscreen');
const btnOverlayReconnect = document.getElementById('btnOverlayReconnect');
const overlayTitle = document.getElementById('overlayTitle');
const overlaySubtitle = document.getElementById('overlaySubtitle');
const roomHintBadge = document.getElementById('roomHintBadge');
const btnSetWebcam = document.getElementById('btnSetWebcam');
const vcamStatusText = document.getElementById('vcamStatusText');
const btnDownloadDriver = document.getElementById('btnDownloadDriver');
const studioSwitcherBar = document.getElementById('studioSwitcherBar');
const studioCamerasList = document.getElementById('studioCamerasList');
let activeStudioCameraId = null;

const btnHudControl = document.getElementById('btnHudControl');
const hudControlPill = document.getElementById('hudControlPill');
const btnReleaseControl = document.getElementById('btnReleaseControl');
const controlModal = document.getElementById('controlModal');
const btnCloseControlModal = document.getElementById('btnCloseControlModal');
const btnCancelControlModal = document.getElementById('btnCancelControlModal');
const btnSubmitControl = document.getElementById('btnSubmitControl');
const controlCredentialInput = document.getElementById('controlCredentialInput');
const controlModalStatus = document.getElementById('controlModalStatus');

const btnSidebarRequestControl = document.getElementById('btnSidebarRequestControl');
const btnSidebarReleaseControl = document.getElementById('btnSidebarReleaseControl');
const viewerControlSidebarCard = document.getElementById('viewerControlSidebarCard');
const viewerControlStatusBadge = document.getElementById('viewerControlStatusBadge');
const viewerControlInactiveState = document.getElementById('viewerControlInactiveState');
const viewerControlActiveState = document.getElementById('viewerControlActiveState');
const viewerControlHelpText = document.getElementById('viewerControlHelpText');
const autoControlPinInput = document.getElementById('autoControlPinInput');
const btnToggleAutoControlPin = document.getElementById('btnToggleAutoControlPin');
const btnToggleControlCred = document.getElementById('btnToggleControlCred');

const ControlOffText = themeText('The sender has not turned on remote control. Ask them to enable Remote Desktop Control on the sender page.');
const ControlEndMessageMs = 6000;
const ControlEndReasons = {
  revoked_by_host: themeText('The sender ended your remote control.'),
  control_disabled: themeText('The sender turned off remote control.'),
  sender_disconnected: themeText('Remote control ended because the sender disconnected.'),
  camera_switched: 'Remote control ended because another camera was selected.',
  expelled: themeText('Remote control ended because you were removed from the room.'),
  revoked_by_admin: themeText('The super admin ended your remote control.'),
  not_resumed: 'Remote control ended with the lost connection. Request it again to continue.'
};
const HostHelperDownText = 'The control helper on the remote PC is not answering. Your mouse and keyboard have no effect until it is back.';

let isControlActive = false;
let controllerToken = null; // proves to the server that this page held the control lease (reconnect grace period)
let resumableControllerToken = null; // kept from a lost connection until the server gave the lease back or refused for good
let isHostHelperDown = false;
let controlPeerViewerId = null; // our socket id when the media connection was made; the sender knows its control channel by it
let isDirectControlLost = false;
const LeaseResumeTimeoutMs = 8000;
const LeaseResumeRetryMs = 2000;
let connectedSenderId = null; // sender whose offer the current media connection belongs to
const JoinTimeoutMs = 10000;
let viewerRejoinTimer = null;
let isHostControlEnabled = false;
// Clipboard sync lives exactly as long as the control lease (ADR-054, architecture section 26).
let clipboardSession = null;

let rememberedRoomId = '';
let rememberedPin = '';

function getSessionLastRoom() {
  try {
    return sessionStorage.getItem('lancam_last_room') || '';
  } catch (err) {
    return '';
  }
}

function getSessionLastPin() {
  try {
    return sessionStorage.getItem('lancam_last_pin') || '';
  } catch (err) {
    return '';
  }
}

function forgetSessionPin() {
  rememberedPin = '';
  try {
    sessionStorage.removeItem('lancam_last_pin');
  } catch (err) {}
}

function setSessionLastRoom(roomId, pin) {
  try {
    if (roomId) {
      sessionStorage.setItem('lancam_last_room', roomId);
    }
    if (pin) {
      sessionStorage.setItem('lancam_last_pin', pin);
    }
  } catch (err) {}
}

function sendQualityPriority() {
  if (!socket || !socket.connected || !qualityPrioritySelect) {
    return;
  }
  socket.emit('viewer:quality-priority', { mode: qualityPrioritySelect.value });
  logDiagnostic(`[QUALITY] Requested constant ${qualityPrioritySelect.value === 'both' ? 'FPS and resolution' : qualityPrioritySelect.value === 'fps' ? 'FPS' : 'resolution'} from the sender.`, 'INFO');
}

if (qualityPrioritySelect) {
  try {
    const savedPriority = localStorage.getItem(QualityPriorityStorageKey);
    if (savedPriority === 'fps' || savedPriority === 'resolution' || savedPriority === 'both') {
      qualityPrioritySelect.value = savedPriority;
    }
  } catch (err) {
    // Storage unavailable (private mode); keep the default.
  }
  qualityPrioritySelect.addEventListener('change', () => {
    try {
      localStorage.setItem(QualityPriorityStorageKey, qualityPrioritySelect.value);
    } catch (err) {
      // Non-fatal: the choice still applies to this session.
    }
    sendQualityPriority();
  });
}


function showViewerError(msg) {
  showError(msg);
  const overlayErr = document.getElementById('overlayErrorAlert');
  if (overlayErr) {
    overlayErr.textContent = msg;
    overlayErr.style.display = 'block';
    overlayErr.classList.remove('shake-alert');
    void overlayErr.offsetWidth;
    overlayErr.classList.add('shake-alert');
  }
  const btnOverlayJoin = document.getElementById('btnOverlayJoin');
  if (btnOverlayJoin) {
    btnOverlayJoin.disabled = false;
    btnOverlayJoin.textContent = themeText('▶ Join Stream');
  }
}

function clearViewerError() {
  clearError();
  const overlayErr = document.getElementById('overlayErrorAlert');
  if (overlayErr) {
    overlayErr.textContent = '';
    overlayErr.style.display = 'none';
  }
}

/** Everything that only makes sense while a picture is visible: HUD buttons, vitals and zoom buttons. */
function setStreamToolsVisible(isVisible) {
  const display = isVisible ? 'flex' : 'none';
  const tools = [document.querySelector('.viewport-pane > .video-hud'), streamVitalsBar, document.getElementById('floatingZoomControls')];
  for (const element of tools) {
    if (element) {
      element.style.display = display;
    }
  }
}

function setSidebarVisible(isVisible) {
  const viewerSidebarPane = document.getElementById('viewerSidebarPane');
  if (viewerSidebarPane) {
    viewerSidebarPane.style.display = isVisible ? 'flex' : 'none';
  }
}

function setReconnectBusy(isBusy) {
  if (btnOverlayReconnect) {
    btnOverlayReconnect.disabled = isBusy;
    btnOverlayReconnect.textContent = isBusy ? themeText('Connecting...') : themeText('Reconnect Stream');
  }
}

/** @param {'join'|'disconnect'|'waiting'} content What is offered below the title */
function openOverlay(title, subtitle, content) {
  if (!videoOverlay) {
    return;
  }
  if (overlayTitle) {
    overlayTitle.textContent = title;
  }
  if (overlaySubtitle) {
    overlaySubtitle.textContent = subtitle;
  }
  setReconnectBusy(false);
  if (btnOverlayReconnect) {
    btnOverlayReconnect.style.display = content === 'disconnect' ? 'inline-flex' : 'none';
  }
  const overlayJoinForm = document.getElementById('overlayJoinForm');
  if (overlayJoinForm) {
    overlayJoinForm.style.display = content === 'join' ? 'block' : 'none';
  }
  const disconnectPanel = document.getElementById('overlayDisconnectPanel');
  if (disconnectPanel) {
    disconnectPanel.style.display = content === 'disconnect' ? 'block' : 'none';
  }
  setStreamToolsVisible(false);
  // During a session the sidebar holds the Leave button, so it stays whatever happens to the picture.
  setSidebarVisible(isViewerSessionActive);
  videoOverlay.style.display = 'flex';
  videoOverlay.scrollTop = 0;
}

function showOverlay(title, subtitle) {
  openOverlay(title, subtitle, 'join');
}

function showWaitingOverlay(isSenderPresent) {
  if (isSenderPresent) {
    openOverlay(themeText('Connecting to the sender...'), themeText('You are in room "{0}".', currentRoomId), 'waiting');
  } else {
    openOverlay(themeText('Waiting for the sender'), themeText('You are in room "{0}". The picture appears by itself when the sender starts.', currentRoomId), 'waiting');
  }
}

function showDisconnectOverlay(title, disconnectInfo) {
  clearViewerError();
  const disconnectPanel = document.getElementById('overlayDisconnectPanel');
  const disconnectIcon = document.getElementById('overlayDisconnectIcon');
  const disconnectReason = document.getElementById('overlayDisconnectReason');
  const disconnectHint = document.getElementById('overlayDisconnectHint');
  const disconnectTechList = document.getElementById('overlayDisconnectTechList');
  if (disconnectPanel) {
    const severity = disconnectInfo.severity || 'warn';
    const iconColor = severity === 'error' ? 'var(--accent-red)' : 'var(--accent-amber)';
    const borderColor = severity === 'error' ? 'rgba(239,68,68,0.4)' : 'rgba(245,158,11,0.35)';
    disconnectPanel.style.borderColor = borderColor;
    if (disconnectIcon) {
      disconnectIcon.setAttribute('stroke', iconColor);
    }
    if (disconnectReason) {
      disconnectReason.textContent = disconnectInfo.reason || '';
    }
    if (disconnectHint) {
      disconnectHint.textContent = disconnectInfo.hint || '';
    }
    if (disconnectTechList && Array.isArray(disconnectInfo.techPoints)) {
      disconnectTechList.innerHTML = '';
      disconnectInfo.techPoints.forEach((point) => {
        const li = document.createElement('li');
        li.textContent = point;
        disconnectTechList.appendChild(li);
      });
    }
    const detailsEl = document.getElementById('overlayDisconnectDetails');
    if (detailsEl) {
      detailsEl.removeAttribute('open');
    }
  }
  openOverlay(title, '', 'disconnect');
}

function isWebRtcConnected() {
  return Boolean(webrtcPeer && webrtcPeer.peerConnection && webrtcPeer.peerConnection.connectionState === 'connected');
}

function isTunnelActive() {
  return currentMediaMode === 'tunnel-relay' && tunnelStartTime > 0;
}

function hideOverlay() {
  if (videoOverlay) {
    videoOverlay.style.display = 'none';
  }
  setReconnectBusy(false);
  if (btnOverlayReconnect) {
    btnOverlayReconnect.style.display = 'none';
  }
  setStreamToolsVisible(true);
  setSidebarVisible(true);
}

function showPlaybackMessage(message) {
  playbackMessage = message;
  showInfo(message);
}

function clearPlaybackMessage() {
  const infoAlert = document.getElementById('infoAlert');
  if (playbackMessage && infoAlert && infoAlert.textContent === playbackMessage) {
    clearInfo();
  }
  playbackMessage = '';
}

/**
 * Play the received stream. A page opened from a link may not play sound before the first click, so it starts muted then.
 * @returns {Promise<boolean>} true when the picture is running
 */
function startPlayback() {
  const onPlaying = () => {
    if (isMutedByAutoplay && remoteVideo.srcObject && remoteVideo.srcObject.getAudioTracks().length > 0) {
      showPlaybackMessage('Sound is off. Press the speaker button to turn it on.');
    }
    return true;
  };
  return remoteVideo.play().then(onPlaying, (err) => {
    if (err.name !== 'NotAllowedError') {
      return false; // interrupted by a newer stream, or the stream was removed
    }
    if (!remoteVideo.muted) {
      logDiagnostic('[MEDIA] The browser blocked sound before the first click; playing muted.', 'WARN');
      remoteVideo.muted = true;
      isMutedByAutoplay = true;
    }
    // Several calls overlap while a connection starts, and only the last play() may survive: each one reports for itself.
    return remoteVideo.play().then(onPlaying, (mutedErr) => {
      if (mutedErr.name === 'NotAllowedError') {
        showPlaybackMessage('Click on the picture to start playback.');
      }
      return false;
    });
  });
}

const canvasContext = remoteCanvas ? remoteCanvas.getContext('2d') : null;

setupPasswordToggle('btnTogglePin', 'accessPin');

let resolvedLocalVcamOrigin = undefined; // undefined = not probed yet, string = local origin, null = remote

async function resolveLocalVcamOrigin() {
  if (resolvedLocalVcamOrigin !== undefined) {
    return resolvedLocalVcamOrigin;
  }
  if (isLoopbackHostname(window.location.hostname)) {
    resolvedLocalVcamOrigin = window.location.origin;
    return resolvedLocalVcamOrigin;
  }
  // Any other host (LAN IP, tunnel, cloud domain): the raw fast path is only valid when the server that served this
  // page is verifiably the same process listening on this PC. A LAN IP can belong to another machine, and a cloud
  // server (e.g. https://lan-camera.duckdns.org) never is; both then use the JPEG upload + driver pulls /stream.
  try {
    resolvedLocalVcamOrigin = await fetchLocalServerOrigin();
  } catch {
    resolvedLocalVcamOrigin = null;
  }
  return resolvedLocalVcamOrigin;
}

const vcamPump = new VcamPump(remoteVideo, handleVcamEvent);

function showVcamStatus(text) {
  if (vcamStatusText) {
    vcamStatusText.textContent = text;
    vcamStatusText.style.display = text ? 'block' : 'none';
  }
}

function handleVcamEvent(event) {
  if (event.type === 'stats') {
    showVcamStatus(`Sending to the webcam: ${event.fps} FPS, ${event.width}x${event.height}`);
  } else if (event.type === 'paused') {
    showVcamStatus(`Webcam paused for ${event.seconds} s`);
    logDiagnostic(`[VCAM] Too many wrong PINs from this network. The virtual camera continues in ${event.seconds} s.`, 'WARN');
  } else if (event.type === 'rejected') {
    showVcamStatus(themeText('Webcam stopped: the server refused the frames. Join the room again.'));
    logDiagnostic(`[VCAM] The server keeps rejecting virtual camera frames (HTTP ${event.status}). Check the Access PIN and Room ID.`, 'ERROR');
  } else if (event.type === 'failed') {
    showVcamStatus('Webcam stopped: this browser cannot send frames in the background. Use a current Chrome or Edge.');
    logDiagnostic('[VCAM] The frame worker failed to start.', 'ERROR');
  }
}

function startVcamFramePump(localOrigin) {
  const roomId = currentRoomId || (roomIdInput && roomIdInput.value.trim());
  // The PIN this page joined with, not whatever is being typed into the field.
  const pin = rememberedPin || (accessPinInput && accessPinInput.value.trim()) || '123456';
  const query = `room=${encodeURIComponent(roomId)}&pin=${encodeURIComponent(pin)}${localOrigin ? '&format=raw' : ''}`;
  vcamPump.start({ url: `${localOrigin || window.location.origin}/api/vcam/bridge-frame?${query}`, raw: Boolean(localOrigin) });
  showVcamStatus('Starting the webcam...');
}

function stopVcamFramePump() {
  vcamPump.stop();
  showVcamStatus('');
}

if (btnSetWebcam) {
  btnSetWebcam.addEventListener('click', async () => {
    const roomId = currentRoomId || (roomIdInput && roomIdInput.value.trim());
    const pin = (accessPinInput && accessPinInput.value.trim()) || rememberedPin || '123456';

    if (!roomId) {
      showViewerError(themeText('Please join or enter a Room ID first.'));
      return;
    }

    const localOrigin = await resolveLocalVcamOrigin();
    let host = window.location.hostname || '127.0.0.1';
    let port = window.location.port || (window.location.protocol === 'https:' ? '443' : '80');
    if (localOrigin) {
      try {
        const parsed = new URL(localOrigin);
        // The driver is not a browser: "localhost" may resolve to ::1 there while the server listens on IPv4 only.
        host = parsed.hostname === 'localhost' ? '127.0.0.1' : parsed.hostname;
        port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
      } catch {}
    }

    // Start local WebRTC frame bridge pump (raw SHM when local, MJPEG fallback when remote)
    startVcamFramePump(localOrigin);

    const deeplink = `lancam://stream?room=${encodeURIComponent(roomId)}&pin=${encodeURIComponent(pin)}&host=${encodeURIComponent(host)}&port=${encodeURIComponent(port)}`;
    logDiagnostic(`[VCAM] Triggering webcam deeplink (${localOrigin ? 'raw SHM' : 'MJPEG'}): ${deeplink}`, 'INFO');

    // Trigger deeplink via hidden iframe so the main page never unloads or disconnects WebRTC
    let hiddenIframe = document.getElementById('lancam-deeplink-frame');
    if (!hiddenIframe) {
      hiddenIframe = document.createElement('iframe');
      hiddenIframe.id = 'lancam-deeplink-frame';
      hiddenIframe.style.display = 'none';
      document.body.appendChild(hiddenIframe);
    }
    hiddenIframe.src = deeplink;

    logDiagnostic('[VCAM] Webcam room saved. Choose "LAN Phone Camera" in the Windows Camera app, Teams, Zoom, Chrome, OBS or Unity (reopen the app if it was already open).', 'INFO');
    copyTextToClipboard(deeplink, btnSetWebcam, themeText('✓ Webcam room saved'));
  });
}

if (btnDownloadDriver) {
  fetchLatestVersions().then(({ driver }) => {
    if (driver) {
      btnDownloadDriver.textContent = `Download Driver ${driver}`;
    }
  });
  btnDownloadDriver.addEventListener('click', (event) => {
    event.preventDefault();
    let downloadIframe = document.getElementById('lancam-download-frame');
    if (!downloadIframe) {
      downloadIframe = document.createElement('iframe');
      downloadIframe.id = 'lancam-download-frame';
      downloadIframe.style.display = 'none';
      document.body.appendChild(downloadIframe);
    }
    downloadIframe.src = '/download/lan-camera-setup';
    logDiagnostic('[VCAM] Downloading the LAN Phone Camera driver installer (lan-camera-setupv<version>.exe)...', 'INFO');
  });
}

if (btnCopyPythonUrl) {
  btnCopyPythonUrl.addEventListener('click', () => {
    if (pythonStreamUrl && pythonStreamUrl.value) {
      copyTextToClipboard(pythonStreamUrl.value, btnCopyPythonUrl, '✓ Copied!');
    }
  });
}

// Support Room ID prefill from URL query param ?room=xyz
const urlParams = new URLSearchParams(window.location.search);
const roomParam = urlParams.get('room');
if (roomParam) {
  roomIdInput.value = roomParam;
  if (roomHintBadge) {
    roomHintBadge.textContent = themeText('Room: {0}', roomParam);
    roomHintBadge.style.display = 'inline-block';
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

function isTerminalJoinRefusal(code) {
  return code === 'INVALID_PIN' || code === 'MODE_MISMATCH' || code === 'EXPELLED';
}

/** Explain a refused join next to the form and put the user where the wrong value can be changed. */
function showJoinRefusal(code, message) {
  if (code === 'INVALID_PIN') {
    showViewerError(message);
    const overlayPin = document.getElementById('overlayAccessPin');
    const isOverlayFormVisible = videoOverlay && videoOverlay.style.display !== 'none';
    const pinField = isOverlayFormVisible && overlayPin ? overlayPin : accessPinInput;
    if (pinField) {
      pinField.focus();
      pinField.select(); // focus() on the already focused field fires no event
    }
  } else if (code === 'EXPELLED') {
    showViewerError(themeText('The super admin removed you from this room.'));
  } else if (code === 'MODE_MISMATCH') {
    const advancedSection = document.getElementById('overlayAdvancedSection');
    if (advancedSection) {
      advancedSection.open = true;
    }
    showViewerError(themeText('This room uses the other Transport Mode. Change it under Advanced Settings and join again.'));
  } else {
    showViewerError(message);
  }
}

/** The server will never accept this seat again with the current PIN or mode: end the session and ask for new values. */
function returnToJoinForm(code) {
  if (code === 'INVALID_PIN') {
    forgetSessionPin();
  }
  leaveRoom();
  if (code === 'INVALID_PIN') {
    if (accessPinInput) {
      accessPinInput.value = '';
    }
    copyJoinFieldsToOverlay();
  }
  showJoinRefusal(code, 'The access PIN has changed. Enter the new PIN and join again.');
}

/** Overlay, media and badge after a successful join or rejoin. */
function showJoinedState(hasPeer) {
  isSenderStopped = false;
  isSenderGone = !hasPeer;
  if (currentMediaMode === 'tunnel-relay') {
    resetTunnelState();
  }
  if (isWebRtcConnected()) {
    hideOverlay(); // the direct picture does not depend on the server and survived
    startStatsPolling();
  } else {
    if (!hasPeer) {
      clearSenderMedia();
    }
    showWaitingOverlay(hasPeer);
  }
  if (hasPeer) {
    updateStatus(currentMediaMode === 'tunnel-relay' ? 'waiting' : 'connecting', themeText('Connecting to sender...'));
    logDiagnostic(currentMediaMode === 'tunnel-relay' ? 'Sender is present in room, waiting for binary tunnel video frames.' : 'Sender is present in room, waiting for WebRTC offer.');
  } else {
    updateStatus('waiting', currentMediaMode === 'tunnel-relay' ? themeText('Waiting for Sender (Tunnel Mode)...') : themeText('Waiting for Sender...'));
    logDiagnostic('Room joined. Waiting for sender to connect.');
  }
}

async function joinRoom() {
  clearInfo();

  const pin = accessPinInput ? accessPinInput.value.trim() : '';
  const roomId = roomIdInput ? roomIdInput.value.trim() : '';

  clearViewerError();
  if (!pin) {
    showViewerError('Please enter an Access PIN.');
    return;
  }
  if (!roomId) {
    showViewerError(themeText('Please enter the Room ID.'));
    return;
  }

  btnJoin.disabled = true;
  const overlayJoinBtn = document.getElementById('btnOverlayJoin');
  if (overlayJoinBtn) {
    overlayJoinBtn.disabled = true;
    overlayJoinBtn.textContent = themeText('⏳ Connecting...');
  }
  setReconnectBusy(true);
  currentMediaMode = mediaModeSelect ? mediaModeSelect.value : 'webrtc';
  updateStatus('connecting', themeText('Connecting to server...'));
  logDiagnostic(`Connecting to signaling server for room "${roomId}" [mode: ${currentMediaMode}]...`);

  if (!socket) {
    socket = io();
    setupSocketListeners();
  } else if (!socket.connected) {
    socket.connect(); // closed by pagehide when the page went into the back/forward cache
  }
  getChatManager().setSocket(socket);
  cancelViewerRejoin();
  resumableControllerToken = null;

  // Without a deadline a connection that dropped at this moment left the button on "Connecting..." for good.
  socket.timeout(JoinTimeoutMs).emit('room:join', { roomId, role: 'viewer', pin, mediaMode: currentMediaMode, displayName: getChatManager().username, adminToken: getSuperAdminToken(), isManual: true }, async (timeoutError, response) => {
    if (timeoutError || !response || !response.success) {
      const code = !timeoutError && response ? response.code : null;
      const errMsg = !timeoutError && response ? response.error : 'The server did not answer. Check the connection and try again.';
      logDiagnostic(`Join failed: ${errMsg}`);
      btnJoin.disabled = false;
      setReconnectBusy(false);
      if (isViewerSessionActive && isTerminalJoinRefusal(code) && !isWebRtcConnected()) {
        returnToJoinForm(code);
      } else {
        showJoinRefusal(code, code === 'INVALID_PIN' ? themeText('Wrong access PIN. Enter the PIN shown on the sender page.') : errMsg);
      }
      updateStatus('disconnected', themeText('Join Failed'));
      return;
    }

    currentRoomId = roomId;
    rememberedRoomId = roomId;
    rememberedPin = pin;
    setSessionLastRoom(roomId, pin);
    isViewerSessionActive = true;
    activeViewerPin = pin;
    btnLeave.disabled = false;
    logDiagnostic(`Joined room "${roomId}" successfully [mode: ${response.mediaMode}].`);
    if (overlayJoinBtn) {
      overlayJoinBtn.disabled = false;
      overlayJoinBtn.textContent = themeText('▶ Join Stream');
    }
    getChatManager().setSocket(socket);
    getChatManager().setRoom(roomId, 'viewer');
    sendQualityPriority();

    isHostControlEnabled = Boolean(response.controlState && response.controlState.enabled);
    updateControlUIState();

    if (autoControlPinInput && autoControlPinInput.value.trim()) {
      setTimeout(() => {
        submitControlRequest(autoControlPinInput.value.trim());
      }, 500);
    }

    if (appWorkspace) {
      appWorkspace.classList.add('streaming-active');
    }
    if (joinCard) {
      joinCard.style.display = 'none';
    }
    if (viewerSessionActivePanel) {
      viewerSessionActivePanel.style.display = 'block';
    }
    if (activeViewerRoomVal) {
      activeViewerRoomVal.textContent = themeText('Room: {0}', roomId);
    }

    updateVitals({ fps: null, resolution: null, path: currentMediaMode === 'tunnel-relay' ? 'tunnel-relay' : null, rtt: null });
    showJoinedState(Boolean(response.hasPeer));
    updateAudioButton();

    // Switch visible video/canvas element according to mode
    if (currentMediaMode === 'tunnel-relay') {
      if (remoteVideo) remoteVideo.style.display = 'none';
      if (remoteCanvas) remoteCanvas.style.display = 'block';
      startTunnelViewerStats();
    } else {
      if (remoteVideo) remoteVideo.style.display = 'block';
      if (remoteCanvas) remoteCanvas.style.display = 'none';
    }

    // Display Direct Python Stream Link
    const streamUrl = `${window.location.origin}/stream/${roomId}?pin=${encodeURIComponent(pin)}`;
    if (pythonStreamUrl) {
      pythonStreamUrl.value = streamUrl;
    }
    if (pythonLinkCard) {
      pythonLinkCard.style.display = 'block';
    }

  });
}

function cancelViewerRejoin() {
  if (viewerRejoinTimer) {
    clearTimeout(viewerRejoinTimer);
    viewerRejoinTimer = null;
  }
}

/**
 * Take the seat in the room back after the signaling connection returned. Retries until it works or the user leaves;
 * a single failed attempt used to leave the page on "Rejoining room..." for good.
 */
function rejoinRoomAsViewer() {
  cancelViewerRejoin();
  if (!isViewerSessionActive || !currentRoomId || !activeViewerPin || !socket || !socket.connected) {
    return;
  }
  const roomId = currentRoomId;
  logDiagnostic(`[AutoReconnect] Viewer socket reconnected. Rejoining room "${roomId}"...`, 'INFO');
  updateStatus('connecting', themeText('Rejoining room...'));
  socket.timeout(JoinTimeoutMs).emit('room:join', { roomId, role: 'viewer', pin: activeViewerPin, mediaMode: currentMediaMode, displayName: getChatManager().username, adminToken: getSuperAdminToken() }, (timeoutError, response) => {
    if (!isViewerSessionActive || currentRoomId !== roomId) {
      return;
    }
    if (timeoutError || !response || !response.success) {
      const errMsg = !timeoutError && response ? response.error : 'no answer from the server';
      const code = !timeoutError && response ? response.code : null;
      if (isTerminalJoinRefusal(code)) {
        // Asking again can never work, and wrong PINs count towards the lockout of everyone behind this address.
        logDiagnostic(`[AutoReconnect] Rejoin refused: ${errMsg}.`, 'WARN');
        if (isWebRtcConnected() && code !== 'EXPELLED') {
          updateStatus('live', themeText('Live Feed'));
          startStatsPolling();
          resumableControllerToken = null;
          exitAutoFullscreen(); // the message below is outside the picture
          showViewerError(code === 'INVALID_PIN'
            ? themeText('The access PIN has changed. The picture still works; to use the room again, leave and join with the new PIN.')
            : themeText('This room now uses the other Transport Mode. Leave, change it under Advanced Settings and join again.'));
        } else {
          returnToJoinForm(code);
        }
        return;
      }
      logDiagnostic(`[AutoReconnect] Rejoin failed: ${errMsg}. Retrying in 3 seconds...`, 'WARN');
      updateStatus('connecting', `Reconnecting (${errMsg})...`);
      cancelViewerRejoin();
      viewerRejoinTimer = setTimeout(rejoinRoomAsViewer, 3000);
      return;
    }
    logDiagnostic(`[AutoReconnect] Viewer rejoined room "${roomId}" successfully.`, 'INFO');
    getChatManager().setSocket(socket);
    getChatManager().setRoom(roomId, 'viewer');
    clearViewerError();
    sendQualityPriority();
    isHostControlEnabled = Boolean(response.controlState && response.controlState.enabled);
    updateControlUIState();
    resumeControlLease();
    showJoinedState(Boolean(response.hasPeer));
  });
}

/** Drop everything that belonged to a sender that is no longer in the room. */
function clearSenderMedia() {
  connectedSenderId = null;
  setPathIndicator(null);
  lastLoggedPathKind = null;
  pendingRemoteCandidates = [];
  stopStatsPolling();
  if (streamRecorder && streamRecorder.isRecording) {
    streamRecorder.stop(); // the canvas of the fallback mode never ends by itself and would be recorded for ever
  }
  if (webrtcPeer) {
    webrtcPeer.close();
    webrtcPeer = null;
  }
  if (remoteVideo.srcObject) {
    remoteVideo.srcObject = null;
  }
  clearPlaybackMessage();
  updateAudioButton();
  resetTunnelState();
  const vitalBatteryItem = document.getElementById('vitalBatteryItem');
  const hudBatteryPill = document.getElementById('hudBatteryPill');
  if (vitalBatteryItem) {
    vitalBatteryItem.style.display = 'none';
  }
  if (hudBatteryPill) {
    hudBatteryPill.style.display = 'none';
  }
  updateVitals({ fps: null, resolution: null, path: null, rtt: null });
}

/** Back to "no frame yet", so the first frame of the next tunnel stream removes the overlay again. */
function resetTunnelState() {
  tunnelStartTime = 0;
  tunnelFramesReceived = 0;
  tunnelFramesDropped = 0;
  tunnelBytesReceived = 0;
  tunnelNextFrameBlob = null;
  tunnelIsRendering = false;
  if (remoteCanvas && canvasContext) {
    canvasContext.clearRect(0, 0, remoteCanvas.width, remoteCanvas.height);
  }
}

function setupSocketListeners() {
  socket.on('room:participants', (payload) => {
    if (!isViewerSessionActive) {
      return; // sent before the server handled the leave
    }
    sendersInRoom = payload && Array.isArray(payload.senders) ? payload.senders.length : 0;
    const rosterCard = document.getElementById('rosterCard');
    const rosterList = document.getElementById('rosterList');
    const rosterCount = document.getElementById('rosterCount');
    const viewerCount = renderRoster(rosterList, payload, socket.id, 'viewer');
    const ownEntry = payload && Array.isArray(payload.viewers) ? payload.viewers.find((entry) => entry.id === socket.id) : null;
    getChatManager().setReservedName(ownEntry && ownEntry.isSuperAdmin ? themeText('Super Admin') : '');
    if (rosterCount) {
      rosterCount.textContent = String(sendersInRoom + viewerCount);
    }
    if (rosterCard) {
      rosterCard.style.display = 'block';
    }
    setSidebarVisible(true);
  });

  socket.on('room:expelled', (data) => {
    const isRoomClosed = Boolean(data && data.reason === 'room-closed');
    logDiagnostic(isRoomClosed ? '[ROOM] The super admin closed this room.' : '[ROOM] The super admin removed this viewer.', 'WARN');
    const expelledSocket = socket;
    leaveRoom();
    expelledSocket.off(); // else the closed connection would look like a network failure and join again
    expelledSocket.disconnect();
    socket = null;
    updateStatus('disconnected', themeText(isRoomClosed ? 'Room closed' : 'Removed'));
    showViewerError(themeText(isRoomClosed ? 'The super admin closed this room.' : 'The super admin removed you from this room.'));
  });

  socket.on('peer:joined', (data) => {
    logDiagnostic(`Sender joined (${data.peerId}) [mode: ${data.mediaMode || currentMediaMode}].`);
    isSenderStopped = false;
    isSenderGone = false;
    if (!isWebRtcConnected() && !isTunnelActive()) { // else another studio camera joined next to the one on screen
      updateStatus(currentMediaMode === 'tunnel-relay' ? 'waiting' : 'connecting', themeText('Connecting to sender...'));
      showWaitingOverlay(true);
    }
  });

  socket.on('studio:cameras', ({ cameras }) => {
    if (!studioSwitcherBar || !studioCamerasList) return;
    if (!cameras || cameras.length === 0) {
      studioSwitcherBar.style.display = 'none';
      return;
    }
    studioSwitcherBar.style.display = 'flex';
    studioCamerasList.innerHTML = '';
    cameras.forEach((cam, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.camId = cam.id;
      const isAct = cam.id === activeStudioCameraId || (!activeStudioCameraId && idx === 0);
      btn.className = 'studio-cam-btn' + (isAct ? ' active' : '');
      btn.textContent = cam.label || `Cam ${idx + 1}`;
      btn.addEventListener('click', () => {
        activeStudioCameraId = cam.id;
        socket.emit('studio:switch', { cameraId: cam.id });
        const allBtns = studioCamerasList.querySelectorAll('.studio-cam-btn');
        allBtns.forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        logDiagnostic(`[Studio] Switched active camera to ${cam.label}`, 'INFO');
      });
      studioCamerasList.appendChild(btn);
    });
  });

  socket.on('studio:switched', ({ activeCameraId }) => {
    const prevCameraId = activeStudioCameraId;
    activeStudioCameraId = activeCameraId;
    if (studioCamerasList) {
      const allBtns = studioCamerasList.querySelectorAll('.studio-cam-btn');
      allBtns.forEach((b) => {
        b.classList.toggle('active', b.dataset.camId === activeCameraId);
      });
    }
    logDiagnostic(`[Studio] Active studio camera changed to ${activeCameraId}`, 'INFO');
    if (prevCameraId && prevCameraId !== activeCameraId && webrtcPeer) {
      logDiagnostic(`[Studio] Resetting WebRTC connection to switch to camera ${activeCameraId}...`, 'INFO');
      webrtcPeer.close();
      webrtcPeer = null;
      updateStatus('connecting', 'Switching camera...');
    }
  });

  socket.on('control:state', (data) => {
    isHostControlEnabled = Boolean(data && data.enabled);
    if (!isHostControlEnabled && isControlActive) {
      releaseControlLocally();
      showControlEnded(ControlEndReasons.control_disabled);
    }
    updateControlUIState();
  });

  socket.on('control:helper-state', (data) => {
    if (!isControlActive || !data || isHostHelperDown === !data.available) {
      return;
    }
    isHostHelperDown = !data.available;
    showToast(isHostHelperDown ? HostHelperDownText : 'The control helper on the remote PC is back.', isHostHelperDown ? 'warn' : 'success', ControlEndMessageMs);
    showControlActiveInfo();
  });

  socket.on('control:revoked', (data) => {
    if (isControlActive) {
      releaseControlLocally();
      showControlEnded((data && ControlEndReasons[data.reason]) || themeText('Remote control was ended by the sender.'));
      logDiagnostic(`[CONTROL] Control lease revoked: ${data && data.reason ? data.reason : 'Revoked by host'}`, 'WARN');
    }
  });

  // Host clipboard through the server (fallback when the DataChannel is not open); the server only relays it from the room's sender.
  socket.on('clipboard:sync', (data) => {
    handleHostControlMessage(data ? data.msg : null);
  });

  // Experimental zrok-tunneled binary video frame reception
  socket.on('tunnel:frame', (buffer) => {
    if (currentMediaMode !== 'tunnel-relay' || !isViewerSessionActive || isSenderGone) {
      return;
    }

    if (tunnelStartTime === 0) {
      tunnelStartTime = Date.now();
      updateStatus('live', themeText('Live (zrok Tunnel Relay)'));
      hideOverlay();
      startTunnelViewerStats();
    }

    tunnelFramesReceived += 1;
    tunnelBytesReceived += buffer.byteLength || (buffer.length || 0);

    // Drop stale frame if rendering is currently busy
    if (tunnelIsRendering) {
      tunnelFramesDropped += 1;
      tunnelNextFrameBlob = buffer; // replace with freshest frame
      return;
    }

    renderBinaryFrame(buffer);
  });

function createViewerPeer(iceServers, senderId) {
  if (webrtcPeer) {
    webrtcPeer.close();
    webrtcPeer = null;
  }

  logDiagnostic('[P2P] Initializing RTCPeerConnection for viewer...', 'INFO');

  webrtcPeer = new WebRtcPeer({
    iceServers,
    onIceCandidate: (candidate) => {
      if (candidate) {
        logDiagnostic(`[ICE] Local candidate gathered: ${parseCandidateSummary(candidate)}`, 'INFO');
        socket.emit('webrtc:ice-candidate', {
          candidate: candidate.candidate,
          sdpMid: candidate.sdpMid,
          sdpMLineIndex: candidate.sdpMLineIndex,
          targetId: senderId
        });
      } else {
        logDiagnostic('[ICE] Local candidate gathering finished (null end-of-candidates).', 'INFO');
      }
    },
    onIceCandidateError: (event) => {
      logDiagnostic(`[ICE] Candidate error (${event.errorCode}): ${event.errorText || 'STUN/TURN query error'} at ${event.url || 'host'}`, 'WARN');
    },
    onIceGatheringStateChange: (state) => {
      logDiagnostic(`[ICE] Gathering state changed to: ${state}`, 'INFO');
    },
    onSignalingStateChange: (state) => {
      logDiagnostic(`[SDP] Signaling state changed to: ${state}`, 'INFO');
    },
    onTrack: (remoteStream) => {
      logDiagnostic(`[MEDIA] Remote video track received (${remoteStream.getTracks().length} track(s)). Attaching to player...`, 'INFO');
      remoteVideo.srcObject = remoteStream;
      // The track arrives with the SDP, before any media flows; only report live once ICE has connected.
      if (isWebRtcConnected()) {
        hideOverlay();
      }
      updateAudioButton();
      startPlayback().then((isPlaying) => {
        if (!isPlaying) {
          return;
        }
        if (isWebRtcConnected()) {
          updateStatus('live', themeText('Live Feed'));
        }
        logDiagnostic('[MEDIA] Playback started successfully.', 'INFO');
      });
    },
    onConnectionStateChange: (state) => {
      logDiagnostic(`[P2P] Peer connection state: ${state}`, 'INFO');
      followDirectControlPath(state);
      if (state === 'connected') {
        hideOverlay();
        updateStatus('live', themeText('Live Feed'));
        startStatsPolling();
        startPlayback();
      } else if ((state === 'disconnected' || state === 'failed') && isSenderStopped) {
        logDiagnostic('[P2P] The sender stopped the stream; the closed connection is expected.', 'INFO');
      } else if ((state === 'disconnected' || state === 'failed') && isSenderGone) {
        // The sender left the room while only the direct connection was still up.
        clearSenderMedia();
        updateStatus('waiting', themeText('Waiting for Sender...'));
        showWaitingOverlay(false);
      } else if (state === 'disconnected') {
        updateStatus('disconnected', 'Connection Interrupted');
        stopStatsPolling();
        showDisconnectOverlay('Connection Interrupted', {
          severity: 'warn',
          reason: themeText('The media connection to the sender was interrupted.'),
          hint: themeText('The sender is still online but the direct video path dropped. This often heals automatically within a few seconds — wait before reconnecting.'),
          techPoints: [
            'WebRTC peer connection state: disconnected',
            'ICE keepalive packets stopped arriving — likely a transient network hiccup',
            'Common causes: brief Wi-Fi interference, device sleep, NAT rebind, or VPN change',
            'WebRTC may recover automatically; if not recovered in ~15 s, click Reconnect'
          ]
        });
      } else if (state === 'failed') {
        updateStatus('error', 'Connection Failed');
        showDisconnectOverlay('Connection Failed', {
          severity: 'error',
          reason: themeText('Could not establish a direct video path to the sender.'),
          hint: themeText('This device and the sender cannot reach each other directly. Connect both to the same Wi-Fi, or set Advanced Settings > Transport Mode to Fallback on both.'),
          techPoints: [
            'WebRTC peer connection state: failed',
            'ICE negotiation exhausted all candidate pairs without finding a working path',
            'Cause 1: Router AP/client isolation or guest network blocks direct device traffic',
            themeText('Cause 2: Windows Firewall on the sender PC blocks inbound UDP (Wi-Fi profile set to Public)'),
            themeText('Cause 3: A VPN or virtual adapter on the sender hides its real LAN IP address'),
            themeText('Cause 4: Sender and viewer are on different networks with no TURN relay (add TURN_SERVERS to .env)'),
            'Last resort: switch Transport Mode to Fallback (zrok) on both sides'
          ]
        });
        stopStatsPolling();
      }
    },
    onIceConnectionStateChange: (state) => {
      logDiagnostic(`[ICE] ICE Connection State: ${state}`, 'INFO');
      if (state === 'connected' || state === 'completed') {
        logDiagnostic('[ICE] ✓ WebRTC media connection established successfully!', 'INFO');
      } else if (state === 'failed') {
        logDiagnostic('[ICE] ❌ ICE connection failed! Direct P2P media could not connect.', 'ERROR');
        logDiagnostic('[DIAGNOSIS] Most likely causes on the same Wi-Fi:', 'WARN');
        logDiagnostic('1. Router "AP / client isolation" (or a guest network) blocks phone-to-PC traffic.', 'WARN');
        logDiagnostic('2. Windows Firewall blocks inbound UDP for this browser (Wi-Fi profile set to Public).', 'WARN');
        logDiagnostic('3. A VPN or virtual adapter on this PC hides the real LAN route.', 'WARN');
        logDiagnostic('4. Sender and viewer are on different networks and no TURN relay is configured (set TURN_SERVERS in .env). Screen sharing also hides the sender LAN IP behind an mDNS name that other devices may not resolve.', 'WARN');
        logDiagnostic('LAST RESORT: switch Transport Mode to "Fallback - Video through zrok" (Mode B) on both sender and viewer. It works anywhere but consumes zrok quota.', 'INFO');
      }
    },
    onControlInput: handleHostControlMessage,
    onControlChannelStateChange: (state) => {
      logDiagnostic(`[CONTROL] DataChannel state: ${state}`, 'INFO');
      if (state === 'open' && clipboardSession) {
        // The helper (path B) only streams its clipboard to connections that subscribed, so subscribe again on every (re)open.
        sendClipboardSubscription(true);
      }
    }
  });

  controlPeerViewerId = socket.id;
  isDirectControlLost = false;
  webrtcPeer.createPeerConnection();

  // Flush any remote candidates that arrived before peer was ready
  if (pendingRemoteCandidates.length > 0) {
    logDiagnostic(`[ICE] Flushing ${pendingRemoteCandidates.length} queued remote candidate(s)...`, 'INFO');
    while (pendingRemoteCandidates.length > 0) {
      const cand = pendingRemoteCandidates.shift();
      webrtcPeer.addIceCandidate(cand);
    }
  }

  return webrtcPeer;
}

  socket.on('webrtc:offer', async (data) => {
    if (currentMediaMode === 'tunnel-relay') {
      return; // Ignore WebRTC offers when in tunnel-relay mode
    }
    logDiagnostic('[SDP] Received WebRTC offer from sender. Creating answer...', 'INFO');
    updateStatus('connecting', themeText('Negotiating connection...'));

    const iceServers = await fetchIceServers();
    if (!isViewerSessionActive) {
      return; // left while the configuration was loading
    }
    connectedSenderId = data.senderId || null;
    isSenderStopped = false;
    isSenderGone = false;
    const peer = createViewerPeer(iceServers, connectedSenderId);

    try {
      const answer = await peer.handleOffer(data);
      if (webrtcPeer !== peer) {
        return; // a newer offer replaced this connection; answering the old one would break the new one
      }
      logDiagnostic('[SDP] Created local WebRTC answer.', 'INFO');
      socket.emit('webrtc:answer', {
        sdp: answer.sdp,
        type: answer.type,
        targetId: connectedSenderId
      });
      logDiagnostic('[SDP] Sent WebRTC answer to sender.', 'INFO');
    } catch (err) {
      if (webrtcPeer !== peer) {
        return;
      }
      logDiagnostic(`[SDP] Error answering offer: ${err.message}`, 'ERROR');
      showViewerError(`Signaling error: ${err.message}`);
    }
  });

  socket.on('webrtc:ice-candidate', async (data) => {
    logDiagnostic(`[ICE] Received remote candidate: ${parseCandidateSummary(data.candidate)}`, 'INFO');
    if (webrtcPeer) {
      await webrtcPeer.addIceCandidate(data);
    } else {
      logDiagnostic(`[ICE] Queued remote candidate before peer ready: ${parseCandidateSummary(data.candidate)}`, 'INFO');
      pendingRemoteCandidates.push(data);
    }
  });

  socket.on('stream:state', (data) => {
    logDiagnostic(`[ROOM] Stream state update: ${data.state}`, 'INFO');
    if (data.state === 'stopped') {
      isSenderStopped = true;
      updateStatus('stopped', themeText('Stream Stopped by Sender'));
      showDisconnectOverlay(themeText('Stream Stopped'), {
        severity: 'warn',
        reason: themeText('The sender stopped the stream on purpose.'),
        hint: 'The picture comes back by itself when they start again.',
        techPoints: [
          themeText('Event: stream:state = stopped — sender emitted an explicit stop signal'),
          themeText('The sender left the room and joins it again with the next start'),
          'Use Reconnect Stream to re-join and wait for the next broadcast'
        ]
      });
    } else if (data.state === 'source-changed' || data.state === 'live') {
      isSenderStopped = false;
      // Signaling-only event: it must not claim "live" before the media connection is up or a tunnel frame arrived.
      if (isTunnelActive()) {
        updateStatus('live', themeText('Live Feed'));
        hideOverlay();
      } else if (isWebRtcConnected()) {
        updateStatus('live', themeText('Live Feed'));
        hideOverlay();
        startPlayback();
      }
    }
  });

  socket.on('sender:battery', (data) => {
    if (!data || typeof data.level !== 'number') return;
    const vitalBatteryItem = document.getElementById('vitalBatteryItem');
    const vitalBattery = document.getElementById('vitalBattery');
    const hudBatteryPill = document.getElementById('hudBatteryPill');
    const hudBatteryIcon = document.getElementById('hudBatteryIcon');
    const hudBatteryText = document.getElementById('hudBatteryText');

    const chargingIcon = data.charging ? ' ⚡' : '';
    let color = '#22c55e'; // green
    if (data.level <= 20) {
      color = '#ef4444'; // red
    } else if (data.level <= 50) {
      color = '#eab308'; // yellow
    }

    if (vitalBatteryItem && vitalBattery) {
      vitalBatteryItem.style.display = 'flex';
      vitalBattery.textContent = `${data.level}%${chargingIcon}`;
      vitalBattery.style.color = color;
    }

    if (hudBatteryPill && hudBatteryText) {
      hudBatteryPill.style.display = 'inline-flex';
      hudBatteryText.textContent = `${data.level}%`;
      hudBatteryText.style.color = color;
      if (hudBatteryIcon) {
        hudBatteryIcon.textContent = data.charging ? '⚡' : (data.level <= 20 ? '🪫' : '🔋');
      }
    }
  });

  socket.on('peer:left', (data) => {
    if (connectedSenderId && data && data.peerId && data.peerId !== connectedSenderId) {
      logDiagnostic('[ROOM] Another studio camera left the room; the current picture is not affected.', 'INFO');
      if (isSenderStopped && isWebRtcConnected()) {
        updateStatus('live', themeText('Live Feed')); // it was that camera that stopped, so take its message off the picture
        hideOverlay();
      }
      isSenderStopped = false;
      return;
    }
    if (data && data.replaced) {
      // The same sender continues on another connection (page reload, network change, or its PC's background service).
      // The server keeps the control lease, so control goes on as soon as the new picture arrives.
      logDiagnostic('[ROOM] The sender continues on a new connection.', 'INFO');
      if (isControlActive) {
        sendControlInput({ type: 'release_all' });
        sendInputOverSocket({ type: 'release_all' }); // the direct channel ends at the connection that was replaced
      }
      clearSenderMedia();
      isHostHelperDown = false;
      isSenderStopped = false;
      isSenderGone = false;
      updateStatus('connecting', themeText('Sender is reconnecting...'));
      showWaitingOverlay(true);
      return;
    }
    logDiagnostic('[ROOM] Sender left the room.', 'INFO');
    isSenderGone = sendersInRoom === 0;
    if (isControlActive) {
      releaseControlLocally(); // first: the direct connection may still be up and lift the held keys
      showControlEnded(ControlEndReasons.sender_disconnected);
    }
    clearSenderMedia();
    closeControlModal();
    isHostControlEnabled = false;
    updateControlUIState();
    if (isSenderStopped) {
      return; // "Stream Stopped" is on screen and explains more than "disconnected"
    }
    updateStatus('waiting', themeText('Sender Left. Waiting...'));
    showDisconnectOverlay(themeText('Sender Disconnected'), {
      severity: 'warn',
      reason: themeText('The sender left or lost connection to the server.'),
      hint: themeText('This happens when the sender closes the page, reloads, changes network, or their internet drops. They may reconnect automatically within seconds.'),
      techPoints: [
        themeText('Event: peer:left — sender socket disconnected from signaling server'),
        'Possible causes: browser tab closed, page reload, network interface change, VPN connect/disconnect',
        themeText('If using screen share over RDC: closing or changing the VPN on the sender machine is a common cause'),
        themeText('Sender has auto-rejoin; if streaming is still active on their side they should reconnect automatically')
      ]
    });
  });

  socket.on('room:error', (data) => {
    showViewerError(data.message);
    logDiagnostic(`[ROOM] Signaling error: ${data.message}`, 'ERROR');
  });

  socket.on('connect', () => {
    logDiagnostic(`[SOCKET] Connected to signaling server (ID: ${socket.id})`, 'INFO');
    if (!isViewerSessionActive && !btnJoin.disabled) {
      updateStatus('disconnected', themeText('Disconnected'));
    }
    rejoinRoomAsViewer();
  });

  socket.on('disconnect', (reason) => {
    logDiagnostic(`[SOCKET] Disconnected from signaling server (${reason})`, 'WARN');
    stopStatsPolling();
    if (isControlActive) {
      const heldToken = controllerToken;
      // The lease is resumed after a short network drop, but fullscreen could not be entered again without a click.
      releaseControlLocally({ keepFullscreen: true });
      resumableControllerToken = heldToken;
    }
    if (isViewerSessionActive) {
      updateStatus('connecting', 'Connection Lost - Reconnecting...');
    } else {
      updateStatus('disconnected', 'Server Disconnected');
    }
  });

  socket.on('connect_error', (err) => {
    logDiagnostic(`[SOCKET] Connection error: ${err.message}`, 'ERROR');
  });
}

async function pollStats() {
  const peer = webrtcPeer;
  if (!peer) {
    return;
  }
  const stats = await peer.getStatsReport();
  if (!stats || webrtcPeer !== peer || !statsInterval) {
    return; // the sender left or the connection was replaced meanwhile
  }
  if (stats.rtt) {
    const pairInfo = `${stats.localCandidateType || '?'} (${stats.localAddress || '?'}) <-> ${stats.remoteCandidateType || '?'} (${stats.remoteAddress || '?'})`;
    const fps = stats.framesPerSecond !== null && stats.framesPerSecond !== undefined ? `${stats.framesPerSecond} FPS` : 'active';
    const res = stats.frameWidth ? ` (${stats.frameWidth}x${stats.frameHeight})` : '';
    logDiagnostic(`[STATS] Pair: ${pairInfo} | RTT: ${stats.rtt} | Inbound: ${fps}${res}`, 'INFO');
  }
  if (stats.pathKind) {
    setPathIndicator(stats.pathKind);
    if (stats.pathKind !== lastLoggedPathKind) {
      lastLoggedPathKind = stats.pathKind;
      const description = describePath(stats.pathKind);
      logDiagnostic(`[PATH] ${description ? description.text : stats.pathKind}`, stats.pathKind === 'lan' ? 'INFO' : 'WARN');
    }
  }
  const fpsVal = (stats.framesPerSecond !== null && stats.framesPerSecond !== undefined) ? Math.round(stats.framesPerSecond) : null;
  const resVal = (stats.frameWidth && stats.frameHeight) ? `${stats.frameWidth} × ${stats.frameHeight}` : (remoteVideo && remoteVideo.videoWidth ? `${remoteVideo.videoWidth} × ${remoteVideo.videoHeight}` : null);
  updateVitals({
    fps: fpsVal,
    resolution: resVal,
    path: stats.pathKind,
    rtt: stats.rtt
  });
}

function startStatsPolling() {
  stopStatsPolling();
  statsStartTimer = setTimeout(pollStats, 1000); // the vitals bar should not show dashes until the first interval ends
  statsInterval = setInterval(pollStats, 4000);
}


function startTunnelViewerStats() {
  stopStatsPolling();
  statsInterval = setInterval(() => {
    if (tunnelStartTime === 0) {
      return;
    }
    const elapsedSecs = Math.max(1, Math.round((Date.now() - tunnelStartTime) / 1000));
    const avgFps = (tunnelFramesReceived / elapsedSecs).toFixed(1);
    const mbRecv = (tunnelBytesReceived / (1024 * 1024)).toFixed(2);
    const estMbPerHour = ((tunnelBytesReceived / elapsedSecs) * 3600 / (1024 * 1024)).toFixed(1);

    logDiagnostic(
      `[Tunnel Stats] Elapsed: ${elapsedSecs}s | Recv: ${tunnelFramesReceived} frames (${avgFps} FPS) | ` +
      `Dropped: ${tunnelFramesDropped} | Data: ${mbRecv} MB (Est: ${estMbPerHour} MB/hr)`
    );

    updateVitals({
      fps: Math.round(parseFloat(avgFps) || 0),
      resolution: (remoteCanvas && remoteCanvas.width && remoteCanvas.height) ? `${remoteCanvas.width} × ${remoteCanvas.height}` : null,
      path: 'tunnel-relay'
    });
  }, 4000);
}

function renderBinaryFrame(buffer) {
  tunnelIsRendering = true;
  const blob = new Blob([buffer], { type: 'image/jpeg' });
  const objectUrl = URL.createObjectURL(blob);
  const img = new Image();

  img.onload = () => {
    if (remoteCanvas && canvasContext) {
      if (remoteCanvas.width !== img.width || remoteCanvas.height !== img.height) {
        remoteCanvas.width = img.width;
        remoteCanvas.height = img.height;
        syncVideoTransforms();
      }
      canvasContext.drawImage(img, 0, 0, img.width, img.height);
    }
    URL.revokeObjectURL(objectUrl);
    tunnelIsRendering = false;

    // Drain queued freshest frame if any
    if (tunnelNextFrameBlob) {
      const nextBuf = tunnelNextFrameBlob;
      tunnelNextFrameBlob = null;
      renderBinaryFrame(nextBuf);
    }
  };

  img.onerror = () => {
    URL.revokeObjectURL(objectUrl);
    tunnelIsRendering = false;
  };

  img.src = objectUrl;
}

function stopStatsPolling() {
  clearTimeout(statsStartTimer);
  if (statsInterval) {
    clearInterval(statsInterval);
    statsInterval = null;
  }
}

function leaveRoom() {
  logDiagnostic('Leaving room...');
  if (isControlActive) {
    releaseControlLocally();
  }
  clearViewerError();
  clearInfo();
  closeControlModal();
  if (zoomController) {
    zoomController.resetZoom();
  }
  const leftRoom = isViewerSessionActive ? currentRoomId : null;
  isViewerSessionActive = false;
  isSenderStopped = false;
  isSenderGone = false;
  sendersInRoom = 0;
  activeViewerPin = null;
  resumableControllerToken = null;
  cancelViewerRejoin();
  getChatManager().setRoom(null);

  if (socket) {
    socket.emit('room:leave');
  }

  clearSenderMedia();
  stopVcamFramePump();
  exitAutoFullscreen();

  const lastRoom = rememberedRoomId || currentRoomId || getSessionLastRoom();
  if (lastRoom) {
    rememberedRoomId = lastRoom;
    if (roomIdInput && !roomIdInput.value) {
      roomIdInput.value = lastRoom;
    }
    if (accessPinInput && !accessPinInput.value && rememberedPin) {
      accessPinInput.value = rememberedPin;
    }
  }
  copyJoinFieldsToOverlay();
  showOverlay(themeText('Stream Inactive'), leftRoom
    ? themeText('You left room "{0}". Join again or enter another room.', leftRoom)
    : themeText('Enter the Room ID and click Join Stream to watch live'));
  const rosterCard = document.getElementById('rosterCard');
  if (rosterCard) {
    rosterCard.style.display = 'none';
  }

  isHostControlEnabled = false;
  updateControlUIState();

  currentRoomId = null;

  if (pythonLinkCard) {
    pythonLinkCard.style.display = 'none';
  }

  if (appWorkspace) {
    appWorkspace.classList.remove('streaming-active');
  }
  if (viewerSessionActivePanel) {
    viewerSessionActivePanel.style.display = 'none';
  }

  btnJoin.disabled = false;
  btnLeave.disabled = true;
  updateStatus('disconnected', themeText('Disconnected'));
  logDiagnostic('Left room.');
}

btnJoin.addEventListener('click', joinRoom);
btnLeave.addEventListener('click', leaveRoom);

/**
 * The browser fixes the size of a fullscreen element, so the picture could not make room for the phone keyboard. On touch
 * devices the page goes fullscreen instead, and the picture fills it by style.
 */
function getFullscreenTarget() {
  return matchesMedia('(pointer: coarse)') ? document.documentElement : videoWrapper;
}

function showFullscreenUnsupported() {
  showToast('Fullscreen is not supported in this browser', 'warn');
}

btnFullscreen.addEventListener('click', () => {
  if (document.fullscreenElement) {
    document.exitFullscreen();
  } else if (document.webkitFullscreenElement) {
    document.webkitExitFullscreen();
  } else if (typeof videoWrapper.requestFullscreen === 'function') {
    getFullscreenTarget().requestFullscreen().catch((err) => {
      logDiagnostic(`Fullscreen error: ${err.message}`, 'WARN');
    });
  } else if (typeof videoWrapper.webkitRequestFullscreen === 'function') {
    getFullscreenTarget().webkitRequestFullscreen();
  } else if (typeof remoteVideo.webkitEnterFullscreen === 'function' && currentMediaMode !== 'tunnel-relay') {
    try {
      remoteVideo.webkitEnterFullscreen(); // iPhone: only a video element can be fullscreen
    } catch (err) {
      logDiagnostic(`Fullscreen error: ${err.message}`, 'WARN');
      showFullscreenUnsupported();
    }
  } else {
    showFullscreenUnsupported();
  }
});

const hudKeyboardPill = document.getElementById('hudKeyboardPill');

function showControlActiveInfo() {
  if (isHostHelperDown) {
    showInfo(HostHelperDownText);
    return;
  }
  const isTouchDevice = matchesMedia('(pointer: coarse)');
  showInfo(`Remote control active. Press Release${isTouchDevice ? '' : ' or Ctrl+Alt+Shift+Q'} to stop.`);
}

let wasKeyboardCaptured = false;

function renderKeyboardCaptureState(state) {
  const info = describeKeyboardCapture(state);
  if (wasKeyboardCaptured && isControlActive && state !== KeyboardCaptureState.LOCKED) {
    showControlActiveInfo(); // the "Keyboard captured" message below is no longer true
  }
  wasKeyboardCaptured = state === KeyboardCaptureState.LOCKED;
  if (hudKeyboardPill) {
    hudKeyboardPill.style.display = info.label ? 'inline-flex' : 'none';
    hudKeyboardPill.textContent = info.label;
    hudKeyboardPill.title = info.title;
    hudKeyboardPill.dataset.tone = info.tone;
    hudKeyboardPill.disabled = !info.actionable;
  }
  if (state === KeyboardCaptureState.LOCKED) {
    showInfo('Keyboard captured: Ctrl+W, Ctrl+T and Alt+Tab now go to the remote PC. Hold Esc to leave fullscreen, press Ctrl+Alt+Shift+Q to release control.');
  } else if (state === KeyboardCaptureState.UNSUPPORTED) {
    logDiagnostic('[CONTROL] Keyboard Lock unavailable (needs Chrome/Edge on https or localhost); browser shortcuts such as Ctrl+W will still act on this browser.', 'WARN');
  } else if (state === KeyboardCaptureState.FAILED) {
    logDiagnostic('[CONTROL] Keyboard Lock was refused by the browser.', 'WARN');
  }
}

const keyboardCapture = new KeyboardCaptureController({
  navigatorObject: navigator,
  documentObject: document,
  windowObject: window,
  onStateChange: renderKeyboardCaptureState
});

function syncKeyboardLock() {
  return keyboardCapture.sync(isControlActive);
}

function matchesMedia(query) {
  return typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
}

let hasAutoFullscreen = false; // entered for remote control, so it ends together with the control

function enterFullscreenForKeyboardCapture(isExplicit = false) {
  if (keyboardCapture.isFullscreen() || !videoWrapper || typeof videoWrapper.requestFullscreen !== 'function') {
    return;
  }
  if (!isExplicit && matchesMedia('(pointer: coarse)')) {
    return; // no physical keyboard to capture on a touch device
  }
  getFullscreenTarget().requestFullscreen().then(() => {
    hasAutoFullscreen = true;
    if (!isControlActive) {
      exitAutoFullscreen();
    }
  }).catch((err) => {
    logDiagnostic(`[CONTROL] Fullscreen for keyboard capture was refused: ${err.message}`, 'WARN');
  });
}

function exitAutoFullscreen() {
  if (!hasAutoFullscreen) {
    return;
  }
  hasAutoFullscreen = false;
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  }
}

if (hudKeyboardPill) {
  hudKeyboardPill.addEventListener('click', () => enterFullscreenForKeyboardCapture(true));
}

const FullscreenNodeIds = [
  'mobileControlToolbar', 'btnToolbarExpand', 'mobileModifierBar',
  'interactionMethodSheet', 'shortcutsSheet', 'specialKeysSheet', 'controlSettingsSheet',
  'controlModal', 'chatFloatingBtn', 'chatBackdrop', 'chatDrawer', 'appToastContainer'
];

/** Only the fullscreen element and its children are painted, so the controls outside the video move into it. */
function moveControlsToFullscreenHost() {
  const fullscreenElement = document.fullscreenElement || document.webkitFullscreenElement;
  const host = fullscreenElement && fullscreenElement === videoWrapper ? videoWrapper : document.body;
  const chatMessages = document.getElementById('chatMessages');
  const chatScrollTop = chatMessages ? chatMessages.scrollTop : 0;
  for (const id of FullscreenNodeIds) {
    const node = document.getElementById(id);
    if (node && node.parentNode !== host) { // a needless move would take the focus from the hidden keyboard input
      host.appendChild(node);
    }
  }
  if (chatMessages) {
    chatMessages.scrollTop = chatScrollTop;
  }
}

/** With a mouse the open toolbar would cover the window titles of the remote PC. */
function collapseToolbarInDesktopFullscreen() {
  if (isControlActive && mobileRemoteController && keyboardCapture.isFullscreen() && matchesMedia('(hover: hover) and (pointer: fine)')) {
    mobileRemoteController.setToolbarCollapsed(true);
  }
}

function handleFullscreenChange() {
  const isFs = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
  document.body.classList.toggle('is-fullscreen', isFs);
  if (videoWrapper) {
    videoWrapper.classList.toggle('is-fullscreen', isFs);
  }
  moveControlsToFullscreenHost();
  if (!isFs) {
    hasAutoFullscreen = false;
  }
  collapseToolbarInDesktopFullscreen();
  handlePictureResize();
  syncKeyboardLock();
}

document.addEventListener('fullscreenchange', handleFullscreenChange);
document.addEventListener('webkitfullscreenchange', handleFullscreenChange);

if (videoWrapper) {
  videoWrapper.addEventListener('dblclick', (e) => {
    if (e.target && e.target.closest('button, a, input, select, .control-bottom-sheet, .modal-overlay, #chatDrawer, #chatBackdrop')) {
      return;
    }
    if (isControlActive) {
      e.preventDefault();
      return;
    }
    btnFullscreen.click();
  });
}

if (remoteVideo) {
  remoteVideo.addEventListener('click', () => {
    if (!isControlActive && remoteVideo.srcObject && remoteVideo.paused) {
      remoteVideo.play().then(clearPlaybackMessage).catch(() => {});
    }
  });
}

const gridOverlay = document.getElementById('gridOverlay');
const transformController = new StreamTransformController(remoteVideo, gridOverlay);

if (videoWrapper) {
  zoomController = new ZoomController({
    containerElement: videoWrapper,
    targetElements: [remoteVideo, remoteCanvas],
    minScale: 1.0,
    maxScale: 4.0,
    isControlActive: () => isControlActive
  });

  mobileRemoteController = new MobileRemoteController({
    containerElement: videoWrapper,
    videoElement: remoteVideo,
    getVideoElement: () => (currentMediaMode === 'tunnel-relay' ? remoteCanvas : remoteVideo),
    zoomController,
    sendControlInput,
    isControlActive: () => isControlActive,
    releaseControl
  });
}

function syncVideoTransforms() {
  if (!zoomController || !transformController) {
    return;
  }
  const parts = [];
  if (transformController.rotationDegrees !== 0) {
    parts.push(`rotate(${transformController.rotationDegrees}deg)`);
  }
  if (transformController.rotationDegrees % 180 !== 0) {
    // Turned by 90 degrees the picture box has its sides swapped; scale it so that it fits into the container again.
    const isTunnel = currentMediaMode === 'tunnel-relay';
    const videoWidth = isTunnel ? remoteCanvas.width : remoteVideo.videoWidth;
    const videoHeight = isTunnel ? remoteCanvas.height : remoteVideo.videoHeight;
    const { clientWidth, clientHeight } = videoWrapper;
    if (videoWidth && videoHeight && clientWidth && clientHeight) {
      const box = calculateVideoRenderBox(clientWidth, clientHeight, videoWidth, videoHeight);
      parts.push(`scale(${Math.min(clientWidth / box.height, clientHeight / box.width).toFixed(4)})`);
    }
  }
  if (transformController.isMirrored) {
    parts.push('scaleX(-1)');
  }
  zoomController.setExternalTransform(parts.join(' '));
}

/** The drawn cursor and the scale of a turned picture are in pixels of the video area. */
function handlePictureResize() {
  syncVideoTransforms();
  if (mobileRemoteController) {
    mobileRemoteController.updateCursorOverlay(mobileRemoteController.normX, mobileRemoteController.normY);
  }
}

window.addEventListener('resize', handlePictureResize);
if (remoteVideo) {
  remoteVideo.addEventListener('resize', syncVideoTransforms);
  remoteVideo.addEventListener('loadedmetadata', syncVideoTransforms);
}

const btnHudFlipH = document.getElementById('btnHudFlipH');
const btnHudRotate = document.getElementById('btnHudRotate');
const btnHudGrid = document.getElementById('btnHudGrid');
const btnHudAudio = document.getElementById('btnHudAudio');
const btnPushToTalk = document.getElementById('btnPushToTalk');
const btnHudRecord = document.getElementById('btnHudRecord');
const recIndicator = document.getElementById('recIndicator');
const recTimerText = document.getElementById('recTimerText');
const btnShareViewerLink = document.getElementById('btnShareViewerLink');

function updateAudioButton() {
  if (!btnHudAudio || !remoteVideo) {
    return;
  }
  const stream = remoteVideo.srcObject;
  const hasNoAudio = currentMediaMode === 'tunnel-relay' || Boolean(stream && stream.getAudioTracks().length === 0);
  const isSoundOn = !hasNoAudio && !remoteVideo.muted;
  const label = hasNoAudio ? themeText('The sender has no audio') : (isSoundOn ? themeText('Mute sound') : themeText('Unmute sound'));
  btnHudAudio.disabled = hasNoAudio;
  btnHudAudio.style.color = isSoundOn ? 'var(--tone-ok)' : 'inherit';
  btnHudAudio.title = label;
  btnHudAudio.setAttribute('aria-label', label);
  const wavesIcon = document.getElementById('audioWavesIcon');
  const mutedIcon = document.getElementById('audioMutedIcon');
  if (wavesIcon && mutedIcon) {
    wavesIcon.style.display = isSoundOn ? 'inline' : 'none';
    mutedIcon.style.display = isSoundOn ? 'none' : 'inline';
  }
}

if (btnHudAudio && remoteVideo) {
  btnHudAudio.addEventListener('click', () => {
    remoteVideo.muted = !remoteVideo.muted;
    logDiagnostic(`[Audio] Remote audio playback ${remoteVideo.muted ? 'muted' : 'unmuted'}.`, 'INFO');
  });
  remoteVideo.addEventListener('volumechange', () => {
    updateAudioButton();
    if (!remoteVideo.muted) {
      isMutedByAutoplay = false;
      clearPlaybackMessage();
    }
  });
  updateAudioButton();
}

if (btnPushToTalk) {
  btnPushToTalk.addEventListener('click', () => {
    if (socket && currentRoomId) {
      socket.emit('intercom:message', { type: 'chime', message: 'Viewer paged sender' });
      btnPushToTalk.style.color = 'var(--accent-cyan)';
      logDiagnostic('[Intercom] Talkback chime sent to sender.', 'INFO');
      setTimeout(() => {
        btnPushToTalk.style.color = 'inherit';
      }, 1000);
    } else {
      showViewerError(themeText('Join a live room before sending intercom chime.'));
    }
  });
}

if (btnHudFlipH) {
  btnHudFlipH.addEventListener('click', () => {
    const isMirrored = transformController.toggleMirror();
    btnHudFlipH.style.color = isMirrored ? 'var(--accent-cyan)' : 'inherit';
    syncVideoTransforms();
  });
}

if (btnHudRotate) {
  btnHudRotate.addEventListener('click', () => {
    transformController.rotate();
    syncVideoTransforms();
  });
}

if (btnHudGrid) {
  btnHudGrid.addEventListener('click', () => {
    const isActive = transformController.toggleGrid();
    btnHudGrid.style.color = isActive ? 'var(--accent-cyan)' : 'inherit';
  });
}

let streamRecorder = null;
if (btnHudRecord && remoteVideo) {
  streamRecorder = new StreamRecorder(remoteVideo, {
    onStart: () => {
      if (recIndicator) { recIndicator.classList.add('active'); }
      btnHudRecord.style.color = '#ef4444';
      logDiagnostic('[Record] Video recording started on viewer.', 'INFO');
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
      if (currentRoomId) {
        const isTunnel = currentMediaMode === 'tunnel-relay';
        const hasPicture = !isTunnel || isTunnelActive();
        if (hasPicture) {
          streamRecorder.mediaElement = isTunnel ? remoteCanvas.captureStream() : remoteVideo;
        }
        if (!hasPicture || !streamRecorder.start()) {
          showToast('Nothing to record yet', 'warn');
        }
      } else {
        showViewerError(themeText('Join a live room before starting recording.'));
      }
    }
  });
}

if (btnShareViewerLink) {
  btnShareViewerLink.addEventListener('click', () => {
    const url = buildShareUrl('/viewer', {
      roomId: currentRoomId || roomIdInput?.value || '',
      pin: accessPinInput?.value || '',
      mode: currentMediaMode,
      autostart: true
    });
    copyTextToClipboard(url, btnShareViewerLink, '✓ Link Copied!');
  });
}

if (btnHudFullscreen) {
  btnHudFullscreen.addEventListener('click', () => {
    btnFullscreen.click();
  });
}

if (btnHudSnapshot) {
  btnHudSnapshot.addEventListener('click', () => {
    const isTunnel = currentMediaMode === 'tunnel-relay';
    const hasPicture = !isTunnel || isTunnelActive(); // a canvas has a size even before the first frame
    if (hasPicture && captureFrameSnapshot(isTunnel ? remoteCanvas : remoteVideo, 'viewer-stream-snapshot')) {
      logDiagnostic('[HUD] Captured stream still snapshot image.', 'INFO');
    } else {
      showToast('No picture yet', 'warn');
    }
  });
}

if (btnHudPip) {
  if (!document.pictureInPictureEnabled) {
    btnHudPip.style.display = 'none';
  }
  btnHudPip.addEventListener('click', async () => {
    if (document.pictureInPictureEnabled && remoteVideo) {
      try {
        if (document.pictureInPictureElement) {
          await document.exitPictureInPicture();
        } else {
          await remoteVideo.requestPictureInPicture();
        }
      } catch (err) {
        logDiagnostic(`Picture-in-Picture error: ${err.message}`, 'WARN');
      }
    }
  });
}

if (btnOverlayReconnect) {
  btnOverlayReconnect.addEventListener('click', () => {
    const rid = rememberedRoomId || (roomIdInput && roomIdInput.value.trim()) || getSessionLastRoom();
    const rpin = rememberedPin || (accessPinInput && accessPinInput.value.trim()) || getSessionLastPin() || '123456';
    if (rid && roomIdInput) {
      roomIdInput.value = rid;
    }
    if (rpin && accessPinInput) {
      accessPinInput.value = rpin;
    }
    logDiagnostic(`[Reconnect] Reconnecting to room "${rid || 'unknown'}"...`, 'INFO');
    joinRoom();
  });
}

// Window unload cleanup
window.addEventListener('beforeunload', () => {
  // Only the recording is saved here: this event also fires for downloads and when the user answers "Stay" to the
  // keyboard capture prompt, and neither may end the session.
  if (streamRecorder && streamRecorder.isRecording) {
    streamRecorder.stop();
  }
});

// The page is really going away, possibly into the back/forward cache: leave the room and close the connection, so the
// control lease is free at once and neither the seat in the room nor the clipboard session outlives the page.
window.addEventListener('pagehide', () => {
  leaveRoom();
  stopClipboardSync();
  closeSocketOnPageLeave(socket);
});

function updateControlUIState() {
  if (mobileRemoteController) {
    if (isControlActive) {
      mobileRemoteController.onControlGranted();
    } else {
      mobileRemoteController.onControlReleased();
    }
  }

  if (viewerControlSidebarCard) {
    viewerControlSidebarCard.style.display = isViewerSessionActive ? 'block' : 'none';
  }

  if (isControlActive) {
    if (viewerControlStatusBadge) {
      viewerControlStatusBadge.textContent = themeText('Controlling');
      viewerControlStatusBadge.style.background = 'rgba(var(--rgb-ok), 0.2)';
      viewerControlStatusBadge.style.color = 'var(--tone-ok)';
    }
    if (viewerControlInactiveState) {
      viewerControlInactiveState.style.display = 'none';
    }
    if (viewerControlActiveState) {
      viewerControlActiveState.style.display = 'block';
    }
  } else if (isHostControlEnabled) {
    if (viewerControlStatusBadge) {
      viewerControlStatusBadge.textContent = 'Available';
      viewerControlStatusBadge.style.background = 'rgba(var(--rgb-focus), 0.2)';
      viewerControlStatusBadge.style.color = 'var(--accent-cyan)';
    }
    if (viewerControlInactiveState) {
      viewerControlInactiveState.style.display = 'block';
    }
    if (viewerControlActiveState) {
      viewerControlActiveState.style.display = 'none';
    }
    if (viewerControlHelpText) {
      viewerControlHelpText.textContent = themeText('The sender allows remote control. Click below to enter the Control PIN or the permanent password.');
      viewerControlHelpText.style.color = 'var(--text-secondary)';
    }
  } else {
    if (viewerControlStatusBadge) {
      viewerControlStatusBadge.textContent = themeText('Off on sender');
      viewerControlStatusBadge.style.background = 'rgba(255, 255, 255, 0.1)';
      viewerControlStatusBadge.style.color = 'var(--text-muted)';
    }
    if (viewerControlInactiveState) {
      viewerControlInactiveState.style.display = 'block';
    }
    if (viewerControlActiveState) {
      viewerControlActiveState.style.display = 'none';
    }
    if (viewerControlHelpText) {
      viewerControlHelpText.textContent = ControlOffText;
      viewerControlHelpText.style.color = 'var(--text-muted)';
    }
  }

  if (btnHudControl) {
    btnHudControl.style.display = isViewerSessionActive ? 'inline-flex' : 'none';
    btnHudControl.style.color = isControlActive ? 'var(--accent-cyan)' : 'inherit';
    btnHudControl.title = isControlActive
      ? 'Active Remote Desktop Control (Click to Release)'
      : (isHostControlEnabled ? 'Request Remote Desktop Control (Ready)' : themeText('Remote Desktop Control (Off on sender)'));
  }
  if (hudControlPill) {
    hudControlPill.style.display = isControlActive ? 'inline-flex' : 'none';
  }
  if (btnSidebarRequestControl) {
    btnSidebarRequestControl.disabled = !isHostControlEnabled;
  }
  if (btnSubmitControl) {
    btnSubmitControl.disabled = !isHostControlEnabled;
  }
  refreshControlModalStatus();
}

/** Keep the open dialog in step with the sender's switch; other messages (wrong PIN) stay as they are. */
function refreshControlModalStatus() {
  if (!controlModalStatus) {
    return;
  }
  if (!isHostControlEnabled) {
    controlModalStatus.textContent = ControlOffText;
    controlModalStatus.style.color = 'var(--accent-amber)';
  } else if (controlModalStatus.textContent === ControlOffText) {
    controlModalStatus.textContent = '';
    controlModalStatus.style.color = 'inherit';
  }
}

function openControlModal() {
  if (!isViewerSessionActive || !currentRoomId) {
    showViewerError(themeText('Join a live room first to request remote desktop control.'));
    return;
  }
  if (controlCredentialInput && autoControlPinInput && autoControlPinInput.value.trim() && !controlCredentialInput.value) {
    controlCredentialInput.value = autoControlPinInput.value.trim();
  }
  if (controlModalStatus) {
    controlModalStatus.textContent = '';
    controlModalStatus.style.color = 'inherit';
  }
  refreshControlModalStatus();
  openModal(controlModal, controlCredentialInput);
}

function closeControlModal(options) {
  closeModal(controlModal, options);
}

function submitControlRequest(credentialOverride = null) {
  if (!currentRoomId || !socket) {
    return;
  }
  const credential = (credentialOverride !== null && typeof credentialOverride === 'string')
    ? credentialOverride.trim()
    : (controlCredentialInput ? controlCredentialInput.value.trim() : '');

  if (!credential) {
    if (controlModalStatus) {
      controlModalStatus.textContent = 'Please enter PIN or password.';
      controlModalStatus.style.color = 'var(--accent-red)';
    }
    return;
  }

  if (controlModalStatus) {
    controlModalStatus.textContent = themeText('Authenticating...');
    controlModalStatus.style.color = 'var(--text-secondary)';
  }

  socket.emit('control:request-lease', {
    roomId: currentRoomId,
    credential,
    controllerToken: resumableControllerToken || undefined
  }, (response) => {
    if (response && response.success) {
      if (controlCredentialInput) {
        controlCredentialInput.blur();
      }
      // Before anything else: the next Enter belongs to the remote PC, not to the button that opened the dialog.
      closeControlModal({ restoreFocus: false });
      // Reserved shortcuts (Ctrl+W, Ctrl+T) are only delivered while fullscreen with Keyboard Lock; the lease
      // answer arrives within the click's activation window, so fullscreen can still be requested here.
      activateControlLease(response);
      enterFullscreenForKeyboardCapture();
      syncKeyboardLock();
    } else {
      const errMsg = response && response.error ? response.error : 'Failed to acquire control lease';
      if (controlModal && controlModal.style.display !== 'flex') {
        openControlModal();
      }
      if (controlModalStatus && isHostControlEnabled) {
        controlModalStatus.textContent = errMsg;
        controlModalStatus.style.color = 'var(--accent-red)';
      }
      logDiagnostic(`[CONTROL] Control lease request failed: ${errMsg}`, 'WARN');
    }
  });
}

function activateControlLease(response) {
  isControlActive = true;
  isHostHelperDown = false;
  controllerToken = response.controllerToken || null;
  resumableControllerToken = null;
  startClipboardSync();
  setViewTransformsLocked(true);
  updateControlUIState();
  collapseToolbarInDesktopFullscreen();
  const isTouchDevice = matchesMedia('(pointer: coarse)');
  if (mobileRemoteController && isTouchDevice) {
    // In mouse mode a tap clicks where the remote cursor is, so put it under the arrow drawn on this screen.
    sendControlInput({ type: 'mouse_move', x: mobileRemoteController.normX, y: mobileRemoteController.normY });
  }
  logDiagnostic('[CONTROL] Remote desktop control lease granted.', 'INFO');
  clearViewerError();
  showControlActiveInfo();
}

/** Clicks are translated for an upright picture only, so Mirror and Rotate are switched off while controlling. */
function setViewTransformsLocked(isLocked) {
  if (isLocked) {
    transformController.isMirrored = false;
    transformController.rotationDegrees = 0;
    if (btnHudFlipH) {
      btnHudFlipH.style.color = 'inherit';
    }
    syncVideoTransforms();
  }
  for (const button of [btnHudFlipH, btnHudRotate]) {
    if (button) {
      button.dataset.title = button.dataset.title || button.title;
      button.disabled = isLocked;
      button.title = isLocked ? 'Not available while controlling' : button.dataset.title;
    }
  }
}

function showControlEnded(message) {
  showInfo(message, ControlEndMessageMs);
  showToast(message, 'warn', ControlEndMessageMs); // on phones the sidebar message is below the picture
}

/**
 * Continue controlling after a short connection loss. The server keeps the lease for the holder of the token during the
 * grace period; before the token was sent back, the controller itself was refused for a minute, even with the right PIN.
 */
function resumeControlLease() {
  const token = resumableControllerToken;
  if (!token || isControlActive) {
    return;
  }
  const giveUp = () => {
    resumableControllerToken = null;
    logDiagnostic('[CONTROL] The control lease could not be resumed; request control again.', 'WARN');
    exitAutoFullscreen();
    showControlEnded(ControlEndReasons.not_resumed);
  };
  if (!isHostControlEnabled) {
    giveUp(); // the server ends the lease when the sender switches control off or leaves
    return;
  }
  const isObsolete = () => resumableControllerToken !== token || isControlActive || !isViewerSessionActive;
  socket.timeout(LeaseResumeTimeoutMs).emit('control:request-lease', { roomId: currentRoomId, credential: '', controllerToken: token }, (timeoutError, response) => {
    if (isObsolete()) {
      return;
    }
    if (timeoutError || !response) {
      // No answer is not a refusal. After another reconnect the rejoin asks again by itself.
      setTimeout(() => {
        if (!isObsolete() && socket.connected) {
          resumeControlLease();
        }
      }, LeaseResumeRetryMs);
    } else if (response.success) {
      activateControlLease(response);
      syncKeyboardLock();
    } else {
      giveUp();
    }
  });
}

function releaseControl() {
  if (isControlActive && socket && socket.connected && currentRoomId) {
    socket.emit('control:release', { roomId: currentRoomId });
  }
  releaseControlLocally();
}

function releaseControlLocally({ keepFullscreen = false } = {}) {
  if (isControlActive) {
    isControlActive = false;
    isHostHelperDown = false;
    // Every path that ends control (release, revoke, host disabled, sender left, disconnect, leave, unload) ends up here.
    stopClipboardSync();
    syncKeyboardLock();
    controllerToken = null;
    // Flushes any key still held back for a clipboard sync, in order, and then releases everything on the host.
    sendControlInput({ type: 'release_all' });
    setViewTransformsLocked(false);
    updateControlUIState();
    if (!keepFullscreen) {
      exitAutoFullscreen();
    }
    logDiagnostic('[CONTROL] Remote desktop control released.', 'INFO');
    showInfo('Remote desktop control released.', ControlEndMessageMs);
  }
}

// Clipboard sync (ADR-054, architecture section 26). Chunks of one transfer always travel on one channel: the control
// DataChannel when it is open, else the signaling socket.
const clipboardTransport = createClipboardTransport({
  routes: [
    {
      name: 'datachannel',
      isAvailable: isDirectControlUsable,
      send: (message) => webrtcPeer.sendControlInput(message),
      getBufferedAmount: () => webrtcPeer.getControlBufferedAmount()
    },
    {
      name: 'socket',
      isAvailable: () => Boolean(socket && socket.connected && currentRoomId),
      send: (message) => {
        socket.emit('clipboard:sync', { roomId: currentRoomId, msg: message });
        return true;
      }
    }
  ]
});

/**
 * Tell a native helper sender (path B, no sender page in between) to stream or stop streaming its clipboard to this
 * viewer. The sender page ignores the message and sends its own subscription from the lease events.
 * @param {boolean} enabled
 * @returns {boolean} true when the message was handed to the DataChannel.
 */
function sendClipboardSubscription(enabled) {
  if (webrtcPeer && webrtcPeer.isControlDataChannelOpen()) {
    return webrtcPeer.sendControlInput(createSubscribeMessage(enabled));
  }
  return false;
}

function startClipboardSync() {
  stopClipboardSync();
  clipboardTransport.reset();
  clipboardSession = new ClipboardSyncSession({
    environment: createClipboardEnvironment(window),
    sendMessage: (message) => clipboardTransport.send(message),
    log: (message, level) => logDiagnostic(message, level)
  });
  clipboardSession.start().catch((err) => {
    logDiagnostic(`[CLIPBOARD] Clipboard sync could not start: ${err && err.message ? err.message : 'unknown error'}`, 'WARN');
  });
  sendClipboardSubscription(true);
}

function stopClipboardSync() {
  if (!clipboardSession) {
    return;
  }
  const session = clipboardSession;
  clipboardSession = null;
  sendClipboardSubscription(false);
  session.stop();
}

function handleHostControlMessage(message) {
  if (clipboardSession && message && message.type === ClipboardMessageType) {
    clipboardSession.onRemoteMessage(message).catch(() => {});
  }
}

// A paste shortcut (and Ctrl/Cmd+C/X) first syncs the local clipboard to the host: the key and every later event wait, in
// order, until the transfer is on the wire (4 s at most), so the host never pastes stale content.
const pasteGate = new PasteGate({
  dispatch: dispatchControlInput,
  prepare: (shortcut) => {
    if (!clipboardSession) {
      return Promise.resolve();
    }
    return clipboardSession.prepareForPaste({ timeoutMs: shortcut === ClipboardShortcut.Paste ? ClipboardPasteTimeoutMs : ClipboardCopyTimeoutMs });
  },
  isEnabled: () => Boolean(clipboardSession && clipboardSession.canAutoRead()),
  log: (message, level) => logDiagnostic(message, level)
});

// Pause and Ctrl+Alt+Shift+Escape are the emergency stop of the person at the remote PC, so they never come from here.
const EmergencyStopKeyNames = ['Control', 'Alt', 'Shift', 'Escape'];
const heldKeyCodes = new Set();
const heldMouseButtons = new Set();

function isEmergencyStopInput(event) {
  if (typeof event.code !== 'string') {
    return false;
  }
  if (event.code === 'Pause') {
    return true;
  }
  // Whichever of the four keys comes last completes the shortcut.
  const isDown = (name) => [event.code, ...heldKeyCodes].some((code) => code.startsWith(name));
  return event.type !== 'key_up' && EmergencyStopKeyNames.some((name) => event.code.startsWith(name)) && EmergencyStopKeyNames.every(isDown);
}

function trackHeldInput(event) {
  if (event.type === 'release_all') {
    heldKeyCodes.clear();
    heldMouseButtons.clear();
  } else if (event.type === 'key_down') {
    heldKeyCodes.add(event.code);
  } else if (event.type === 'key_up') {
    heldKeyCodes.delete(event.code);
  }
}

function sendControlInput(event) {
  if (!isControlActive && event.type !== 'release_all') {
    return;
  }
  if (isEmergencyStopInput(event)) {
    return;
  }
  trackHeldInput(event);
  pasteGate.submit(event);
}

/** The sender accepts direct input only on the channel of the socket that holds the lease, so after a reconnect the old one is no use. */
function isDirectControlUsable() {
  return Boolean(webrtcPeer && webrtcPeer.isControlDataChannelUsable() && (!socket || !socket.connected || socket.id === controlPeerViewerId));
}

/**
 * Keys and buttons that were held when the direct connection was lost: their "up" may be stuck in the dead channel, so
 * they are lifted through the server. The same is done on the channel when it recovers, behind whatever it still delivers.
 * @param {string} state connection state of the peer connection
 */
function followDirectControlPath(state) {
  if (state === 'connected') {
    if (isDirectControlLost && isControlActive) {
      sendControlInput({ type: 'release_all' });
    }
    isDirectControlLost = false;
  } else if (state === 'disconnected' || state === 'failed') {
    if (!isDirectControlLost && isControlActive) {
      sendControlInput({ type: 'release_all' });
    }
    isDirectControlLost = true;
  }
}

// While the channel is congested only the newest pointer position is kept; it goes out before the next click or key.
const ControlMoveBacklogBytes = 4096;
const HeldBackMoveDelayMs = 50;
let heldBackMove = null;
let heldBackMoveTimer = null;

function flushHeldBackMove() {
  clearTimeout(heldBackMoveTimer);
  heldBackMoveTimer = null;
  const move = heldBackMove;
  heldBackMove = null;
  if (move && isControlActive) {
    dispatchControlInput(move);
  }
}

function dispatchControlInput(event) {
  if (isDirectControlUsable()) {
    if (event.type === 'mouse_move' && webrtcPeer.getControlBufferedAmount() > ControlMoveBacklogBytes) {
      heldBackMove = event;
      heldBackMoveTimer = heldBackMoveTimer || setTimeout(flushHeldBackMove, HeldBackMoveDelayMs);
      return;
    }
    if (heldBackMove && event.type !== 'mouse_move') {
      webrtcPeer.sendControlInput(heldBackMove);
    }
    heldBackMove = null;
    if (webrtcPeer.sendControlInput(event)) {
      return;
    }
  }
  sendInputOverSocket(event);
}

function sendInputOverSocket(event) {
  if (socket && socket.connected && currentRoomId) {
    socket.emit('control:input', {
      roomId: currentRoomId,
      event
    });
  }
}

function setupRemoteControlHandlers() {
  if (btnHudControl) {
    btnHudControl.addEventListener('click', () => {
      if (isControlActive) {
        releaseControl();
      } else {
        openControlModal();
      }
    });
  }

  if (btnSidebarRequestControl) {
    btnSidebarRequestControl.addEventListener('click', () => {
      openControlModal();
    });
  }

  if (btnSidebarReleaseControl) {
    btnSidebarReleaseControl.addEventListener('click', () => {
      releaseControl();
    });
  }

  if (btnReleaseControl) {
    btnReleaseControl.addEventListener('click', () => {
      releaseControl();
    });
  }

  if (btnCloseControlModal) {
    btnCloseControlModal.addEventListener('click', () => closeControlModal());
  }

  if (btnCancelControlModal) {
    btnCancelControlModal.addEventListener('click', () => closeControlModal());
  }
  if (controlModal) {
    controlModal.addEventListener('click', (e) => {
      if (e.target === controlModal) {
        closeControlModal();
      }
    });
  }
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && controlModal && controlModal.style.display === 'flex') {
      closeControlModal();
    }
  });

  if (btnSubmitControl) {
    btnSubmitControl.addEventListener('click', () => submitControlRequest());
  }

  if (btnToggleControlCred && controlCredentialInput) {
    setupPasswordToggle('btnToggleControlCred', 'controlCredentialInput');
  }

  if (btnToggleAutoControlPin && autoControlPinInput) {
    setupPasswordToggle('btnToggleAutoControlPin', 'autoControlPinInput');
  }

  if (controlCredentialInput) {
    controlCredentialInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (isHostControlEnabled) {
          submitControlRequest();
        }
      }
    });
  }

  const bindDesktopPointerControls = (targetEl) => {
    if (!targetEl) {
      return;
    }

    const isTouchOrSynthetic = (e) => {
      if (e.pointerType === 'touch' || e.pointerType === 'pen') {
        return true;
      }
      if (e.sourceCapabilities && e.sourceCapabilities.firesTouchEvents) {
        return true;
      }
      return false;
    };

    let lastPointerMoveSentAt = 0;
    let lastPointerMoveX = -1;
    let lastPointerMoveY = -1;

    // The wrapper is not transformed by the zoom, so scale and pan are applied exactly once (as in the touch path).
    const toHostCoords = (clientX, clientY) => {
      const rect = videoWrapper.getBoundingClientRect();
      const zoomState = zoomController ? zoomController.getState() : { scale: 1.0, panX: 0, panY: 0 };
      return translateScreenCoordinates(
        clientX,
        clientY,
        rect,
        targetEl.videoWidth || targetEl.width || rect.width,
        targetEl.videoHeight || targetEl.height || rect.height,
        true,
        zoomState.scale,
        zoomState.panX,
        zoomState.panY
      );
    };

    const sendPointerPosition = (coords) => {
      sendControlInput({
        type: 'mouse_move',
        x: coords.x,
        y: coords.y
      });
      if (mobileRemoteController) {
        mobileRemoteController.updateCursorOverlay(coords.x, coords.y);
      }
    };

    // While zoomed in, a pointer resting near an edge pans the picture until the edge of the remote screen is visible.
    const EdgePanMarginPx = 28;
    const EdgePanStepPx = 12;
    let edgePanFrame = null;
    let pointerClientX = 0;
    let pointerClientY = 0;

    const isZoomedIn = () => Boolean(zoomController) && zoomController.getState().scale > 1.001;

    const stopEdgePan = () => {
      if (edgePanFrame !== null) {
        window.cancelAnimationFrame(edgePanFrame);
        edgePanFrame = null;
      }
    };

    const stepEdgePan = () => {
      edgePanFrame = null;
      if (!isControlActive || !isZoomedIn()) {
        return;
      }
      const rect = videoWrapper.getBoundingClientRect();
      const coords = toHostCoords(pointerClientX, pointerClientY);
      if (!coords) {
        return;
      }
      let panX = 0;
      let panY = 0;
      if (pointerClientX - rect.left <= EdgePanMarginPx && coords.x > 0) {
        panX = EdgePanStepPx;
      } else if (rect.right - pointerClientX <= EdgePanMarginPx && coords.x < 1) {
        panX = -EdgePanStepPx;
      }
      if (pointerClientY - rect.top <= EdgePanMarginPx && coords.y > 0) {
        panY = EdgePanStepPx;
      } else if (rect.bottom - pointerClientY <= EdgePanMarginPx && coords.y < 1) {
        panY = -EdgePanStepPx;
      }
      if (panX === 0 && panY === 0) {
        return;
      }
      const before = zoomController.getState();
      zoomController.panBy(panX, panY);
      const after = zoomController.getState();
      if (after.panX === before.panX && after.panY === before.panY) {
        return;
      }
      sendPointerPosition(toHostCoords(pointerClientX, pointerClientY));
      edgePanFrame = window.requestAnimationFrame(stepEdgePan);
    };

    // Index in this list = e.button; the bit is the one in e.buttons. Buttons without an entry are not forwarded.
    const MouseButtons = [
      { bit: 1, name: 'left' },
      { bit: 4, name: 'middle' },
      { bit: 2, name: 'right' },
      { bit: 8, name: 'mouse4' },
      { bit: 16, name: 'mouse5' }
    ];
    let heldPointerId = null;

    const sendButton = (e, type, button) => {
      const coords = toHostCoords(e.clientX, e.clientY);
      if (coords) {
        sendPointerPosition(coords);
      }
      sendControlInput({
        type,
        button: button.name
      });
    };

    const releaseHeldButtons = () => {
      for (const button of heldMouseButtons) {
        sendControlInput({ type: 'mouse_up', button: button.name });
      }
      heldMouseButtons.clear();
    };

    // The browser reports only the first button that goes down and the last one that comes up as pointerdown and
    // pointerup; every button in between is a pointermove with other e.buttons.
    const syncHeldButtons = (e) => {
      for (const button of heldMouseButtons.size > 0 ? MouseButtons : []) {
        const isDown = (e.buttons & button.bit) !== 0;
        if (isDown && !heldMouseButtons.has(button)) {
          heldMouseButtons.add(button);
          sendButton(e, 'mouse_down', button);
        } else if (!isDown && heldMouseButtons.delete(button)) {
          sendButton(e, 'mouse_up', button);
        }
      }
    };

    targetEl.addEventListener('pointermove', (e) => {
      if (!isControlActive || isTouchOrSynthetic(e)) {
        return;
      }
      syncHeldButtons(e);
      pointerClientX = e.clientX;
      pointerClientY = e.clientY;
      if (edgePanFrame === null && isZoomedIn()) {
        edgePanFrame = window.requestAnimationFrame(stepEdgePan);
      }
      const now = performance.now();
      if (now - lastPointerMoveSentAt < 16) {
        return;
      }
      const coords = toHostCoords(e.clientX, e.clientY);
      if (coords) {
        if (Math.abs(coords.x - lastPointerMoveX) < 0.0005 && Math.abs(coords.y - lastPointerMoveY) < 0.0005) {
          return;
        }
        lastPointerMoveSentAt = now;
        lastPointerMoveX = coords.x;
        lastPointerMoveY = coords.y;
        sendPointerPosition(coords);
      }
    });

    targetEl.addEventListener('pointerleave', stopEdgePan);

    targetEl.addEventListener('pointerdown', (e) => {
      if (!isControlActive || isTouchOrSynthetic(e)) {
        return;
      }
      e.preventDefault();
      // preventDefault() keeps the focus where it was; after a click on the picture the keyboard belongs to the remote PC.
      const isKeyboardKept = Boolean(mobileRemoteController) && mobileRemoteController.keepKeyboardOnClick();
      if (!isKeyboardKept && document.activeElement && document.activeElement !== document.body) {
        document.activeElement.blur();
      }
      heldMouseButtons.clear();
      const button = MouseButtons[e.button];
      if (!button) {
        return;
      }
      if (typeof targetEl.setPointerCapture === 'function') {
        try {
          targetEl.setPointerCapture(e.pointerId); // a drag that leaves the picture still ends here
        } catch (err) {
          logDiagnostic(`[CONTROL] The mouse could not be captured: ${err.message}`, 'WARN');
        }
      }
      heldPointerId = e.pointerId;
      heldMouseButtons.add(button);
      sendButton(e, 'mouse_down', button);
    });

    targetEl.addEventListener('pointerup', (e) => {
      if (!isControlActive || isTouchOrSynthetic(e)) {
        return;
      }
      e.preventDefault();
      const coords = heldMouseButtons.size > 0 ? toHostCoords(e.clientX, e.clientY) : null;
      if (coords) {
        sendPointerPosition(coords);
      }
      releaseHeldButtons();
    });

    // The pointer is gone without a pointerup. After a normal pointerup nothing is held any more and this does nothing.
    for (const eventName of ['pointercancel', 'lostpointercapture']) {
      targetEl.addEventListener(eventName, (e) => {
        if (e.pointerId === heldPointerId) {
          releaseHeldButtons();
        }
      });
    }

    // The side buttons would also go back and forward in the history of this browser.
    targetEl.addEventListener('mouseup', (e) => {
      if (isControlActive && e.button > 2) {
        e.preventDefault();
      }
    });

    targetEl.addEventListener('contextmenu', (e) => {
      if (isControlActive) {
        e.preventDefault();
      }
    });

    targetEl.addEventListener('wheel', (e) => {
      if (!isControlActive) {
        return;
      }
      e.preventDefault();
      sendControlInput({
        type: 'mouse_wheel',
        deltaX: e.deltaX,
        deltaY: e.deltaY
      });
    }, { passive: false });
  };

  bindDesktopPointerControls(remoteVideo);
  bindDesktopPointerControls(remoteCanvas);

  const MODIFIER_CODES = new Set([
    'ControlLeft', 'ControlRight',
    'AltLeft', 'AltRight',
    'ShiftLeft', 'ShiftRight',
    'MetaLeft', 'MetaRight'
  ]);

  // Capture phase so no other handler (chat, dialogs) can swallow a key meant for the remote PC.
  window.addEventListener('keydown', (e) => {
    if (!isControlActive) {
      return;
    }
    if (e.ctrlKey && e.altKey && e.shiftKey && e.code === 'KeyQ') {
      e.preventDefault();
      e.stopPropagation();
      releaseControl();
      return;
    }
    if (e.code === 'Pause' || (e.ctrlKey && e.altKey && e.shiftKey && e.code === 'Escape')) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (e.key === 'Escape' && mobileRemoteController && document.querySelector('.control-bottom-sheet.open')) {
      e.preventDefault();
      e.stopPropagation();
      mobileRemoteController.closeAllSheets();
      return;
    }
    if (e.repeat && MODIFIER_CODES.has(e.code)) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    const targetTag = document.activeElement ? document.activeElement.tagName.toLowerCase() : '';
    if (targetTag === 'input' || targetTag === 'textarea' || targetTag === 'select' || (document.activeElement && document.activeElement.isContentEditable)) {
      return;
    }

    // A forwarded key must not also act on this browser or on a focused button. Escape keeps its way out of fullscreen.
    if (e.code !== 'Escape') {
      e.preventDefault();
      e.stopPropagation();
    }

    sendControlInput({
      type: 'key_down',
      code: e.code
    });
  }, true);

  window.addEventListener('keyup', (e) => {
    if (!isControlActive) {
      return;
    }
    const targetTag = document.activeElement ? document.activeElement.tagName.toLowerCase() : '';
    if (targetTag === 'input' || targetTag === 'textarea' || targetTag === 'select' || (document.activeElement && document.activeElement.isContentEditable)) {
      return;
    }
    if (e.code !== 'Escape') {
      e.preventDefault();
      e.stopPropagation();
    }

    sendControlInput({
      type: 'key_up',
      code: e.code
    });
  }, true);

  window.addEventListener('blur', () => {
    if (isControlActive) {
      sendControlInput({ type: 'release_all' });
      if (mobileRemoteController) {
        mobileRemoteController.releaseHeldModifiers(); // the key bar must not show Ctrl as held any more
      }
    }
  });
}

async function showLocalViewerHint() {
  if (!localViewerHint || !localViewerHintLink || isLocalHostname(window.location.hostname)) {
    return;
  }
  const localOrigin = await fetchLocalServerOrigin();
  if (!localOrigin) {
    return;
  }
  const roomQuery = currentRoomId ? `?room=${encodeURIComponent(currentRoomId)}` : (roomIdInput?.value ? `?room=${encodeURIComponent(roomIdInput.value)}` : '');
  const localViewerUrl = `${localOrigin}/viewer${roomQuery}`;
  localViewerHintLink.href = localViewerUrl;
  localViewerHintLink.textContent = localViewerUrl;
  localViewerHint.classList.add('visible');
  logDiagnostic('[HINT] This viewer is loaded through a public URL. Use the localhost viewer on the PC to avoid any zrok traffic.', 'WARN');
}

// Initialize default state
setupDiagnosticsControls('btnCopyLogs', 'btnClearLogs', 'diagnosticsLog');
setupCollapsibleDrawer('btnToggleDiagnostics', 'diagnosticsLog', '📋 Technical Diagnostics & WebRTC Vitals ▼', '📋 Technical Diagnostics & WebRTC Vitals ▲');
setupRemoteControlHandlers();
updateControlUIState();
showLocalViewerHint();
fetchIceServers().catch(() => {});

// URL query parameters parsing for auto-connect & prefilling
const streamParams = parseUrlStreamParams();
const initRoom = streamParams.roomId || urlParams.get('room') || getSessionLastRoom();
const initPin = streamParams.pin || urlParams.get('pin') || getSessionLastPin();

if (initRoom) {
  rememberedRoomId = initRoom;
  if (roomIdInput) {
    roomIdInput.value = initRoom;
  }
  if (roomHintBadge) {
    roomHintBadge.textContent = themeText('Room: {0}', initRoom);
    roomHintBadge.style.display = 'inline-flex';
  }
}
if (initPin) {
  rememberedPin = initPin;
  if (accessPinInput) {
    accessPinInput.value = initPin;
  }
}
if (streamParams.mode && mediaModeSelect) {
  mediaModeSelect.value = streamParams.mode;
}
if (streamParams.controlPin && autoControlPinInput) {
  autoControlPinInput.value = streamParams.controlPin;
}

/** The two join forms follow each other on "input" events, which values set by the page do not fire. */
function copyJoinFieldsToOverlay() {
  const overlayRoom = document.getElementById('overlayRoomId');
  const overlayPin = document.getElementById('overlayAccessPin');
  if (overlayRoom && roomIdInput) {
    overlayRoom.value = roomIdInput.value;
  }
  if (overlayPin && accessPinInput) {
    overlayPin.value = accessPinInput.value;
  }
}

function syncOverlayInputs() {
  const overlayRoom = document.getElementById('overlayRoomId');
  const overlayPin = document.getElementById('overlayAccessPin');
  const overlayMedia = document.getElementById('overlayMediaMode');
  const overlayQuality = document.getElementById('overlayQualityPriority');
  const overlayAutoControl = document.getElementById('overlayAutoControlPinInput');
  const btnOverlayJoin = document.getElementById('btnOverlayJoin');

  if (overlayRoom && roomIdInput) {
    overlayRoom.value = roomIdInput.value;
    overlayRoom.addEventListener('input', () => {
      clearViewerError();
      roomIdInput.value = overlayRoom.value;
    });
    roomIdInput.addEventListener('input', () => {
      overlayRoom.value = roomIdInput.value;
    });
  }
  if (overlayPin && accessPinInput) {
    overlayPin.value = accessPinInput.value;
    overlayPin.addEventListener('input', () => {
      clearViewerError();
      accessPinInput.value = overlayPin.value;
    });
    accessPinInput.addEventListener('input', () => {
      overlayPin.value = accessPinInput.value;
    });
  }
  if (overlayMedia && mediaModeSelect) {
    overlayMedia.value = mediaModeSelect.value;
    overlayMedia.addEventListener('change', () => {
      mediaModeSelect.value = overlayMedia.value;
    });
    mediaModeSelect.addEventListener('change', () => {
      overlayMedia.value = mediaModeSelect.value;
    });
  }
  if (overlayQuality && qualityPrioritySelect) {
    overlayQuality.value = qualityPrioritySelect.value;
    overlayQuality.addEventListener('change', () => {
      qualityPrioritySelect.value = overlayQuality.value;
      try {
        localStorage.setItem(QualityPriorityStorageKey, qualityPrioritySelect.value);
      } catch (err) {}
      sendQualityPriority();
    });
    qualityPrioritySelect.addEventListener('change', () => {
      overlayQuality.value = qualityPrioritySelect.value;
    });
  }
  if (overlayAutoControl && autoControlPinInput) {
    overlayAutoControl.value = autoControlPinInput.value;
    overlayAutoControl.addEventListener('input', () => {
      autoControlPinInput.value = overlayAutoControl.value;
    });
    autoControlPinInput.addEventListener('input', () => {
      overlayAutoControl.value = autoControlPinInput.value;
    });
  }
  if (btnOverlayJoin && btnJoin) {
    btnOverlayJoin.addEventListener('click', () => {
      clearViewerError();
      btnJoin.click();
    });
  }
  const handleEnterJoin = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (btnOverlayJoin && !btnOverlayJoin.disabled) {
        btnOverlayJoin.click();
      }
    }
  };
  if (overlayRoom) {
    overlayRoom.addEventListener('keydown', handleEnterJoin);
    overlayRoom.addEventListener('input', clearViewerError);
  }
  if (overlayPin) {
    overlayPin.addEventListener('keydown', handleEnterJoin);
    overlayPin.addEventListener('input', clearViewerError);
  }
  if (overlayAutoControl) {
    overlayAutoControl.addEventListener('keydown', handleEnterJoin);
  }
  // The fields are prefilled and masked: without the selection a typed PIN is appended to one nobody sees.
  for (const pinField of [overlayPin, accessPinInput]) {
    if (pinField) {
      pinField.addEventListener('focus', () => pinField.select());
    }
  }
  setupPasswordToggle('btnToggleOverlayPin', 'overlayAccessPin');
}

function setupDevModeGating() {
  const devToolsSection = document.getElementById('devToolsSection');
  const btnToggleDevMode = document.getElementById('btnToggleDevMode');
  const isDevUrl = window.location.search.includes('dev=1') || window.location.search.includes('dev=true');
  let isDevStored = false;
  try {
    isDevStored = localStorage.getItem('lancam_dev_mode') === 'true';
  } catch (_) {}

  const isDev = isDevUrl || isDevStored;
  if (devToolsSection && isDev) {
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
}

syncOverlayInputs();
setupDevModeGating();

if (streamParams.autostart && initRoom) {
  logDiagnostic(`[AutoStart] Autostart query parameter detected. Automatically joining room "${initRoom}"...`, 'INFO');
  setTimeout(() => {
    joinRoom();
  }, 400);
}

logDiagnostic('Viewer client ready.');
