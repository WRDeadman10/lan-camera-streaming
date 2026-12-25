/**
 * @file vcam-worker.js
 * Paces, encodes and uploads virtual camera frames. This lives in a worker because browsers slow a page's own timers to
 * one per second (and canvas encoding with them) while another window covers it, which is the normal situation when
 * somebody uses the camera in Teams or Zoom.
 */

import { JpegFps, RawFps, VcamUploader } from './vcam-uploader.js';

const UploadTimeoutMs = 2500;

const canvas = new OffscreenCanvas(2, 2);
let context = null;
let uploader = null;
let uploadUrl = '';
let isRaw = false;
let isWaitingForPicture = false;

async function encode(picture, size, quality) {
  if (canvas.width !== size.width || canvas.height !== size.height) {
    canvas.width = size.width;
    canvas.height = size.height;
  }
  context.drawImage(picture, 0, 0, size.width, size.height);
  if (isRaw) {
    return context.getImageData(0, 0, size.width, size.height).data.buffer;
  }
  return canvas.convertToBlob({ type: 'image/jpeg', quality });
}

async function post(body, size) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UploadTimeoutMs);
  // Several uploads are on their way at once: the time lets the server drop a frame that was overtaken.
  const sentAt = Math.round(performance.timeOrigin + performance.now());
  try {
    const response = await fetch(`${uploadUrl}&w=${size.width}&h=${size.height}&t=${sentAt}`, {
      method: 'POST',
      headers: { 'Content-Type': isRaw ? 'application/octet-stream' : 'image/jpeg' },
      body,
      signal: controller.signal
    });
    return { status: response.status, retryAfterSeconds: parseInt(response.headers.get('Retry-After'), 10) || 30 };
  } finally {
    clearTimeout(timer);
  }
}

function requestPicture() {
  if (!isWaitingForPicture && uploader.isReadyForFrame()) {
    isWaitingForPicture = true;
    self.postMessage({ type: 'need-picture' });
  }
}

self.onmessage = (event) => {
  const message = event.data;
  if (message.type === 'start') {
    uploadUrl = message.url;
    isRaw = message.raw;
    context = canvas.getContext('2d', { willReadFrequently: isRaw });
    uploader = new VcamUploader({ raw: isRaw, encode, post, onEvent: (detail) => self.postMessage(detail) });
    setInterval(requestPicture, 1000 / (isRaw ? RawFps : JpegFps));
    return;
  }
  if (message.type === 'picture') {
    isWaitingForPicture = false;
    if (message.bitmap) {
      uploader.submit(message.bitmap);
    }
  }
};
