import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CallMedia } from '../src/public/js/call-media.js';
import { CallPeers } from '../src/public/js/call-peers.js';
import { describeMediaError, describeRequest, describeResult } from '../src/public/js/call-texts.js';

const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/public');

class FakeTrack {
  constructor(kind, settings = {}) {
    this.kind = kind;
    this.settings = settings;
    this.enabled = true;
    this.readyState = 'live';
  }

  getSettings() {
    return this.settings;
  }

  stop() {
    this.readyState = 'ended';
  }
}

class FakeStream {
  constructor(tracks) {
    this.tracks = tracks;
  }

  getTracks() {
    return [...this.tracks];
  }

  getVideoTracks() {
    return this.tracks.filter((track) => track.kind === 'video');
  }

  getAudioTracks() {
    return this.tracks.filter((track) => track.kind === 'audio');
  }

  addTrack(track) {
    this.tracks.push(track);
  }

  removeTrack(track) {
    this.tracks = this.tracks.filter((entry) => entry !== track);
  }
}

/** A phone that, like most real ones, cannot open a camera while another one is in use. */
function createPhone({ cameras = ['user', 'environment'], broken = [], hasMicrophone = true } = {}) {
  const opened = [];
  const mediaDevices = {
    enumerateDevices: async () => cameras.map((facing) => ({ kind: 'videoinput', deviceId: `camera-${facing}` })),
    getUserMedia: async ({ video, audio }) => {
      const tracks = [];
      if (audio) {
        if (!hasMicrophone) {
          throw Object.assign(new Error('no microphone'), { name: 'NotFoundError' });
        }
        tracks.push(new FakeTrack('audio'));
      }
      if (video) {
        const wanted = video.deviceId ? video.deviceId.exact.replace('camera-', '') : video.facingMode.exact || video.facingMode.ideal;
        const facing = cameras.includes(wanted) || (video.facingMode && video.facingMode.exact) || video.deviceId ? wanted : cameras[0];
        if (!cameras.includes(facing) || broken.includes(facing) || opened.some((track) => track.readyState === 'live')) {
          throw Object.assign(new Error('camera not available'), { name: 'NotReadableError' });
        }
        const track = new FakeTrack('video', { facingMode: facing, deviceId: `camera-${facing}` });
        opened.push(track);
        tracks.push(track);
      }
      return new FakeStream(tracks);
    }
  };
  Object.defineProperty(globalThis, 'navigator', { value: { mediaDevices }, configurable: true });
  return { media: new CallMedia(mediaDevices), opened };
}

test('flip changes the camera and leaves the microphone alone', async () => {
  const { media, opened } = createPhone();
  await media.start();
  media.setMicOn(false);
  const microphone = media.getAudioTrack();
  const track = await media.flip();
  assert.equal(media.getState().facing, 'environment');
  assert.equal(media.getVideoTrack(), track);
  assert.equal(media.stream.getTracks().length, 2);
  assert.equal(media.getAudioTrack(), microphone);
  assert.equal(microphone.readyState, 'live');
  assert.equal(media.getState().isMicOn, false);
  assert.equal(opened[0].readyState, 'ended');
  await media.flip();
  assert.equal(media.getState().facing, 'user');
});

test('when the other camera is broken the first one comes back', async () => {
  const { media } = createPhone({ broken: ['environment'] });
  await media.start();
  await assert.rejects(media.flip(), /could not be opened/);
  assert.deepEqual(media.getState(), { hasCamera: true, isMicOn: true, canFlip: true, facing: 'user' });
});

test('two flips at the same time run one after the other', async () => {
  const { media, opened } = createPhone();
  await media.start();
  await Promise.all([media.flip(), media.flip()]);
  assert.equal(media.getState().facing, 'user');
  assert.equal(opened.filter((track) => track.readyState === 'live').length, 1);
});

test('hanging up during a flip leaves no camera running', async () => {
  const { media, opened } = createPhone();
  await media.start();
  const flip = media.flip();
  media.stop();
  await assert.rejects(flip);
  assert.equal(opened.some((track) => track.readyState === 'live'), false);
});

test('a missing camera or microphone does not prevent the call', async () => {
  const withoutCamera = createPhone({ cameras: [] }).media;
  await withoutCamera.start();
  assert.deepEqual(withoutCamera.getState(), { hasCamera: false, isMicOn: true, canFlip: false, facing: 'user' });
  const withoutMicrophone = createPhone({ hasMicrophone: false }).media;
  await withoutMicrophone.start();
  assert.equal(withoutMicrophone.getState().hasCamera, true);
  assert.equal(withoutMicrophone.setMicOn(true), false);
  const nothing = createPhone({ cameras: [], hasMicrophone: false }).media;
  await assert.rejects(nothing.start());
});

test('a camera that another app ended is opened again', async () => {
  const { media } = createPhone();
  await media.start();
  assert.equal(await media.restoreCamera(), null);
  media.getVideoTrack().stop();
  assert.ok(await media.restoreCamera());
  assert.equal(media.getState().hasCamera, true);
});

function createPeers() {
  const sent = [];
  const created = [];
  const peers = new CallPeers({
    iceServers: [],
    getLocalStream: () => new FakeStream([new FakeTrack('video'), new FakeTrack('audio')]),
    sendSignal: (id, message) => sent.push({ id, ...message }),
    onStream: () => {},
    onStateChange: () => {},
    createPeer: (config) => {
      const senders = [];
      const peer = {
        config,
        calls: [],
        senders,
        peerConnection: { getSenders: () => senders },
        createPeerConnection: () => {},
        addTrack: (track) => senders.push({ track, replaceTrack: async (next) => { senders.find((sender) => sender.track.kind === next.kind).track = next; } }),
        createOffer: async () => ({ type: 'offer', sdp: 'offer' }),
        handleOffer: async () => ({ type: 'answer', sdp: 'answer' }),
        handleAnswer: async () => peer.calls.push('answer'),
        addIceCandidate: async () => peer.calls.push('candidate'),
        applyBitrateLimit: (limit) => peer.calls.push(limit),
        close: () => peer.calls.push('close')
      };
      created.push(peer);
      return peer;
    }
  });
  return { peers, sent, created };
}

test('messages of an earlier attempt do not reach a new connection', async () => {
  const { peers, sent, created } = createPeers();
  await peers.connect('ravi');
  await peers.connect('ravi');
  assert.deepEqual(sent.map(({ attempt }) => attempt), [1, 2]);
  assert.deepEqual(created[0].calls, ['close']);
  await peers.handleSignal({ fromId: 'ravi', attempt: 1, description: { type: 'answer', sdp: 'old' } });
  assert.deepEqual(created[1].calls, []);
  await peers.handleSignal({ fromId: 'ravi', attempt: 2, description: { type: 'answer', sdp: 'new' } });
  await peers.handleSignal({ fromId: 'ravi', attempt: 2, candidate: { candidate: 'x' } });
  assert.deepEqual(created[1].calls, ['answer', 'candidate']);
});

test('only the side that made the offer tries again after a failure', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { peers, created } = createPeers();
  await peers.connect('ravi');
  await peers.handleSignal({ fromId: 'meena', attempt: 1, description: { type: 'offer', sdp: 'offer' } });
  created.forEach((peer) => peer.config.onConnectionStateChange('failed'));
  context.mock.timers.tick(2000);
  assert.equal(created.length, 3);
  assert.equal(peers.connections.get('ravi').attempt, 2);
  peers.closeAll();
});

test('the new camera is sent to everybody', async () => {
  const { peers, created } = createPeers();
  await peers.connect('ravi');
  await peers.connect('meena');
  const track = new FakeTrack('video');
  await peers.replaceVideoTrack(track);
  assert.ok(created.every((peer) => peer.senders.some((sender) => sender.track === track)));
  assert.ok(created.every((peer) => peer.senders.length === 2));
});

test('the question says who asks, what will be seen and which colour to press', () => {
  const front = describeRequest({ kind: 'flip-camera', fromName: 'Ravi' }, { facing: 'user' });
  assert.match(front.title, /Ravi/);
  assert.match(front.detail, /in front of you/);
  assert.match(front.spoken, /green button.*red button/);
  assert.match(describeRequest({ kind: 'flip-camera', fromName: 'Ravi' }, { facing: 'environment' }).detail, /your face/);
  for (const kind of ['flip-camera', 'unmute']) {
    for (const status of ['accepted', 'done', 'declined', 'expired', 'failed']) {
      assert.match(describeResult({ kind, status }, 'Asha'), /Asha/);
    }
  }
  assert.match(describeMediaError({ name: 'NotAllowedError' }), /Allow/);
});

test('OK is green and Cancel is red, and every button text is readable', () => {
  const css = fs.readFileSync(path.join(publicDir, 'css/call.css'), 'utf8');
  const html = fs.readFileSync(path.join(publicDir, 'call.html'), 'utf8');
  assert.match(html, /class="answer button-green" id="acceptButton"[\s\S]*?OK[\s\S]*?green button/);
  assert.match(html, /class="answer button-red" id="declineButton"[\s\S]*?Cancel[\s\S]*?red button/);
  const luminance = (hex) => {
    const [red, green, blue] = [1, 3, 5].map((start) => parseInt(hex.slice(start, start + 2), 16) / 255)
      .map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  };
  for (const [colour, text] of [['green', '#ffffff'], ['red', '#ffffff'], ['blue', '#ffffff'], ['orange', '#ffffff'], ['purple', '#ffffff'], ['yellow', '#111111']]) {
    const background = new RegExp(`--${colour}: (#[0-9a-f]{6})`).exec(css)[1];
    const [low, high] = [luminance(background), luminance(text)].sort((a, b) => a - b);
    assert.ok((high + 0.05) / (low + 0.05) >= 4.5, colour);
  }
});
