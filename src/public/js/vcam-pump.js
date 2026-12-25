/**
 * @file vcam-pump.js
 * Page side of the virtual camera upload: hands pictures of the playing video to vcam-worker.js and reports its events.
 */

export class VcamPump {
  /**
   * @param {HTMLVideoElement} video
   * @param {(event: Object) => void} onEvent - { type: 'stats' | 'paused' | 'rejected' | 'failed' }
   */
  constructor(video, onEvent) {
    this.video = video;
    this.onEvent = onEvent;
    this.worker = null;
  }

  start({ url, raw }) {
    this.stop();
    const worker = new Worker('/js/vcam-worker.js', { type: 'module' });
    this.worker = worker;
    worker.onmessage = (event) => {
      if (this.worker !== worker) {
        return;
      }
      if (event.data.type === 'need-picture') {
        this.supplyPicture(worker);
        return;
      }
      if (event.data.type === 'rejected') {
        this.stop();
      }
      this.onEvent(event.data);
    };
    worker.onerror = () => {
      if (this.worker === worker) {
        this.stop();
        this.onEvent({ type: 'failed' });
      }
    };
    worker.postMessage({ type: 'start', url, raw });
  }

  // Taken from the video element, not from its track: only the element applies the rotation a phone sends along.
  async supplyPicture(worker) {
    let bitmap = null;
    if (this.video.readyState >= 2 && !this.video.paused && !this.video.ended) {
      bitmap = await createImageBitmap(this.video).catch(() => null);
    }
    worker.postMessage({ type: 'picture', bitmap }, bitmap ? [bitmap] : []);
  }

  stop() {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }
}
