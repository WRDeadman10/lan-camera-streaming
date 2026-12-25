/**
 * @file vcam-uploader.test.js
 * The virtual camera must stay smooth on a slow link, survive lockouts and restarts, and stop when the server refuses it.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { VcamUploader, VcamQualityLevels, scaleToFit, JpegFps } from '../src/public/js/vcam-uploader.js';

const flush = async () => {
  for (let turn = 0; turn < 5; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

/** Runs an uploader against a link where every upload takes uploadMs(size) of simulated time. */
function createRig({ raw = false, uploadMs = () => 20, status = () => 200 } = {}) {
  const rig = { time: 0, events: [], sent: [], closed: 0, pending: [] };
  rig.uploader = new VcamUploader({
    raw,
    now: () => rig.time,
    encode: async (picture, size, quality) => ({ size, quality }),
    post: (body, size) => new Promise((resolve) => {
      rig.sent.push({ time: rig.time, size });
      rig.pending.push({ doneAt: rig.time + uploadMs(size), finish: () => resolve({ status: status(), retryAfterSeconds: 30 }) });
    }),
    onEvent: (event) => rig.events.push(event)
  });
  rig.run = async (ms) => {
    const end = rig.time + ms;
    while (rig.time < end) {
      rig.time += 1000 / JpegFps;
      for (const upload of rig.pending.filter((entry) => entry.doneAt <= rig.time)) {
        rig.pending.splice(rig.pending.indexOf(upload), 1);
        upload.finish();
      }
      await flush();
      if (rig.uploader.isReadyForFrame()) {
        rig.uploader.submit({ width: 1280, height: 720, close: () => { rig.closed += 1; } });
        await flush();
      }
    }
  };
  rig.fpsSince = (from) => rig.sent.filter((entry) => entry.time > from).length * 1000 / (rig.time - from);
  return rig;
}

test('a long round trip does not limit the frame rate (one upload at a time gave 1 / round trip)', async () => {
  const rig = createRig({ uploadMs: () => 150 });
  await rig.run(3000);
  assert.ok(rig.fpsSince(0) > 20, `got ${rig.fpsSince(0)} fps`);
  assert.equal(rig.closed, rig.sent.length, 'every picture is released');
});

test('a slow uplink gets smaller frames instead of a slideshow, and full size again when it recovers', async () => {
  let slow = true;
  const rig = createRig({ uploadMs: (size) => (slow && size.width > 700 ? 900 : 60) });
  await rig.run(12000);
  assert.ok(rig.sent.at(-1).size.width <= 640, `still sending ${rig.sent.at(-1).size.width} px`);
  const settledAt = rig.time;
  await rig.run(4000);
  assert.ok(rig.fpsSince(settledAt) > 15, `got ${rig.fpsSince(settledAt)} fps`);

  slow = false;
  await rig.run(90000);
  assert.equal(rig.sent.at(-1).size.width, 1280);
});

test('raw frames for a server on this PC are never shrunk', async () => {
  const rig = createRig({ raw: true, uploadMs: () => 400 });
  await rig.run(20000);
  assert.ok(rig.sent.every((entry) => entry.size.width === 1280));
});

test('a lockout pauses the camera and it continues by itself', async () => {
  let status = 429;
  const rig = createRig({ status: () => status });
  await rig.run(1000);
  assert.deepEqual(rig.events, [{ type: 'paused', seconds: 30 }]);
  const sentBefore = rig.sent.length;
  status = 200;
  await rig.run(25000);
  assert.equal(rig.sent.length, sentBefore, 'nothing is uploaded during the lockout');
  await rig.run(10000);
  assert.ok(rig.sent.length > sentBefore + 50);
});

test('a restarting server does not end the camera, a refused PIN does', async () => {
  let status = 502;
  const rig = createRig({ status: () => status });
  await rig.run(5000);
  status = 200;
  const recoveredAt = rig.time;
  await rig.run(3000);
  assert.ok(rig.fpsSince(recoveredAt) > 20);

  status = 401;
  await rig.run(1000);
  assert.deepEqual(rig.events.at(-1), { type: 'rejected', status: 401 });
  const sentBefore = rig.sent.length;
  await rig.run(1000);
  assert.equal(rig.sent.length, sentBefore);
});

test('frames keep their shape and never grow', () => {
  assert.deepEqual(scaleToFit(1920, 1080, VcamQualityLevels[0]), { width: 1280, height: 720 });
  assert.deepEqual(scaleToFit(720, 1280, VcamQualityLevels[0]), { width: 404, height: 720 });
  assert.deepEqual(scaleToFit(640, 480, VcamQualityLevels[0]), { width: 640, height: 480 });
});
