/**
 * @file keyboard-capture.js
 * Keeps browser-reserved shortcuts (Ctrl+W, Ctrl+T, Ctrl+N, Alt+Tab, Win key) from acting on the receiver
 * browser while remote desktop control is active.
 *
 * Chromium reserves these keys: page code can only receive them through the Keyboard Lock API
 * (navigator.keyboard.lock()), which exists only in a secure context (https:// or http://localhost) and is
 * honoured only while the page is fullscreen. preventDefault() on keydown is ignored for reserved shortcuts.
 */

import { themeText } from './theme.js';

export const KeyboardCaptureState = Object.freeze({
  INACTIVE: 'inactive',
  LOCKED: 'locked',
  NEEDS_FULLSCREEN: 'needs-fullscreen',
  UNSUPPORTED: 'unsupported',
  FAILED: 'failed'
});

/**
 * Human-readable status for the HUD indicator.
 * @param {string} state One of KeyboardCaptureState.
 * @returns {{ label: string, title: string, tone: string, actionable: boolean }}
 */
export function describeKeyboardCapture(state) {
  switch (state) {
    case KeyboardCaptureState.LOCKED:
      return {
        label: '⌨ Keyboard captured',
        title: 'Ctrl+W, Ctrl+T, Alt+Tab and other shortcuts go to the remote PC. Hold Esc to leave fullscreen.',
        tone: 'ok',
        actionable: false
      };
    case KeyboardCaptureState.NEEDS_FULLSCREEN:
      return {
        label: '⌨ Go fullscreen to capture Ctrl+W / Ctrl+T',
        title: themeText('Your browser keeps shortcuts such as Ctrl+W and Ctrl+T unless the viewer is fullscreen. Click to enter fullscreen.'),
        tone: 'warn',
        actionable: true
      };
    case KeyboardCaptureState.UNSUPPORTED:
      return {
        label: '⌨ Shortcuts not captured',
        title: themeText('Keyboard capture needs Chrome or Edge on https:// or http://localhost. Open the viewer on localhost or through the https tunnel link.'),
        tone: 'error',
        actionable: false
      };
    case KeyboardCaptureState.FAILED:
      return {
        label: '⌨ Capture refused - retry fullscreen',
        title: 'The browser refused the keyboard lock. Click to try fullscreen again.',
        tone: 'warn',
        actionable: true
      };
    default:
      return { label: '', title: '', tone: 'none', actionable: false };
  }
}

export class KeyboardCaptureController {
  /**
   * @param {Object} options
   * @param {Object} options.navigatorObject Object exposing the optional `keyboard` (Keyboard Lock API).
   * @param {Object} options.documentObject Document used to detect fullscreen.
   * @param {Object} options.windowObject Window used for isSecureContext and the beforeunload guard.
   * @param {Function} [options.onStateChange] Called with (state) whenever the state changes.
   */
  constructor(options) {
    this.navigatorObject = options.navigatorObject;
    this.documentObject = options.documentObject;
    this.windowObject = options.windowObject;
    this.onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null;
    this.state = KeyboardCaptureState.INACTIVE;
    this.syncToken = 0;
    this.unloadGuard = (event) => {
      // Last line of defence: a reserved shortcut that still reaches the browser asks before closing the tab.
      event.preventDefault();
      event.returnValue = '';
      return '';
    };
    this.unloadGuardInstalled = false;
  }

  isFullscreen() {
    return Boolean(this.documentObject.fullscreenElement || this.documentObject.webkitFullscreenElement);
  }

  isLockSupported() {
    const keyboard = this.navigatorObject && this.navigatorObject.keyboard;
    const secure = this.windowObject.isSecureContext !== false;
    return Boolean(secure && keyboard && typeof keyboard.lock === 'function');
  }

  setState(nextState) {
    if (this.state === nextState) {
      return;
    }
    this.state = nextState;
    if (this.onStateChange) {
      this.onStateChange(nextState);
    }
  }

  installUnloadGuard() {
    if (!this.unloadGuardInstalled) {
      this.windowObject.addEventListener('beforeunload', this.unloadGuard);
      this.unloadGuardInstalled = true;
    }
  }

  removeUnloadGuard() {
    if (this.unloadGuardInstalled) {
      this.windowObject.removeEventListener('beforeunload', this.unloadGuard);
      this.unloadGuardInstalled = false;
    }
  }

  unlock() {
    const keyboard = this.navigatorObject && this.navigatorObject.keyboard;
    if (keyboard && typeof keyboard.unlock === 'function') {
      try {
        keyboard.unlock();
      } catch {
        // Unlock is best-effort: the lock is released with fullscreen anyway.
      }
    }
  }

  /**
   * Re-evaluates the lock. Call when control is granted/released and on every fullscreenchange.
   * @param {boolean} isControlActive Whether this viewer currently holds the remote control lease.
   * @returns {Promise<string>} The resulting KeyboardCaptureState.
   */
  async sync(isControlActive) {
    this.syncToken += 1;
    const token = this.syncToken;

    if (!isControlActive) {
      this.unlock();
      this.removeUnloadGuard();
      this.setState(KeyboardCaptureState.INACTIVE);
      return this.state;
    }

    if (!this.isLockSupported()) {
      this.installUnloadGuard();
      this.setState(KeyboardCaptureState.UNSUPPORTED);
      return this.state;
    }

    if (!this.isFullscreen()) {
      this.unlock();
      this.installUnloadGuard();
      this.setState(KeyboardCaptureState.NEEDS_FULLSCREEN);
      return this.state;
    }

    try {
      await this.navigatorObject.keyboard.lock();
    } catch {
      if (token === this.syncToken) {
        this.installUnloadGuard();
        this.setState(KeyboardCaptureState.FAILED);
      }
      return this.state;
    }

    if (token === this.syncToken) {
      this.removeUnloadGuard();
      this.setState(KeyboardCaptureState.LOCKED);
    }
    return this.state;
  }
}
