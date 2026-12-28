/**
 * @file signaling.js
 * Socket.IO signaling event setup and validation.
 */

import { Server } from 'socket.io';
import { RoomManager } from './room-manager.js';
import { TunnelRelay } from './tunnel-relay.js';
import { RemoteControlManager } from './remote-control-manager.js';
import { ControlBridge } from './control-bridge.js';
import { ClipboardRateLimiter, validateClipboardMessage } from './clipboard-relay.js';
import { AccessPinGuard } from './access-pin-guard.js';
import { SuperAdminAuth, SuperAdminName, setupSuperAdmin } from './super-admin.js';
import { ExpulsionList } from './expulsion-list.js';
import { getAppVersion } from './version.js';
import { CallLinks } from './call-links.js';
import { setupCallSignaling } from './call-signaling.js';

// A relayed clipboard chunk is up to ~44 KB. When the target connection already holds more unsent packets than this (the
// engine.io write buffer that tunnel:frame inspects as well) the peer is too slow and the next chunk is dropped instead of
// queued, so the server never buffers megabytes for a slow viewer.
const ClipboardRelayMaxQueuedPackets = 16;

// A client whose network vanished (phone leaves Wi-Fi, laptop sleeps) sends no goodbye; only the heartbeat notices. With
// Socket.IO's defaults (25 s + 20 s) such a sender stayed listed in its room for 45 s. The timeout stays above 10 s so a
// tunnel-mode frame on a slow uplink cannot be mistaken for a dead connection.
const HeartbeatIntervalMs = 10000;
const HeartbeatTimeoutMs = 12000;

// Input event types a remote controller (viewer) may send. Host-side safety controls are deliberately absent.
const ControllerEventTypes = new Set([
  'mouse_move', 'mouse_move_relative', 'mouse_down', 'mouse_up', 'mouse_click', 'mouse_wheel',
  'key_down', 'key_up', 'key_tap', 'text', 'release_all', 'set_display_bounds'
]);

/**
 * An input event with its nested values removed. The helper reads flat JSON, so an object inside an allowed event could
 * otherwise smuggle in a second "type" that is not allowed.
 * @param {Object} event
 * @returns {Object}
 */
function toFlatEvent(event) {
  return Object.fromEntries(Object.entries(event).filter(([, value]) => typeof value !== 'object'));
}

function getClientIp(socket, trustProxy) {
  if (trustProxy && socket.handshake && socket.handshake.headers && socket.handshake.headers['x-forwarded-for']) {
    // The reverse proxy APPENDS the address it saw, so the right-most entry is the trustworthy one (the same hop that
    // Express's "trust proxy = 1" uses). The left-most entries are whatever the client chose to send.
    const hops = String(socket.handshake.headers['x-forwarded-for']).split(',').map((hop) => hop.trim()).filter(Boolean);
    if (hops.length > 0) return hops[hops.length - 1];
  }
  return (socket.handshake && socket.handshake.address) || (socket.conn && socket.conn.remoteAddress) || '127.0.0.1';
}

// Packets the server already queued for a client but the connection has not sent yet (0 when it cannot be told).
function getQueuedPacketCount(clientSocket) {
  const engineSocket = clientSocket && clientSocket.conn;
  return engineSocket && Array.isArray(engineSocket.writeBuffer) ? engineSocket.writeBuffer.length : 0;
}

export function setupSignaling(httpServer, config, logger) {
  const roomManager = new RoomManager(config.accessPin);
  const tunnelRelay = new TunnelRelay({ maxFrameSizeBytes: 600000, maxFps: 30 });
  const remoteControlManager = new RemoteControlManager({
    authFilePath: config.controlAuthFilePath,
    logger
  });
  const controlBridge = new ControlBridge({
    host: config.controlHelperHost || '127.0.0.1',
    port: config.controlHelperPort || 8765,
    authToken: config.controlHelperToken || '',
    logger
  });
  // The helper lives on the user's PC. A server on another machine (e.g. a Linux VM) never has one on its own loopback,
  // so it does not even try; the sender page then reaches its own helper directly from the browser.
  if (config.enableControlBridge !== false) {
    controlBridge.connect().catch(() => {});
  }

  if (httpServer && typeof httpServer.on === 'function') {
    httpServer.on('close', () => {
      controlBridge.disconnect();
    });
  }

  const io = new Server(httpServer, {
    serveClient: false, // the browser client is served by server.js at /vendor/socket.io.js so it also works inside the standalone exe
    cors: {
      origin: config.corsOrigin === '*' ? true : config.corsOrigin,
      methods: ['GET', 'POST']
    },
    pingInterval: HeartbeatIntervalMs,
    pingTimeout: HeartbeatTimeoutMs,
    maxHttpBufferSize: 1e6 // 1 MB limit to accommodate binary JPEG frames (<=500KB)
  });

  const accessPinGuard = config.accessPinGuard || new AccessPinGuard(logger);
  const failedAttempts = new Map(); // client address -> { count, blockedUntil, lastAttemptAt }

  // Forget old failure records so a long-running server (days of uptime on a VM) does not accumulate one per visitor.
  const failedAttemptSweep = setInterval(() => {
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const [key, entry] of failedAttempts) {
      if (entry.blockedUntil <= Date.now() && entry.lastAttemptAt < cutoff) {
        failedAttempts.delete(key);
      }
    }
  }, 60 * 1000);
  failedAttemptSweep.unref();

  // A viewer's chosen video priority is kept server-side so a sender that joins (or restarts) later still learns it
  const QualityModes = new Set(['fps', 'resolution', 'both']);
  const QualityEventLimit = 5;
  const QualityEventWindowMs = 5000;
  const viewerQualityModes = new Map(); // viewer socketId -> 'fps' | 'resolution' | 'both'
  const qualityEventTimes = new Map(); // viewer socketId -> recent event timestamps

  const roomChatHistories = new Map(); // roomId -> Array<ChatMessage>
  const MAX_CHAT_HISTORY = 50;
  const participantNames = new Map(); // socketId -> display name shown in the room roster
  const MAX_DISPLAY_NAME_LENGTH = 40;

  // Super admin page (docs/architecture.md section 27)
  const superAdminAuth = new SuperAdminAuth(config.superAdminPassword || '', logger);
  const superAdminSockets = new Set(); // sockets of rooms the super admin entered
  const expulsionList = new ExpulsionList();
  const recentActivity = []; // newest first
  const MaxActivityEntries = 100;

  function recordActivity(type, details) {
    recentActivity.unshift({ type, at: Date.now(), ...details });
    recentActivity.length = Math.min(recentActivity.length, MaxActivityEntries);
  }

  function recordMemberActivity(type, memberSocket, membership) {
    recordActivity(type, {
      roomId: membership.roomId,
      role: membership.role,
      name: getParticipantName(memberSocket.id, membership.role),
      address: getClientIp(memberSocket, config.trustProxy)
    });
  }

  function getParticipantName(socketId, role) {
    return participantNames.get(socketId) || (role === 'sender' ? 'Streamer' : 'Viewer');
  }

  function sanitizeDisplayName(value) {
    return typeof value === 'string' ? value.trim().slice(0, MAX_DISPLAY_NAME_LENGTH) : '';
  }

  function buildParticipantsPayload(roomId) {
    const room = roomManager.getRoom(roomId);
    if (!room) {
      return null;
    }
    const toEntry = (socketId, role) => ({
      id: socketId,
      role,
      name: getParticipantName(socketId, role),
      ...(superAdminSockets.has(socketId) ? { isSuperAdmin: true } : {})
    });
    return {
      roomId,
      senders: Array.from(room.senderSocketIds || []).map((id) => toEntry(id, 'sender')),
      viewers: Array.from(room.viewerSocketIds || []).map((id) => toEntry(id, 'viewer'))
    };
  }

  function broadcastParticipants(roomId) {
    const payload = buildParticipantsPayload(roomId);
    if (payload) {
      io.to(roomId).emit('room:participants', payload);
    }
  }

  function allowQualityEvent(socketId) {
    const now = Date.now();
    const recent = (qualityEventTimes.get(socketId) || []).filter((time) => now - time < QualityEventWindowMs);
    if (recent.length >= QualityEventLimit) {
      qualityEventTimes.set(socketId, recent);
      return false;
    }
    recent.push(now);
    qualityEventTimes.set(socketId, recent);
    return true;
  }

  function forgetViewerQuality(socketId) {
    viewerQualityModes.delete(socketId);
    qualityEventTimes.delete(socketId);
  }

  // Clipboard sync relay (docs/architecture.md section 26.5): flood limits per sending socket, and per recipient socket the
  // id of the transfer that was cut short because the recipient is too slow, so its remaining chunks are skipped.
  // Only socket ids and transfer ids are kept here; clipboard content is never stored.
  const clipboardRateLimiter = new ClipboardRateLimiter();
  const clipboardAbandonedTransfers = new Map(); // recipient socketId -> transfer id

  function forgetClipboardState(socketId) {
    clipboardRateLimiter.forget(socketId);
    clipboardAbandonedTransfers.delete(socketId);
  }

  // The PC that can be controlled is the one whose picture the viewers see. In a studio room that is the active camera only.
  function isActiveSender(socketId, roomId) {
    const membership = roomManager.getMembership(socketId);
    const room = roomManager.getRoom(roomId);
    return Boolean(membership && membership.roomId === roomId && membership.role === 'sender' && room && room.senderSocketId === socketId);
  }

  function describeControlState(roomId) {
    const room = roomManager.getRoom(roomId);
    const controller = remoteControlManager.getActiveController(roomId);
    return {
      enabled: remoteControlManager.isControlEnabled(roomId),
      hasController: Boolean(controller),
      controllerId: controller ? controller.controllerSocketId : null,
      inGrace: Boolean(controller && controller.inGrace),
      hasPermanentPassword: remoteControlManager.hasPermanentPassword(),
      senderId: room ? room.senderSocketId : null
    };
  }

  // "Switched on" is not told to the other studio cameras: they would show it as the state of their own PC.
  function announceControlState(roomId) {
    const state = describeControlState(roomId);
    const room = roomManager.getRoom(roomId);
    const otherSenders = state.enabled && room ? Array.from(room.senderSocketIds).filter((id) => id !== room.senderSocketId) : [];
    io.to(roomId).except(otherSenders).emit('control:state', state);
  }

  // Another PC is on screen now and has not agreed to remote control, so it starts switched off.
  function handControlToSender(roomId, senderId) {
    const { revokedControllerId } = remoteControlManager.cleanRoom(roomId);
    if (revokedControllerId) {
      controlBridge.releaseAll();
      io.to(revokedControllerId).emit('control:revoked', { reason: 'camera_switched' });
    }
    remoteControlManager.setSenderSocket(roomId, senderId);
    announceControlState(roomId);
  }

  /** Ends the control lease of a room from the server side and tells everybody concerned. */
  function endControlLease(roomId, reason) {
    const { revokedControllerId } = remoteControlManager.revokeLease(roomId);
    if (!revokedControllerId) {
      return false;
    }
    controlBridge.releaseAll();
    io.to(revokedControllerId).emit('control:revoked', { reason });
    const room = roomManager.getRoom(roomId);
    if (room && room.senderSocketId) {
      io.to(room.senderSocketId).emit('control:controller-left', { controllerId: revokedControllerId, reason });
    }
    announceControlState(roomId);
    return true;
  }

  /**
   * Throws one connection out. "room:expelled" makes the page stop instead of reconnecting by itself.
   * @param {string} socketId
   * @param {'kicked'|'room-closed'} reason
   * @returns {boolean} false when there is no such connection
   */
  function expelSocket(socketId, reason) {
    const target = io.sockets.sockets.get(socketId);
    if (!target) {
      return false;
    }
    const membership = roomManager.getMembership(socketId);
    if (membership && remoteControlManager.isController(membership.roomId, socketId)) {
      endControlLease(membership.roomId, 'expelled'); // a lost connection would keep the lease for the grace period
    }
    target.data.isExpelled = true;
    if (membership) {
      expulsionList.add(describeIdentity(target, membership.roomId, membership.role));
    }
    target.emit('room:expelled', { reason, roomId: membership ? membership.roomId : null });
    if (membership && membership.role === 'sender') {
      // The background screen service of a PC knows only this event; it stops and does not come back by itself.
      target.emit('sender:evicted', { roomId: membership.roomId, replacedBy: null });
    }
    target.disconnect(true);
    return true;
  }

  /** Who a connection is, also after it was closed and opened again. */
  function describeIdentity(memberSocket, roomId, role) {
    const { address, userAgent } = describeConnection(memberSocket.id);
    return { roomId, role: role === 'viewer' ? 'viewer' : 'sender', name: participantNames.get(memberSocket.id) || '', address, userAgent };
  }

  function describeConnection(socketId) {
    const memberSocket = io.sockets.sockets.get(socketId);
    if (!memberSocket) {
      return { id: socketId, address: '', userAgent: '', connectedAt: null };
    }
    return {
      id: socketId,
      address: getClientIp(memberSocket, config.trustProxy),
      userAgent: String(memberSocket.handshake.headers['user-agent'] || '').slice(0, 300),
      connectedAt: memberSocket.handshake.issued
    };
  }

  function getStreamReaderCounts(roomId) {
    return {
      mjpegReaders: config.mjpegStreamer ? config.mjpegStreamer.getSubscriberCount(roomId) : 0,
      rtspReaders: config.rtspServer ? config.rtspServer.getRoomClientCount(roomId) : 0
    };
  }

  function describeRoomForAdmin(roomId, room) {
    const describeMember = (socketId, role) => ({
      ...describeConnection(socketId),
      role,
      name: getParticipantName(socketId, role),
      isActiveSender: socketId === room.senderSocketId,
      isController: remoteControlManager.isController(roomId, socketId),
      isSuperAdmin: superAdminSockets.has(socketId)
    });
    return {
      id: roomId,
      mediaMode: room.mediaMode,
      isStudio: Boolean(room.isStudio),
      createdAt: room.createdAt,
      members: [
        ...Array.from(room.senderSocketIds, (id) => describeMember(id, 'sender')),
        ...Array.from(room.viewerSocketIds, (id) => describeMember(id, 'viewer'))
      ],
      isControlEnabled: remoteControlManager.isControlEnabled(roomId),
      hasController: Boolean(remoteControlManager.getActiveController(roomId)),
      chatMessages: (roomChatHistories.get(roomId) || []).length,
      ...getStreamReaderCounts(roomId)
    };
  }

  function buildAdminState() {
    const idleConnections = Array.from(io.sockets.sockets.keys())
      .filter((socketId) => !roomManager.getMembership(socketId))
      .map(describeConnection);
    return {
      server: {
        version: getAppVersion(),
        now: Date.now(),
        uptimeSeconds: Math.floor(process.uptime()),
        memoryMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
        hosted: Boolean(config.hosted)
      },
      rooms: Array.from(roomManager.rooms, ([roomId, room]) => describeRoomForAdmin(roomId, room)),
      calls: callSignaling.describeCalls(),
      idleConnections,
      keptOut: expulsionList.listRefused(),
      visitors: config.visitorLog ? config.visitorLog.list() : [],
      activity: recentActivity
    };
  }

  const adminActions = {
    'admin:let-in': ({ id }) => {
      const entry = expulsionList.release(id);
      if (!entry) {
        return { success: false, error: 'It has stopped trying already.' };
      }
      logger.warn(`Super admin lets "${entry.name || entry.role}" join room "${entry.roomId}" again`);
      return { success: true };
    },
    'admin:enter-room': ({ roomId }) => {
      const room = roomManager.getRoom(roomId);
      if (!room) {
        return { success: false, error: 'This room no longer exists.' };
      }
      logger.warn(`Super admin enters room "${roomId}"`);
      return { success: true, roomId, mediaMode: room.mediaMode, accessPin: config.accessPin };
    },
    'admin:kick': ({ socketId }) => {
      const target = io.sockets.sockets.get(socketId);
      if (!target) {
        return { success: false, error: 'This connection is already gone.' };
      }
      const membership = roomManager.getMembership(socketId);
      if (membership) {
        recordMemberActivity('kicked', target, membership);
      }
      logger.warn(`Super admin kicks socket ${socketId}${membership ? ` from room "${membership.roomId}"` : ''}`);
      return { success: expelSocket(socketId, 'kicked') };
    },
    'admin:close-room': ({ roomId }) => {
      const room = roomManager.getRoom(roomId);
      if (!room) {
        return { success: false, error: 'This room no longer exists.' };
      }
      logger.warn(`Super admin closes room "${roomId}"`);
      recordActivity('room-closed', { roomId });
      for (const socketId of [...room.viewerSocketIds, ...room.senderSocketIds]) {
        expelSocket(socketId, 'room-closed');
      }
      if (config.mjpegStreamer) {
        config.mjpegStreamer.clearRoom(roomId);
      }
      if (config.rtspServer) {
        config.rtspServer.closeRoom(roomId);
      }
      return { success: true };
    },
    'admin:end-control': ({ roomId }) => {
      if (!endControlLease(roomId, 'revoked_by_admin')) {
        return { success: false, error: 'Nobody controls a PC in this room.' };
      }
      logger.warn(`Super admin ends remote control in room "${roomId}"`);
      recordActivity('control-ended', { roomId });
      return { success: true };
    },
    'admin:enter-call': ({ callId }) => {
      const key = callSignaling.createKey(callId);
      if (!key) {
        return { success: false, error: 'This call has ended already.' };
      }
      logger.warn(`Super admin enters call "${callId}"`);
      return { success: true, callId, key };
    },
    'admin:kick-caller': ({ socketId }) => {
      if (!callSignaling.removePerson(socketId)) {
        return { success: false, error: 'This person has left already.' };
      }
      logger.warn(`Super admin removes socket ${socketId} from a call`);
      return { success: true };
    },
    'admin:end-call': ({ callId }) => {
      if (!callSignaling.endCall(callId)) {
        return { success: false, error: 'This call has ended already.' };
      }
      logger.warn(`Super admin ends call "${callId}"`);
      return { success: true };
    }
  };

  const superAdmin = setupSuperAdmin(io, {
    auth: superAdminAuth,
    logger,
    getAddress: (adminSocket) => getClientIp(adminSocket, config.trustProxy),
    buildState: buildAdminState,
    actions: adminActions,
    recordActivity
  });
  if (httpServer && typeof httpServer.on === 'function') {
    httpServer.on('close', superAdmin.stop);
  }

  const callSignaling = setupCallSignaling(io, {
    accessPin: config.accessPin,
    accessPinGuard,
    callLinks: new CallLinks({ secretPath: config.callLinkSecretPath, logger }),
    logger,
    getAddress: (callSocket) => getClientIp(callSocket, config.trustProxy),
    isSuperAdminToken: (token) => superAdminAuth.isValid(token),
    recordActivity,
    requestLifetimeMs: config.callRequestLifetimeMs,
    requestCooldownMs: config.callRequestCooldownMs
  });
  if (httpServer && typeof httpServer.on === 'function') {
    httpServer.on('close', callSignaling.stop);
  }

  const isVcamBridged = (roomId) => Boolean(config.hasLocalVcamBridge && config.hasLocalVcamBridge(roomId));
  const senderMjpegDemand = new Map(); // roomId -> { senderId, active } last told to the sender
  const bridgedRooms = new Set();
  let bridgeWatch = null;

  // Tells the room's sender to upload MJPEG frames only while somebody reads them and no viewer page already sends its
  // WebRTC picture for the virtual camera. Both at once would mix two videos and waste the phone's uplink.
  function syncMjpegDemand(roomId) {
    const room = roomManager.getRoom(roomId);
    if (!room || !room.senderSocketId) {
      senderMjpegDemand.delete(roomId);
      return;
    }
    const active = config.mjpegStreamer.hasDemand(roomId) && !isVcamBridged(roomId);
    const told = senderMjpegDemand.get(roomId);
    const isSameSender = Boolean(told && told.senderId === room.senderSocketId);
    if (active === Boolean(isSameSender && told.active)) {
      return;
    }
    if (told && told.active && !isSameSender) {
      io.to(told.senderId).emit('mjpeg:demand', { active: false }); // a studio camera that is no longer the live one
    }
    senderMjpegDemand.set(roomId, { senderId: room.senderSocketId, active });
    io.to(room.senderSocketId).emit('mjpeg:demand', { active });
  }

  if (config.mjpegStreamer) {
    config.mjpegStreamer.onDemandChange = syncMjpegDemand;
    config.onVcamBridgeStarted = (roomId) => {
      bridgedRooms.add(roomId);
      syncMjpegDemand(roomId);
      if (bridgeWatch) {
        return;
      }
      // The page stops without saying so (closed tab, lost network); the sender then has to take over.
      bridgeWatch = setInterval(() => {
        for (const bridgedRoom of bridgedRooms) {
          if (!isVcamBridged(bridgedRoom)) {
            bridgedRooms.delete(bridgedRoom);
            syncMjpegDemand(bridgedRoom);
          }
        }
        if (bridgedRooms.size === 0) {
          clearInterval(bridgeWatch);
          bridgeWatch = null;
        }
      }, 1000);
      bridgeWatch.unref();
    };
  }

  if (config.rtspServer) {
    config.rtspServer.roomManager = roomManager;
    config.rtspServer.accessPin = config.accessPin;
  }

  io.on('connection', (socket) => {
    logger.debug(`Socket connected: ${socket.id}`);

    // Join room event
    socket.on('room:join', (payload, callback) => {
      try {
        const now = Date.now();
        if (!payload || typeof payload !== 'object') {
          const err = 'Invalid payload format.';
          if (typeof callback === 'function') callback({ success: false, error: err });
          return;
        }

        const { role, pin, mediaMode, reconnect, senderToken } = payload;
        // Trimmed once here: " room" passed validation but became a different room than "room".
        const roomId = typeof payload.roomId === 'string' ? payload.roomId.trim() : payload.roomId;
        const clientIp = getClientIp(socket, config.trustProxy);
        // Keyed by address only: including the (attacker-chosen) room id let one client dodge the limit by guessing
        // each PIN against a fresh room name.
        const throttleKey = clientIp;
        const record = failedAttempts.get(throttleKey);
        if (record && record.blockedUntil > now) {
          const waitSecs = Math.ceil((record.blockedUntil - now) / 1000);
          const err = `Too many failed attempts. Please wait ${waitSecs} seconds before retrying.`;
          logger.warn(`Rate limited ${throttleKey} (socket: ${socket.id})`);
          if (typeof callback === 'function') callback({ success: false, error: err });
          return;
        }

        const requestedName = sanitizeDisplayName(payload.displayName);
        if (requestedName) {
          participantNames.set(socket.id, requestedName);
        }
        if (superAdminAuth.isValid(payload.adminToken)) {
          participantNames.set(socket.id, SuperAdminName);
          superAdminSockets.add(socket.id);
        } else {
          superAdminSockets.delete(socket.id);
        }

        // Only a correct PIN gets this answer; a wrong one is refused and counted below as always.
        const isPinCorrect = roomManager.validatePin(pin);
        const expulsion = isPinCorrect && !superAdminSockets.has(socket.id)
          ? expulsionList.checkJoin(describeIdentity(socket, roomId, role === 'webrtc-receiver' ? 'viewer' : role), payload.isManual === true)
          : { isRefused: false };
        if (expulsion.isRefused) {
          if (expulsion.isFirstAttempt) {
            logger.warn(`Keeping ${role} "${participantNames.get(socket.id) || 'without a name'}" out of room "${roomId}": it was removed and joins again by itself`);
          }
          if (typeof callback === 'function') callback({ success: false, error: 'The super admin removed you from this room.', code: 'EXPELLED' });
          return;
        }

        let shouldReconnect = Boolean(reconnect);
        const existingRoom = roomManager.getRoom(roomId);
        if (existingRoom && existingRoom.senderSocketId && existingRoom.senderSocketId !== socket.id) {
          const oldSock = io.sockets.sockets.get(existingRoom.senderSocketId);
          if (!oldSock || !oldSock.connected) {
            shouldReconnect = true;
          }
        }

        const result = roomManager.createOrJoinRoom(roomId, role, socket.id, pin, mediaMode, {
          reconnect: shouldReconnect,
          studioMode: role === 'studio-sender',
          senderToken
        });

        if (!result.success) {
          // Only wrong PINs count as brute-force attempts; "room busy" or "mode mismatch" are not guesses, and an
          // auto-retrying sender page must not be able to lock itself (or everyone behind the same proxy) out.
          if (result.error === 'Invalid access PIN') {
            const count = (record && record.blockedUntil <= now && now - record.lastAttemptAt < 60000 ? record.count : 0) + 1;
            const blockedUntil = count >= 5 ? now + 30000 : 0; // block for 30s after 5 failures
            failedAttempts.set(throttleKey, { count, blockedUntil, lastAttemptAt: now });
          }

          logger.warn(`Join room failed: ${result.error} (socket: ${socket.id}, key: ${throttleKey})`);
          if (typeof callback === 'function') callback(result);
          return;
        }

        // Reset failures on success
        failedAttempts.delete(throttleKey);

        if (result.previousMembership) {
          // The socket moved from another room (or switched role): clean that membership up like an explicit leave.
          const previous = result.previousMembership;
          teardownMembership({ roomId: previous.roomId, role: previous.role }, previous);
        }

        if (result.evictedSenderId) {
          logger.info(`Evicting stale sender socket ${result.evictedSenderId} in room "${roomId}" for reconnected sender ${socket.id}`);
          // Hand the control state to the new sender BEFORE the old socket disconnects; otherwise its disconnect looks
          // like "the sender left" and wipes the session PIN and revokes the active controller on every reconnect.
          remoteControlManager.setSenderSocket(roomId, socket.id);
          const staleSock = io.sockets.sockets.get(result.evictedSenderId);
          if (staleSock) {
            // Tell the old sender it was replaced so it stops instead of auto-rejoining and evicting the new sender back.
            staleSock.emit('sender:evicted', { roomId, replacedBy: socket.id });
            staleSock.leave(roomId);
            staleSock.disconnect(true);
          }
          io.to(roomId).emit('peer:left', { role: 'sender', peerId: result.evictedSenderId, replaced: true });
        }

        socket.join(roomId);
        logger.info(`Socket ${socket.id} joined room "${roomId}" as ${role} [mode: ${result.mediaMode}]`);
        recordMemberActivity('joined', socket, { roomId, role: result.role });

        if (result.role === 'sender') {
          // In a studio room only the active camera's PC is the one being controlled; a second camera joining must not
          // take that over (and must not end remote control when it leaves).
          const isControllable = isActiveSender(socket.id, roomId);
          if (isControllable) {
            remoteControlManager.setSenderSocket(roomId, socket.id);
          }
          const viewerQuality = {};
          for (const viewerId of Array.isArray(result.peerSocketIds) ? result.peerSocketIds : []) {
            if (viewerQualityModes.has(viewerId)) {
              viewerQuality[viewerId] = viewerQualityModes.get(viewerId);
            }
          }
          if (Object.keys(viewerQuality).length > 0) {
            result.viewerQuality = viewerQuality;
          }
          result.controlState = isControllable
            ? { ...describeControlState(roomId), sessionPin: remoteControlManager.getSessionPin(roomId) }
            : { enabled: false, sessionPin: null, hasController: false, controllerId: null, hasPermanentPassword: remoteControlManager.hasPermanentPassword() };
        } else {
          result.controlState = {
            enabled: remoteControlManager.isControlEnabled(roomId),
            hasController: Boolean(remoteControlManager.getActiveController(roomId)),
            hasPermanentPassword: remoteControlManager.hasPermanentPassword()
          };
        }

        if (typeof callback === 'function') {
          callback(result);
        }

        if (result.evictedSenderId) {
          // The viewers saw a sender leave; tell them that remote control and its controller are unchanged.
          announceControlState(roomId);
        }

        // A consumer may already be waiting on /stream/:roomId before the sender joins
        if (result.role === 'sender' && config.mjpegStreamer) {
          senderMjpegDemand.delete(roomId);
          syncMjpegDemand(roomId);
        }

        // Notify client and peer if peer is present
        if (result.hasPeer) {
          const targetPeers = Array.isArray(result.peerSocketIds) && result.peerSocketIds.length > 0
            ? result.peerSocketIds
            : (result.peerSocketId ? [result.peerSocketId] : []);
          for (const peerId of targetPeers) {
            io.to(peerId).emit('peer:joined', {
              role: result.role, // normalised: the native sender only answers "viewer", not the alias "webrtc-receiver"
              mediaMode: result.mediaMode,
              peerId: socket.id
            });
          }
        }

        broadcastParticipants(roomId);

        if (result.isStudio || roomManager.getRoom(roomId)?.isStudio) {
          const roomObj = roomManager.getRoom(roomId);
          if (roomObj && roomObj.senderSocketIds) {
            const cameras = Array.from(roomObj.senderSocketIds).map((id, idx) => ({
              id,
              label: `Camera ${idx + 1}`
            }));
            io.to(roomId).emit('studio:cameras', { cameras });
          }
        }
      } catch (err) {
        logger.error(`Error in room:join: ${err.message}`);
        if (typeof callback === 'function') {
          callback({ success: false, error: 'Internal server error' });
        }
      }
    });

    // WebRTC Offer relay
    socket.on('webrtc:offer', (payload) => {
      const membership = roomManager.getMembership(socket.id);
      if (!membership) {
        socket.emit('room:error', { message: 'Unauthorized: Not in a room.' });
        return;
      }

      if (!payload || typeof payload.sdp !== 'string' || typeof payload.type !== 'string') {
        socket.emit('room:error', { message: 'Malformed SDP offer payload.' });
        return;
      }

      const room = roomManager.getRoom(membership.roomId);
      if (!room) {
        return;
      }

      // If sender emitted offer with target viewerId (or payload.targetId)
      if (membership.role === 'sender') {
        if (room.isStudio && room.senderSocketId !== socket.id) {
          // A viewer shows one camera. Offers of the other studio cameras would replace the picture at random (the last
          // offer won); a camera offers when it becomes the active one (studio:activate).
          logger.debug(`Ignored SDP offer from inactive studio camera ${socket.id}`);
          return;
        }
        const explicitTargetId = payload.targetId || payload.viewerId;
        if (!explicitTargetId && room.viewerSocketIds.size > 1) {
          // A sender page loaded before multi-viewer support never names a viewer; guessing would hand every
          // offer to the first viewer and leave the others stuck on "Negotiating connection...".
          logger.warn(`Rejected untargeted offer from sender ${socket.id}: ${room.viewerSocketIds.size} viewers in room`);
          socket.emit('room:error', { message: 'This sender page is outdated and cannot serve several viewers. Reload the sender page (hard refresh) and start streaming again.' });
          return;
        }
        const targetId = explicitTargetId || roomManager.getPeerSocketId(socket.id);
        if (targetId && room.viewerSocketIds.has(targetId)) {
          logger.debug(`Relaying SDP offer from sender ${socket.id} to viewer ${targetId}`);
          io.to(targetId).emit('webrtc:offer', {
            sdp: payload.sdp,
            type: payload.type,
            senderId: socket.id
          });
        }
      } else {
        // If an external receiver offers to sender
        if (room.senderSocketId) {
          logger.debug(`Relaying SDP offer from receiver ${socket.id} to sender ${room.senderSocketId}`);
          io.to(room.senderSocketId).emit('webrtc:offer', {
            sdp: payload.sdp,
            type: payload.type,
            senderId: socket.id
          });
        }
      }
    });

    // WebRTC Answer relay
    socket.on('webrtc:answer', (payload) => {
      const membership = roomManager.getMembership(socket.id);
      if (!membership) {
        socket.emit('room:error', { message: 'Unauthorized: Not in a room.' });
        return;
      }

      if (!payload || typeof payload.sdp !== 'string' || typeof payload.type !== 'string') {
        socket.emit('room:error', { message: 'Malformed SDP answer payload.' });
        return;
      }

      const room = roomManager.getRoom(membership.roomId);
      if (!room) {
        return;
      }

      if (membership.role === 'viewer') {
        // Viewer answering sender
        const targetSenderId = payload.targetId || payload.senderId || room.senderSocketId;
        const isRoomSender = Boolean(targetSenderId && (targetSenderId === room.senderSocketId || (room.senderSocketIds && room.senderSocketIds.has(targetSenderId))));
        if (isRoomSender) {
          logger.debug(`Relaying SDP answer from viewer ${socket.id} to sender ${targetSenderId}`);
          io.to(targetSenderId).emit('webrtc:answer', {
            sdp: payload.sdp,
            type: payload.type,
            senderId: socket.id
          });
        } else {
          logger.warn(`Blocked SDP answer from viewer ${socket.id}: target ${targetSenderId} is not a sender in room ${membership.roomId}`);
        }
      } else {
        // Sender answering external receiver offer
        const targetId = payload.targetId || payload.viewerId || roomManager.getPeerSocketId(socket.id);
        if (targetId && room.viewerSocketIds.has(targetId)) {
          logger.debug(`Relaying SDP answer from sender ${socket.id} to receiver ${targetId}`);
          io.to(targetId).emit('webrtc:answer', {
            sdp: payload.sdp,
            type: payload.type,
            senderId: socket.id
          });
        }
      }
    });

    // ICE Candidate relay
    socket.on('webrtc:ice-candidate', (payload) => {
      const membership = roomManager.getMembership(socket.id);
      if (!membership) {
        socket.emit('room:error', { message: 'Unauthorized: Not in a room.' });
        return;
      }

      if (!payload || (!payload.candidate && payload.candidate !== '')) {
        return;
      }

      const room = roomManager.getRoom(membership.roomId);
      if (!room) {
        return;
      }

      if (membership.role === 'sender') {
        const targetId = payload.targetId || payload.viewerId;
        if (targetId && room.viewerSocketIds.has(targetId)) {
          io.to(targetId).emit('webrtc:ice-candidate', {
            candidate: payload.candidate,
            sdpMid: payload.sdpMid,
            sdpMLineIndex: payload.sdpMLineIndex,
            senderId: socket.id
          });
        } else {
          // If no specific targetId given, broadcast candidate to all viewers in room
          for (const viewerId of room.viewerSocketIds) {
            io.to(viewerId).emit('webrtc:ice-candidate', {
              candidate: payload.candidate,
              sdpMid: payload.sdpMid,
              sdpMLineIndex: payload.sdpMLineIndex,
              senderId: socket.id
            });
          }
        }
      } else {
        // Viewer sending ICE candidate to sender
        const targetSenderId = payload.targetId || payload.senderId || room.senderSocketId;
        const isRoomSender = Boolean(targetSenderId && (targetSenderId === room.senderSocketId || (room.senderSocketIds && room.senderSocketIds.has(targetSenderId))));
        if (isRoomSender) {
          io.to(targetSenderId).emit('webrtc:ice-candidate', {
            candidate: payload.candidate,
            sdpMid: payload.sdpMid,
            sdpMLineIndex: payload.sdpMLineIndex,
            senderId: socket.id
          });
        } else {
          logger.warn(`Blocked ICE candidate from viewer ${socket.id}: target ${targetSenderId} is not a sender in room ${membership.roomId}`);
        }
      }
    });

    // Experimental zrok-tunneled binary video frame relay
    socket.on('tunnel:frame', (data) => {
      const membership = roomManager.getMembership(socket.id);
      if (!membership || membership.role !== 'sender') {
        return;
      }

      const room = roomManager.getRoom(membership.roomId);
      if (!room || room.viewerSocketIds.size === 0) {
        return; // No viewers connected to receive frame
      }

      const result = tunnelRelay.processIncomingFrame(membership.roomId, data);
      if (!result.valid) {
        logger.warn(`Rejected invalid tunnel frame from sender ${socket.id}: ${result.reason}`);
        return;
      }

      if (result.dropped) {
        // Drop stale frame under backpressure
        return;
      }

      // Forward the frame to every viewer, but never queue behind a slow one: a viewer whose connection still holds
      // unsent frames skips this one (it is a live picture, a stale frame is worthless) so memory stays bounded.
      for (const viewerId of room.viewerSocketIds) {
        const viewerSocket = io.sockets.sockets.get(viewerId);
        if (!viewerSocket) {
          continue;
        }
        const engineSocket = viewerSocket.conn;
        const backlog = engineSocket && Array.isArray(engineSocket.writeBuffer) ? engineSocket.writeBuffer.length : 0;
        if (backlog > 2 || (engineSocket && engineSocket.transport && engineSocket.transport.writable === false && backlog > 0)) {
          continue;
        }
        viewerSocket.emit('tunnel:frame', result.buffer);
      }
    });

    // Request tunnel relay stats
    socket.on('tunnel:stats', (callback) => {
      const membership = roomManager.getMembership(socket.id);
      if (!membership) {
        if (typeof callback === 'function') callback({ success: false, error: 'Unauthorized' });
        return;
      }
      const stats = tunnelRelay.getRoomStats(membership.roomId);
      if (typeof callback === 'function') {
        callback({ success: true, stats });
      }
    });

    // MJPEG Frame upload from sender for Python/HTTP inference
    socket.on('mjpeg:frame', (data) => {
      const membership = roomManager.getMembership(socket.id);
      if (!membership || membership.role !== 'sender') {
        return;
      }

      if (!config.mjpegStreamer || !config.mjpegStreamer.hasDemand(membership.roomId) || isVcamBridged(membership.roomId)) {
        return;
      }

      // data can be a binary Buffer / ArrayBuffer or binary base64
      let buffer = null;
      if (Buffer.isBuffer(data)) {
        buffer = data;
      } else if (data instanceof ArrayBuffer) {
        buffer = Buffer.from(data);
      } else if (typeof data === 'string' && data.startsWith('data:image/jpeg;base64,')) {
        buffer = Buffer.from(data.slice(23), 'base64');
      }

      if (buffer) {
        config.mjpegStreamer.broadcastFrame(membership.roomId, buffer);
      }
    });

    // Stream state announcement
    socket.on('stream:state', (payload) => {
      const membership = roomManager.getMembership(socket.id);
      if (!membership || membership.role !== 'sender') {
        return;
      }

      const room = roomManager.getRoom(membership.roomId);
      if (room && payload && typeof payload.state === 'string') {
        for (const viewerId of room.viewerSocketIds) {
          io.to(viewerId).emit('stream:state', { state: payload.state });
        }
      }
    });

    // Intercom / talkback signaling event
    socket.on('intercom:message', (payload) => {
      const membership = roomManager.getMembership(socket.id);
      if (!membership) return;
      socket.to(membership.roomId).emit('intercom:message', {
        senderId: socket.id,
        role: membership.role,
        message: payload?.message || 'Chime',
        type: payload?.type || 'chime',
        timestamp: Date.now()
      });
    });

    // A viewer chooses whether its video stays at constant FPS, constant resolution, or both; relay it to the sender
    socket.on('viewer:quality-priority', (payload) => {
      const membership = roomManager.getMembership(socket.id);
      if (!membership || membership.role !== 'viewer') {
        return;
      }
      const mode = payload && typeof payload.mode === 'string' ? payload.mode : '';
      if (!QualityModes.has(mode) || !allowQualityEvent(socket.id)) {
        return;
      }
      const previous = viewerQualityModes.get(socket.id);
      viewerQualityModes.set(socket.id, mode);
      if (previous === mode) {
        return;
      }
      const room = roomManager.getRoom(membership.roomId);
      if (room && room.senderSocketId) {
        io.to(room.senderSocketId).emit('viewer:quality-priority', { viewerId: socket.id, mode });
      }
    });

    // Sender battery status broadcast to viewers
    socket.on('sender:battery', (payload) => {
      const membership = roomManager.getMembership(socket.id);
      if (!membership || membership.role !== 'sender') {
        return;
      }
      const room = roomManager.getRoom(membership.roomId);
      if (room && payload) {
        const batteryData = {
          level: typeof payload.level === 'number' ? Math.round(payload.level) : null,
          charging: Boolean(payload.charging)
        };
        for (const viewerId of room.viewerSocketIds) {
          io.to(viewerId).emit('sender:battery', batteryData);
        }
      }
    });

    // Leave room
    // Everything that must happen when a socket stops being a member of a room, whether it left explicitly, moved to
    // another room (room:join) or disconnected. membership is what it had; leaveResult is roomManager.leave()'s answer.
    function teardownMembership(membership, leaveResult) {
      if (membership && membership.role === 'viewer') {
        const releaseRes = remoteControlManager.releaseLease(membership.roomId, socket.id);
        if (releaseRes.success) {
          controlBridge.releaseAll();
          const roomObj = roomManager.getRoom(membership.roomId);
          if (roomObj && roomObj.senderSocketId) {
            io.to(roomObj.senderSocketId).emit('control:controller-left', {
              controllerId: socket.id,
              reason: 'left_room'
            });
          }
          announceControlState(membership.roomId);
        }
      }

      const ctrlEvents = remoteControlManager.handleSocketDisconnect(socket.id);
      for (const ev of ctrlEvents) {
        if (ev.wasController) {
          controlBridge.releaseAll();
          const roomObj = roomManager.getRoom(ev.roomId);
          if (roomObj && roomObj.senderSocketId) {
            io.to(roomObj.senderSocketId).emit('control:controller-disconnected', {
              controllerId: socket.id,
              inGrace: ev.inGrace
            });
          }
        } else if (ev.wasSender) {
          controlBridge.releaseAll();
          if (ev.revokedControllerId) {
            io.to(ev.revokedControllerId).emit('control:revoked', { reason: 'sender_disconnected' });
          }
        }
      }

      if (leaveResult) {
        logger.info(`Socket ${socket.id} left room "${leaveResult.roomId}"`);
        announceDeparture(leaveResult);
      }
    }

    // What the others must learn and what must be freed once a socket is no longer a room member. Shared by an explicit
    // leave, a move to another room and a lost connection, so all three always behave the same.
    function announceDeparture(leaveResult) {
      const { roomId, role, promotedSenderId } = leaveResult;
      socket.leave(roomId);
      broadcastParticipants(roomId);
      for (const peerId of leaveResult.peerSocketIds) {
        io.to(peerId).emit('peer:left', { role, peerId: socket.id });
      }

      const room = roomManager.getRoom(roomId);
      if (role === 'sender' && (leaveResult.sendersRemaining === 0 || promotedSenderId)) {
        // The controlled PC is gone. A camera that takes over has not agreed to remote control, so it starts switched off.
        remoteControlManager.cleanRoom(roomId);
      }
      if ((role === 'sender' && leaveResult.sendersRemaining === 0) || !room) {
        tunnelRelay.cleanRoom(roomId);
        if (config.mjpegStreamer) {
          config.mjpegStreamer.clearRoom(roomId);
        }
        senderMjpegDemand.delete(roomId);
      } else if (promotedSenderId && config.mjpegStreamer) {
        syncMjpegDemand(roomId);
      }

      if (leaveResult.isStudio) {
        const cameras = room && room.senderSocketIds ? Array.from(room.senderSocketIds).map((id, idx) => ({
          id,
          label: `Camera ${idx + 1}`
        })) : [];
        io.to(roomId).emit('studio:cameras', { cameras });
        if (promotedSenderId) {
          handControlToSender(roomId, promotedSenderId);
          io.to(roomId).emit('studio:switched', { activeCameraId: promotedSenderId });
          for (const viewerId of room.viewerSocketIds) {
            io.to(promotedSenderId).emit('studio:activate', { viewerId });
          }
        }
      }

      if (!room) {
        // Last member gone: free everything keyed by the room id.
        roomChatHistories.delete(roomId);
        remoteControlManager.cleanRoom(roomId);
      }
    }

    // The lease of a controller that lost its connection is kept for a grace period. When it runs out unused, tell the
    // room: otherwise the host page shows "Reconnecting (Grace 60s)" for the rest of the session.
    function announceLeaseExpiry(roomId) {
      const timer = setTimeout(() => {
        if (roomManager.getRoom(roomId) && !remoteControlManager.getActiveController(roomId)) {
          announceControlState(roomId);
        }
      }, remoteControlManager.gracePeriodMs + 250);
      timer.unref();
    }

    socket.on('room:leave', () => {
      forgetViewerQuality(socket.id);
      const membership = roomManager.getMembership(socket.id);
      if (membership) {
        recordMemberActivity('left', socket, membership);
      }
      participantNames.delete(socket.id);
      superAdminSockets.delete(socket.id);
      const leaveResult = roomManager.leave(socket.id);
      teardownMembership(membership, leaveResult);
    });

    // Remote Desktop Control: Enable / Disable toggle by sender
    socket.on('control:enable', (payload, callback) => {
      try {
        if (!payload || typeof payload !== 'object' || typeof payload.roomId !== 'string') {
          if (typeof callback === 'function') {
            callback({ success: false, error: 'Invalid payload.' });
          }
          return;
        }
        const { roomId, enabled, pin } = payload;
        const membership = roomManager.getMembership(socket.id);
        const isRoomSender = isActiveSender(socket.id, roomId);
        // The sender page may switch control on before it has joined the room; the shared access PIN is accepted for that
        // one case only. A socket that already sits in a room as a viewer (or in another room) can never use it, and a
        // not-yet-joined caller is never told the session PIN (the real sender receives it in its join acknowledgement).
        // A room that already has a sender is somebody's PC: only that sender decides, never a stranger with the shared PIN.
        const currentRoom = roomManager.getRoom(roomId);
        let isPreJoinOwner = false;
        if (!membership) {
          const pinCheck = accessPinGuard.verify(getClientIp(socket, config.trustProxy), pin, config.accessPin);
          if (pinCheck.retryAfterSeconds > 0) {
            if (typeof callback === 'function') {
              callback({ success: false, error: `Too many failed attempts. Please wait ${pinCheck.retryAfterSeconds} seconds before retrying.` });
            }
            return;
          }
          isPreJoinOwner = pinCheck.ok && roomManager.validateRoomId(roomId) && !(currentRoom && currentRoom.senderSocketId);
        }
        if (!isRoomSender && !isPreJoinOwner) {
          const isOtherCamera = Boolean(membership && membership.roomId === roomId && membership.role === 'sender');
          if (typeof callback === 'function') {
            callback({
              success: false,
              error: isOtherCamera
                ? 'Another camera of this studio room is live. Remote control works only for the camera that viewers see.'
                : 'Unauthorized. Only sender can toggle remote control.'
            });
          }
          return;
        }

        const res = remoteControlManager.setControlEnabled(roomId, enabled);
        let sessionPin = null;
        if (enabled) {
          const requestedPin = typeof payload.sessionPin === 'string' && isRoomSender ? payload.sessionPin : null;
          sessionPin = (requestedPin && remoteControlManager.setSessionPin(roomId, requestedPin)) ||
            remoteControlManager.getSessionPin(roomId) || remoteControlManager.generateSessionPin(roomId);
          if (!isRoomSender) {
            sessionPin = null;
          }
        }

        if (res.revokedControllerId) {
          controlBridge.releaseAll();
          io.to(res.revokedControllerId).emit('control:revoked', { reason: 'control_disabled' });
        }

        announceControlState(roomId);

        if (typeof callback === 'function') {
          callback({
            success: true,
            enabled: Boolean(enabled),
            sessionPin,
            hasPermanentPassword: remoteControlManager.hasPermanentPassword()
          });
        }
      } catch (err) {
        logger.error(`Error in control:enable: ${err.message}`);
        if (typeof callback === 'function') {
          callback({ success: false, error: 'Internal error.' });
        }
      }
    });

    // Remote Desktop Control: Regenerate ephemeral session PIN
    socket.on('control:pin:regenerate', (payload, callback) => {
      try {
        if (!payload || typeof payload !== 'object' || typeof payload.roomId !== 'string') {
          if (typeof callback === 'function') {
            callback({ success: false, error: 'Invalid payload.' });
          }
          return;
        }
        const { roomId } = payload;
        if (!isActiveSender(socket.id, roomId)) {
          if (typeof callback === 'function') {
            callback({ success: false, error: 'Unauthorized. Only sender can regenerate PIN.' });
          }
          return;
        }

        const newPin = remoteControlManager.generateSessionPin(roomId);
        logger.info(`Session PIN regenerated for room "${roomId}"`);
        if (typeof callback === 'function') {
          callback({ success: true, sessionPin: newPin });
        }
      } catch (err) {
        logger.error(`Error in control:pin:regenerate: ${err.message}`);
        if (typeof callback === 'function') {
          callback({ success: false, error: 'Internal error.' });
        }
      }
    });

    // Remote Desktop Control: Set permanent password
    socket.on('control:password:set', (payload, callback) => {
      try {
        if (!payload || typeof payload !== 'object' || typeof payload.password !== 'string') {
          if (typeof callback === 'function') {
            callback({ success: false, error: 'Invalid password format.' });
          }
          return;
        }
        const membership = roomManager.getMembership(socket.id);
        // The permanent password unlocks control of every room on this server, so only a streaming host may change it;
        // knowing the shared access PIN (which every viewer has) is not enough.
        const isAuthorized = Boolean(membership && membership.role === 'sender');
        if (!isAuthorized) {
          if (typeof callback === 'function') {
            callback({ success: false, error: 'Unauthorized. Start streaming as sender first, then set the control password.' });
          }
          return;
        }

        const res = remoteControlManager.setPermanentPassword(payload.password);
        if (res.success) {
          logger.info(`Permanent control password updated by sender ${socket.id}`);
          announceControlState(membership.roomId);
        }
        if (typeof callback === 'function') {
          callback(res);
        }
      } catch (err) {
        logger.error(`Error in control:password:set: ${err.message}`);
        if (typeof callback === 'function') {
          callback({ success: false, error: 'Internal error.' });
        }
      }
    });

    // Remote Desktop Control: Clear permanent password
    socket.on('control:password:clear', (payload, callback) => {
      try {
        const cb = typeof callback === 'function' ? callback : (typeof payload === 'function' ? payload : null);
        const membership = roomManager.getMembership(socket.id);
        const isAuthorized = Boolean(membership && membership.role === 'sender');
        if (!isAuthorized) {
          if (typeof cb === 'function') {
            cb({ success: false, error: 'Unauthorized.' });
          }
          return;
        }

        const res = remoteControlManager.clearPermanentPassword();
        announceControlState(membership.roomId);
        if (typeof cb === 'function') {
          cb(res);
        }
      } catch (err) {
        const cb = typeof callback === 'function' ? callback : (typeof payload === 'function' ? payload : null);
        if (typeof cb === 'function') {
          cb({ success: false, error: 'Internal error.' });
        }
      }
    });

    // Remote Desktop Control: Check if permanent password exists
    socket.on('control:password:has', (callback) => {
      if (typeof callback === 'function') {
        callback({ hasPassword: remoteControlManager.hasPermanentPassword() });
      }
    });

    // Remote Desktop Control: Request lease
    socket.on('control:request-lease', (payload, callback) => {
      try {
        if (!payload || typeof payload !== 'object' || typeof payload.roomId !== 'string' || typeof payload.credential !== 'string') {
          if (typeof callback === 'function') {
            callback({ success: false, error: 'Invalid request payload.' });
          }
          return;
        }
        const { roomId, credential, controllerToken } = payload;
        const membership = roomManager.getMembership(socket.id);
        if (!membership || membership.roomId !== roomId || membership.role !== 'viewer') {
          if (typeof callback === 'function') {
            callback({ success: false, error: 'Only room viewers can request control.' });
          }
          return;
        }

        // Behind a reverse proxy the handshake address is the proxy's, so one person's wrong PINs locked everybody out.
        const clientIp = getClientIp(socket, config.trustProxy);
        const leaseResult = remoteControlManager.requestLease(roomId, socket.id, credential, {
          controllerToken,
          clientIp
        });

        if (leaseResult.success) {
          logger.info(`Control lease granted to viewer ${socket.id} in room "${roomId}" (reconnected: ${Boolean(leaseResult.reconnected)})`);
          if (leaseResult.previousControllerId) {
            controlBridge.releaseAll(); // the "up" of whatever was held on the lost connection never arrives
          }
          const room = roomManager.getRoom(roomId);
          if (room && room.senderSocketId) {
            io.to(room.senderSocketId).emit('control:controller-joined', {
              controllerId: socket.id,
              reconnected: Boolean(leaseResult.reconnected)
            });
          }
          announceControlState(roomId);
        } else {
          logger.warn(`Control lease request rejected for ${socket.id} in room "${roomId}": ${leaseResult.error}`);
        }

        if (typeof callback === 'function') {
          callback(leaseResult);
        }
      } catch (err) {
        logger.error(`Error in control:request-lease: ${err.message}`);
        if (typeof callback === 'function') {
          callback({ success: false, error: 'Internal error.' });
        }
      }
    });

    // Remote Desktop Control: Release lease
    socket.on('control:release', (payload, callback) => {
      try {
        const roomId = payload && payload.roomId;
        const membership = roomManager.getMembership(socket.id);
        if (!membership || !roomId) {
          if (typeof callback === 'function') {
            callback({ success: false, error: 'Invalid request.' });
          }
          return;
        }

        const res = remoteControlManager.releaseLease(roomId, socket.id);
        if (res.success) {
          controlBridge.releaseAll();
          logger.info(`Viewer ${socket.id} voluntarily released control in room "${roomId}"`);
          const room = roomManager.getRoom(roomId);
          if (room && room.senderSocketId) {
            io.to(room.senderSocketId).emit('control:controller-left', {
              controllerId: socket.id,
              reason: 'released'
            });
          }
          announceControlState(roomId);
        }
        if (typeof callback === 'function') {
          callback(res);
        }
      } catch (err) {
        logger.error(`Error in control:release: ${err.message}`);
        if (typeof callback === 'function') {
          callback({ success: false, error: 'Internal error.' });
        }
      }
    });

    // Remote Desktop Control: Revoke lease by host
    socket.on('control:revoke', (payload, callback) => {
      try {
        const roomId = payload && payload.roomId;
        if (!isActiveSender(socket.id, roomId)) {
          if (typeof callback === 'function') {
            callback({ success: false, error: 'Unauthorized.' });
          }
          return;
        }

        const res = remoteControlManager.revokeLease(roomId);
        if (res.revokedControllerId) {
          controlBridge.releaseAll();
          logger.info(`Sender ${socket.id} revoked control for ${res.revokedControllerId} in room "${roomId}"`);
          io.to(res.revokedControllerId).emit('control:revoked', { reason: 'revoked_by_host' });
          announceControlState(roomId);
        }
        if (typeof callback === 'function') {
          callback({ success: true, revoked: Boolean(res.revokedControllerId) });
        }
      } catch (err) {
        logger.error(`Error in control:revoke: ${err.message}`);
        if (typeof callback === 'function') {
          callback({ success: false, error: 'Internal error.' });
        }
      }
    });

    // Remote Desktop Control: the sender page lost or found its helper again. Only the viewer in control needs to know.
    socket.on('control:helper-state', (payload) => {
      if (!payload || typeof payload !== 'object' || typeof payload.available !== 'boolean' || !isActiveSender(socket.id, payload.roomId)) {
        return;
      }
      const controller = remoteControlManager.getActiveController(payload.roomId);
      if (controller && roomManager.getRoom(payload.roomId).viewerSocketIds.has(controller.controllerSocketId)) {
        io.to(controller.controllerSocketId).emit('control:helper-state', { available: payload.available });
      }
    });

    // Remote Desktop Control: Fallback signaling input relay
    socket.on('control:input', (payload) => {
      try {
        if (!payload || typeof payload !== 'object' || typeof payload.roomId !== 'string' || !payload.event || typeof payload.event !== 'object') {
          return;
        }
        const { roomId } = payload;
        const event = toFlatEvent(payload.event);
        const membership = roomManager.getMembership(socket.id);
        if (!membership || membership.roomId !== roomId) {
          return;
        }
        // A remote controller may drive the pointer and keyboard but must not touch the host's safety controls:
        // emergency_stop / reset_emergency_stop belong to the person sitting at the PC, and text input is bounded.
        if (!ControllerEventTypes.has(event.type) ||
          (event.type === 'text' && (typeof event.text !== 'string' || event.text.length > 1000))) {
          return;
        }

        const isDirectController = membership.role === 'viewer' && remoteControlManager.isController(roomId, socket.id);
        const activeController = remoteControlManager.getActiveController(roomId);
        const activeControllerId = activeController ? activeController.controllerSocketId : null;
        const isHostForwarding = Boolean(membership.role === 'sender' && activeControllerId);

        if (!isDirectController && !isHostForwarding) {
          return;
        }

        const effectiveControllerId = isDirectController ? socket.id : activeControllerId;
        if (effectiveControllerId) {
          remoteControlManager.touchController(roomId, effectiveControllerId);
        }

        // A helper on THIS server's machine can be driven directly. When the server is remote (or has no helper) the
        // event is only relayed, and the sender page, which runs on the PC being controlled, forwards it to its own
        // helper. "injected" stops the sender page from replaying an event the server already delivered (double click).
        const injected = controlBridge.isConnected() && controlBridge.sendInput(event);

        const room = roomManager.getRoom(roomId);
        if (room && room.senderSocketId && isDirectController) {
          io.to(room.senderSocketId).emit('control:input', { event, controllerId: socket.id, injected: Boolean(injected) });
        }
      } catch (err) {
        logger.error(`Error in control:input: ${err.message}`);
      }
    });

    // Remote Desktop Control: Fast-path local helper input over already-open Socket.IO WebSocket
    socket.on('control:local-input', (inputEvent) => {
      try {
        const membership = roomManager.getMembership(socket.id);
        if (!membership || !isActiveSender(socket.id, membership.roomId)) {
          return;
        }
        if (!inputEvent || typeof inputEvent !== 'object' || !ControllerEventTypes.has(inputEvent.type)) {
          return;
        }
        // Drives the helper on THIS server's PC, so only a sender whose host has switched remote control on may do it.
        // Letting go of everything stays possible afterwards: switching it off is exactly when keys may still be held.
        if (inputEvent.type !== 'release_all' && !remoteControlManager.isControlEnabled(membership.roomId)) {
          return;
        }
        if (config.enableControlBridge === false) {
          return;
        }
        controlBridge.deliverInput(inputEvent);
      } catch (err) {
        logger.error(`Error in control:local-input: ${err.message}`);
      }
    });

    // Remote Desktop Control: clipboard sync relay (docs/architecture.md section 26.5, ADR-054).
    // Opaque chunks travel only between the control-lease holder (viewer) and the room's sender. The server checks the
    // shape, rate-limits and forwards; it never stores or logs the payload and does not touch the lease activity time
    // (clipboard traffic is not user input). Every refusal is silent towards the peer (debug log without the payload).
    socket.on('clipboard:sync', (payload) => {
      const drop = (reason) => {
        logger.debug(`Dropped clipboard message from ${socket.id}: ${reason}`);
      };
      try {
        if (!payload || typeof payload !== 'object' || typeof payload.roomId !== 'string' || !payload.msg || typeof payload.msg !== 'object') {
          drop('payload is not { roomId, msg }');
          return;
        }
        const membership = roomManager.getMembership(socket.id);
        if (!membership || membership.roomId !== payload.roomId) {
          drop('socket is not a member of the addressed room');
          return;
        }
        const roomId = membership.roomId;
        const room = roomManager.getRoom(roomId);
        if (!room) {
          drop('room no longer exists');
          return;
        }

        // Viewer -> sender needs the control lease; sender -> viewer needs an active controller, who is the only recipient.
        let targetId = null;
        let controllerId = null;
        if (membership.role === 'viewer') {
          if (!remoteControlManager.isController(roomId, socket.id)) {
            drop('viewer does not hold the control lease');
            return;
          }
          targetId = room.senderSocketId;
          controllerId = socket.id;
        } else if (membership.role === 'sender') {
          const activeController = remoteControlManager.getActiveController(roomId);
          if (room.senderSocketId !== socket.id || !activeController) {
            drop('socket is not the room sender or no controller is active');
            return;
          }
          targetId = activeController.controllerSocketId;
          // A lease that points at a socket outside the room (stale state) must never receive clipboard content.
          if (!room.viewerSocketIds.has(targetId)) {
            drop('active controller is not connected to the room');
            return;
          }
        }
        const targetSocket = targetId ? io.sockets.sockets.get(targetId) : null;
        if (!targetSocket) {
          drop('no connected recipient');
          return;
        }

        const budget = clipboardRateLimiter.consume(socket.id, typeof payload.msg.data === 'string' ? payload.msg.data.length : 0);
        if (!budget.allowed) {
          if (budget.firstRejection) {
            logger.warn(`Clipboard rate limit (${budget.reason}) exceeded by ${membership.role} socket ${socket.id}; dropping its clipboard messages until it recovers`);
          }
          return;
        }

        let rejection = 'unknown';
        const msg = validateClipboardMessage(payload.msg, (reason) => {
          rejection = reason;
        });
        if (!msg) {
          drop(`malformed message (${rejection})`);
          return;
        }

        // Never queue behind a slow peer (same idea as the tunnel:frame fan-out). After one chunk is dropped the rest of
        // that transfer is skipped as well: a transfer with a hole can never complete and would only load the slow link.
        if (clipboardAbandonedTransfers.get(targetId) === msg.id) {
          return;
        }
        if (getQueuedPacketCount(targetSocket) > ClipboardRelayMaxQueuedPackets) {
          clipboardAbandonedTransfers.set(targetId, msg.id);
          logger.debug(`Dropped clipboard transfer ${msg.id} (${msg.kind}, ${msg.size} bytes): recipient ${targetId} is too slow`);
          return;
        }
        clipboardAbandonedTransfers.delete(targetId);

        if (msg.index === 0) {
          logger.debug(`Relaying clipboard transfer ${msg.id} (${msg.kind}, ${msg.size} bytes, ${msg.total} chunk(s)) from ${membership.role} ${socket.id} to ${targetId}`);
        }
        targetSocket.emit('clipboard:sync', controllerId ? { msg, controllerId } : { msg });
      } catch (err) {
        logger.error(`Error in clipboard:sync: ${err.message}`);
      }
    });

    // Studio camera switcher event
    socket.on('studio:switch', (payload) => {
      const membership = roomManager.getMembership(socket.id);
      if (!membership || membership.role !== 'viewer') {
        return;
      }
      const room = roomManager.getRoom(membership.roomId);
      if (!room || !room.isStudio) {
        return;
      }
      const targetCameraId = payload && payload.cameraId;
      if (targetCameraId && room.senderSocketIds && room.senderSocketIds.has(targetCameraId)) {
        if (room.senderSocketId !== targetCameraId) {
          room.senderSocketId = targetCameraId;
          handControlToSender(membership.roomId, targetCameraId);
        }
        if (config.mjpegStreamer) {
          syncMjpegDemand(membership.roomId);
        }
        io.to(membership.roomId).emit('studio:switched', {
          activeCameraId: targetCameraId
        });
        io.to(targetCameraId).emit('studio:activate', {
          viewerId: socket.id
        });
      }
    });

    // In-room Chat Message Relay
    socket.on('chat:message', (payload, callback) => {
      try {
        const membership = roomManager.getMembership(socket.id);
        if (!membership) {
          if (typeof callback === 'function') {
            callback({ success: false, error: 'Unauthorized: Not joined in a room.' });
          }
          return;
        }

        if (!payload || typeof payload !== 'object' || typeof payload.text !== 'string') {
          if (typeof callback === 'function') {
            callback({ success: false, error: 'Malformed message payload.' });
          }
          return;
        }

        const rawText = payload.text.trim();
        if (rawText.length === 0) {
          if (typeof callback === 'function') {
            callback({ success: false, error: 'Message text cannot be empty.' });
          }
          return;
        }

        if (rawText.length > 2000) {
          if (typeof callback === 'function') {
            callback({ success: false, error: 'Message exceeds maximum length (2000 characters).' });
          }
          return;
        }

        let senderName = typeof payload.senderName === 'string' && payload.senderName.trim().length > 0
          ? payload.senderName.trim().slice(0, 40)
          : (membership.role === 'sender' ? 'Streamer' : 'Viewer');
        if (superAdminSockets.has(socket.id)) {
          senderName = SuperAdminName;
        }

        const senderUserId = typeof payload.senderUserId === 'string' && payload.senderUserId.trim().length > 0
          ? payload.senderUserId.trim().slice(0, 64)
          : null;

        const message = {
          id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
          roomId: membership.roomId,
          senderId: socket.id,
          senderUserId,
          senderRole: membership.role,
          senderName,
          text: rawText,
          timestamp: Date.now(),
          ...(superAdminSockets.has(socket.id) ? { isSuperAdmin: true } : {})
        };

        let history = roomChatHistories.get(membership.roomId);
        if (!history) {
          history = [];
          roomChatHistories.set(membership.roomId, history);
        }
        history.push(message);
        if (history.length > MAX_CHAT_HISTORY) {
          history.shift();
        }

        io.to(membership.roomId).emit('chat:message', message);

        if (typeof callback === 'function') {
          callback({ success: true, messageId: message.id, timestamp: message.timestamp });
        }
      } catch (err) {
        logger.error(`Error in chat:message: ${err.message}`);
        if (typeof callback === 'function') {
          callback({ success: false, error: 'Internal server error' });
        }
      }
    });

    // In-room Chat History Request
    socket.on('chat:history', (payload, callback) => {
      try {
        const membership = roomManager.getMembership(socket.id);
        if (!membership) {
          if (typeof callback === 'function') {
            callback({ success: false, error: 'Unauthorized: Not joined in a room.' });
          }
          return;
        }

        const history = roomChatHistories.get(membership.roomId) || [];
        if (typeof callback === 'function') {
          callback({ success: true, messages: history });
        }
      } catch (err) {
        logger.error(`Error in chat:history: ${err.message}`);
        if (typeof callback === 'function') {
          callback({ success: false, error: 'Internal server error' });
        }
      }
    });

    // In-room Name Change Notification
    socket.on('chat:name-change', (payload) => {
      try {
        const membership = roomManager.getMembership(socket.id);
        if (!membership) {
          return;
        }

        if (!payload || typeof payload !== 'object') {
          return;
        }

        const oldName = typeof payload.oldName === 'string' ? payload.oldName.trim().slice(0, 40) : '';
        const newName = typeof payload.newName === 'string' ? payload.newName.trim().slice(0, 40) : '';
        if (!newName || oldName === newName || superAdminSockets.has(socket.id)) {
          return;
        }

        const sysMessage = {
          id: `sys_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
          roomId: membership.roomId,
          isSystem: true,
          text: `"${oldName || 'A participant'}" changed their name to "${newName}"`,
          timestamp: Date.now()
        };

        let history = roomChatHistories.get(membership.roomId);
        if (!history) {
          history = [];
          roomChatHistories.set(membership.roomId, history);
        }
        history.push(sysMessage);
        if (history.length > MAX_CHAT_HISTORY) {
          history.shift();
        }

        io.to(membership.roomId).emit('chat:system', sysMessage);
        participantNames.set(socket.id, newName);
        broadcastParticipants(membership.roomId);
      } catch (err) {
        logger.error(`Error in chat:name-change: ${err.message}`);
      }
    });

    // Disconnect handler
    socket.on('disconnect', (reason) => {
      logger.debug(`Socket disconnected: ${socket.id} (${reason})`);
      forgetViewerQuality(socket.id);
      forgetClipboardState(socket.id);

      const ctrlEvents = remoteControlManager.handleSocketDisconnect(socket.id);
      for (const ev of ctrlEvents) {
        if (ev.wasController) {
          controlBridge.releaseAll();
          const roomObj = roomManager.getRoom(ev.roomId);
          if (roomObj && roomObj.senderSocketId) {
            io.to(roomObj.senderSocketId).emit('control:controller-disconnected', {
              controllerId: socket.id,
              inGrace: ev.inGrace
            });
          }
          if (ev.inGrace) {
            announceLeaseExpiry(ev.roomId);
          }
        } else if (ev.wasSender) {
          controlBridge.releaseAll();
          if (ev.revokedControllerId) {
            io.to(ev.revokedControllerId).emit('control:revoked', { reason: 'sender_disconnected' });
          }
        }
      }

      const membership = roomManager.getMembership(socket.id);
      if (membership && !socket.data.isExpelled) {
        recordMemberActivity('left', socket, membership);
      }
      participantNames.delete(socket.id);
      superAdminSockets.delete(socket.id);
      const leaveResult = roomManager.leave(socket.id);
      if (leaveResult) {
        logger.info(`Socket ${socket.id} disconnected from room "${leaveResult.roomId}"`);
        announceDeparture(leaveResult);
      }
    });
  });

  return { io, roomManager, remoteControlManager, controlBridge, roomChatHistories, clipboardRateLimiter };
}

