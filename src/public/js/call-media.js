/**
 * @file call-media.js
 * Camera and microphone of this device during a video call.
 */

import { CameraManager } from './camera-manager.js';

const VideoSize = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };
const VoiceSettings = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };

export class CallMedia {
  constructor(mediaDevices = navigator.mediaDevices) {
    this.mediaDevices = mediaDevices;
    this.cameraManager = new CameraManager();
    this.stream = null;
    this.facing = 'user';
    this.canFlip = false;
    this.pendingChange = Promise.resolve();
  }

  /**
   * Opens camera and microphone. A person without a camera (or without a microphone) can still take part.
   * @returns {Promise<MediaStream>}
   */
  async start() {
    this.stop();
    const video = { ...VideoSize, facingMode: { ideal: 'user' } };
    let firstError = null;
    for (const constraints of [{ video, audio: VoiceSettings }, { video: false, audio: VoiceSettings }, { video, audio: false }]) {
      try {
        this.stream = await this.mediaDevices.getUserMedia(constraints);
        break;
      } catch (err) {
        firstError = firstError || err;
      }
    }
    if (!this.stream) {
      throw firstError;
    }
    await this.refreshCameraState();
    return this.stream;
  }

  /** Takes part without sending picture or sound. */
  startWithoutDevices() {
    this.stop();
    this.stream = new MediaStream();
    return this.stream;
  }

  getVideoTrack() {
    return this.stream ? this.stream.getVideoTracks()[0] || null : null;
  }

  getAudioTrack() {
    return this.stream ? this.stream.getAudioTracks()[0] || null : null;
  }

  getState() {
    const videoTrack = this.getVideoTrack();
    const audioTrack = this.getAudioTrack();
    return {
      hasCamera: Boolean(videoTrack && videoTrack.readyState !== 'ended'),
      isMicOn: Boolean(audioTrack && audioTrack.enabled),
      canFlip: this.canFlip,
      facing: this.facing
    };
  }

  setMicOn(isOn) {
    const track = this.getAudioTrack();
    if (track) {
      track.enabled = isOn;
    }
    return Boolean(track && track.enabled);
  }

  /**
   * Changes to the other camera. When that fails the camera that was in use is opened again.
   * @returns {Promise<MediaStreamTrack>} The new picture; the old track has ended
   */
  flip() {
    return this.runExclusive(() => this.changeCamera());
  }

  /** Phones end the camera when another app uses it. Resolves with the new track, or null when nothing was wrong. */
  restoreCamera() {
    return this.runExclusive(async () => {
      const track = this.getVideoTrack();
      if (!track || track.readyState !== 'ended') {
        return null;
      }
      return this.useTrack(await this.openCamera({ facingMode: { ideal: this.facing } }));
    });
  }

  // Two changes at the same time (own button and the request of somebody else) would leave a camera running.
  runExclusive(change) {
    const result = this.pendingChange.then(change);
    this.pendingChange = result.catch(() => {});
    return result;
  }

  async changeCamera() {
    const current = this.getVideoTrack();
    if (!current || !this.canFlip) {
      throw new Error('This device has no second camera.');
    }
    const { facingMode, deviceId } = current.getSettings();
    const choices = await this.listOtherCameras(facingMode, deviceId);
    // Most phones cannot open the second camera while the first one is in use.
    current.stop();

    let firstError = null;
    for (const choice of choices) {
      try {
        return await this.useTrack(await this.openCamera(choice));
      } catch (err) {
        firstError = firstError || err;
      }
    }
    await this.useTrack(await this.openCamera(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: this.facing } }));
    throw new Error('The other camera could not be opened.', { cause: firstError });
  }

  async listOtherCameras(facingMode, deviceId) {
    const cameras = await this.cameraManager.enumerateCameras();
    const next = cameras[(cameras.findIndex((camera) => camera.deviceId === deviceId) + 1) % Math.max(cameras.length, 1)];
    const choices = [];
    if (facingMode) {
      choices.push({ facingMode: { exact: facingMode === 'environment' ? 'user' : 'environment' } });
    }
    if (next && next.deviceId && next.deviceId !== deviceId) {
      choices.push({ deviceId: { exact: next.deviceId } });
    }
    return choices;
  }

  async openCamera(selection) {
    const stream = await this.mediaDevices.getUserMedia({ video: { ...VideoSize, ...selection }, audio: false });
    return stream.getVideoTracks()[0];
  }

  async useTrack(track) {
    if (!this.stream) {
      track.stop(); // the call ended while the camera was opening
      throw new Error('The call has ended.');
    }
    const previous = this.getVideoTrack();
    if (previous) {
      previous.stop();
      this.stream.removeTrack(previous);
    }
    this.stream.addTrack(track);
    await this.refreshCameraState();
    return track;
  }

  async refreshCameraState() {
    const track = this.getVideoTrack();
    this.facing = track && track.getSettings().facingMode === 'environment' ? 'environment' : 'user';
    this.canFlip = Boolean(track) && (await this.cameraManager.enumerateCameras()).length > 1;
  }

  stop() {
    if (this.stream) {
      this.stream.getTracks().forEach((track) => track.stop());
      this.stream = null;
    }
    this.canFlip = false;
  }
}
