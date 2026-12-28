/**
 * @file call-signaling.js
 * Video calls for up to four people: the "/call" Socket.IO namespace. It passes on WebRTC messages and requests such as
 * "may I turn your camera around?". Picture and sound go directly between the devices.
 */

import crypto from 'node:crypto';
import { SuperAdminName } from './super-admin.js';

export const MaxCallParticipants = 4;

const CallIdPattern = /^[a-zA-Z0-9_-]{3,32}$/;
const ClientIdPattern = /^[a-zA-Z0-9-]{16,64}$/;
const MaxNameLength = 40;
const MaxSdpLength = 200000;
const MaxCandidateLength = 4000;
const RequestLifetimeMs = 30000;
const RequestCooldownMs = 5000;
const RequestKinds = new Set(['flip-camera', 'unmute']);

function toDescription(value) {
  const isDescription = value && typeof value === 'object' && (value.type === 'offer' || value.type === 'answer')
    && typeof value.sdp === 'string' && value.sdp.length <= MaxSdpLength;
  return isDescription ? { type: value.type, sdp: value.sdp } : null;
}

function toCandidate(value) {
  const isCandidate = value && typeof value === 'object' && typeof value.candidate === 'string' && value.candidate.length <= MaxCandidateLength;
  if (!isCandidate) {
    return null;
  }
  return {
    candidate: value.candidate,
    sdpMid: typeof value.sdpMid === 'string' ? value.sdpMid.slice(0, 64) : null,
    sdpMLineIndex: Number.isInteger(value.sdpMLineIndex) ? value.sdpMLineIndex : null
  };
}

function toMediaState(value) {
  const state = value && typeof value === 'object' ? value : {};
  return {
    hasCamera: state.hasCamera === true,
    isMicOn: state.isMicOn === true,
    canFlip: state.canFlip === true,
    facing: state.facing === 'environment' ? 'environment' : 'user'
  };
}

/**
 * @param {import('socket.io').Server} io
 * @param {Object} options
 * @param {string} options.accessPin
 * @param {import('./access-pin-guard.js').AccessPinGuard} options.accessPinGuard
 * @param {import('./call-links.js').CallLinks} options.callLinks
 * @param {Object} options.logger
 * @param {function(Object): string} options.getAddress - Client address of a socket
 * @param {function(unknown): boolean} [options.isSuperAdminToken]
 * @param {function(string, Object): void} [options.recordActivity] - For the list on the admin page
 * @param {number} [options.requestLifetimeMs]
 * @param {number} [options.requestCooldownMs]
 * @returns {{ stop: function(): void, describeCalls: function(): Object[], createKey: function(string): string|null, removePerson: function(string): boolean, endCall: function(string): boolean }}
 */
export function setupCallSignaling(io, {
  accessPin,
  accessPinGuard,
  callLinks,
  logger,
  getAddress,
  isSuperAdminToken = () => false,
  recordActivity = () => {},
  requestLifetimeMs = RequestLifetimeMs,
  requestCooldownMs = RequestCooldownMs
}) {
  const namespace = io.of('/call');
  const calls = new Map(); // callId -> { startedAt, people: Map<socketId, { id, clientId, name, media, isSuperAdmin, isWatching }> }
  const requests = new Map(); // requestId -> { id, callId, kind, fromId, targetId, isAccepted, timer }
  const cooldowns = new Map(); // "fromId targetId" -> time until which this person may not ask again

  function getParticipant(socket) {
    const call = calls.get(socket.data.callId);
    return call ? call.people.get(socket.id) || null : null;
  }

  // Everything a client sends to somebody must stay inside its own call.
  function getPeer(socket, targetId) {
    const call = calls.get(socket.data.callId);
    return call && call.people.has(socket.id) && targetId !== socket.id ? call.people.get(targetId) || null : null;
  }

  function toPublicParticipant({ id, name, media, isSuperAdmin, isWatching }) {
    return { id, name, media, ...(isSuperAdmin ? { isSuperAdmin, isWatching } : {}) };
  }

  function recordCallActivity(type, callId, socket, name) {
    recordActivity(type, { roomId: callId, name, address: getAddress(socket) });
  }

  function getAccessError(socket, callId, payload) {
    if (callLinks.isValidKey(callId, payload.key)) {
      return null;
    }
    const pin = typeof payload.pin === 'string' ? payload.pin.trim() : '';
    const { ok, retryAfterSeconds } = accessPinGuard.verify(getAddress(socket), pin, accessPin);
    if (ok) {
      return null;
    }
    if (retryAfterSeconds > 0) {
      return { success: false, code: 'LOCKED_OUT', error: `Too many wrong PINs. Please wait ${retryAfterSeconds} seconds.` };
    }
    return pin === ''
      ? { success: false, code: 'PIN_REQUIRED', error: 'This call needs the PIN or a complete link.' }
      : { success: false, code: 'INVALID_PIN', error: 'The PIN is not right.' };
  }

  function closeRequest(request, status) {
    clearTimeout(request.timer);
    requests.delete(request.id);
    namespace.to(request.fromId).emit('call:request-result', { requestId: request.id, kind: request.kind, targetId: request.targetId, status });
    namespace.to(request.targetId).emit('call:request-closed', { requestId: request.id });
    if (status === 'declined' || status === 'expired') {
      cooldowns.set(`${request.fromId} ${request.targetId}`, Date.now() + requestCooldownMs);
    }
  }

  function leaveCall(socket) {
    const callId = socket.data.callId;
    const call = calls.get(callId);
    socket.data.callId = null;
    const participant = call ? call.people.get(socket.id) : null;
    if (!participant) {
      return;
    }
    call.people.delete(socket.id);
    for (const request of [...requests.values()]) {
      if (request.fromId === socket.id || request.targetId === socket.id) {
        closeRequest(request, 'left');
      }
    }
    for (const key of [...cooldowns.keys()]) {
      if (key.split(' ').includes(socket.id)) {
        cooldowns.delete(key);
      }
    }
    socket.leave(callId);
    namespace.to(callId).emit('call:left', { id: socket.id });
    if (call.people.size === 0) {
      calls.delete(callId);
    }
    recordCallActivity('call-left', callId, socket, participant.name);
    logger.info(`Socket ${socket.id} left call "${callId}"`);
  }

  function joinCall(socket, payload) {
    const callId = typeof payload.callId === 'string' ? payload.callId.trim() : '';
    if (!CallIdPattern.test(callId)) {
      return { success: false, code: 'INVALID_CALL', error: 'The name of the call is not valid.' };
    }
    const accessError = getAccessError(socket, callId, payload);
    if (accessError) {
      return accessError;
    }

    leaveCall(socket);
    const clientId = typeof payload.clientId === 'string' && ClientIdPattern.test(payload.clientId) ? payload.clientId : '';
    const existingCall = calls.get(callId);
    if (existingCall && clientId) {
      // The same page after a lost connection: its old entry would stay until the heartbeat notices, and take a place.
      const previous = Array.from(existingCall.people.values()).find((participant) => participant.clientId === clientId);
      const previousSocket = previous ? namespace.sockets.get(previous.id) : null;
      if (previousSocket) {
        leaveCall(previousSocket);
        previousSocket.disconnect(true);
      }
    }

    const call = calls.get(callId) || { startedAt: Date.now(), people: new Map() };
    const isSuperAdmin = isSuperAdminToken(payload.adminToken);
    // The super admin takes no place of the family, and a full call is no obstacle.
    const placesTaken = Array.from(call.people.values()).filter((participant) => !participant.isSuperAdmin).length;
    if (!isSuperAdmin && placesTaken >= MaxCallParticipants) {
      return { success: false, code: 'CALL_FULL', error: `This call is full. ${MaxCallParticipants} people can take part.` };
    }
    const participant = {
      id: socket.id,
      clientId,
      name: isSuperAdmin ? SuperAdminName : (typeof payload.name === 'string' ? payload.name.trim().slice(0, MaxNameLength) : '') || 'Guest',
      media: toMediaState(payload.media),
      isSuperAdmin,
      isWatching: isSuperAdmin && payload.isWatching === true
    };
    const participants = Array.from(call.people.values(), toPublicParticipant);
    call.people.set(socket.id, participant);
    calls.set(callId, call);
    socket.data.callId = callId;
    socket.join(callId);
    socket.to(callId).emit('call:joined', toPublicParticipant(participant));
    logger.info(`Socket ${socket.id} joined call "${callId}" (${call.people.size} people)`);
    recordCallActivity('call-joined', callId, socket, participant.name);
    return { success: true, callId, selfId: socket.id, key: callLinks.createKey(callId), participants };
  }

  function askPeer(socket, { targetId, kind }) {
    const from = getParticipant(socket);
    const target = getPeer(socket, targetId);
    if (!from || !target || !RequestKinds.has(kind)) {
      return { success: false, code: 'NOT_POSSIBLE', error: 'This person is not in the call.' };
    }
    if (kind === 'flip-camera' && !target.media.canFlip) {
      return { success: false, code: 'NO_SECOND_CAMERA', error: `${target.name} has only one camera.` };
    }
    if (kind === 'unmute' && target.media.isMicOn) {
      return { success: false, code: 'ALREADY_ON', error: `The sound of ${target.name} is on already.` };
    }
    // One question at a time: somebody who is unsure must not face a pile of windows.
    if (Array.from(requests.values()).some((request) => request.targetId === targetId)) {
      return { success: false, code: 'BUSY', error: `${target.name} is already being asked. Please wait.` };
    }
    if ((cooldowns.get(`${socket.id} ${targetId}`) || 0) > Date.now()) {
      return { success: false, code: 'TOO_SOON', error: 'Please wait a moment before you ask again.' };
    }

    const request = { id: crypto.randomUUID(), callId: socket.data.callId, kind, fromId: socket.id, targetId, isAccepted: false, timer: null };
    request.timer = setTimeout(() => closeRequest(request, 'expired'), requestLifetimeMs);
    request.timer.unref();
    requests.set(request.id, request);
    namespace.to(targetId).emit('call:request', { requestId: request.id, kind, fromId: socket.id, fromName: from.name, lifetimeMs: requestLifetimeMs });
    return { success: true, requestId: request.id };
  }

  // Only the person who was asked can answer.
  function getOwnRequest(socket, payload) {
    const request = requests.get(payload.requestId);
    return request && request.targetId === socket.id ? request : null;
  }

  const handlers = {
    'call:join': joinCall,
    'call:leave': (socket) => {
      leaveCall(socket);
      return { success: true };
    },
    'call:signal': (socket, payload) => {
      const description = toDescription(payload.description);
      const candidate = toCandidate(payload.candidate);
      if (!getPeer(socket, payload.targetId) || !Number.isInteger(payload.attempt) || (!description && !candidate)) {
        return { success: false, code: 'INVALID_SIGNAL', error: 'Invalid message.' };
      }
      namespace.to(payload.targetId).emit('call:signal', { fromId: socket.id, attempt: payload.attempt, ...(description ? { description } : { candidate }) });
      return { success: true };
    },
    'call:media': (socket, payload) => {
      const participant = getParticipant(socket);
      if (!participant) {
        return { success: false, code: 'NOT_IN_CALL', error: 'You are not in a call.' };
      }
      participant.media = toMediaState(payload);
      socket.to(socket.data.callId).emit('call:media', { id: socket.id, media: participant.media });
      return { success: true };
    },
    'call:ask': askPeer,
    'call:ask-cancel': (socket, payload) => {
      const request = requests.get(payload.requestId);
      if (!request || request.fromId !== socket.id || request.isAccepted) {
        return { success: false, code: 'NOT_POSSIBLE', error: 'There is nothing to cancel.' };
      }
      closeRequest(request, 'cancelled');
      return { success: true };
    },
    'call:answer': (socket, payload) => {
      const request = getOwnRequest(socket, payload);
      if (!request || request.isAccepted) {
        return { success: false, code: 'EXPIRED', error: 'This question is no longer open.' };
      }
      if (payload.isAccepted !== true) {
        closeRequest(request, 'declined');
        return { success: true };
      }
      // The time for the answer starts again for the work itself; "call:answer-done" ends it.
      request.isAccepted = true;
      clearTimeout(request.timer);
      request.timer = setTimeout(() => closeRequest(request, 'failed'), requestLifetimeMs);
      request.timer.unref();
      namespace.to(request.fromId).emit('call:request-result', { requestId: request.id, kind: request.kind, targetId: request.targetId, status: 'accepted' });
      return { success: true };
    },
    'call:answer-done': (socket, payload) => {
      const request = getOwnRequest(socket, payload);
      if (!request || !request.isAccepted) {
        return { success: false, code: 'EXPIRED', error: 'This question is no longer open.' };
      }
      closeRequest(request, payload.isDone === true ? 'done' : 'failed');
      return { success: true };
    }
  };

  namespace.on('connection', (socket) => {
    socket.data.callId = null;
    for (const [eventName, handler] of Object.entries(handlers)) {
      socket.on(eventName, (payload, callback) => {
        const reply = typeof callback === 'function' ? callback : () => {};
        try {
          reply(handler(socket, payload && typeof payload === 'object' ? payload : {}));
        } catch (err) {
          logger.error(`Error in ${eventName}: ${err.message}`);
          reply({ success: false, code: 'INTERNAL', error: 'Something went wrong. Please try again.' });
        }
      });
    }
    socket.on('disconnect', () => leaveCall(socket));
  });

  // "call:expelled" makes the page stop instead of connecting again by itself.
  function expel(socket, reason) {
    socket.emit('call:expelled', { reason });
    leaveCall(socket);
    socket.disconnect(true);
  }

  /** Everything the admin page shows about the calls. */
  function describeCalls() {
    return Array.from(calls, ([id, call]) => ({
      id,
      startedAt: call.startedAt,
      members: Array.from(call.people.values(), (participant) => {
        const socket = namespace.sockets.get(participant.id);
        return {
          ...toPublicParticipant(participant),
          address: socket ? getAddress(socket) : '',
          userAgent: socket ? String(socket.handshake.headers['user-agent'] || '').slice(0, 300) : '',
          connectedAt: socket ? socket.handshake.issued : null
        };
      })
    }));
  }

  function removePerson(socketId) {
    const socket = namespace.sockets.get(socketId);
    const participant = socket ? getParticipant(socket) : null;
    if (!participant) {
      return false;
    }
    recordCallActivity('call-kicked', socket.data.callId, socket, participant.name);
    expel(socket, 'removed');
    return true;
  }

  function endCall(callId) {
    const call = calls.get(callId);
    if (!call) {
      return false;
    }
    recordActivity('call-ended', { roomId: callId });
    for (const socketId of [...call.people.keys()]) {
      const socket = namespace.sockets.get(socketId);
      if (socket) {
        expel(socket, 'ended');
      }
    }
    return true;
  }

  return {
    describeCalls,
    removePerson,
    endCall,
    createKey: (callId) => (calls.has(callId) ? callLinks.createKey(callId) : null),
    stop: () => {
      for (const request of requests.values()) {
        clearTimeout(request.timer);
      }
      requests.clear();
    }
  };
}
