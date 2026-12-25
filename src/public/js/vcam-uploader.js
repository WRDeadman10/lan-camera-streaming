/**
 * @file vcam-uploader.js
 * Decides which video frames go to the virtual camera, when, and how large (runs inside vcam-worker.js).
 */

// A slow uplink gets smaller frames instead of fewer frames: a webcam at 3 fps is useless, one at 540p is not.
export const VcamQualityLevels = [
  { maxWidth: 1280, maxHeight: 720, quality: 0.75 },
  { maxWidth: 960, maxHeight: 540, quality: 0.72 },
  { maxWidth: 640, maxHeight: 360, quality: 0.7 },
  { maxWidth: 480, maxHeight: 270, quality: 0.6 }
];

export const RawFps = 30;
export const JpegFps = 24;
const MinSmoothFps = 15;
const RawMaxInFlight = 2;
const JpegMaxInFlight = 4; // one request at a time could never exceed 1 / round-trip time
const ReviewIntervalMs = 2000;
const FirstRaiseAfterMs = 8000;
const MaxRaiseAfterMs = 120000;
const MaxRejections = 5;

export function scaleToFit(sourceWidth, sourceHeight, level) {
  const scale = Math.min(1, level.maxWidth / sourceWidth, level.maxHeight / sourceHeight);
  return {
    width: Math.max(2, Math.floor(sourceWidth * scale) & ~1),
    height: Math.max(2, Math.floor(sourceHeight * scale) & ~1)
  };
}

export class VcamUploader {
  /**
   * @param {Object} options
   * @param {boolean} options.raw - Uncompressed frames for a server on this PC, JPEG for any other server
   * @param {(picture: Object, size: Object, quality: number) => Promise<Object>} options.encode
   * @param {(body: Object, size: Object) => Promise<{ status: number, retryAfterSeconds: number }>} options.post
   * @param {(event: Object) => void} options.onEvent - { type: 'stats' | 'paused' | 'rejected' }
   * @param {() => number} [options.now]
   */
  constructor({ raw, encode, post, onEvent, now = () => performance.now() }) {
    this.raw = raw;
    this.encode = encode;
    this.post = post;
    this.onEvent = onEvent;
    this.now = now;
    this.maxInFlight = raw ? RawMaxInFlight : JpegMaxInFlight;
    this.level = 0;
    this.raiseAfterMs = FirstRaiseAfterMs;
    this.goodSince = now();
    this.raisedAt = -Infinity;
    this.pausedUntil = 0;
    this.isEncoding = false;
    this.inFlight = 0;
    this.rejections = 0;
    this.stopped = false;
    this.lastSize = null;
    this.beginReview();
  }

  beginReview() {
    this.reviewStartedAt = this.now();
    this.dueFrames = 0;
    this.skippedFrames = 0;
    this.deliveredFrames = 0;
  }

  /** Called once per frame interval. @returns {boolean} true when the next picture should be grabbed and submitted. */
  isReadyForFrame() {
    const now = this.now();
    if (this.stopped || now < this.pausedUntil) {
      return false;
    }
    this.review(now);
    this.dueFrames += 1;
    if (this.isEncoding || this.inFlight >= this.maxInFlight) {
      this.skippedFrames += 1;
      return false;
    }
    return true;
  }

  /** Takes ownership of the picture and always closes it. */
  async submit(picture) {
    const level = VcamQualityLevels[this.level];
    const size = scaleToFit(picture.width, picture.height, level);
    let body = null;
    this.isEncoding = true;
    try {
      body = await this.encode(picture, size, level.quality);
    } catch {
      this.skippedFrames += 1;
    } finally {
      this.isEncoding = false;
      picture.close();
    }
    if (body && !this.stopped) {
      await this.send(body, size);
    }
  }

  async send(body, size) {
    this.inFlight += 1;
    try {
      const { status, retryAfterSeconds } = await this.post(body, size);
      this.handleAnswer(status, retryAfterSeconds, size);
    } catch {
      this.skippedFrames += 1; // timed out or offline: the next frame tries again
    } finally {
      this.inFlight -= 1;
    }
  }

  handleAnswer(status, retryAfterSeconds, size) {
    if (this.stopped) {
      return;
    }
    if (status === 200) {
      this.rejections = 0;
      this.deliveredFrames += 1;
      this.lastSize = size;
      return;
    }
    if (status === 429) {
      // Somebody at this address guessed PINs: the lockout ends by itself, so the camera must come back by itself too.
      const wasPaused = this.now() < this.pausedUntil;
      this.pausedUntil = this.now() + retryAfterSeconds * 1000;
      if (!wasPaused) {
        this.onEvent({ type: 'paused', seconds: retryAfterSeconds });
      }
      return;
    }
    if (status >= 500) {
      this.skippedFrames += 1; // a restarting server or its proxy: keep trying
      return;
    }
    this.rejections += 1;
    if (this.rejections >= MaxRejections) {
      this.stopped = true;
      this.onEvent({ type: 'rejected', status });
    }
  }

  review(now) {
    const elapsedMs = now - this.reviewStartedAt;
    if (elapsedMs < ReviewIntervalMs) {
      return;
    }
    const fps = this.deliveredFrames * 1000 / elapsedMs;
    const skippedShare = this.dueFrames > 0 ? this.skippedFrames / this.dueFrames : 0;
    if (this.lastSize) {
      this.onEvent({ type: 'stats', fps: Math.round(fps), width: this.lastSize.width, height: this.lastSize.height });
    }
    if (!this.raw) {
      this.adaptLevel(now, fps, skippedShare);
    }
    this.beginReview();
  }

  adaptLevel(now, fps, skippedShare) {
    if (fps < MinSmoothFps && skippedShare > 0.25) {
      if (now - this.raisedAt < FirstRaiseAfterMs) {
        this.raiseAfterMs = Math.min(this.raiseAfterMs * 2, MaxRaiseAfterMs); // the larger size was a mistake: wait longer next time
      }
      this.level = Math.min(this.level + 1, VcamQualityLevels.length - 1);
      this.goodSince = now;
      return;
    }
    if (skippedShare > 0.1) {
      this.goodSince = now;
      return;
    }
    if (this.level > 0 && now - this.goodSince >= this.raiseAfterMs) {
      this.level -= 1;
      this.raisedAt = now;
      this.goodSince = now;
    }
  }
}
