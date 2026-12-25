/**
 * @file shared-ux.test.js
 * Behaviour shared by the pages: chat, dialogs, messages, the hub page and the stylesheet rules the page scripts rely on.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (file) => fs.readFileSync(path.resolve(__dirname, '../src/public', file), 'utf8');
const styleCss = read('css/style.css');

const openWindows = [];

function installPage(html, url = 'http://localhost:3000/viewer') {
  const { window } = new JSDOM(html, { url, pretendToBeVisual: true });
  openWindows.push(window);
  for (const [name, value] of Object.entries({ window, document: window.document, localStorage: window.localStorage })) {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
  return window;
}

Object.defineProperty(globalThis, 'fetch', { value: async () => ({ ok: false, status: 503 }), configurable: true, writable: true });
installPage('<!DOCTYPE html><body></body>');
const { ChatManager } = await import('../src/public/js/chat.js');
const ui = await import('../src/public/js/ui-utils.js');

after(() => {
  openWindows.forEach((window) => window.close());
});

const element = (id) => document.getElementById(id);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('Room chat', () => {
  let chat;
  let sent;

  beforeEach(() => {
    installPage('<!DOCTYPE html><body><div id="appShell"></div></body>');
    sent = [];
    chat = new ChatManager();
    chat.init();
    chat.socket = {
      id: 'sock_self',
      connected: true,
      emit: () => {},
      timeout: () => ({ emit: (event, payload, acknowledge) => sent.push({ event, payload, acknowledge }) })
    };
    chat.setRoom('room-1', 'viewer');
    chat.toggleDrawer(true);
  });

  const submit = (text) => {
    chat.elements.input.value = text;
    chat.submitMessage();
  };
  const notSentChips = () => [...document.querySelectorAll('.chat-bubble.system')].filter((chip) => /Not sent/.test(chip.textContent)).length;

  test('a message written while the connection is down stays in the field, is not queued and the user is told every time', () => {
    chat.socket.connected = false;
    submit('hello');
    chat.submitMessage();
    assert.equal(sent.length, 0);
    assert.equal(chat.elements.input.value, 'hello');
    assert.equal(notSentChips(), 2);
  });

  test('a refused or unanswered message keeps its text and can be sent again', () => {
    submit('hello');
    assert.equal(sent[0].event, 'chat:message');
    assert.equal(chat.elements.sendBtn.disabled, true, 'no second submit while waiting');
    sent[0].acknowledge(null, { success: false, error: 'Unauthorized: Not joined in a room.' });
    assert.equal(chat.elements.input.value, 'hello');
    assert.equal(chat.elements.sendBtn.disabled, false);
    chat.submitMessage();
    sent[1].acknowledge(new Error('operation has timed out'));
    assert.equal(chat.elements.input.value, 'hello');
    assert.equal(notSentChips(), 2);
  });

  test('a confirmed message clears the field, but not text typed in the meantime', () => {
    submit('one');
    sent[0].acknowledge(null, { success: true });
    assert.equal(chat.elements.input.value, '');
    submit('two');
    chat.elements.input.value = 'two and more';
    sent[1].acknowledge(null, { success: true });
    assert.equal(chat.elements.input.value, 'two and more');
    assert.equal(notSentChips(), 0);
  });

  test('an answer that arrives after leaving the room changes nothing', () => {
    submit('late');
    chat.setRoom(null);
    sent[0].acknowledge(new Error('operation has timed out'));
    assert.equal(chat.elements.sendBtn.disabled, true);
    assert.equal(notSentChips(), 0);
  });

  test('Escape in the name field closes only the name bar; a second Escape closes the chat and returns focus to its button', () => {
    const pressEscape = () => document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    chat.elements.btnEditName.click();
    pressEscape();
    assert.equal(chat.isOpen, true);
    assert.equal(chat.elements.nameEditBar.style.display, 'none');
    assert.equal(document.activeElement, chat.elements.btnEditName);
    pressEscape();
    assert.equal(chat.isOpen, false);
    assert.equal(document.activeElement, chat.elements.floatBtn);
  });

  test('closing the chat leaves the focus alone when it was elsewhere on the page', () => {
    document.activeElement.blur();
    chat.toggleDrawer(false);
    assert.equal(document.activeElement, document.body);
  });

  test('saving an empty name asks for one', () => {
    chat.elements.btnEditName.click();
    chat.elements.nameInput.value = '   ';
    chat.saveEditedName();
    assert.equal(chat.elements.nameInput.value, '');
    assert.equal(chat.elements.nameInput.placeholder, 'Enter a name');
    assert.equal(chat.elements.nameInput.classList.contains('shake-alert'), true);
  });

  test('a sender tab and a viewer tab of one browser are two people', () => {
    const message = { senderUserId: chat.userId, senderId: 'other-tab', senderName: 'Me', text: 'hi', timestamp: 1 };
    chat.appendMessage({ ...message, id: 'from-sender', senderRole: 'sender' });
    chat.appendMessage({ ...message, id: 'own-before-reconnect', senderRole: 'viewer' });
    assert.equal(element('from-sender').classList.contains('incoming'), true);
    assert.equal(element('own-before-reconnect').classList.contains('outgoing'), true);
  });

  test('the chat button names the number of unread messages', () => {
    chat.toggleDrawer(false);
    chat.appendMessage({ id: 'm1', senderId: 'x', senderName: 'A', text: 'hi', timestamp: 1 });
    assert.equal(chat.elements.floatBtn.getAttribute('aria-label'), 'Open Room Chat, 1 unread');
    chat.toggleDrawer(true);
    assert.equal(chat.elements.floatBtn.getAttribute('aria-label'), 'Open Room Chat');
  });
});

describe('Page helpers', () => {
  test('a dialog takes the focus, blocks the page behind it and gives the focus back', () => {
    installPage('<div id="appShell"><button id="opener"></button></div><button id="chatFloatingBtn"></button><div id="dialog" style="display: none;"><input id="field"></div>');
    element('opener').focus();
    ui.openModal(element('dialog'), element('field'));
    assert.equal(document.activeElement, element('field'));
    assert.equal(element('appShell').inert, true);
    assert.equal(element('chatFloatingBtn').inert, true);
    ui.openModal(element('dialog'), element('field'));
    ui.closeModal(element('dialog'));
    assert.equal(element('appShell').inert, false);
    assert.equal(element('chatFloatingBtn').inert, false);
    assert.equal(document.activeElement, element('opener'));
  });

  test('an open phone keyboard does not cover the buttons of a dialog', () => {
    installPage('<div id="appShell"></div><div id="dialog" style="display: none;"><input id="field"></div>');
    const viewport = new window.EventTarget();
    Object.assign(viewport, { height: window.innerHeight, offsetTop: 0, scale: 1 });
    window.visualViewport = viewport;
    const dialog = element('dialog');
    element('field').scrollIntoView = () => {};
    ui.openModal(dialog, element('field'));
    viewport.height = window.innerHeight - 300;
    viewport.offsetTop = 20;
    viewport.dispatchEvent(new window.Event('resize'));
    assert.deepEqual([dialog.style.top, dialog.style.height], ['20px', `${window.innerHeight - 300}px`]);
    viewport.height = window.innerHeight;
    viewport.dispatchEvent(new window.Event('resize'));
    assert.deepEqual([dialog.style.top, dialog.style.height], ['', '']);
    ui.closeModal(dialog);
    viewport.height = window.innerHeight - 300;
    viewport.dispatchEvent(new window.Event('resize'));
    assert.equal(dialog.style.height, '', 'a closed dialog no longer follows the keyboard');
  });

  test('a dialog that was moved into the fullscreen video container stays usable', () => {
    installPage('<div id="appShell"><div id="videoWrapper"><div id="dialog" style="display: none;"></div></div></div>');
    ui.openModal(element('dialog'));
    assert.equal(element('appShell').inert, false);
  });

  test('Show reveals a password field; a masked text field keeps its type', () => {
    installPage('<button id="b1">Show</button><input id="secret" type="password" class="pin-masked"><button id="b2">Show</button><input id="pin" type="text" class="pin-masked">');
    ui.setupPasswordToggle('b1', 'secret');
    ui.setupPasswordToggle('b2', 'pin');
    element('b1').click();
    element('b2').click();
    assert.deepEqual([element('secret').type, element('secret').className, element('b1').textContent], ['text', '', 'Hide']);
    assert.deepEqual([element('pin').type, element('pin').className], ['text', '']);
    element('b1').click();
    assert.deepEqual([element('secret').type, element('secret').className, element('b1').textContent], ['password', 'pin-masked', 'Show']);
  });

  test('an info message with a time limit goes away and does not take a later message with it', async () => {
    installPage('<div id="infoAlert"></div>');
    ui.showInfo('first', 20);
    ui.showInfo('second');
    await wait(50);
    assert.equal(element('infoAlert').textContent, 'second');
    ui.showInfo('third', 20);
    await wait(50);
    assert.equal(element('infoAlert').classList.contains('visible'), false);
  });

  test('the vitals bar tells a TURN relay from the zrok fallback', () => {
    installPage('<div id="streamVitalsBar"><span id="vitalPath"></span></div>');
    ui.updateVitals({ path: 'relay' });
    assert.equal(element('vitalPath').textContent, 'TURN Relay (0 B zrok)');
    ui.updateVitals({ path: 'tunnel-relay' });
    assert.equal(element('vitalPath').textContent, 'zrok Relay (Uses Quota)');
  });

  test('a snapshot without a picture is refused', () => {
    installPage('<div><video id="v"></video></div>');
    assert.equal(ui.captureFrameSnapshot(element('v')), false);
    assert.equal(document.querySelector('.snapshot-flash-overlay'), null);
  });

  test('share links carry the transport mode only for a fallback room', () => {
    installPage('<body></body>');
    assert.equal(new URL(ui.buildShareUrl('/viewer', { roomId: 'r', mode: 'tunnel-relay' })).searchParams.get('mode'), 'tunnel-relay');
    assert.equal(new URL(ui.buildShareUrl('/viewer', { roomId: 'r', mode: 'webrtc' })).searchParams.has('mode'), false);
  });
});

describe('Hub page', () => {
  async function openHub(url, lanUrl) {
    const page = installPage(read('index.html'), url);
    const script = page.document.querySelector('script[type="module"]:not([src])').textContent.replace(/^\s*import .*$/m, '');
    const fetchFake = async (target) => ({ ok: String(target).startsWith('/api/lan-info'), json: async () => ({ lanUrl, primaryLanIp: lanUrl ? '192.0.2.7' : null }) });
    new Function('window', 'document', 'fetch', 'copyTextToClipboard', 'initializeVersionBadge', script)(page, page.document, fetchFake, () => {}, async () => {});
    await wait(20);
  }

  test('warns that a phone camera cannot start from an http address, and keeps the QR code', async () => {
    await openHub('http://localhost:3000/', 'http://192.0.2.7:3000');
    assert.match(element('hubQrDesc').textContent, /only allow the camera on an https:\/\/ link/);
    assert.notEqual(element('hubQrWrapper').style.display, 'none');
  });

  test('shows the normal text for an https address and for a PC without a network', async () => {
    await openHub('https://localhost:3000/', 'https://192.0.2.7:3000');
    assert.match(element('hubQrDesc').textContent, /Scan with your phone camera/);
    await openHub('http://localhost:3000/', null);
    assert.match(element('hubQrDesc').textContent, /requires a reachable network address/);
    assert.equal(element('hubQrBadge').textContent, 'No network address');
  });
});

describe('Stylesheet', () => {
  const withStyles = (html) => installPage(html.replace(/<link rel="stylesheet"[^>]*>/, () => `<style>${styleCss}</style>`));

  test('Stop stays visible while the session setup is collapsed, also next to fields with an inline display', () => {
    const page = withStyles(read('sender.html'));
    element('sessionSetupCard').classList.add('setup-collapsed');
    const displayOf = (node) => page.getComputedStyle(node).display;
    const groups = [...element('setupFormBody').children];
    const actions = groups.find((group) => group.classList.contains('action-buttons-group'));
    assert.ok(actions.contains(element('btnStop')));
    assert.notEqual(displayOf(actions), 'none');
    for (const group of groups.filter((candidate) => candidate !== actions)) {
      group.style.display = 'block';
      assert.equal(displayOf(group), 'none');
    }
  });

  test('closed sheets and the closed chat drawer cannot be reached with Tab', () => {
    const page = withStyles('<link rel="stylesheet"><aside id="drawer" class="chat-drawer"></aside><div id="sheet" class="control-bottom-sheet"></div>');
    for (const id of ['drawer', 'sheet']) {
      assert.equal(page.getComputedStyle(element(id)).visibility, 'hidden');
      element(id).classList.add('open');
      assert.equal(page.getComputedStyle(element(id)).visibility, 'visible');
    }
  });
});
