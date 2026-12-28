/**
 * @file mobile-control.js
 * Mobile-first remote desktop control engine inspired by TeamViewer mobile application.
 * Manages adaptive cursor overlay, touchpad Mouse mode, direct Touch mode,
 * floating control toolbar, sheets (modes, shortcuts, special keys, settings),
 * virtual keyboard input, and modifier keys.
 * Strictly adheres to AGENTS.md conventions (explicit types, no var, K&R braces).
 */

import { calculateVideoRenderBox, translateScreenCoordinates, getScreenCoordinatesFromNormalized } from './control-coords.js';
import { FloatingBar } from './floating-bar.js';

// A phone keyboard reports Backspace only while there is something to delete, so invisible characters stand in front of
// the typed text in the hidden input.
const TypingPadCharacter = '\u200B';
const TypingPad = TypingPadCharacter.repeat(64);
const MinTypingPadLength = 8;
const MaxTypingBufferLength = 300;
const MaxTextEventLength = 500; // the server refuses more than 1000 in one event

// Keys that are sent as a key press; everything else typed in the hidden input arrives as text. The names are the DOM codes.
const ForwardedKeys = new Set([
  'Backspace', 'Enter', 'Tab', 'Escape', 'Delete', 'Insert', 'Home', 'End', 'PageUp', 'PageDown',
  'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12'
]);

const MinKeyboardHeightPx = 120; // less than this is the address bar of the browser, not a keyboard
const KeyboardClosedDelayMs = 300; // turning the phone reports a full-height page for a moment
const TapSlopPx = 4;
const SameTapDistancePx = 24;
const CursorViewMarginPx = 24;

// What a phone keyboard removes with one Backspace: an emoji with everything that belongs to it (skin tone, flag, family),
// otherwise one character. One Backspace too few is harmless, one too many deletes text the user did not touch.
const TypedUnit = /\p{RI}{2}|\p{Emoji}(?:\p{EMod}|\uFE0F\u20E3?|\u20E3)?[\u{E0020}-\u{E007F}]*(?:\u200D\p{Emoji}(?:\p{EMod}|\uFE0F)?)*|[^]/gu;

/**
 * @param {string} text
 * @returns {string[]}
 */
function splitTypedText(text) {
  return text.match(TypedUnit) || [];
}

/**
 * What a change of the hidden input means on the remote PC. Word suggestions and corrections rewrite text that was
 * already sent, so the whole value is compared instead of trusting the single input event.
 * @param {string} previous
 * @param {string} next
 * @returns {{ backspaces: number, text: string }}
 */
export function diffTypedText(previous, next) {
  const before = splitTypedText(previous);
  const after = splitTypedText(next);
  let common = 0;
  while (common < before.length && common < after.length && before[common] === after[common]) {
    common += 1;
  }
  const removed = before.slice(common);
  const removedText = removed.filter((character) => character !== TypingPadCharacter);
  const text = after.slice(common).filter((character) => character !== TypingPadCharacter).join('');
  let backspaces = removedText.length;
  if (backspaces === 0 && removed.length > 0 && text === '') {
    backspaces = 1; // only invisible characters are gone: one press of Backspace, however many the keyboard took
  }
  return { backspaces, text };
}

export class MobileRemoteController {
  /**
   * @param {Object} options
   * @param {HTMLElement} options.containerElement - The video container (#videoWrapper).
   * @param {HTMLVideoElement} options.videoElement - The remote video element.
   * @param {Object} options.zoomController - The ZoomController instance.
   * @param {Function} options.sendControlInput - Function to dispatch control event packets.
   * @param {Function} options.isControlActive - Function returning whether lease is currently held.
   * @param {Function} options.releaseControl - Function to release controller lease.
   */
  constructor(options) {
    this.containerElement = options.containerElement;
    this.videoElement = options.videoElement;
    this.getVideoElement = options.getVideoElement;
    this.zoomController = options.zoomController;
    this.sendControlInput = options.sendControlInput;
    this.isControlActive = options.isControlActive;
    this.releaseControl = options.releaseControl;

    // Interaction modes: 'mouse' (touchpad trackpad) or 'touch' (direct tap)
    this.mode = 'mouse';
    this.sensitivity = 1.5;

    // Normalized host cursor position [0.0, 1.0]
    this.normX = 0.5;
    this.normY = 0.5;

    // Active held modifier keys
    this.heldModifiers = new Set();

    this.isGranted = false;

    // Touch gesture tracking state
    this.touchStartTime = 0;
    this.touchStartX = 0;
    this.touchStartY = 0;
    this.lastTouchX = 0;
    this.lastTouchY = 0;
    this.lastTapTime = 0;
    this.lastTapX = 0;
    this.lastTapY = 0;
    this.isDoubleTapDragging = false;
    this.longPressTimer = null;
    this.isLongPressed = false;
    this.isTwoFingerScrolling = false;
    this.lastTwoFingerY = 0;
    this.moveThrottleTimer = null;
    this.pendingMoveCoords = null;
    this.hasMoved = false;

    // Key bar and phone keyboard: the keyboard button opens first the one and then the other
    this.isKeyBarOpen = false;
    this.isKeyboardOpen = false;
    this.isTyping = false; // touch device with an open key bar: the picture is above the bar instead of behind it
    this.isComposing = false; // the keyboard still works on the current word
    this.typedValue = TypingPad;
    this.pictureWidth = 0; // width of the whole picture on this screen that is kept while the keyboard opens and closes
    this.wasPictureFitted = true; // the user has not zoomed, so there is no zoom to keep when the keyboard closes
    this.handledScale = 1.0; // tells a zoom of the user from moving the view, which reports a change as well
    this.isFittingPicture = false;
    this.typingSize = '';
    this.wasKeyboardSeen = false;
    this.keyboardClosedTimer = null;

    this._cacheDomElements();
    this.floatingBar = new FloatingBar({
      elements: [this.toolbar, this.btnExpandToolbar].filter(Boolean),
      getArea: () => this._getFloatingArea()
    });
    this._bindEvents();
  }

  /**
   * Cache references to UI elements in viewer.html.
   * @private
   */
  _cacheDomElements() {
    this.cursorOverlay = document.getElementById('remoteCursorOverlay');
    this.toolbar = document.getElementById('mobileControlToolbar');
    this.btnExpandToolbar = document.getElementById('btnToolbarExpand');
    this.btnExitControl = document.getElementById('btnToolbarExitControl');
    this.btnKeyboard = document.getElementById('btnToolbarKeyboard');
    this.btnMode = document.getElementById('btnToolbarMode');
    this.btnShortcuts = document.getElementById('btnToolbarShortcuts');
    this.btnSpecialKeys = document.getElementById('btnToolbarSpecialKeys');
    this.btnSettings = document.getElementById('btnToolbarSettings');
    this.btnCollapseToolbar = document.getElementById('btnToolbarCollapse');

    // Auxiliary modifier bar & hidden input
    this.modifierBar = document.getElementById('mobileModifierBar');
    this.btnDismissKeyboard = document.getElementById('btnDismissKeyboard');
    this.keyboardInput = document.getElementById('mobileKeyboardInput');
    this.btnModShift = document.getElementById('btnModShift');
    this.btnModCtrl = document.getElementById('btnModCtrl');
    this.btnModAlt = document.getElementById('btnModAlt');
    this.btnModWin = document.getElementById('btnModWin');
    this.btnToggleSpecialFromBar = document.getElementById('btnToggleSpecialFromBar');

    // Bottom sheets
    this.interactionMethodSheet = document.getElementById('interactionMethodSheet');
    this.shortcutsSheet = document.getElementById('shortcutsSheet');
    this.specialKeysSheet = document.getElementById('specialKeysSheet');
    this.controlSettingsSheet = document.getElementById('controlSettingsSheet');

    // Mode selector buttons
    this.btnModeMouse = document.getElementById('btnModeMouse');
    this.btnModeTouch = document.getElementById('btnModeTouch');
    this.interactionSubtitle = document.getElementById('interactionMethodSubtitle');

    // Floating zoom controls
    this.btnZoomIn = document.getElementById('btnFloatingZoomIn');
    this.btnZoomOut = document.getElementById('btnFloatingZoomOut');
    this.btnZoomReset = document.getElementById('btnFloatingZoomReset');
    this.zoomLevelIndicator = document.getElementById('zoomLevelIndicator');

    // Sensitivity slider
    this.sensitivitySlider = document.getElementById('controlSensitivitySlider');
    this.sensitivityValue = document.getElementById('controlSensitivityValue');
  }

  /**
   * Called when control lease is acquired by this viewer, and again on every control state update while it is held.
   */
  onControlGranted() {
    if (!this.isGranted) {
      this.isGranted = true;
      if (this.toolbar) {
        this.toolbar.style.display = 'flex';
      }
      this.setToolbarCollapsed(false);
    }
    this.updateCursorOverlay(this.normX, this.normY);
  }

  /**
   * Collapse the toolbar to its "Controls" pill, or open it again.
   * @param {boolean} isCollapsed
   */
  setToolbarCollapsed(isCollapsed) {
    if (this.toolbar) {
      this.toolbar.classList.toggle('collapsed', isCollapsed);
    }
    if (this.btnExpandToolbar) {
      this.btnExpandToolbar.style.display = this.isGranted && isCollapsed ? 'flex' : 'none';
    }
    if (isCollapsed) {
      this.closeAllSheets();
      this.closeKeyBar();
    }
    this.floatingBar.place();
  }

  /**
   * Where the floating buttons may be: the visible part of the page above the key bar.
   * @private
   * @returns {{ left: number, top: number, width: number, height: number }}
   */
  _getFloatingArea() {
    const { left, top, width, height } = this._getVisibleArea();
    const barHeight = this.isKeyBarOpen && this.modifierBar ? this.modifierBar.offsetHeight : 0;
    return { left, top, width, height: height - barHeight };
  }

  /**
   * The part of the page that neither the phone keyboard nor a zoom of the browser hides.
   * @private
   * @returns {{ left: number, top: number, width: number, height: number }}
   */
  _getVisibleArea() {
    const viewport = window.visualViewport;
    return viewport
      ? { left: viewport.offsetLeft, top: viewport.offsetTop, width: viewport.width, height: viewport.height }
      : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
  }

  /**
   * Called when control lease is released, revoked, or lost.
   */
  onControlReleased() {
    this.isGranted = false;
    this._cancelGesture();
    this.releaseHeldModifiers();
    if (this.toolbar) {
      this.toolbar.style.display = 'none';
    }
    if (this.btnExpandToolbar) {
      this.btnExpandToolbar.style.display = 'none';
    }
    if (this.cursorOverlay) {
      this.cursorOverlay.style.display = 'none';
    }
    this.closeAllSheets();
    this.closeKeyBar();
  }

  /**
   * Determine effective media dimensions from video or canvas element.
   * @private
   * @param {DOMRect} rect
   * @returns {{ vw: number, vh: number }}
   */
  _getMediaDimensions(rect) {
    const el = typeof this.getVideoElement === 'function' ? this.getVideoElement() : this.videoElement;
    const vw = (el && (el.videoWidth || el.width)) ? (el.videoWidth || el.width) : (rect ? rect.width : 1920);
    const vh = (el && (el.videoHeight || el.height)) ? (el.videoHeight || el.height) : (rect ? rect.height : 1080);
    return { vw, vh };
  }

  /**
   * Size of the unzoomed picture inside the container.
   * @private
   * @param {DOMRect} rect
   * @returns {{ left: number, top: number, width: number, height: number }}
   */
  _getPictureBox(rect) {
    const { vw, vh } = this._getMediaDimensions(rect);
    return calculateVideoRenderBox(rect.width, rect.height, vw, vh);
  }

  /**
   * Where a position of the remote screen is on this one; outside the container while the zoomed picture hides it.
   * @private
   * @param {number} normX
   * @param {number} normY
   * @param {DOMRect} rect
   * @returns {{ clientX: number, clientY: number, screenRelX: number, screenRelY: number }|null}
   */
  _getScreenPosition(normX, normY, rect) {
    const { vw, vh } = this._getMediaDimensions(rect);
    const zoomState = this.zoomController ? this.zoomController.getState() : { scale: 1.0, panX: 0, panY: 0 };
    return getScreenCoordinatesFromNormalized(
      normX,
      normY,
      rect,
      vw,
      vh,
      zoomState.scale,
      zoomState.panX,
      zoomState.panY
    );
  }

  /**
   * Translate a touch into a position on the remote screen.
   * @private
   * @param {number} clientX
   * @param {number} clientY
   * @returns {{ x: number, y: number }|null}
   */
  _toHostCoords(clientX, clientY) {
    const rect = this.containerElement.getBoundingClientRect();
    const { vw, vh } = this._getMediaDimensions(rect);
    const zoomState = this.zoomController ? this.zoomController.getState() : { scale: 1.0, panX: 0, panY: 0 };
    return translateScreenCoordinates(
      clientX,
      clientY,
      rect,
      vw,
      vh,
      true,
      zoomState.scale,
      zoomState.panX,
      zoomState.panY
    );
  }

  /**
   * After zooming, the remote cursor can be outside the visible part while its arrow is drawn at the border. A tap clicks
   * where the arrow is, so the remote cursor is brought there first.
   * @private
   */
  _syncCursorToView() {
    if (!this.zoomController || this.zoomController.scale <= 1.001) {
      return;
    }
    const rect = this.containerElement.getBoundingClientRect();
    const position = this._getScreenPosition(this.normX, this.normY, rect);
    if (!position) {
      return;
    }
    const visibleX = Math.max(0, Math.min(rect.width - 4, position.screenRelX));
    const visibleY = Math.max(0, Math.min(rect.height - 4, position.screenRelY));
    if (Math.abs(visibleX - position.screenRelX) <= 4 && Math.abs(visibleY - position.screenRelY) <= 4) {
      return;
    }
    const coords = this._toHostCoords(rect.left + visibleX, rect.top + visibleY);
    if (coords) {
      this._moveCursorTo(coords);
    }
  }

  /**
   * @private
   * @param {{ x: number, y: number }} coords
   */
  _moveCursorTo(coords) {
    this.pendingMoveCoords = null;
    this.normX = coords.x;
    this.normY = coords.y;
    this.updateCursorOverlay(this.normX, this.normY);
    this.sendControlInput({ type: 'mouse_move', x: coords.x, y: coords.y });
  }

  /**
   * Update the visual position of the adaptive cursor overlay.
   * @param {number} normX
   * @param {number} normY
   */
  updateCursorOverlay(normX, normY) {
    if (!this.cursorOverlay || !this.isControlActive()) {
      return;
    }

    this.normX = Math.max(0, Math.min(1, normX));
    this.normY = Math.max(0, Math.min(1, normY));

    const rect = this.containerElement ? this.containerElement.getBoundingClientRect() : null;
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      return;
    }

    const screenPos = this._getScreenPosition(this.normX, this.normY, rect);

    if (screenPos) {
      // Only the tip has to stay visible: on a phone 16 pixels are the width of a window button on the remote PC.
      const clampedRelX = Math.max(0, Math.min(rect.width - 4, screenPos.screenRelX));
      const clampedRelY = Math.max(0, Math.min(rect.height - 4, screenPos.screenRelY));
      this.cursorOverlay.style.display = 'block';
      this.cursorOverlay.style.transform = `translate(${clampedRelX.toFixed(2)}px, ${clampedRelY.toFixed(2)}px)`;
    }
  }

  /**
   * Set interaction mode ('mouse' or 'touch').
   * @param {'mouse'|'touch'} newMode
   */
  setMode(newMode) {
    if (newMode !== 'mouse' && newMode !== 'touch') {
      return;
    }
    this.mode = newMode;
    if (this.btnModeMouse && this.btnModeTouch) {
      if (this.mode === 'mouse') {
        this.btnModeMouse.classList.add('active');
        this.btnModeTouch.classList.remove('active');
        if (this.interactionSubtitle) {
          this.interactionSubtitle.textContent = 'Use your device as a touchpad to control the mouse.';
        }
      } else {
        this.btnModeTouch.classList.add('active');
        this.btnModeMouse.classList.remove('active');
        if (this.interactionSubtitle) {
          this.interactionSubtitle.textContent = 'Tap directly on the screen to click on that location.';
        }
      }
    }
  }

  /**
   * Show the bar with Ctrl, Alt, Enter and so on, without the phone keyboard.
   */
  openKeyBar() {
    if (this.isKeyBarOpen) {
      return;
    }
    this.isKeyBarOpen = true;
    if (this.modifierBar) {
      this.modifierBar.style.display = 'flex';
    }
    document.body.classList.add('control-keys-open');
    this._updateKeyboardButtons();
    this._updateKeyBarHeight();
    if (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches) {
      this._startTypingLayout();
    }
    this.floatingBar.place();
  }

  /**
   * Hide the key bar, and the phone keyboard with it.
   */
  closeKeyBar() {
    this.hideKeyboard();
    this.releaseHeldModifiers();
    if (!this.isKeyBarOpen) {
      return;
    }
    this.isKeyBarOpen = false;
    this._stopTypingLayout();
    if (this.modifierBar) {
      this.modifierBar.style.display = 'none';
    }
    document.body.classList.remove('control-keys-open');
    this._updateKeyboardButtons();
    this.floatingBar.place();
  }

  /**
   * Say what the next press of the keyboard button and of the red button does.
   * @private
   */
  _updateKeyboardButtons() {
    if (this.btnKeyboard) {
      this.btnKeyboard.classList.toggle('active', this.isKeyBarOpen);
      const label = this.isKeyboardOpen ? 'Hide keyboard' : (this.isKeyBarOpen ? 'Show keyboard' : 'Show key bar');
      this.btnKeyboard.title = label;
      this.btnKeyboard.setAttribute('aria-label', label);
    }
    if (this.btnDismissKeyboard) {
      const label = this.isKeyboardOpen ? 'Hide keyboard' : 'Hide key bar';
      this.btnDismissKeyboard.title = label;
      this.btnDismissKeyboard.setAttribute('aria-label', label);
    }
  }

  /**
   * @private
   * @returns {number}
   */
  _updateKeyBarHeight() {
    const barHeight = this.modifierBar ? this.modifierBar.offsetHeight : 0;
    document.documentElement.style.setProperty('--key-bar-height', `${barHeight}px`);
    return barHeight;
  }

  /**
   * Open native mobile keyboard by focusing hidden input.
   */
  openKeyboard() {
    this.openKeyBar();
    this.isKeyboardOpen = true;
    this.wasKeyboardSeen = false;
    document.body.classList.add('control-keyboard-open');
    this._updateKeyboardButtons();
    this.closeAllSheets();
    if (this.keyboardInput) {
      this._resetTypedText();
      this.keyboardInput.removeAttribute('aria-hidden');
      // The browser scrolls a focused field into view above the keyboard, and the picture out of view with it.
      this.keyboardInput.focus({ preventScroll: true });
    }
  }

  /**
   * While the key bar is open, the picture fills the part of the screen above it, and above the phone keyboard as well.
   * @private
   */
  _startTypingLayout() {
    if (this.isTyping || !this.containerElement) {
      return;
    }
    const rect = this.containerElement.getBoundingClientRect();
    const scale = this.zoomController ? this.zoomController.scale : 1.0;
    this.pictureWidth = this._getPictureBox(rect).width * scale;
    this.wasPictureFitted = scale <= 1.001;
    this.isTyping = true;
    this.typingSize = '';
    this.closeAllSheets();
    document.body.classList.add('control-typing');
    this._updateTypingLayout();
  }

  /**
   * @private
   */
  _stopTypingLayout() {
    if (!this.isTyping) {
      return;
    }
    this.isTyping = false;
    document.body.classList.remove('control-typing');
    this._fitPicture();
  }

  /**
   * Follow the visible part of the page: the keyboard opens, closes or changes its height, or the browser scrolls.
   * @private
   */
  _updateTypingLayout() {
    if (!this.isTyping) {
      return;
    }
    const viewport = window.visualViewport;
    const visible = this._getVisibleArea();
    const barHeight = this._updateKeyBarHeight();
    const style = document.documentElement.style;
    style.setProperty('--typing-left', `${visible.left}px`);
    style.setProperty('--typing-top', `${visible.top}px`);
    style.setProperty('--typing-width', `${visible.width}px`);
    style.setProperty('--typing-height', `${visible.height}px`);
    const size = `${visible.width}x${visible.height - barHeight}`;
    if (size !== this.typingSize) { // when only the page moved, the user's own view of the picture stays
      this.typingSize = size;
      if (this.wasPictureFitted) {
        this.pictureWidth = Math.min(this.pictureWidth, visible.width); // the phone was turned upright
      }
      this._fitPicture();
    }
    if (viewport) {
      this._watchKeyboardClosing(viewport);
    }
  }

  /**
   * The keyboard can also be closed with the phone's own button, which leaves the focus in the hidden input. Without this the
   * keyboard button could not open the keyboard again.
   * @private
   * @param {VisualViewport} viewport
   */
  _watchKeyboardClosing(viewport) {
    if (!this.isKeyboardOpen) {
      return;
    }
    const pageHeight = Math.max(window.innerHeight, document.documentElement.clientHeight);
    const isKeyboardOpen = pageHeight - viewport.height * viewport.scale > MinKeyboardHeightPx;
    if (isKeyboardOpen) {
      this.wasKeyboardSeen = true;
      clearTimeout(this.keyboardClosedTimer);
      this.keyboardClosedTimer = null;
    } else if (this.wasKeyboardSeen && this.keyboardClosedTimer === null) {
      this.keyboardClosedTimer = setTimeout(() => this.hideKeyboard(), KeyboardClosedDelayMs);
    }
  }

  /**
   * Above the key bar the whole picture is shown, unless the user zoomed. The phone keyboard leaves too little space for
   * that: the picture stays as large as it was, and the remote cursor visible, because the user clicked there before typing.
   * @private
   */
  _fitPicture() {
    const rect = this.containerElement.getBoundingClientRect();
    const box = this._getPictureBox(rect);
    if (this.zoomController && box.width > 0) {
      this.isFittingPicture = true;
      const isWholePicture = this.wasPictureFitted && !this.isKeyboardOpen;
      const scale = isWholePicture ? 1.0 : this.pictureWidth / box.width;
      this.zoomController.setZoom(scale < 1.1 ? 1.0 : scale);
      this._panToCursor(rect, box);
      this.handledScale = this.zoomController.scale;
      this.isFittingPicture = false;
    }
    this.updateCursorOverlay(this.normX, this.normY);
  }

  /**
   * @private
   * @param {DOMRect} rect
   * @param {{ width: number, height: number }} box
   */
  _panToCursor(rect, box) {
    const { scale, panX, panY } = this.zoomController.getState();
    const position = this._getScreenPosition(this.normX, this.normY, rect);
    if (scale <= 1.001 || !position) {
      return;
    }
    const pan = (current, cursor, containerSize, pictureSize) => {
      const limit = Math.max(0, (pictureSize * scale - containerSize) / 2);
      const isVisible = cursor >= CursorViewMarginPx && cursor <= containerSize - CursorViewMarginPx;
      const wanted = isVisible ? current : current + containerSize / 2 - cursor;
      return Math.max(-limit, Math.min(limit, wanted)) - current;
    };
    this.zoomController.panBy(
      pan(panX, position.screenRelX, rect.width, box.width),
      pan(panY, position.screenRelY, rect.height, box.height)
    );
  }

  /**
   * Hide the phone keyboard; the key bar stays.
   */
  hideKeyboard() {
    if (!this.isKeyboardOpen) {
      return;
    }
    this.isKeyboardOpen = false; // first, because blur() reports back here
    clearTimeout(this.keyboardClosedTimer);
    this.keyboardClosedTimer = null;
    if (this.keyboardInput) {
      this.keyboardInput.blur();
      this.keyboardInput.setAttribute('aria-hidden', 'true');
    }
    document.body.classList.remove('control-keyboard-open');
    this._updateKeyboardButtons();
    this.typingSize = ''; // the picture is fitted anew even when the size of the page is the same
    this._updateTypingLayout();
    this.floatingBar.place();
  }

  /**
   * A mouse click on the picture normally takes the focus from the page. While the phone keyboard is open that would close
   * it and move the picture away under the mouse, so the keyboard stays, as it does for a tap.
   * @returns {boolean} true when the focus has to stay where it is
   */
  keepKeyboardOnClick() {
    if (!this.isTyping || !this.isKeyboardOpen) {
      return false;
    }
    this._resetTypedText();
    return true;
  }

  /**
   * Forward typed text. With Ctrl, Alt or Win held a letter or digit goes out as a key, because text is inserted on the
   * remote PC without regard to held keys and would never become a shortcut.
   * @private
   * @param {string} text
   */
  _sendTypedText(text) {
    const isShortcut = this._isShortcutHeld();
    if (isShortcut && /^[a-z]$/i.test(text)) {
      this.sendControlInput({ type: 'key_tap', code: `Key${text.toUpperCase()}` });
    } else if (isShortcut && /^[0-9]$/.test(text)) {
      this.sendControlInput({ type: 'key_tap', code: `Digit${text}` });
    } else {
      const characters = Array.from(this.heldModifiers.has('ShiftLeft') ? text.toUpperCase() : text);
      for (let i = 0; i < characters.length; i += MaxTextEventLength) {
        this.sendControlInput({ type: 'text', text: characters.slice(i, i + MaxTextEventLength).join('') });
      }
    }
  }

  /**
   * @private
   * @returns {boolean}
   */
  _isShortcutHeld() {
    return this.heldModifiers.has('ControlLeft') || this.heldModifiers.has('AltLeft') || this.heldModifiers.has('MetaLeft');
  }

  /**
   * Forget the typed text: from here on the keyboard must not correct words that were typed before, because the text
   * cursor of the remote PC may be somewhere else.
   * @private
   */
  _resetTypedText() {
    this.typedValue = TypingPad;
    if (this.keyboardInput && this.keyboardInput.value !== TypingPad) {
      this.keyboardInput.value = TypingPad;
      this.isComposing = false; // a new value ends the composition, and browsers do not report that
    }
  }

  /**
   * Send the difference between the hidden input and what was sent before.
   * @private
   */
  _forwardTypedText() {
    const value = this.keyboardInput.value;
    const { backspaces, text } = diffTypedText(this.typedValue, value);
    this.typedValue = value;
    for (let i = 0; i < backspaces; i++) {
      this.sendControlInput({ type: 'key_tap', code: 'Backspace' });
    }
    if (text) {
      this._sendTypedText(text);
    }
    const isUsedUp = value.length > MaxTypingBufferLength || !value.startsWith(TypingPad.slice(0, MinTypingPadLength));
    if (this._isShortcutHeld() || (isUsedUp && !this.isComposing)) {
      this._resetTypedText();
    }
  }

  /**
   * Toggle state of an auxiliary modifier key.
   * @param {string} domCode - e.g. 'ShiftLeft', 'ControlLeft', 'AltLeft', 'MetaLeft'.
   * @param {HTMLElement} btnElement
   */
  toggleModifier(domCode, btnElement) {
    this._resetTypedText();
    if (this.heldModifiers.has(domCode)) {
      this.heldModifiers.delete(domCode);
      if (btnElement) {
        btnElement.classList.remove('held');
        btnElement.setAttribute('aria-pressed', 'false');
      }
      this.sendControlInput({ type: 'key_up', code: domCode });
    } else {
      this.heldModifiers.add(domCode);
      if (btnElement) {
        btnElement.classList.add('held');
        btnElement.setAttribute('aria-pressed', 'true');
      }
      this.sendControlInput({ type: 'key_down', code: domCode });
    }
  }

  /**
   * Release all held modifier keys.
   */
  releaseHeldModifiers() {
    for (const code of this.heldModifiers) {
      this.sendControlInput({ type: 'key_up', code });
    }
    this.heldModifiers.clear();

    const modButtons = [this.btnModShift, this.btnModCtrl, this.btnModAlt, this.btnModWin];
    for (let i = 0; i < modButtons.length; i++) {
      if (modButtons[i]) {
        modButtons[i].classList.remove('held');
        modButtons[i].setAttribute('aria-pressed', 'false');
      }
    }
  }

  /**
   * Execute common remote shortcuts.
   * @param {string} shortcutId
   */
  executeShortcut(shortcutId) {
    if (!this.isControlActive()) {
      return;
    }
    switch (shortcutId) {
      case 'copy':
        this.sendControlInput({ type: 'key_down', code: 'ControlLeft' });
        this.sendControlInput({ type: 'key_tap', code: 'KeyC' });
        this.sendControlInput({ type: 'key_up', code: 'ControlLeft' });
        break;
      case 'paste':
        this.sendControlInput({ type: 'key_down', code: 'ControlLeft' });
        this.sendControlInput({ type: 'key_tap', code: 'KeyV' });
        this.sendControlInput({ type: 'key_up', code: 'ControlLeft' });
        break;
      case 'save':
        this.sendControlInput({ type: 'key_down', code: 'ControlLeft' });
        this.sendControlInput({ type: 'key_tap', code: 'KeyS' });
        this.sendControlInput({ type: 'key_up', code: 'ControlLeft' });
        break;
      case 'printscreen':
        this.sendControlInput({ type: 'key_tap', code: 'PrintScreen' });
        break;
      case 'switchapps':
        this.sendControlInput({ type: 'key_down', code: 'AltLeft' });
        this.sendControlInput({ type: 'key_tap', code: 'Tab' });
        this.sendControlInput({ type: 'key_up', code: 'AltLeft' });
        break;
      default:
        break;
    }
  }

  /**
   * Close all active bottom sheets.
   */
  closeAllSheets() {
    const sheets = [this.interactionMethodSheet, this.shortcutsSheet, this.specialKeysSheet, this.controlSettingsSheet];
    for (let i = 0; i < sheets.length; i++) {
      if (sheets[i]) {
        sheets[i].classList.remove('open');
      }
    }
  }

  /**
   * Open a specific bottom sheet.
   * @param {HTMLElement} sheetEl
   */
  openSheet(sheetEl) {
    this.closeAllSheets();
    if (sheetEl) {
      sheetEl.classList.add('open');
    }
  }

  /**
   * Bind event listeners for gestures, toolbar buttons, and keyboard inputs.
   * @private
   */
  _bindEvents() {
    this._bindZoomControls();
    this._bindToolbarButtons();
    this._bindKeyboardEvents();
    this._bindTouchGestures();

    window.addEventListener('resize', () => {
      this._updateTypingLayout();
      if (this.isControlActive()) {
        this.updateCursorOverlay(this.normX, this.normY);
      }
    });

    if (window.visualViewport) {
      const followViewport = () => {
        this._updateTypingLayout();
        this.floatingBar.place();
      };
      window.visualViewport.addEventListener('resize', followViewport);
      window.visualViewport.addEventListener('scroll', followViewport);
    }

    if (this.videoElement) {
      this.videoElement.addEventListener('loadedmetadata', () => {
        if (this.isControlActive()) {
          this.updateCursorOverlay(this.normX, this.normY);
        }
      });
    }
  }

  /**
   * Bind floating zoom controls.
   * @private
   */
  _bindZoomControls() {
    if (this.btnZoomIn) {
      this.btnZoomIn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (this.zoomController) {
          this.zoomController.zoomIn(1.3);
          this._updateZoomIndicator();
        }
      });
    }

    if (this.btnZoomOut) {
      this.btnZoomOut.addEventListener('click', (e) => {
        e.stopPropagation();
        if (this.zoomController) {
          this.zoomController.zoomOut(1.3);
          this._updateZoomIndicator();
        }
      });
    }

    if (this.btnZoomReset) {
      this.btnZoomReset.addEventListener('click', (e) => {
        e.stopPropagation();
        if (this.zoomController) {
          this.zoomController.resetZoom();
          this._updateZoomIndicator();
        }
      });
    }

    if (this.zoomController) {
      this.zoomController.onZoomChange = (state) => {
        this._updateZoomIndicator();
        if (this.isTyping && !this.isFittingPicture && Math.abs(state.scale - this.handledScale) > 0.001) {
          const rect = this.containerElement.getBoundingClientRect();
          this.handledScale = state.scale;
          this.wasPictureFitted = false;
          this.pictureWidth = state.scale <= 1.001 ? 0 : this._getPictureBox(rect).width * state.scale;
        }
        if (this.isControlActive()) {
          this.updateCursorOverlay(this.normX, this.normY);
        }
      };
    }
    this._updateZoomIndicator();
  }

  /**
   * Update floating zoom level indicator.
   * @private
   */
  _updateZoomIndicator() {
    if (!this.zoomController) {
      return;
    }
    const state = this.zoomController.getState();
    if (this.zoomLevelIndicator) {
      this.zoomLevelIndicator.textContent = `${state.scale.toFixed(1)}x`;
    }
    if (this.btnZoomReset) {
      this.btnZoomReset.style.display = state.scale > 1.05 ? 'flex' : 'none';
    }
    if (this.btnZoomOut) {
      this.btnZoomOut.disabled = state.scale <= 1.001;
    }
    if (this.btnZoomIn) {
      this.btnZoomIn.disabled = state.scale >= this.zoomController.maxScale - 0.001;
    }
  }

  /**
   * Bind mobile toolbar buttons and modals.
   * @private
   */
  _bindToolbarButtons() {
    if (this.btnExitControl) {
      this.btnExitControl.addEventListener('click', () => {
        if (typeof this.releaseControl === 'function') {
          this.releaseControl();
        }
      });
    }

    if (this.btnKeyboard) {
      this.btnKeyboard.addEventListener('click', () => {
        if (!this.isKeyBarOpen) {
          this.openKeyBar();
        } else if (!this.isKeyboardOpen) {
          this.openKeyboard();
        } else {
          this.hideKeyboard();
        }
      });
    }

    if (this.btnDismissKeyboard) {
      this.btnDismissKeyboard.addEventListener('click', () => {
        if (this.isKeyboardOpen) {
          this.hideKeyboard();
        } else {
          this.closeKeyBar();
        }
      });
    }

    if (this.btnMode) {
      this.btnMode.addEventListener('click', () => {
        this.openSheet(this.interactionMethodSheet);
      });
    }

    if (this.btnShortcuts) {
      this.btnShortcuts.addEventListener('click', () => {
        this.openSheet(this.shortcutsSheet);
      });
    }

    if (this.btnSpecialKeys) {
      this.btnSpecialKeys.addEventListener('click', () => {
        this.openSheet(this.specialKeysSheet);
      });
    }

    if (this.btnSettings) {
      this.btnSettings.addEventListener('click', () => {
        this.openSheet(this.controlSettingsSheet);
      });
    }

    if (this.btnCollapseToolbar) {
      this.btnCollapseToolbar.addEventListener('click', () => this.setToolbarCollapsed(true));
    }

    if (this.btnExpandToolbar) {
      this.btnExpandToolbar.addEventListener('click', () => this.setToolbarCollapsed(false));
    }

    // Mode buttons in sheet
    if (this.btnModeMouse) {
      this.btnModeMouse.addEventListener('click', () => this.setMode('mouse'));
    }
    if (this.btnModeTouch) {
      this.btnModeTouch.addEventListener('click', () => this.setMode('touch'));
    }

    // A tap on the key bar, the toolbar, a sheet or the zoom buttons must not take the focus from the hidden input: that closes the
    // phone keyboard.
    document.addEventListener('mousedown', (e) => {
      if (this.isKeyBarOpen && e.target.closest('#mobileModifierBar, #mobileControlToolbar, .control-bottom-sheet, .floating-zoom-controls, .app-toast-container') && !e.target.closest('input')) {
        e.preventDefault();
      }
    });

    // Modifier buttons in auxiliary bar
    if (this.btnModShift) {
      this.btnModShift.addEventListener('click', () => this.toggleModifier('ShiftLeft', this.btnModShift));
    }
    if (this.btnModCtrl) {
      this.btnModCtrl.addEventListener('click', () => this.toggleModifier('ControlLeft', this.btnModCtrl));
    }
    if (this.btnModAlt) {
      this.btnModAlt.addEventListener('click', () => this.toggleModifier('AltLeft', this.btnModAlt));
    }
    if (this.btnModWin) {
      this.btnModWin.addEventListener('click', () => this.toggleModifier('MetaLeft', this.btnModWin));
    }
    if (this.btnToggleSpecialFromBar) {
      this.btnToggleSpecialFromBar.addEventListener('click', () => {
        this.openSheet(this.specialKeysSheet);
      });
    }

    // Shortcuts sheet items
    const shortcutActions = [
      { id: 'btnShortcutCopy', action: 'copy' },
      { id: 'btnShortcutPaste', action: 'paste' },
      { id: 'btnShortcutPrintScreen', action: 'printscreen' },
      { id: 'btnShortcutSwitchApps', action: 'switchapps' },
      { id: 'btnShortcutSave', action: 'save' }
    ];
    for (let i = 0; i < shortcutActions.length; i++) {
      const el = document.getElementById(shortcutActions[i].id);
      if (el) {
        el.addEventListener('click', () => {
          this.executeShortcut(shortcutActions[i].action);
          this.closeAllSheets();
        });
      }
    }
    const btnShortcutMore = document.getElementById('btnShortcutMore');
    if (btnShortcutMore) {
      btnShortcutMore.addEventListener('click', () => {
        this.openSheet(this.specialKeysSheet);
      });
    }

    // Special keys buttons
    const specialKeyButtons = document.querySelectorAll('[data-special-key]');
    for (let i = 0; i < specialKeyButtons.length; i++) {
      const btn = specialKeyButtons[i];
      btn.addEventListener('click', () => {
        const code = btn.getAttribute('data-special-key');
        if (code && this.isControlActive()) {
          this._resetTypedText();
          this.sendControlInput({ type: 'key_tap', code });
        }
      });
    }

    // Close buttons for sheets
    const closeButtons = document.querySelectorAll('.sheet-close-btn');
    for (let i = 0; i < closeButtons.length; i++) {
      closeButtons[i].addEventListener('click', () => this.closeAllSheets());
    }

    // Sensitivity slider
    if (this.sensitivitySlider) {
      this.sensitivitySlider.addEventListener('input', (e) => {
        this.sensitivity = parseFloat(e.target.value);
        if (this.sensitivityValue) {
          this.sensitivityValue.textContent = `${this.sensitivity.toFixed(1)}x`;
        }
      });
    }
  }

  /**
   * Bind virtual keyboard input receiver events.
   * @private
   */
  _bindKeyboardEvents() {
    if (!this.keyboardInput) {
      return;
    }

    this._resetTypedText();

    this.keyboardInput.addEventListener('compositionstart', () => {
      this.isComposing = true;
    });
    this.keyboardInput.addEventListener('compositionend', () => {
      this.isComposing = false;
    });

    this.keyboardInput.addEventListener('keydown', (e) => {
      // Key code 229: the keyboard app handles the key itself and the result arrives as an input event.
      if (!this.isControlActive() || e.keyCode === 229 || !ForwardedKeys.has(e.key)) {
        return;
      }
      e.preventDefault();
      this.sendControlInput({ type: 'key_tap', code: e.key });
      const typed = splitTypedText(this.keyboardInput.value.slice(TypingPad.length));
      if (e.key === 'Backspace' && typed.length > 0) {
        this.typedValue = TypingPad + typed.slice(0, -1).join('');
        this.keyboardInput.value = this.typedValue;
      } else {
        this._resetTypedText();
      }
    });

    this.keyboardInput.addEventListener('input', () => {
      if (!this.isControlActive()) {
        this._resetTypedText();
        return;
      }
      this._forwardTypedText();
    });

    this.keyboardInput.addEventListener('blur', () => {
      this.isComposing = false;
      this.hideKeyboard(); // "Done" above the iPhone keyboard, or a tap on something else
    });

    // Text is only added at the end. Some keyboards can move the text cursor (long press on the space bar).
    document.addEventListener('selectionchange', () => {
      const input = this.keyboardInput;
      const end = input.value.length;
      if (document.activeElement === input && !this.isComposing && input.selectionStart === input.selectionEnd && input.selectionEnd !== end) {
        input.setSelectionRange(end, end);
      }
    });
  }

  /**
   * @private
   */
  _clearLongPressTimer() {
    if (this.longPressTimer) {
      clearTimeout(this.longPressTimer);
      this.longPressTimer = null;
    }
  }

  /**
   * End a double-tap drag, which holds the left button down on the remote PC.
   * @private
   * @returns {boolean} true when a drag was running
   */
  _endTapDrag() {
    if (!this.isDoubleTapDragging) {
      return false;
    }
    this.isDoubleTapDragging = false;
    this._flushMouseMove();
    this.sendControlInput({ type: 'mouse_up', button: 'left' });
    return true;
  }

  /**
   * Forget the running gesture without a click: the browser took the touch away, or control ended.
   * @private
   */
  _cancelGesture() {
    this._clearLongPressTimer();
    this._endTapDrag();
    this.isTwoFingerScrolling = false;
    this.isLongPressed = false;
    this.lastTapTime = 0;
  }

  /**
   * Bind mobile touch gesture engine.
   * @private
   */
  _bindTouchGestures() {
    if (!this.containerElement) {
      return;
    }

    const isInteractiveUI = (target) => {
      if (!target || typeof target.closest !== 'function') {
        return false;
      }
      return Boolean(target.closest('#mobileControlToolbar, .control-bottom-sheet, #mobileModifierBar, .floating-zoom-controls, .video-hud, .video-overlay-msg, .modal-overlay, #chatDrawer, #chatBackdrop, button, a, input, select, textarea'));
    };

    this.containerElement.addEventListener('touchstart', (e) => {
      if (!this.isControlActive()) {
        return;
      }

      // Ignore touches if interacting with toolbar or bottom sheets
      if (isInteractiveUI(e.target)) {
        return;
      }

      // Prevent default to suppress synthesized mouse events and browser double-tap viewport zoom
      e.preventDefault();

      if (e.touches.length === 1) {
        const touch = e.touches[0];
        this.touchStartTime = Date.now();
        this.touchStartX = touch.clientX;
        this.touchStartY = touch.clientY;
        this.lastTouchX = touch.clientX;
        this.lastTouchY = touch.clientY;
        this.isLongPressed = false;
        const isNearLastTap = Math.hypot(touch.clientX - this.lastTapX, touch.clientY - this.lastTapY) <= SameTapDistancePx;
        this.hasMoved = false;
        this._resetTypedText(); // the tap may put the text cursor of the remote PC somewhere else
        if (this.mode === 'mouse') {
          this._syncCursorToView();
        }

        // Check for double-tap-and-drag
        const now = Date.now();
        if (now - this.lastTapTime < 320 && (this.mode === 'mouse' || isNearLastTap)) {
          // In touch mode the cursor stays where the first tap put it: Windows wants both clicks of a double click there.
          this.isDoubleTapDragging = true;
          this._flushMouseMove();
          this.sendControlInput({ type: 'mouse_down', button: 'left' });
        }

        // Setup long-press timer (500ms -> Right Click)
        if (!this.isDoubleTapDragging) {
          this.longPressTimer = setTimeout(() => {
            this.isLongPressed = true;
            if (this.mode === 'touch') {
              this._handleTouchModeClick(touch.clientX, touch.clientY, 'right');
            } else {
              this._flushMouseMove();
              this.sendControlInput({ type: 'mouse_click', button: 'right' });
            }
            if (typeof navigator.vibrate === 'function') {
              navigator.vibrate(50);
            }
          }, 500);
        }
      } else if (e.touches.length >= 2) {
        // A second finger ends the single-finger gesture: no right click and no drag any more
        this._clearLongPressTimer();
        this._endTapDrag();
        this.isTwoFingerScrolling = true;
        this.lastTwoFingerY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
      }
    }, { passive: false });

    this.containerElement.addEventListener('touchmove', (e) => {
      if (!this.isControlActive()) {
        return;
      }

      if (isInteractiveUI(e.target)) {
        return;
      }

      // Prevent mobile page scroll while actively interacting with the remote desktop
      e.preventDefault();

      if (e.touches.length === 1) {
        const touch = e.touches[0];
        const distMoved = Math.hypot(touch.clientX - this.touchStartX, touch.clientY - this.touchStartY);

        if (distMoved > 8) {
          this._clearLongPressTimer();
        }

        if (this.zoomController && this.zoomController.isPinching) {
          return;
        }

        // A finger is never quite still: a tap must not move the cursor off the button it is about to click.
        if (!this.hasMoved && distMoved <= TapSlopPx) {
          return;
        }
        this.hasMoved = true;

        const deltaX = touch.clientX - this.lastTouchX;
        const deltaY = touch.clientY - this.lastTouchY;
        this.lastTouchX = touch.clientX;
        this.lastTouchY = touch.clientY;

        if (this.mode === 'mouse') {
          // Touchpad relative pointer movement
          const rect = this.containerElement.getBoundingClientRect();
          const scale = (this.zoomController && this.zoomController.scale > 0) ? this.zoomController.scale : 1.0;
          // Per axis of the picture, not of the area around it: the cursor moves as far up as it does sideways.
          const box = this._getPictureBox(rect);

          this.normX = Math.max(0, Math.min(1, this.normX + deltaX * this.sensitivity / (box.width * scale)));
          this.normY = Math.max(0, Math.min(1, this.normY + deltaY * this.sensitivity / (box.height * scale)));

          // Edge auto-pan when zoomed in: if the arrow reaches the visible container edge,
          // but the remote screen edge has not been reached yet (normX/normY still has room),
          // drag the zoomed-in view in that direction.
          if (this.zoomController && scale > 1.01) {
            const screenPos = this._getScreenPosition(this.normX, this.normY, rect);

            if (screenPos) {
              const edgeMargin = 28;
              let panDeltaX = 0;
              let panDeltaY = 0;

              // Right edge: cursor near/at right border, user moving right, remote content extends further right
              if (screenPos.screenRelX >= (rect.width - edgeMargin) && deltaX > 0 && this.normX < 1.0) {
                panDeltaX = -Math.abs(deltaX) * this.sensitivity * 1.25;
              }
              // Left edge: cursor near/at left border, user moving left, remote content extends further left
              else if (screenPos.screenRelX <= edgeMargin && deltaX < 0 && this.normX > 0.0) {
                panDeltaX = Math.abs(deltaX) * this.sensitivity * 1.25;
              }

              // Bottom edge: cursor near/at bottom border, user moving down, remote content extends further down
              if (screenPos.screenRelY >= (rect.height - edgeMargin) && deltaY > 0 && this.normY < 1.0) {
                panDeltaY = -Math.abs(deltaY) * this.sensitivity * 1.25;
              }
              // Top edge: cursor near/at top border, user moving up, remote content extends further up
              else if (screenPos.screenRelY <= edgeMargin && deltaY < 0 && this.normY > 0.0) {
                panDeltaY = Math.abs(deltaY) * this.sensitivity * 1.25;
              }

              if (panDeltaX !== 0 || panDeltaY !== 0) {
                this.zoomController.panBy(panDeltaX, panDeltaY);
              }
            }
          }

          this.updateCursorOverlay(this.normX, this.normY);
          this._throttledMouseMove(this.normX, this.normY);
        } else if (this.isDoubleTapDragging) {
          // Touch mode, second tap held: the button is down and the cursor follows the finger
          const coords = this._toHostCoords(touch.clientX, touch.clientY);
          if (coords) {
            this.updateCursorOverlay(coords.x, coords.y);
            this._throttledMouseMove(coords.x, coords.y);
          }
        } else if (this.zoomController) {
          this.zoomController.panBy(deltaX, deltaY);
        }
      } else if (e.touches.length === 2) {
        // Disambiguate with ZoomController: if clearly pinching, ZoomController handles zoom
        const isPinching = (this.zoomController && (this.zoomController.twoFingerMode === 'pinch' || this.zoomController.isPinching));
        if (isPinching) {
          return;
        }

        const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        const deltaScrollY = midY - this.lastTwoFingerY;

        // Until ZoomController knows that this is no pinch, nothing is scrolled on the remote PC
        const isScrollMode = this.zoomController ? this.zoomController.twoFingerMode === 'scroll' : this.isTwoFingerScrolling;
        if (!isScrollMode) {
          this.lastTwoFingerY = midY;
        } else if (Math.abs(deltaScrollY) > 2) { // smaller steps add up until they are worth an event
          this.lastTwoFingerY = midY;
          this.sendControlInput({
            type: 'mouse_wheel',
            deltaY: -deltaScrollY * 3.5,
            deltaX: 0
          });
        }
      }
    }, { passive: false });

    this.containerElement.addEventListener('touchend', (e) => {
      if (!this.isControlActive()) {
        return;
      }

      if (isInteractiveUI(e.target)) {
        return;
      }

      // Prevent default to suppress synthesized mouse events
      e.preventDefault();

      this._clearLongPressTimer();

      const isLastFinger = !e.touches || e.touches.length === 0;
      if (!isLastFinger) {
        // The finger that stays goes on from where it is, otherwise the cursor would jump
        this.lastTouchX = e.touches[0].clientX;
        this.lastTouchY = e.touches[0].clientY;
      }

      if (this.zoomController && this.zoomController.ignoreNextClick) {
        this._endTapDrag();
        if (isLastFinger) {
          this.isTwoFingerScrolling = false;
          this.isLongPressed = false;
        }
        return;
      }

      if (this._endTapDrag()) {
        return;
      }

      if (e.changedTouches.length === 1 && !this.isLongPressed && !this.isTwoFingerScrolling) {
        const touch = e.changedTouches[0];
        const elapsed = Date.now() - this.touchStartTime;
        const dist = Math.hypot(touch.clientX - this.touchStartX, touch.clientY - this.touchStartY);

        // A slow press that did not move is a click as well; from 500 ms on it was a right click already.
        if (dist < 12 && (elapsed < 320 || !this.hasMoved)) {
          this.lastTapTime = Date.now();
          this.lastTapX = touch.clientX;
          this.lastTapY = touch.clientY;
          this._flushMouseMove();
          if (this.mode === 'mouse') {
            // Touchpad tap -> Left Click AT CURRENT CURSOR POSITION (do not jump)
            this.sendControlInput({ type: 'mouse_click', button: 'left' });
          } else {
            // Touch mode tap -> Map to host screen and Click
            if (!this._handleTouchModeClick(touch.clientX, touch.clientY, 'left')) {
              this.lastTapTime = 0; // no click, so the next tap is not the second half of a double click
            }
          }
        }
      }

      if (isLastFinger) {
        this.isTwoFingerScrolling = false;
        this.isLongPressed = false;
      }
    }, { passive: false });

    // Instead of touchend, when the system takes over (notification shade, incoming call, too many fingers).
    this.containerElement.addEventListener('touchcancel', () => this._cancelGesture());
  }

  /**
   * Handle direct touch mode click with zoom and letterbox mapping.
   * @private
   * @returns {boolean} false when the finger was not on the picture
   */
  _handleTouchModeClick(clientX, clientY, button = 'left') {
    const coords = this._toHostCoords(clientX, clientY);
    if (!coords) {
      return false;
    }
    const position = this._getScreenPosition(coords.x, coords.y, this.containerElement.getBoundingClientRect());
    if (position && Math.hypot(position.clientX - clientX, position.clientY - clientY) > SameTapDistancePx) {
      return false; // a tap on the black area beside the picture is not a click on the edge of the remote screen
    }
    this._moveCursorTo(coords);
    this.sendControlInput({ type: 'mouse_click', button });
    return true;
  }

  /**
   * Send the latest movement now, so that a click or the end of a drag is not ahead of it.
   * @private
   */
  _flushMouseMove() {
    const move = this.pendingMoveCoords;
    this.pendingMoveCoords = null;
    if (move) {
      this.sendControlInput({ type: 'mouse_move', x: move.x, y: move.y });
    }
  }

  /**
   * Throttle mouse movement messages to avoid overloading network/socket.
   * @private
   */
  _throttledMouseMove(x, y) {
    this.pendingMoveCoords = { x, y };
    if (!this.moveThrottleTimer) {
      const raf = (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function')
        ? window.requestAnimationFrame
        : (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (cb) => setTimeout(cb, 16));

      this.moveThrottleTimer = raf(() => {
        this._flushMouseMove();
        this.moveThrottleTimer = null;
      });
    }
  }
}
