/**
 * @file client-hardening-source.test.js
 * Source-level guards for browser fixes that need a real camera/socket to exercise end to end.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (relative) => fs.readFileSync(path.resolve(__dirname, '../src/public/js', relative), 'utf8');
const senderSource = read('sender.js');
const viewerSource = read('viewer.js');

test('sender: the helper is reached through HelperTransport, never through server-side /api/helper URLs built by hand', () => {
  assert.match(senderSource, /new HelperTransport\(/);
  assert.doesNotMatch(senderSource, /\/api\/helper\$\{path\}/, 'the old "always ask the server" URL builder is gone');
  assert.doesNotMatch(senderSource, /isLocalhostOrigin/, 'routing no longer depends on the page being on localhost');
  assert.match(senderSource, /serverUrl: getServerUrlForHelper\(\)/);
});

test('sender: server relay (control:local-input) is only used when the transport says the server shares the PC', () => {
  assert.match(senderSource, /helperTransport\.canRelayThroughServer\(\) && socket && socket\.connected/);
});

test('sender: input from a remote controller is limited to pointer/keyboard events and cannot reset the emergency stop', () => {
  assert.match(senderSource, /const ControllerEventTypes = new Set\(\[/);
  const setBlock = /const ControllerEventTypes = new Set\(\[([\s\S]*?)\]\);/.exec(senderSource)[1];
  assert.doesNotMatch(setBlock, /emergency_stop/);
  assert.match(senderSource, /releaseHostInputs\(\);/, 'keys are released on the host when the controller leaves');
});

test('sender: a rejoin whose acknowledgement never arrives cannot wedge the rejoin guard', () => {
  assert.match(senderSource, /socket\.timeout\(8000\)\.emit\('room:join', joinPayload/);
  assert.match(senderSource, /socket\.on\('disconnect', \(reason\) => \{[\s\S]{0,200}isRejoining = false;/);
});

test('sender: a failed capture start does not leave a ghost "streaming requested" flag behind', () => {
  assert.match(senderSource, /isStreamingRequested = false;\s*updateStatus\('error', 'Camera Error'\)/);
});

test('sender: frame uploads do not queue while offline and the tunnel loop idles without viewers', () => {
  assert.match(senderSource, /socket\.volatile\.emit\('mjpeg:frame'/);
  assert.match(senderSource, /socket\.volatile\.emit\('tunnel:frame'/);
  assert.match(senderSource, /viewerPeerCountForTunnel\(\) === 0/);
});

test('sender: a failed camera switch restores the default camera instead of leaving viewers on a frozen frame', () => {
  assert.match(senderSource, /async function recoverCaptureAfterFailedSwitch\(\)/);
  assert.match(senderSource, /recoverCaptureAfterFailedSwitch\(\)\.catch/);
});

test('viewer: virtual camera frames are uploaded with a deadline, off the page thread (behaviour: vcam-uploader.test.js)', () => {
  const workerSource = fs.readFileSync(path.join(__dirname, '../src/public/js/vcam-worker.js'), 'utf8');
  assert.match(workerSource, /controller\.abort\(\), UploadTimeoutMs/);
  assert.match(viewerSource, /new VcamPump\(/);
  assert.doesNotMatch(viewerSource, /setInterval\(pumpVcamFrame/);
});

test('viewer: the raw local fast path is only used for a server verified as running on this PC', () => {
  assert.match(viewerSource, /isLoopbackHostname\(window\.location\.hostname\)/);
  assert.match(viewerSource, /resolvedLocalVcamOrigin = await fetchLocalServerOrigin\(\)/);
});
