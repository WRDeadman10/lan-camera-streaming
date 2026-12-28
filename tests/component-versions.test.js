import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchLatestVersions, isUpdateAvailable } from '../src/public/js/component-versions.js';

test('an older or unknown helper is outdated, an equal or newer one is not', () => {
  assert.equal(isUpdateAvailable('1.0.9', '1.0.10'), true);
  assert.equal(isUpdateAvailable('1.9.9', '2.0.0'), true);
  assert.equal(isUpdateAvailable(undefined, '1.0.48'), true, 'old helpers do not report a version');
  assert.equal(isUpdateAvailable('1.0.48', 'v1.0.48'), false);
  assert.equal(isUpdateAvailable('1.1.0', '1.0.99'), false);
});

test('without a known release nothing is offered', () => {
  assert.equal(isUpdateAvailable(undefined, null), false);
  assert.equal(isUpdateAvailable('1.0.0', 'latest'), false);
});

test('the versions are asked once; a failed request is repeated', async () => {
  let calls = 0;
  let isServerUp = false;
  global.fetch = async () => {
    calls += 1;
    return { ok: isServerUp, status: 500, json: async () => ({ helper: '1.0.60', driver: '1.0.61' }) };
  };
  assert.deepEqual(await fetchLatestVersions(), { helper: null, driver: null });
  isServerUp = true;
  assert.deepEqual(await fetchLatestVersions(), { helper: '1.0.60', driver: '1.0.61' });
  await fetchLatestVersions();
  assert.equal(calls, 2);
});
