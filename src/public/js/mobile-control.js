/**
 * @file mobile-control.js
 * Mobile-first remote desktop control engine inspired by TeamViewer mobile application.
 * Manages adaptive cursor overlay, touchpad Mouse mode, direct Touch mode,
 * bottom control toolbar, sheets (modes, shortcuts, special keys, settings),
 * virtual keyboard input, and modifier keys.
 * Strictly adheres to AGENTS.md conventions (explicit types, no var, K&R braces).
 */

import { translateScreenCoordinates, getScreenCoordinatesFromNormalized } from './control-coords.js';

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
    this.isDoubleTapDragging = false;
    this.longPressTimer = null;
    this.isLongPressed = false;
    this.isTwoFingerScrolling = false;
    this.lastTwoFingerY = 0;
    this.moveThrottleTimer = null;
    this.pendingMoveCoords = null;

    this._cacheDomElements();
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
      this.dismissKeyboard();
    }
    // The page keeps space free below its content while the toolbar is open, which moves the video.
    document.body.classList.toggle('control-toolbar-open', this.isGranted && !isCollapsed);
    this.updateCursorOverlay(this.normX, this.normY);
  }

  /**
   * Called when control lease is released, revoked, or lost.
   */
  onControlReleased() {
    this.isGranted = false;
    this._cancelGesture();
    this.releaseHeldModifiers();
    document.body.classList.remove('control-toolbar-open');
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
    this.dismissKeyboard();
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

    const { vw, vh } = this._getMediaDimensions(rect);

    const zoomState = this.zoomController ? this.zoomController.getState() : { scale: 1.0, panX: 0, panY: 0 };
    const screenPos = getScreenCoordinatesFromNormalized(
      this.normX,
      this.normY,
      rect,
      vw,
      vh,
      zoomState.scale,
      zoomState.panX,
      zoomState.panY
    );

    if (screenPos) {
      const clampedRelX = Math.max(0, Math.min(rect.width - 16, screenPos.screenRelX));
      const clampedRelY = Math.max(0, Math.min(rect.height - 16, screenPos.screenRelY));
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
   * Open native mobile keyboard by focusing hidden input.
   */
  openKeyboard() {
    // The input is inside the bar and cannot take the focus while the bar is hidden.
    if (this.modifierBar) {
      this.modifierBar.style.display = 'flex';
    }
    document.body.classList.add('control-keyboard-open');
    if (this.keyboardInput) {
      this.keyboardInput.focus();
    }
  }

  /**
   * Dismiss mobile keyboard and auxiliary bar.
   */
  dismissKeyboard() {
    this.releaseHeldModifiers();
    if (this.keyboardInput) {
      this.keyboardInput.blur();
    }
    if (this.modifierBar) {
      this.modifierBar.style.display = 'none';
    }
    document.body.classList.remove('control-keyboard-open');
  }

  /**
   * Forward typed text. With Ctrl, Alt or Win held a letter or digit goes out as a key, because text is inserted on the
   * remote PC without regard to held keys and would never become a shortcut.
   * @private
   * @param {string} text
   */
  _sendTypedText(text) {
    const isShortcut = this.heldModifiers.has('ControlLeft') || this.heldModifiers.has('AltLeft') || this.heldModifiers.has('MetaLeft');
    if (isShortcut && /^[a-z]$/i.test(text)) {
      this.sendControlInput({ type: 'key_tap', code: `Key${text.toUpperCase()}` });
    } else if (isShortcut && /^[0-9]$/.test(text)) {
      this.sendControlInput({ type: 'key_tap', code: `Digit${text}` });
    } else {
      this.sendControlInput({ type: 'text', text });
    }
  }

  /**
   * Toggle state of an auxiliary modifier key.
   * @param {string} domCode - e.g. 'ShiftLeft', 'ControlLeft', 'AltLeft', 'MetaLeft'.
   * @param {HTMLElement} btnElement
   */
  toggleModifier(domCode, btnElement) {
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
      if (this.isControlActive()) {
        this.updateCursorOverlay(this.normX, this.normY);
      }
    });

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
        this.openKeyboard();
      });
    }

    if (this.btnDismissKeyboard) {
      this.btnDismissKeyboard.addEventListener('click', () => {
        this.dismissKeyboard();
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

    if (this.modifierBar) {
      // A tap on Ctrl, Alt or Win must not take the focus from the hidden input: that closes the phone keyboard.
      this.modifierBar.addEventListener('mousedown', (e) => {
        if (e.target.closest('button')) {
          e.preventDefault();
        }
      });
    }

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

    let beforeInputHandled = false;

    this.keyboardInput.addEventListener('beforeinput', (e) => {
      if (!this.isControlActive()) {
        return;
      }
      if (e.data) {
        beforeInputHandled = true;
        this._sendTypedText(e.data);
      }
    });

    this.keyboardInput.addEventListener('keydown', (e) => {
      if (!this.isControlActive()) {
        return;
      }
      if (e.key === 'Backspace') {
        e.preventDefault();
        this.sendControlInput({ type: 'key_tap', code: 'Backspace' });
      } else if (e.key === 'Enter') {
        e.preventDefault();
        this.sendControlInput({ type: 'key_tap', code: 'Enter' });
      } else if (e.key === 'Tab') {
        e.preventDefault();
        this.sendControlInput({ type: 'key_tap', code: 'Tab' });
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.sendControlInput({ type: 'key_tap', code: 'Escape' });
      }
    });

    this.keyboardInput.addEventListener('input', (e) => {
      if (!this.isControlActive()) {
        this.keyboardInput.value = '';
        return;
      }
      if (!beforeInputHandled && (e.data || this.keyboardInput.value)) {
        this._sendTypedText(e.data || this.keyboardInput.value);
      }
      beforeInputHandled = false;
      // Clear buffer so input stays ready for next character
      this.keyboardInput.value = '';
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

        // Check for double-tap-and-drag
        const now = Date.now();
        if (now - this.lastTapTime < 320) {
          this.isDoubleTapDragging = true;
          this.sendControlInput({ type: 'mouse_down', button: 'left' });
        }

        // Setup long-press timer (500ms -> Right Click)
        if (!this.isDoubleTapDragging) {
          this.longPressTimer = setTimeout(() => {
            this.isLongPressed = true;
            if (this.mode === 'touch') {
              this._handleTouchModeClick(touch.clientX, touch.clientY, 'right');
            } else {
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

        const deltaX = touch.clientX - this.lastTouchX;
        const deltaY = touch.clientY - this.lastTouchY;
        this.lastTouchX = touch.clientX;
        this.lastTouchY = touch.clientY;

        if (this.mode === 'mouse') {
          // Touchpad relative pointer movement
          const rect = this.containerElement.getBoundingClientRect();
          const scale = (this.zoomController && this.zoomController.scale > 0) ? this.zoomController.scale : 1.0;
          const adjustedSens = (this.sensitivity / (rect.width * scale));

          this.normX = Math.max(0, Math.min(1, this.normX + deltaX * adjustedSens));
          this.normY = Math.max(0, Math.min(1, this.normY + deltaY * adjustedSens));

          // Edge auto-pan when zoomed in: if the arrow reaches the visible container edge,
          // but the remote screen edge has not been reached yet (normX/normY still has room),
          // drag the zoomed-in view in that direction.
          if (this.zoomController && scale > 1.01) {
            const { vw, vh } = this._getMediaDimensions(rect);
            const zoomState = this.zoomController.getState();
            const screenPos = getScreenCoordinatesFromNormalized(
              this.normX,
              this.normY,
              rect,
              vw,
              vh,
              zoomState.scale,
              zoomState.panX,
              zoomState.panY
            );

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
        }
      } else if (e.touches.length === 2) {
        // Disambiguate with ZoomController: if clearly pinching, ZoomController handles zoom
        const isPinching = (this.zoomController && (this.zoomController.twoFingerMode === 'pinch' || this.zoomController.isPinching));
        if (isPinching) {
          return;
        }

        const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        const deltaScrollY = midY - this.lastTwoFingerY;
        this.lastTwoFingerY = midY;

        const isScrollMode = (this.zoomController && this.zoomController.twoFingerMode === 'scroll') || this.isTwoFingerScrolling;
        if (isScrollMode && Math.abs(deltaScrollY) > 2) {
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

        if (elapsed < 320 && dist < 12) {
          this.lastTapTime = Date.now();
          if (this.mode === 'mouse') {
            // Touchpad tap -> Left Click AT CURRENT CURSOR POSITION (do not jump)
            this.sendControlInput({ type: 'mouse_click', button: 'left' });
          } else {
            // Touch mode tap -> Map to host screen and Click
            this._handleTouchModeClick(touch.clientX, touch.clientY, 'left');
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
   */
  _handleTouchModeClick(clientX, clientY, button = 'left') {
    const rect = this.containerElement.getBoundingClientRect();
    const { vw, vh } = this._getMediaDimensions(rect);
    const zoomState = this.zoomController ? this.zoomController.getState() : { scale: 1.0, panX: 0, panY: 0 };

    const coords = translateScreenCoordinates(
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

    if (coords) {
      this.normX = coords.x;
      this.normY = coords.y;
      this.updateCursorOverlay(this.normX, this.normY);
      this.sendControlInput({ type: 'mouse_move', x: coords.x, y: coords.y });
      this.sendControlInput({ type: 'mouse_click', button });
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
        if (this.pendingMoveCoords) {
          this.sendControlInput({
            type: 'mouse_move',
            x: this.pendingMoveCoords.x,
            y: this.pendingMoveCoords.y
          });
          this.pendingMoveCoords = null;
        }
        this.moveThrottleTimer = null;
      });
    }
  }
}
