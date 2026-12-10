import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  KeyboardCaptureController,
  KeyboardCaptureState,
  describeKeyboardCapture
} from '../src/public/js/keyboard-capture.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function createEnvironment({ secure = true, hasKeyboard = true, fullscreen = false, lockRejects = false } = {}) {
  const calls = { lock: 0, unlock: 0, beforeunloadAdded: 0, beforeunloadRemoved: 0 };
  const listeners = new Set();
  const navigatorObject = hasKeyboard
    ? {
      keyboard: {
        lock: async () => {
          calls.lock += 1;
          if (lockRejects) {
            throw new Error('NotAllowedError');
          }
        },
        unlock: () => {
          calls.unlock += 1;
        }
      }
    }
    : {};
  const documentObject = { fullscreenElement: fullscreen ? {} : null };
  const windowObject = {
    isSecureContext: secure,
    addEventListener: (type, handler) => {
      if (type === 'beforeunload') {
        calls.beforeunloadAdded += 1;
        listeners.add(handler);
      }
    },
    removeEventListener: (type, handler) => {
      if (type === 'beforeunload') {
        calls.beforeunloadRemoved += 1;
        listeners.delete(handler);
      }
    }
  };
  const states = [];
  const controller = new KeyboardCaptureController({
    navigatorObject,
    documentObject,
    windowObject,
    onStateChange: (state) => states.push(state)
  });
  return { controller, documentObject, calls, listeners, states };
}

describe('KeyboardCaptureController (Ctrl+W / Ctrl+T capture on the receiver)', () => {
  test('is inactive and installs no guard while remote control is not held', async () => {
    const env = createEnvironment({ fullscreen: true });
    assert.equal(await env.controller.sync(false), KeyboardCaptureState.INACTIVE);
    assert.equal(env.calls.lock, 0);
    assert.equal(env.listeners.size, 0);
  });

  test('controlling without fullscreen asks for fullscreen and guards against tab close', async () => {
    const env = createEnvironment({ fullscreen: false });
    assert.equal(await env.controller.sync(true), KeyboardCaptureState.NEEDS_FULLSCREEN);
    assert.equal(env.calls.lock, 0, 'lock() is refused outside fullscreen, so it must not be attempted');
    assert.equal(env.listeners.size, 1, 'beforeunload guard is the fallback for reserved shortcuts');
    assert.equal(describeKeyboardCapture(KeyboardCaptureState.NEEDS_FULLSCREEN).actionable, true);
  });

  test('controlling in fullscreen locks the keyboard and drops the guard', async () => {
    const env = createEnvironment({ fullscreen: false });
    await env.controller.sync(true);
    env.documentObject.fullscreenElement = {};
    assert.equal(await env.controller.sync(true), KeyboardCaptureState.LOCKED);
    assert.equal(env.calls.lock, 1);
    assert.equal(env.listeners.size, 0);
    assert.deepEqual(env.states, [KeyboardCaptureState.NEEDS_FULLSCREEN, KeyboardCaptureState.LOCKED]);
  });

  test('releasing control or leaving fullscreen unlocks the keyboard', async () => {
    const env = createEnvironment({ fullscreen: true });
    await env.controller.sync(true);
    assert.equal(await env.controller.sync(false), KeyboardCaptureState.INACTIVE);
    assert.equal(env.calls.unlock >= 1, true);

    const env2 = createEnvironment({ fullscreen: true });
    await env2.controller.sync(true);
    env2.documentObject.fullscreenElement = null;
    assert.equal(await env2.controller.sync(true), KeyboardCaptureState.NEEDS_FULLSCREEN);
    assert.equal(env2.calls.unlock >= 1, true);
    assert.equal(env2.listeners.size, 1);
  });

  test('insecure origin (http://<LAN-IP>) or unsupported browser reports unsupported instead of failing silently', async () => {
    const insecure = createEnvironment({ secure: false, fullscreen: true });
    assert.equal(await insecure.controller.sync(true), KeyboardCaptureState.UNSUPPORTED);
    assert.equal(insecure.calls.lock, 0);
    assert.equal(insecure.listeners.size, 1);

    const noApi = createEnvironment({ hasKeyboard: false, fullscreen: true });
    assert.equal(await noApi.controller.sync(true), KeyboardCaptureState.UNSUPPORTED);
    assert.match(describeKeyboardCapture(KeyboardCaptureState.UNSUPPORTED).title, /localhost|https/);
  });

  test('a rejected lock() is surfaced as failed and keeps the guard', async () => {
    const env = createEnvironment({ fullscreen: true, lockRejects: true });
    assert.equal(await env.controller.sync(true), KeyboardCaptureState.FAILED);
    assert.equal(env.listeners.size, 1);
    assert.equal(describeKeyboardCapture(KeyboardCaptureState.FAILED).actionable, true);
  });

  test('a stale async lock result cannot override a later release', async () => {
    const env = createEnvironment({ fullscreen: true });
    const pending = env.controller.sync(true);
    await env.controller.sync(false);
    await pending;
    assert.equal(env.controller.state, KeyboardCaptureState.INACTIVE);
  });
});

describe('Viewer wiring for keyboard capture', () => {
  const viewerSource = fs.readFileSync(path.join(__dirname, '../src/public/js/viewer.js'), 'utf8');
  const viewerHtml = fs.readFileSync(path.join(__dirname, '../src/public/viewer.html'), 'utf8');

  test('viewer.js uses the controller, requests fullscreen on grant and listens in capture phase', () => {
    assert.match(viewerSource, /from '\.\/keyboard-capture\.js'/);
    assert.match(viewerSource, /keyboardCapture\.sync\(isControlActive\)/);
    assert.match(viewerSource, /enterFullscreenForKeyboardCapture\(\);\s*syncKeyboardLock\(\);/);
    assert.match(viewerSource, /type: 'key_down',\s*code: e\.code\s*\}\);\s*\}, true\);/);
  });

  test('viewer.html exposes the keyboard capture indicator', () => {
    assert.match(viewerHtml, /id="hudKeyboardPill"/);
  });
});
