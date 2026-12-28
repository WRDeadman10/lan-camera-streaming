/**
 * @file mobile-control-ui.test.js
 * Verification suite for TeamViewer-style mobile remote control toolbar,
 * bottom sheets, gesture tracking, keyboard input, and modifier bars.
 * Strictly adheres to AGENTS.md conventions.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { MobileRemoteController, diffTypedText } from '../src/public/js/mobile-control.js';
import { ZoomController } from '../src/public/js/zoom-controller.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe('Mobile Remote Control UI and Interaction Engine Verification', () => {
  const viewerHtmlPath = path.resolve(__dirname, '../src/public/viewer.html');
  const cssPath = path.resolve(__dirname, '../src/public/css/style.css');

  const viewerHtmlContent = fs.readFileSync(viewerHtmlPath, 'utf8');
  const cssContent = fs.readFileSync(cssPath, 'utf8');

  test('viewer.html contains all mobile control toolbar, cursor, zoom, and sheet elements', () => {
    const dom = new JSDOM(viewerHtmlContent);
    const doc = dom.window.document;

    // Remote cursor overlay
    const remoteCursorOverlay = doc.getElementById('remoteCursorOverlay');
    assert.ok(remoteCursorOverlay, '#remoteCursorOverlay must exist in viewer.html');
    assert.strictEqual(remoteCursorOverlay.style.display, 'none');

    // Floating zoom controls
    const floatingZoomControls = doc.getElementById('floatingZoomControls');
    assert.ok(floatingZoomControls, '#floatingZoomControls must exist');
    assert.ok(doc.getElementById('btnFloatingZoomIn'), '#btnFloatingZoomIn must exist');
    assert.ok(doc.getElementById('btnFloatingZoomOut'), '#btnFloatingZoomOut must exist');
    const btnFloatingZoomReset = doc.getElementById('btnFloatingZoomReset');
    assert.ok(btnFloatingZoomReset, '#btnFloatingZoomReset must exist');
    assert.strictEqual(btnFloatingZoomReset.style.display, 'none');
    assert.ok(doc.getElementById('zoomLevelIndicator'), '#zoomLevelIndicator must exist');

    // Mobile toolbar and buttons
    const mobileControlToolbar = doc.getElementById('mobileControlToolbar');
    assert.ok(mobileControlToolbar, '#mobileControlToolbar must exist');
    assert.strictEqual(mobileControlToolbar.style.display, 'none');

    const expectedToolbarButtons = [
      'btnToolbarExitControl',
      'btnToolbarKeyboard',
      'btnToolbarMode',
      'btnToolbarShortcuts',
      'btnToolbarSpecialKeys',
      'btnToolbarSettings',
      'btnToolbarCollapse',
      'btnToolbarExpand'
    ];
    for (let i = 0; i < expectedToolbarButtons.length; i++) {
      const btnId = expectedToolbarButtons[i];
      assert.ok(doc.getElementById(btnId), `#${btnId} must exist in viewer.html`);
    }

    // Auxiliary modifier bar
    const mobileModifierBar = doc.getElementById('mobileModifierBar');
    assert.ok(mobileModifierBar, '#mobileModifierBar must exist');
    assert.ok(doc.getElementById('btnDismissKeyboard'), '#btnDismissKeyboard must exist');
    assert.ok(doc.getElementById('mobileKeyboardInput'), '#mobileKeyboardInput must exist');
    assert.ok(doc.getElementById('btnModShift'), '#btnModShift must exist');
    assert.ok(doc.getElementById('btnModCtrl'), '#btnModCtrl must exist');
    assert.ok(doc.getElementById('btnModAlt'), '#btnModAlt must exist');
    assert.ok(doc.getElementById('btnModWin'), '#btnModWin must exist');
    assert.ok(doc.getElementById('btnToggleSpecialFromBar'), '#btnToggleSpecialFromBar must exist');

    // Bottom sheets
    const sheets = [
      'interactionMethodSheet',
      'shortcutsSheet',
      'specialKeysSheet',
      'controlSettingsSheet'
    ];
    for (let i = 0; i < sheets.length; i++) {
      const sheet = doc.getElementById(sheets[i]);
      assert.ok(sheet, `#${sheets[i]} must exist`);
      assert.ok(sheet.classList.contains('control-bottom-sheet'), `#${sheets[i]} must have control-bottom-sheet class`);
    }

    // Mode options in interactionMethodSheet
    assert.ok(doc.getElementById('btnModeMouse'), '#btnModeMouse must exist');
    assert.ok(doc.getElementById('btnModeTouch'), '#btnModeTouch must exist');

    // Sensitivity slider
    const controlSensitivitySlider = doc.getElementById('controlSensitivitySlider');
    assert.ok(controlSensitivitySlider, '#controlSensitivitySlider must exist');
    assert.strictEqual(controlSensitivitySlider.value, '1.5');

    // Special keys buttons
    const specialKeyBtns = doc.querySelectorAll('[data-special-key]');
    assert.ok(specialKeyBtns.length >= 20, 'Must have at least 20 special key buttons in specialKeysSheet');
  });

  test('style.css defines responsive styling for mobile toolbar, floating zoom, and sheets', () => {
    assert.ok(cssContent.includes('.remote-cursor-overlay'), 'style.css must style .remote-cursor-overlay');
    assert.ok(cssContent.includes('.floating-zoom-controls'), 'style.css must style .floating-zoom-controls');
    assert.ok(cssContent.includes('.mobile-control-toolbar'), 'style.css must style .mobile-control-toolbar');
    assert.ok(cssContent.includes('.mobile-modifier-bar'), 'style.css must style .mobile-modifier-bar');
    assert.ok(cssContent.includes('.control-bottom-sheet'), 'style.css must style .control-bottom-sheet');
    assert.ok(cssContent.includes('.special-keys-grid'), 'style.css must style .special-keys-grid');
  });

  test('MobileRemoteController lifecycle, mode switching, and sheet navigation', () => {
    const dom = new JSDOM(viewerHtmlContent, { url: 'http://localhost/' });
    const doc = dom.window.document;
    global.window = dom.window;
    global.document = doc;

    const dispatchedEvents = [];
    let controlActive = false;
    let releasedCalled = false;

    const videoWrapper = doc.getElementById('videoWrapper');
    const remoteVideo = doc.getElementById('remoteVideo');

    // Mock dimensions for JSDOM
    videoWrapper.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      width: 1000,
      height: 600,
      right: 1000,
      bottom: 600
    });
    Object.defineProperty(remoteVideo, 'videoWidth', { value: 1920, configurable: true });
    Object.defineProperty(remoteVideo, 'videoHeight', { value: 1080, configurable: true });

    const zoomController = new ZoomController({
      containerElement: videoWrapper,
      targetElements: [remoteVideo],
      minScale: 1.0,
      maxScale: 4.0
    });

    const mobileCtrl = new MobileRemoteController({
      containerElement: videoWrapper,
      videoElement: remoteVideo,
      zoomController: zoomController,
      sendControlInput: (event) => dispatchedEvents.push(event),
      isControlActive: () => controlActive,
      releaseControl: () => { releasedCalled = true; }
    });

    // Initial state: toolbar is hidden
    const toolbar = doc.getElementById('mobileControlToolbar');
    assert.strictEqual(toolbar.style.display, 'none');

    // Grant control
    controlActive = true;
    mobileCtrl.onControlGranted();
    assert.strictEqual(toolbar.style.display, 'flex');
    assert.strictEqual(toolbar.classList.contains('collapsed'), false);

    // Switch mode to touch
    mobileCtrl.setMode('touch');
    assert.strictEqual(mobileCtrl.mode, 'touch');
    const btnTouch = doc.getElementById('btnModeTouch');
    const btnMouse = doc.getElementById('btnModeMouse');
    assert.ok(btnTouch.classList.contains('active'));
    assert.strictEqual(btnMouse.classList.contains('active'), false);

    // Switch mode back to mouse
    mobileCtrl.setMode('mouse');
    assert.strictEqual(mobileCtrl.mode, 'mouse');
    assert.ok(btnMouse.classList.contains('active'));

    // Open bottom sheet
    const shortcutsSheet = doc.getElementById('shortcutsSheet');
    mobileCtrl.openSheet(shortcutsSheet);
    assert.ok(shortcutsSheet.classList.contains('open'));

    // Open special keys sheet -> shortcuts sheet closes
    const specialKeysSheet = doc.getElementById('specialKeysSheet');
    mobileCtrl.openSheet(specialKeysSheet);
    assert.strictEqual(shortcutsSheet.classList.contains('open'), false);
    assert.ok(specialKeysSheet.classList.contains('open'));

    // Close all sheets
    mobileCtrl.closeAllSheets();
    assert.strictEqual(specialKeysSheet.classList.contains('open'), false);

    // Collapse toolbar
    const btnCollapseToolbar = doc.getElementById('btnToolbarCollapse');
    btnCollapseToolbar.click();
    assert.ok(toolbar.classList.contains('collapsed'));
    const btnExpandToolbar = doc.getElementById('btnToolbarExpand');
    assert.strictEqual(btnExpandToolbar.style.display, 'flex');

    // Expand toolbar
    btnExpandToolbar.click();
    assert.strictEqual(toolbar.classList.contains('collapsed'), false);
    assert.strictEqual(btnExpandToolbar.style.display, 'none');

    // Exit control button triggers releaseControl callback
    const btnExit = doc.getElementById('btnToolbarExitControl');
    btnExit.click();
    assert.strictEqual(releasedCalled, true);

    // Release control
    controlActive = false;
    mobileCtrl.onControlReleased();
    assert.strictEqual(toolbar.style.display, 'none');
    assert.strictEqual(btnExpandToolbar.style.display, 'none');
  });

  test('MobileRemoteController modifier latching and shortcuts execution', () => {
    const dom = new JSDOM(viewerHtmlContent, { url: 'http://localhost/' });
    const doc = dom.window.document;
    global.window = dom.window;
    global.document = doc;

    const dispatchedEvents = [];
    let controlActive = true;

    const videoWrapper = doc.getElementById('videoWrapper');
    const remoteVideo = doc.getElementById('remoteVideo');

    const mobileCtrl = new MobileRemoteController({
      containerElement: videoWrapper,
      videoElement: remoteVideo,
      zoomController: null,
      sendControlInput: (event) => dispatchedEvents.push(event),
      isControlActive: () => controlActive,
      releaseControl: () => {}
    });

    const btnModCtrl = doc.getElementById('btnModCtrl');

    // Latch Ctrl modifier
    mobileCtrl.toggleModifier('ControlLeft', btnModCtrl);
    assert.ok(mobileCtrl.heldModifiers.has('ControlLeft'));
    assert.ok(btnModCtrl.classList.contains('held'));
    assert.deepStrictEqual(dispatchedEvents[dispatchedEvents.length - 1], {
      type: 'key_down',
      code: 'ControlLeft'
    });

    // Unlatch Ctrl modifier
    mobileCtrl.toggleModifier('ControlLeft', btnModCtrl);
    assert.strictEqual(mobileCtrl.heldModifiers.has('ControlLeft'), false);
    assert.strictEqual(btnModCtrl.classList.contains('held'), false);
    assert.deepStrictEqual(dispatchedEvents[dispatchedEvents.length - 1], {
      type: 'key_up',
      code: 'ControlLeft'
    });

    // Latch Shift and Alt, then releaseHeldModifiers()
    const btnModShift = doc.getElementById('btnModShift');
    const btnModAlt = doc.getElementById('btnModAlt');
    mobileCtrl.toggleModifier('ShiftLeft', btnModShift);
    mobileCtrl.toggleModifier('AltLeft', btnModAlt);
    assert.strictEqual(mobileCtrl.heldModifiers.size, 2);

    mobileCtrl.releaseHeldModifiers();
    assert.strictEqual(mobileCtrl.heldModifiers.size, 0);
    assert.strictEqual(btnModShift.classList.contains('held'), false);
    assert.strictEqual(btnModAlt.classList.contains('held'), false);

    // Execute Shortcut: Copy (Ctrl + C)
    dispatchedEvents.length = 0;
    mobileCtrl.executeShortcut('copy');
    assert.strictEqual(dispatchedEvents.length, 3);
    assert.deepStrictEqual(dispatchedEvents[0], { type: 'key_down', code: 'ControlLeft' });
    assert.deepStrictEqual(dispatchedEvents[1], { type: 'key_tap', code: 'KeyC' });
    assert.deepStrictEqual(dispatchedEvents[2], { type: 'key_up', code: 'ControlLeft' });

    // Execute Shortcut: PrintScreen
    dispatchedEvents.length = 0;
    mobileCtrl.executeShortcut('printscreen');
    assert.strictEqual(dispatchedEvents.length, 1);
    assert.deepStrictEqual(dispatchedEvents[0], { type: 'key_tap', code: 'PrintScreen' });
  });

  test('Virtual keyboard input receiver forwards text and special control keys', () => {
    const dom = new JSDOM(viewerHtmlContent, { url: 'http://localhost/' });
    const doc = dom.window.document;
    global.window = dom.window;
    global.document = doc;

    const dispatchedEvents = [];
    let controlActive = true;

    const videoWrapper = doc.getElementById('videoWrapper');
    const remoteVideo = doc.getElementById('remoteVideo');

    const mobileCtrl = new MobileRemoteController({
      containerElement: videoWrapper,
      videoElement: remoteVideo,
      zoomController: null,
      sendControlInput: (event) => dispatchedEvents.push(event),
      isControlActive: () => controlActive,
      releaseControl: () => {}
    });

    const keyboardInput = doc.getElementById('mobileKeyboardInput');
    const modifierBar = doc.getElementById('mobileModifierBar');

    // Open virtual keyboard
    mobileCtrl.openKeyboard();
    assert.strictEqual(modifierBar.style.display, 'flex');

    // Input text "Hello"
    dispatchedEvents.length = 0;
    const emptyValue = keyboardInput.value;
    keyboardInput.value = emptyValue + 'Hello';
    keyboardInput.dispatchEvent(new dom.window.Event('input'));
    assert.strictEqual(dispatchedEvents.length, 1);
    assert.deepStrictEqual(dispatchedEvents[0], { type: 'text', text: 'Hello' });

    // Press Backspace in keyboard input
    dispatchedEvents.length = 0;
    const backspaceEvent = new dom.window.KeyboardEvent('keydown', { key: 'Backspace' });
    keyboardInput.dispatchEvent(backspaceEvent);
    assert.strictEqual(dispatchedEvents.length, 1);
    assert.deepStrictEqual(dispatchedEvents[0], { type: 'key_tap', code: 'Backspace' });

    // Press Enter in keyboard input
    dispatchedEvents.length = 0;
    const enterEvent = new dom.window.KeyboardEvent('keydown', { key: 'Enter' });
    keyboardInput.dispatchEvent(enterEvent);
    assert.strictEqual(dispatchedEvents.length, 1);
    assert.deepStrictEqual(dispatchedEvents[0], { type: 'key_tap', code: 'Enter' });

    // Dismiss keyboard
    mobileCtrl.closeKeyBar();
    assert.strictEqual(modifierBar.style.display, 'none');
  });

  /**
   * A phone with an open page: `setKeyboardHeight` covers the lower part of it like the keyboard does.
   */
  function openPhone({ containerRect = () => ({ left: 10, top: 50, width: 370, height: 208 }), withZoom = true } = {}) {
    const dom = new JSDOM(viewerHtmlContent, { url: 'http://localhost/', pretendToBeVisual: true });
    const window = dom.window;
    const doc = window.document;
    global.window = window;
    global.document = doc;
    window.innerHeight = 844;
    window.innerWidth = 390;
    window.matchMedia = (query) => ({ matches: query.includes('coarse') });
    const viewport = new window.EventTarget();
    Object.assign(viewport, { width: 390, height: 844, offsetLeft: 0, offsetTop: 0, scale: 1 });
    window.visualViewport = viewport;

    const events = [];
    const wrapper = doc.getElementById('videoWrapper');
    const video = doc.getElementById('remoteVideo');
    const isTyping = () => doc.body.classList.contains('control-typing');
    wrapper.getBoundingClientRect = () => {
      return isTyping() ? { left: 0, top: viewport.offsetTop, width: viewport.width, height: viewport.height - 48 } : containerRect();
    };
    Object.defineProperty(video, 'videoWidth', { value: 1920 });
    Object.defineProperty(video, 'videoHeight', { value: 1080 });
    const zoom = withZoom ? new ZoomController({ containerElement: wrapper, targetElements: [video], isControlActive: () => true }) : null;
    const controller = new MobileRemoteController({
      containerElement: wrapper,
      videoElement: video,
      zoomController: zoom,
      sendControlInput: (event) => events.push(event),
      isControlActive: () => true,
      releaseControl: () => {}
    });
    const input = doc.getElementById('mobileKeyboardInput');
    const setKeyboardHeight = (height) => {
      viewport.height = window.innerHeight - height;
      viewport.dispatchEvent(new window.Event('resize'));
    };
    const type = (value, options = {}) => {
      input.value = value;
      input.dispatchEvent(new window.InputEvent('input', options));
    };
    const touch = (name, points, changed = points) => {
      const event = new window.Event(name, { bubbles: true, cancelable: true });
      event.touches = points.map(([clientX, clientY]) => ({ clientX, clientY }));
      event.changedTouches = changed.map(([clientX, clientY]) => ({ clientX, clientY }));
      wrapper.dispatchEvent(event);
    };
    return { window, doc, viewport, wrapper, events, zoom, controller, input, isTyping, setKeyboardHeight, type, touch };
  }

  test('typed text is the difference between two states of the hidden input', () => {
    const pad = '\u200B'.repeat(5);
    assert.deepStrictEqual(diffTypedText(pad, pad + 'h'), { backspaces: 0, text: 'h' });
    assert.deepStrictEqual(diffTypedText(pad + 'he', pad + 'hello'), { backspaces: 0, text: 'llo' });
    assert.deepStrictEqual(diffTypedText(pad + 'teh', pad + 'the '), { backspaces: 2, text: 'he ' });
    assert.deepStrictEqual(diffTypedText(pad + 'hi 😀', pad + 'hi '), { backspaces: 1, text: '' }, 'an emoji is one character');
    assert.deepStrictEqual(diffTypedText(pad, pad.slice(1)), { backspaces: 1, text: '' });
    assert.deepStrictEqual(diffTypedText(pad, ''), { backspaces: 1, text: '' }, 'never more than the user asked for');
    assert.deepStrictEqual(diffTypedText(pad, pad), { backspaces: 0, text: '' });
    for (const emoji of ['\u2764\uFE0F', '👍🏽', '🇮🇳', '👨‍👩‍👧', '1\uFE0F\u20E3', '\u{1F3F4}\u{E0067}\u{E0062}\u{E007F}']) {
      assert.deepStrictEqual(diffTypedText(pad + 'abc' + emoji, pad + 'abc'), { backspaces: 1, text: '' }, emoji);
    }
    assert.deepStrictEqual(diffTypedText(pad + '👍🏽', pad + '👍🏿'), { backspaces: 1, text: '👍🏿' });
    assert.strictEqual(diffTypedText(pad + '12', pad).backspaces, 2, 'digits are not joined');
    assert.strictEqual(diffTypedText(pad + 'e\u0301', pad).backspaces, 2, 'an accent of its own is removed by itself');
  });

  test('Backspace can be held as long as needed, also after a tap in the middle of a word', () => {
    const phone = openPhone();
    phone.controller.openKeyboard();
    phone.input.dispatchEvent(new phone.window.CompositionEvent('compositionstart'));
    phone.type(phone.input.value + 'hel', { isComposing: true });
    phone.touch('touchstart', [[100, 100]]); // ends the composition without a compositionend
    phone.touch('touchend', [], [[100, 100]]);
    phone.events.length = 0;
    for (let i = 0; i < 130 && phone.input.value !== ''; i++) {
      phone.type(phone.input.value.slice(0, -1), { inputType: 'deleteContentBackward' });
    }
    assert.strictEqual(phone.events.filter((event) => event.code === 'Backspace').length, 130);
  });

  test('screen readers meet the keyboard field only while the keyboard is open', () => {
    const phone = openPhone();
    assert.strictEqual(phone.input.getAttribute('aria-hidden'), 'true');
    phone.controller.openKeyboard();
    assert.strictEqual(phone.input.hasAttribute('aria-hidden'), false);
    phone.controller.closeKeyBar();
    assert.strictEqual(phone.input.getAttribute('aria-hidden'), 'true');
  });

  test('turning the phone while typing leaves no zoom behind, but the zoom of the user stays', () => {
    const turn = (phone) => {
      phone.window.innerWidth = 844;
      phone.window.innerHeight = 390;
      phone.viewport.width = 844;
      phone.setKeyboardHeight(200);
    };
    const phone = openPhone();
    phone.controller.openKeyboard();
    phone.setKeyboardHeight(300);
    assert.strictEqual(phone.zoom.scale, 1.0);
    turn(phone);
    assert.ok(phone.zoom.scale > 1.2, 'the picture does not shrink to the low area above the keyboard');
    phone.zoom.panBy(10, 0); // moving the view is not zooming
    phone.controller.closeKeyBar();
    assert.strictEqual(phone.zoom.scale, 1.0);

    const zoomed = openPhone();
    zoomed.controller.openKeyboard();
    zoomed.setKeyboardHeight(300);
    zoomed.zoom.setZoom(2.5);
    zoomed.controller.closeKeyBar();
    assert.ok(zoomed.zoom.scale > 2.4);
  });

  test('a zoom that was undone while typing does not come back', () => {
    const phone = openPhone();
    phone.controller.openKeyboard();
    phone.setKeyboardHeight(300);
    phone.zoom.setZoom(2.0);
    phone.zoom.resetZoom();
    phone.setKeyboardHeight(340); // for example the suggestion bar
    assert.strictEqual(phone.zoom.scale, 1.0);
    phone.controller.closeKeyBar();
    assert.strictEqual(phone.zoom.scale, 1.0);
  });

  test('slow two-finger scrolling adds up, and a slow press is still a click', () => {
    const phone = openPhone();
    const fingers = (y) => [[150, y], [200, y]];
    phone.touch('touchstart', fingers(100));
    for (let y = 101.5; y <= 180; y += 1.5) {
      phone.touch('touchmove', fingers(y));
    }
    const total = phone.events.reduce((sum, event) => sum + (event.type === 'mouse_wheel' ? -event.deltaY : 0), 0);
    assert.ok(total > 200, `scrolled by ${total}`);
    phone.touch('touchend', [], fingers(180));

    phone.events.length = 0;
    phone.zoom.ignoreNextClick = false;
    phone.touch('touchstart', [[100, 100]]);
    phone.controller.touchStartTime -= 400;
    phone.touch('touchend', [], [[100, 100]]);
    assert.deepStrictEqual(phone.events, [{ type: 'mouse_click', button: 'left' }]);
  });

  test('word suggestions are not typed twice and Backspace works in an empty field', () => {
    const phone = openPhone();
    phone.controller.openKeyboard();
    const start = phone.input.value;
    assert.ok(start.length > 0, 'a phone keyboard reports no Backspace for an empty field');
    for (const word of ['h', 'he', 'hel']) {
      phone.type(start + word, { isComposing: true, data: word });
    }
    phone.type(start + 'hello ', { data: 'hello ' });
    assert.strictEqual(phone.events.map((event) => event.text).join(''), 'hello ');

    phone.events.length = 0;
    phone.touch('touchstart', [[100, 100]]); // the remote text cursor may be elsewhere now, so nothing old is corrected
    phone.touch('touchend', [], [[100, 100]]);
    assert.strictEqual(phone.input.value, start);
    phone.events.length = 0;
    phone.type(start.slice(1), { inputType: 'deleteContentBackward' });
    assert.deepStrictEqual(phone.events, [{ type: 'key_tap', code: 'Backspace' }]);
  });

  test('keys handled by the keyboard app itself are not sent a second time', () => {
    const phone = openPhone();
    phone.controller.openKeyboard();
    phone.input.dispatchEvent(new phone.window.KeyboardEvent('keydown', { key: 'Backspace', keyCode: 229 }));
    phone.input.dispatchEvent(new phone.window.KeyboardEvent('keydown', { key: 'Unidentified', keyCode: 229 }));
    assert.deepStrictEqual(phone.events, []);
    phone.input.dispatchEvent(new phone.window.KeyboardEvent('keydown', { key: 'ArrowLeft', keyCode: 37 }));
    assert.deepStrictEqual(phone.events, [{ type: 'key_tap', code: 'ArrowLeft' }]);
  });

  test('a long pasted text is split, because the server refuses more than 1000 characters at once', () => {
    const phone = openPhone();
    phone.controller.openKeyboard();
    const text = 'abcdefghij'.repeat(120);
    phone.type(phone.input.value + text);
    assert.ok(phone.events.every((event) => event.text.length <= 1000));
    assert.strictEqual(phone.events.map((event) => event.text).join(''), text);
  });

  test('the picture stays above the phone keyboard, and the key bar stays when the phone closes the keyboard', async () => {
    const phone = openPhone();
    const { wrapper, input, doc } = phone;
    assert.ok(wrapper.contains(input), 'the focused field is inside the picture, so the browser does not scroll away from it');
    let focusOptions = null;
    const focus = input.focus.bind(input);
    input.focus = (options) => {
      focusOptions = options;
      focus();
    };
    phone.controller.openKeyboard();
    assert.deepStrictEqual(focusOptions, { preventScroll: true });
    phone.setKeyboardHeight(300);
    const style = doc.documentElement.style;
    assert.strictEqual(style.getPropertyValue('--typing-height'), '544px');
    phone.viewport.offsetTop = 40;
    phone.viewport.dispatchEvent(new phone.window.Event('scroll'));
    assert.strictEqual(style.getPropertyValue('--typing-top'), '40px');

    phone.setKeyboardHeight(0); // closed with the button of the phone
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.strictEqual(phone.isTyping(), true);
    assert.strictEqual(doc.getElementById('mobileModifierBar').style.display, 'flex');
    assert.strictEqual(phone.controller.isKeyboardOpen, false);
    assert.notStrictEqual(doc.activeElement, input, 'the next tap on the keyboard button can open the keyboard again');
  });

  test('the keyboard button opens the key bar, then the keyboard; the red button closes them in reverse', () => {
    const phone = openPhone();
    const press = (id) => phone.doc.getElementById(id).click();
    const getState = () => ({
      bar: phone.doc.getElementById('mobileModifierBar').style.display === 'flex',
      keyboard: phone.doc.activeElement === phone.input
    });
    press('btnToolbarKeyboard');
    assert.deepStrictEqual(getState(), { bar: true, keyboard: false });
    assert.ok(phone.isTyping(), 'the picture makes room for the key bar');
    assert.strictEqual(phone.zoom.scale, 1.0, 'the whole picture is visible above the key bar');
    press('btnToolbarKeyboard');
    assert.deepStrictEqual(getState(), { bar: true, keyboard: true });
    phone.setKeyboardHeight(300);

    phone.doc.getElementById('btnModCtrl').click();
    press('btnDismissKeyboard');
    assert.deepStrictEqual(getState(), { bar: true, keyboard: false });
    assert.strictEqual(phone.events.some((event) => event.type === 'key_up'), false, 'Ctrl stays held with its button in view');
    phone.setKeyboardHeight(0);
    press('btnDismissKeyboard');
    assert.deepStrictEqual(getState(), { bar: false, keyboard: false });
    assert.strictEqual(phone.isTyping(), false);
    assert.deepStrictEqual(phone.events.at(-1), { type: 'key_up', code: 'ControlLeft' });
  });

  test('a phone on its side shows the whole picture above the key bar, and a larger one above the keyboard', () => {
    const phone = openPhone({ containerRect: () => ({ left: 0, top: 0, width: 844, height: 390 }) });
    phone.window.innerWidth = 844;
    phone.window.innerHeight = 390;
    phone.viewport.width = 844;
    phone.viewport.height = 390;
    phone.controller.openKeyBar();
    assert.strictEqual(phone.zoom.scale, 1.0);
    phone.controller.openKeyboard();
    phone.setKeyboardHeight(200);
    assert.ok(phone.zoom.scale > 1.2);
    phone.controller.hideKeyboard();
    phone.setKeyboardHeight(0);
    assert.strictEqual(phone.zoom.scale, 1.0);
  });

  test('the key bar has Enter, and in the toolbar Hide is first and Disconnect last', () => {
    const phone = openPhone();
    phone.controller.openKeyBar();
    phone.doc.querySelector('#mobileModifierBar [data-special-key="Enter"]').click();
    assert.deepStrictEqual(phone.events, [{ type: 'key_tap', code: 'Enter' }]);
    const buttons = [...phone.doc.querySelectorAll('#mobileControlToolbar .toolbar-btn')].map((button) => button.id);
    assert.strictEqual(buttons[0], 'btnToolbarCollapse');
    assert.strictEqual(buttons.at(-1), 'btnToolbarExitControl');
  });

  test('the controls can be dragged, stay on the screen, and a drag presses no button', () => {
    const phone = openPhone();
    const { window, doc } = phone;
    const toolbar = doc.getElementById('mobileControlToolbar');
    Object.defineProperty(toolbar, 'offsetWidth', { value: 330 });
    Object.defineProperty(toolbar, 'offsetHeight', { value: 52 });
    toolbar.getBoundingClientRect = () => ({ left: parseFloat(toolbar.style.left), top: parseFloat(toolbar.style.top) });
    phone.controller.onControlGranted();
    assert.deepStrictEqual([toolbar.style.left, toolbar.style.top], ['30px', '8px'], 'at first at the top of the screen');

    const button = doc.getElementById('btnToolbarExitControl');
    let captures = 0;
    button.setPointerCapture = () => { captures += 1; };
    let releases = 0;
    phone.controller.releaseControl = () => { releases += 1; };
    const point = (name, clientX, clientY) => {
      const event = new window.MouseEvent(name, { clientX, clientY, bubbles: true, cancelable: true, detail: 1 });
      Object.defineProperty(event, 'pointerId', { value: 1 });
      Object.defineProperty(event, 'isPrimary', { value: true });
      button.dispatchEvent(event);
    };
    point('pointerdown', 40, 30);
    point('pointermove', 43, 32);
    point('pointerup', 43, 32);
    point('click', 43, 32);
    assert.strictEqual(releases, 1, 'a trembling finger still presses the button');

    point('pointerdown', 40, 30);
    assert.strictEqual(captures, 2, 'a fast mouse has left the bar before its first move');
    point('pointermove', 60, 400);
    point('pointerup', 60, 5000);
    point('click', 60, 5000);
    assert.strictEqual(releases, 1);
    assert.strictEqual(toolbar.style.top, `${844 - 52 - 8}px`);

    phone.setKeyboardHeight(300);
    assert.strictEqual(toolbar.style.top, `${544 - 52 - 8}px`, 'it stays in the visible part of the page');
    assert.strictEqual(JSON.parse(window.localStorage.getItem('lancam_controls_position')).y, 1);
  });

  test('the picture keeps its size and shows the remote cursor while the keyboard is open', () => {
    const phone = openPhone();
    phone.zoom.setZoom(3.0);
    phone.controller.normX = 0.9;
    phone.controller.normY = 0.9;
    const pictureWidth = 370 * 3;
    phone.controller.openKeyboard();
    phone.setKeyboardHeight(300);
    assert.ok(Math.abs(phone.zoom.scale * 390 - pictureWidth) < 1);
    const position = phone.controller._getScreenPosition(0.9, 0.9, phone.wrapper.getBoundingClientRect());
    assert.ok(position.screenRelX > 0 && position.screenRelX < 390 && position.screenRelY > 0 && position.screenRelY < 496);
    phone.controller.closeKeyBar();
    assert.ok(Math.abs(phone.zoom.scale - 3.0) < 0.01);
  });

  test('a trembling finger does not move the cursor before the click, and both directions are equally fast', () => {
    const phone = openPhone();
    phone.touch('touchstart', [[100, 100]]);
    phone.touch('touchmove', [[103, 102]]);
    phone.touch('touchend', [], [[103, 102]]);
    assert.deepStrictEqual(phone.events, [{ type: 'mouse_click', button: 'left' }]);

    phone.controller.lastTapTime = 0;
    phone.controller.normX = 0.5;
    phone.controller.normY = 0.5;
    phone.touch('touchstart', [[100, 100]]);
    phone.touch('touchmove', [[130, 130]]);
    const movedX = (phone.controller.normX - 0.5) * 1920;
    const movedY = (phone.controller.normY - 0.5) * 1080;
    assert.ok(Math.abs(movedX - movedY) < 3, `${movedX} px sideways, ${movedY} px down`);
    phone.touch('touchend', [], [[130, 130]]);
  });

  test('a tap clicks where the arrow is drawn, also when zooming left the remote cursor outside', () => {
    const phone = openPhone();
    phone.controller.normX = 0.02;
    phone.zoom.setZoom(3.0);
    phone.touch('touchstart', [[100, 100]]);
    phone.touch('touchend', [], [[100, 100]]);
    assert.deepStrictEqual(phone.events.map((event) => event.type), ['mouse_move', 'mouse_click']);
    assert.ok(phone.events[0].x > 0.3, 'the left border of the visible third');
  });

  test('touch mode: tap and hold drags, a drag moves the zoomed view, and the black area is not clickable', () => {
    const phone = openPhone({ containerRect: () => ({ left: 0, top: 0, width: 390, height: 600 }) });
    phone.controller.setMode('touch');
    phone.touch('touchstart', [[195, 60]]); // the picture starts at 190
    phone.touch('touchend', [], [[195, 60]]);
    phone.touch('touchstart', [[195, 60]]);
    phone.touch('touchend', [], [[195, 60]]);
    assert.deepStrictEqual(phone.events, [], 'neither one tap nor two');

    phone.touch('touchstart', [[195, 300]]);
    phone.touch('touchend', [], [[195, 300]]);
    phone.touch('touchstart', [[196, 300]]);
    phone.touch('touchmove', [[260, 300]]);
    phone.touch('touchend', [], [[260, 300]]);
    assert.deepStrictEqual(phone.events.map((event) => event.type), ['mouse_move', 'mouse_click', 'mouse_down', 'mouse_move', 'mouse_up']);
    assert.ok(phone.events[3].x > 0.6);

    phone.controller.lastTapTime = 0;
    phone.events.length = 0;
    phone.zoom.setZoom(2.0);
    phone.touch('touchstart', [[195, 300]]);
    phone.touch('touchmove', [[225, 300]]);
    phone.touch('touchend', [], [[225, 300]]);
    assert.deepStrictEqual(phone.events, []);
    assert.strictEqual(phone.zoom.panX, 30);
  });

  test('Touch gestures handle single tap in mouse mode, two-finger scroll, and direct touch clicks', async () => {
    const dom = new JSDOM(viewerHtmlContent, { url: 'http://localhost/' });
    const doc = dom.window.document;
    global.window = dom.window;
    global.document = doc;

    const dispatchedEvents = [];
    let controlActive = true;

    const videoWrapper = doc.getElementById('videoWrapper');
    const remoteVideo = doc.getElementById('remoteVideo');

    videoWrapper.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      width: 1000,
      height: 600,
      right: 1000,
      bottom: 600
    });
    Object.defineProperty(remoteVideo, 'videoWidth', { value: 1920, configurable: true });
    Object.defineProperty(remoteVideo, 'videoHeight', { value: 1080, configurable: true });

    const mobileCtrl = new MobileRemoteController({
      containerElement: videoWrapper,
      videoElement: remoteVideo,
      zoomController: null,
      sendControlInput: (event) => dispatchedEvents.push(event),
      isControlActive: () => controlActive,
      releaseControl: () => {}
    });

    // 1. Mouse mode single tap -> left click
    mobileCtrl.setMode('mouse');
    dispatchedEvents.length = 0;
    const touchStartEvent = new dom.window.Event('touchstart');
    touchStartEvent.touches = [{ clientX: 200, clientY: 200 }];
    videoWrapper.dispatchEvent(touchStartEvent);

    const touchEndEvent = new dom.window.Event('touchend');
    touchEndEvent.changedTouches = [{ clientX: 200, clientY: 200 }];
    videoWrapper.dispatchEvent(touchEndEvent);

    assert.strictEqual(dispatchedEvents.length, 1);
    assert.deepStrictEqual(dispatchedEvents[0], { type: 'mouse_click', button: 'left' });

    // 2. Touch mode tap -> maps to coordinates & clicks
    mobileCtrl.lastTapTime = 0;
    mobileCtrl.setMode('touch');
    dispatchedEvents.length = 0;
    const touchStartEvent2 = new dom.window.Event('touchstart');
    touchStartEvent2.touches = [{ clientX: 500, clientY: 300 }];
    videoWrapper.dispatchEvent(touchStartEvent2);

    const touchEndEvent2 = new dom.window.Event('touchend');
    touchEndEvent2.touches = [];
    touchEndEvent2.changedTouches = [{ clientX: 500, clientY: 300 }];
    videoWrapper.dispatchEvent(touchEndEvent2);

    assert.strictEqual(dispatchedEvents.length, 2);
    assert.strictEqual(dispatchedEvents[0].type, 'mouse_move');
    assert.strictEqual(dispatchedEvents[1].type, 'mouse_click');
    assert.strictEqual(dispatchedEvents[1].button, 'left');

    // 3. Two-finger scroll in mouse mode
    mobileCtrl.setMode('mouse');
    dispatchedEvents.length = 0;
    const twoFingerStart = new dom.window.Event('touchstart', { bubbles: true, cancelable: true });
    let twoFingerStartPrevented = false;
    twoFingerStart.preventDefault = () => { twoFingerStartPrevented = true; };
    twoFingerStart.touches = [
      { clientX: 200, clientY: 200 },
      { clientX: 250, clientY: 200 }
    ];
    videoWrapper.dispatchEvent(twoFingerStart);
    assert.strictEqual(twoFingerStartPrevented, true, 'two-finger touchstart must prevent browser zoom');

    const twoFingerMove = new dom.window.Event('touchmove', { bubbles: true, cancelable: true });
    let twoFingerMovePrevented = false;
    twoFingerMove.preventDefault = () => { twoFingerMovePrevented = true; };
    twoFingerMove.touches = [
      { clientX: 200, clientY: 250 },
      { clientX: 250, clientY: 250 }
    ];
    videoWrapper.dispatchEvent(twoFingerMove);

    assert.strictEqual(twoFingerMovePrevented, true, 'two-finger touchmove must prevent browser scroll');
    assert.ok(dispatchedEvents.length >= 1);
    assert.strictEqual(dispatchedEvents[0].type, 'mouse_wheel');

    // 4. Mouse pointer touchpad movement calls preventDefault to stop page scroll
    dispatchedEvents.length = 0;
    const singleTouchStart = new dom.window.Event('touchstart', { bubbles: true, cancelable: true });
    singleTouchStart.touches = [{ clientX: 300, clientY: 300 }];
    videoWrapper.dispatchEvent(singleTouchStart);

    const singleTouchMove = new dom.window.Event('touchmove', { bubbles: true, cancelable: true });
    let singleMovePrevented = false;
    singleTouchMove.preventDefault = () => { singleMovePrevented = true; };
    singleTouchMove.touches = [{ clientX: 320, clientY: 310 }];
    videoWrapper.dispatchEvent(singleTouchMove);

    assert.strictEqual(singleMovePrevented, true, 'touchmove during remote mouse drag must call preventDefault()');
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(dispatchedEvents.some((e) => e.type === 'mouse_move'), 'touchpad drag must emit mouse_move');
  });

  test('Tap in mouse mode clicks at current cursor position without jumping coordinates', () => {
    const dom = new JSDOM(viewerHtmlContent, { url: 'http://localhost/' });
    const doc = dom.window.document;
    global.window = dom.window;
    global.document = doc;

    const dispatchedEvents = [];
    const videoWrapper = doc.getElementById('videoWrapper');
    const remoteVideo = doc.getElementById('remoteVideo');

    videoWrapper.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      width: 1000,
      height: 600,
      right: 1000,
      bottom: 600
    });
    Object.defineProperty(remoteVideo, 'videoWidth', { value: 1920, configurable: true });
    Object.defineProperty(remoteVideo, 'videoHeight', { value: 1080, configurable: true });

    const mobileCtrl = new MobileRemoteController({
      containerElement: videoWrapper,
      videoElement: remoteVideo,
      zoomController: null,
      sendControlInput: (event) => dispatchedEvents.push(event),
      isControlActive: () => true,
      releaseControl: () => {}
    });

    mobileCtrl.setMode('mouse');
    // Position cursor at specific location via dragging
    mobileCtrl.normX = 0.85;
    mobileCtrl.normY = 0.25;

    dispatchedEvents.length = 0;

    // User taps at completely different screen coordinates (e.g. 150, 500)
    const tapStart = new dom.window.Event('touchstart', { bubbles: true, cancelable: true });
    tapStart.touches = [{ clientX: 150, clientY: 500 }];
    videoWrapper.dispatchEvent(tapStart);

    const tapEnd = new dom.window.Event('touchend', { bubbles: true, cancelable: true });
    tapEnd.touches = [];
    tapEnd.changedTouches = [{ clientX: 150, clientY: 500 }];
    videoWrapper.dispatchEvent(tapEnd);

    // The cursor position must NOT have jumped
    assert.strictEqual(mobileCtrl.normX, 0.85, 'normX must remain unchanged after tap in mouse mode');
    assert.strictEqual(mobileCtrl.normY, 0.25, 'normY must remain unchanged after tap in mouse mode');

    // Only mouse_click must be emitted, no mouse_move
    assert.strictEqual(dispatchedEvents.length, 1);
    assert.strictEqual(dispatchedEvents[0].type, 'mouse_click');
    assert.strictEqual(dispatchedEvents[0].button, 'left');
  });

  test('Edge auto-pan drags zoomed-in view when cursor hits edge and screen edge has not been reached', () => {
    const dom = new JSDOM(viewerHtmlContent, { url: 'http://localhost/' });
    const doc = dom.window.document;
    global.window = dom.window;
    global.document = doc;

    const dispatchedEvents = [];
    const videoWrapper = doc.getElementById('videoWrapper');
    const remoteVideo = doc.getElementById('remoteVideo');

    videoWrapper.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      width: 1000,
      height: 600,
      right: 1000,
      bottom: 600
    });
    Object.defineProperty(remoteVideo, 'videoWidth', { value: 1000, configurable: true });
    Object.defineProperty(remoteVideo, 'videoHeight', { value: 600, configurable: true });

    let controlActive = true;
    const zoomCtrl = new ZoomController({
      containerElement: videoWrapper,
      targetElements: [remoteVideo],
      minScale: 1.0,
      maxScale: 4.0,
      isControlActive: () => controlActive
    });

    const mobileCtrl = new MobileRemoteController({
      containerElement: videoWrapper,
      videoElement: remoteVideo,
      zoomController: zoomCtrl,
      sendControlInput: (event) => dispatchedEvents.push(event),
      isControlActive: () => controlActive,
      releaseControl: () => {}
    });

    mobileCtrl.setMode('mouse');
    // Zoom in 2.0x
    zoomCtrl.setZoom(2.0, 500, 300);
    assert.strictEqual(zoomCtrl.scale, 2.0);

    // Initial state: panX is 0
    assert.strictEqual(zoomCtrl.panX, 0);

    // Position cursor near right edge of the visible container (e.g. screenRelX = 980)
    // At scale 2.0 and panX = 0, center is 500. normX = 0.95 gives screenRelX = 500 + (0.95 - 0.5)*1000*2 = 1400 (clamped/offscreen)
    mobileCtrl.normX = 0.95;
    mobileCtrl.normY = 0.5;

    // Simulate drag further to the right
    mobileCtrl.lastTouchX = 300;
    mobileCtrl.lastTouchY = 300;

    const dragMove = new dom.window.Event('touchmove', { bubbles: true, cancelable: true });
    dragMove.touches = [{ clientX: 320, clientY: 300 }]; // deltaX = +20 (moving right)
    videoWrapper.dispatchEvent(dragMove);

    // View must pan to the left (panX < 0) to pull right content into view
    assert.ok(zoomCtrl.panX < 0, `panX must be negative to reveal right content, got ${zoomCtrl.panX}`);

    // If normX is already 1.0 (screen edge of remote host has been reached)
    mobileCtrl.normX = 1.0;
    const prevPanX = zoomCtrl.panX;

    mobileCtrl.lastTouchX = 300;
    const dragAtEdge = new dom.window.Event('touchmove', { bubbles: true, cancelable: true });
    dragAtEdge.touches = [{ clientX: 320, clientY: 300 }]; // deltaX = +20
    videoWrapper.dispatchEvent(dragAtEdge);

    // Edge panning must not pan further because normX is at maximum (1.0)
    assert.strictEqual(zoomCtrl.panX, prevPanX, 'must not pan further right when remote desktop edge is reached');
  });

  test('Two-finger parallel vertical swipe scrolls remote desktop via mouse_wheel and keeps zoom scale unchanged', () => {
    const dom = new JSDOM(viewerHtmlContent, { url: 'http://localhost/' });
    const doc = dom.window.document;
    global.window = dom.window;
    global.document = doc;

    const dispatchedEvents = [];
    const videoWrapper = doc.getElementById('videoWrapper');
    const remoteVideo = doc.getElementById('remoteVideo');

    videoWrapper.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      width: 1000,
      height: 600,
      right: 1000,
      bottom: 600
    });

    let controlActive = true;
    const zoomCtrl = new ZoomController({
      containerElement: videoWrapper,
      targetElements: [remoteVideo],
      minScale: 1.0,
      maxScale: 4.0,
      isControlActive: () => controlActive
    });

    const mobileCtrl = new MobileRemoteController({
      containerElement: videoWrapper,
      videoElement: remoteVideo,
      zoomController: zoomCtrl,
      sendControlInput: (event) => dispatchedEvents.push(event),
      isControlActive: () => controlActive,
      releaseControl: () => {}
    });

    mobileCtrl.setMode('mouse');
    assert.strictEqual(zoomCtrl.scale, 1.0);

    // Two fingers touch down with 50px distance
    const startEvent = new dom.window.Event('touchstart', { bubbles: true, cancelable: true });
    startEvent.touches = [
      { clientX: 200, clientY: 200 },
      { clientX: 250, clientY: 200 }
    ];
    videoWrapper.dispatchEvent(startEvent);

    // Two fingers swipe DOWN together by 30px (parallel movement, distance stays ~50px)
    dispatchedEvents.length = 0;
    const moveEvent = new dom.window.Event('touchmove', { bubbles: true, cancelable: true });
    moveEvent.touches = [
      { clientX: 200, clientY: 230 },
      { clientX: 250, clientY: 230 }
    ];
    videoWrapper.dispatchEvent(moveEvent);

    // Must emit mouse_wheel event
    assert.ok(dispatchedEvents.some((e) => e.type === 'mouse_wheel'), 'parallel vertical swipe must emit mouse_wheel');

    // Zoom scale must remain at 1.0 (did NOT zoom in!)
    assert.strictEqual(zoomCtrl.scale, 1.0, 'parallel two-finger swipe must NOT change zoom scale');
  });

  test('Two-finger pinch with changing finger distance zooms view and does not dispatch mouse_wheel', () => {
    const dom = new JSDOM(viewerHtmlContent, { url: 'http://localhost/' });
    const doc = dom.window.document;
    global.window = dom.window;
    global.document = doc;

    const dispatchedEvents = [];
    const videoWrapper = doc.getElementById('videoWrapper');
    const remoteVideo = doc.getElementById('remoteVideo');

    videoWrapper.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      width: 1000,
      height: 600,
      right: 1000,
      bottom: 600
    });

    let controlActive = true;
    const zoomCtrl = new ZoomController({
      containerElement: videoWrapper,
      targetElements: [remoteVideo],
      minScale: 1.0,
      maxScale: 4.0,
      isControlActive: () => controlActive
    });

    const mobileCtrl = new MobileRemoteController({
      containerElement: videoWrapper,
      videoElement: remoteVideo,
      zoomController: zoomCtrl,
      sendControlInput: (event) => dispatchedEvents.push(event),
      isControlActive: () => controlActive,
      releaseControl: () => {}
    });

    mobileCtrl.setMode('mouse');
    assert.strictEqual(zoomCtrl.scale, 1.0);

    // Two fingers touch down with 50px distance
    const startEvent = new dom.window.Event('touchstart', { bubbles: true, cancelable: true });
    startEvent.touches = [
      { clientX: 200, clientY: 200 },
      { clientX: 250, clientY: 200 }
    ];
    videoWrapper.dispatchEvent(startEvent);

    // Two fingers spread apart significantly (distance increases from 50 to 110px)
    dispatchedEvents.length = 0;
    const moveEvent = new dom.window.Event('touchmove', { bubbles: true, cancelable: true });
    moveEvent.touches = [
      { clientX: 170, clientY: 200 },
      { clientX: 280, clientY: 200 }
    ];
    videoWrapper.dispatchEvent(moveEvent);

    // Must pinch zoom in (scale > 1.0)
    assert.ok(zoomCtrl.scale > 1.2, `pinch gesture must increase scale, got ${zoomCtrl.scale}`);

    // Must NOT emit mouse_wheel events
    assert.strictEqual(
      dispatchedEvents.filter((e) => e.type === 'mouse_wheel').length,
      0,
      'pinch-to-zoom must not emit mouse_wheel events'
    );
  });
});
