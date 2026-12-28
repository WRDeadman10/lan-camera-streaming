/**
 * @file call-peers.js
 * Direct connections to everybody else in a video call, one per person. Whoever joins later makes the offer.
 */

import { WebRtcPeer } from './webrtc-peer.js';

const RetryDelayMs = 1500;
const BitrateForOnePersonBps = 1500000;
const BitrateForSeveralBps = 700000;

export class CallPeers {
  /**
   * @param {Object} options
   * @param {RTCIceServer[]} options.iceServers
   * @param {function(): MediaStream} options.getLocalStream
   * @param {function(string, Object): void} options.sendSignal - (person id, message)
   * @param {function(string, MediaStream): void} options.onStream
   * @param {function(string, string): void} options.onStateChange - (person id, RTCPeerConnection.connectionState)
   * @param {function(Object): WebRtcPeer} [options.createPeer]
   */
  constructor({ iceServers, getLocalStream, sendSignal, onStream, onStateChange, createPeer = (config) => new WebRtcPeer(config) }) {
    this.iceServers = iceServers;
    this.getLocalStream = getLocalStream;
    this.sendSignal = sendSignal;
    this.onStream = onStream;
    this.onStateChange = onStateChange;
    this.createPeer = createPeer;
    this.connections = new Map(); // person id -> { peer, attempt, isOfferer, retryTimer }
  }

  /** Calls somebody who was in the call before us. */
  async connect(id) {
    const previous = this.connections.get(id);
    const connection = this.open(id, previous ? previous.attempt + 1 : 1, true);
    try {
      const { type, sdp } = await connection.peer.createOffer();
      this.sendIfCurrent(id, connection, { description: { type, sdp } });
    } catch (err) {
      this.handleFailure(id, connection, err);
    }
  }

  /** Handles a message that somebody sent through the server. */
  async handleSignal({ fromId, attempt, description, candidate }) {
    let connection = this.connections.get(fromId);
    if (description && description.type === 'offer') {
      connection = this.open(fromId, attempt, false);
      try {
        const { type, sdp } = await connection.peer.handleOffer(description);
        this.sendIfCurrent(fromId, connection, { description: { type, sdp } });
      } catch (err) {
        this.handleFailure(fromId, connection, err);
      }
      return;
    }
    // Late messages of an attempt that was given up must not reach the new connection.
    if (!connection || connection.attempt !== attempt) {
      return;
    }
    try {
      if (description) {
        await connection.peer.handleAnswer(description);
      } else {
        await connection.peer.addIceCandidate(candidate);
      }
    } catch (err) {
      this.handleFailure(fromId, connection, err);
    }
  }

  open(id, attempt, isOfferer) {
    this.remove(id);
    const connection = { peer: null, attempt, isOfferer, retryTimer: null };
    connection.peer = this.createPeer({
      iceServers: this.iceServers,
      seedBitrate: false,
      onIceCandidate: (candidate) => {
        if (candidate) {
          const { candidate: line, sdpMid, sdpMLineIndex } = candidate;
          this.sendIfCurrent(id, connection, { candidate: { candidate: line, sdpMid, sdpMLineIndex } });
        }
      },
      onTrack: (stream) => this.onStream(id, stream),
      onConnectionStateChange: (state) => this.handleState(id, connection, state)
    });
    this.connections.set(id, connection);
    connection.peer.createPeerConnection();
    const stream = this.getLocalStream();
    stream.getTracks().forEach((track) => connection.peer.addTrack(track, stream));
    return connection;
  }

  isCurrent(id, connection) {
    return this.connections.get(id) === connection;
  }

  sendIfCurrent(id, connection, message) {
    if (this.isCurrent(id, connection)) {
      this.sendSignal(id, { attempt: connection.attempt, ...message });
    }
  }

  handleState(id, connection, state) {
    if (!this.isCurrent(id, connection)) {
      return;
    }
    this.onStateChange(id, state);
    if (state === 'connected') {
      this.limitBitrate();
    } else if (state === 'failed') {
      this.scheduleRetry(id, connection);
    }
  }

  handleFailure(id, connection, err) {
    if (this.isCurrent(id, connection)) {
      console.warn('Call connection failed:', err);
      this.onStateChange(id, 'failed');
      this.scheduleRetry(id, connection);
    }
  }

  // Only one side tries again, otherwise two offers cross each other.
  scheduleRetry(id, connection) {
    if (connection.isOfferer && connection.retryTimer === null) {
      connection.retryTimer = setTimeout(() => this.connect(id), RetryDelayMs);
    }
  }

  // The picture is encoded and sent once per person, which is a lot for an old phone.
  limitBitrate() {
    const limit = this.connections.size > 1 ? BitrateForSeveralBps : BitrateForOnePersonBps;
    for (const { peer } of this.connections.values()) {
      peer.applyBitrateLimit(limit);
    }
  }

  /** Shows another camera to everybody without a new connection. */
  async replaceVideoTrack(track) {
    const changes = [];
    for (const { peer } of this.connections.values()) {
      const senders = peer.peerConnection ? peer.peerConnection.getSenders() : [];
      const videoSender = senders.find((sender) => sender.track && sender.track.kind === 'video');
      if (videoSender) {
        changes.push(videoSender.replaceTrack(track));
      }
    }
    await Promise.all(changes);
  }

  remove(id) {
    const connection = this.connections.get(id);
    if (connection) {
      this.connections.delete(id);
      clearTimeout(connection.retryTimer);
      connection.peer.close();
    }
  }

  closeAll() {
    for (const id of [...this.connections.keys()]) {
      this.remove(id);
    }
  }
}
