/**
 * @file admin.js
 * Super admin page ("Lord Voldemort"): shows every room, video call, member and visitor, enters and closes rooms and calls,
 * throws people out.
 */

import { showError, clearError, showToast, updateStatus, openModal, closeModal, setupPasswordToggle, buildShareUrl } from './ui-utils.js';
import { getSuperAdminToken, setSuperAdminToken } from './super-admin-session.js';
import { themeText } from './theme.js';

const ActionTimeoutMs = 8000;

const RefusalTexts = {
  WRONG_PASSWORD: themeText('Wrong password.'),
  NOT_CONFIGURED: 'This role is switched off. Set SUPER_ADMIN_PASSWORD in the .env file of the server and restart it.'
};

const PageLabels = {
  hub: themeText('Role selection'),
  sender: themeText('Sender page'),
  viewer: themeText('Viewer page'),
  call: 'Video call page',
  admin: themeText('Super admin page')
};

const adminGate = document.getElementById('adminGate');
const adminDashboard = document.getElementById('adminDashboard');
const adminPassword = document.getElementById('adminPassword');
const btnAdminLogin = document.getElementById('btnAdminLogin');
const btnAdminLogout = document.getElementById('btnAdminLogout');
const confirmModal = document.getElementById('adminConfirmModal');
const btnAdminConfirm = document.getElementById('btnAdminConfirm');

let socket = null;
let confirmedAction = null;
const renderedSections = new Map(); // container id -> what it shows, so an unchanged section keeps focus and selection

/** Names and addresses come from visitors, so every text is written with textContent. */
function createElement(tag, className, text) {
  const element = document.createElement(tag);
  if (className) {
    element.className = className;
  }
  if (text !== undefined) {
    element.textContent = text;
  }
  return element;
}

export function describeDevice(userAgent) {
  if (!userAgent) {
    return 'Native helper or script';
  }
  const systems = [[/Windows/, 'Windows'], [/Android/, 'Android'], [/iPhone|iPad/, 'iOS'], [/CrOS/, 'ChromeOS'], [/Mac OS X/, 'macOS'], [/Linux/, 'Linux']];
  const browsers = [[/Edg(e|A|iOS)?\//, 'Edge'], [/OPR\//, 'Opera'], [/SamsungBrowser\//, 'Samsung Internet'], [/Firefox\/|FxiOS\//, 'Firefox'], [/Chrome\/|CriOS\//, 'Chrome'], [/Safari\//, 'Safari']];
  const system = systems.find(([pattern]) => pattern.test(userAgent));
  const browser = browsers.find(([pattern]) => pattern.test(userAgent));
  if (!system && !browser) {
    return userAgent.slice(0, 40);
  }
  return [browser ? browser[1] : 'Unknown browser', system ? system[1] : 'unknown system'].join(' on ');
}

export function formatDuration(milliseconds) {
  const minutes = Math.max(0, Math.floor(milliseconds / 60000));
  if (minutes < 1) {
    return 'under a minute';
  }
  if (minutes < 60) {
    return `${minutes} min`;
  }
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} h ${minutes % 60} min` : `${Math.floor(hours / 24)} days`;
}

function formatAge(now, time) {
  return `${formatDuration(now - time)} ago`;
}

function sendAction(eventName, payload) {
  return new Promise((resolve) => {
    if (!socket || !socket.connected) {
      showToast('No connection to the server.', 'error');
      resolve(null);
      return;
    }
    socket.timeout(ActionTimeoutMs).emit(eventName, payload, (timeoutError, response) => {
      if (timeoutError || !response || !response.success) {
        showToast(response && response.error ? response.error : 'The server did not answer.', 'error');
        resolve(null);
        return;
      }
      resolve(response);
    });
  });
}

async function enterRoom(roomId) {
  const response = await sendAction('admin:enter-room', { roomId });
  if (!response) {
    return;
  }
  try {
    // Handed over through this tab's storage, which the new tab copies: a PIN in the address would stay in the history.
    sessionStorage.setItem('lancam_last_room', roomId);
    sessionStorage.setItem('lancam_last_pin', response.accessPin);
  } catch (err) {
    showToast('This browser blocks page storage; enter the PIN yourself.', 'warn');
  }
  const url = buildShareUrl('/viewer', { roomId, mode: response.mediaMode });
  if (!window.open(url, '_blank')) {
    window.location.href = url; // the browser blocked the new tab
  }
}

/** The new tab gets a copy of the session token (sessionStorage), so the call recognises the super admin. */
async function enterCall(callId) {
  const response = await sendAction('admin:enter-call', { callId });
  if (!response) {
    return;
  }
  const url = `/call?call=${encodeURIComponent(callId)}#key=${encodeURIComponent(response.key)}`;
  if (!window.open(url, '_blank')) {
    window.location.href = url; // the browser blocked the new tab
  }
}

function askToConfirm({ title, text, label, run }) {
  document.getElementById('adminConfirmTitle').textContent = title;
  document.getElementById('adminConfirmText').textContent = text;
  btnAdminConfirm.textContent = label;
  confirmedAction = run;
  openModal(confirmModal, document.getElementById('btnAdminCancel'));
}

function closeConfirm() {
  confirmedAction = null;
  closeModal(confirmModal);
}

/** The super admin has the name of the theme here, the one from the server is fixed. */
function getMemberName(member) {
  return member.isSuperAdmin ? themeText('Super Admin') : member.name;
}

function confirmKick(member) {
  const name = getMemberName(member) || describeDevice(member.userAgent);
  askToConfirm({
    title: themeText('Remove {0}?', name),
    text: 'The connection is cut at once. Whoever knows the Access PIN can come back by joining again.',
    label: themeText('Remove'),
    run: async () => {
      if (await sendAction('admin:kick', { socketId: member.id })) {
        showToast(themeText('{0} was removed.', name), 'success');
      }
    }
  });
}

function confirmCloseRoom(room) {
  askToConfirm({
    title: themeText('Close the room "{0}"?', room.id),
    text: `The stream ends and everybody in it (${room.members.length}) is thrown out, including external stream readers.`,
    label: themeText('Close room'),
    run: async () => {
      if (await sendAction('admin:close-room', { roomId: room.id })) {
        showToast(themeText('The room "{0}" was closed.', room.id), 'success');
      }
    }
  });
}

function confirmRemoveCaller(member) {
  const name = getMemberName(member);
  askToConfirm({
    title: themeText('Remove {0}?', name),
    text: 'This person leaves the video call at once. Whoever has the link of the call can join again.',
    label: themeText('Remove'),
    run: async () => {
      if (await sendAction('admin:kick-caller', { socketId: member.id })) {
        showToast(themeText('{0} was removed.', name), 'success');
      }
    }
  });
}

function confirmEndCall(call) {
  askToConfirm({
    title: `End the video call "${call.id}"?`,
    text: `Everybody in it (${call.members.length}) is disconnected. The link stays valid, so they can start again.`,
    label: 'End call',
    run: async () => {
      if (await sendAction('admin:end-call', { callId: call.id })) {
        showToast(`The video call "${call.id}" was ended.`, 'success');
      }
    }
  });
}

async function endControl(roomId) {
  if (await sendAction('admin:end-control', { roomId })) {
    showToast('Remote control was ended.', 'success');
  }
}

/** @param {string} key Identifies the button across renders, so it can keep the keyboard focus */
function createButton(key, label, className, onClick) {
  const button = createElement('button', `btn btn-sm ${className}`, label);
  button.type = 'button';
  button.dataset.key = key;
  button.addEventListener('click', onClick);
  return button;
}

function createTag(text, tone = '') {
  return createElement('span', `roster-tag ${tone}`.trim(), text);
}

function buildPersonRow({ title, tags = [], details, button = null }) {
  const row = createElement('div', 'admin-row');
  const content = createElement('div', 'admin-row-content');
  const heading = createElement('div', 'admin-row-title');
  heading.append(createElement('span', 'admin-row-name', title), ...tags);
  content.append(heading, createElement('div', 'admin-row-details', details.filter(Boolean).join(' · ')));
  row.append(content);
  if (button) {
    row.append(button);
  }
  return row;
}

function buildMemberRow(member, now) {
  const tags = [createTag(themeText(member.role === 'sender' ? 'Sender' : 'Viewer'), `roster-tag-${member.role}`)];
  if (member.isController) {
    tags.push(createTag('Controls the PC', 'roster-tag-control'));
  }
  if (member.isSuperAdmin) {
    tags.push(createTag(themeText('Admin'), 'roster-tag-admin'));
  }
  return buildPersonRow({
    title: getMemberName(member),
    tags,
    details: [describeDevice(member.userAgent), member.address, member.connectedAt ? `connected ${formatDuration(now - member.connectedAt)}` : ''],
    button: createButton(`kick-${member.id}`, themeText('Remove'), 'btn-secondary', () => confirmKick(member))
  });
}

function buildRoomCard(room, now) {
  const card = createElement('article', 'card admin-room');
  const header = createElement('div', 'admin-room-header');
  const heading = createElement('div', 'admin-row-content');
  heading.append(createElement('h3', 'admin-room-name', room.id));

  const readers = room.mjpegReaders + room.rtspReaders;
  heading.append(createElement('div', 'admin-row-details', [
    room.mediaMode === 'tunnel-relay' ? 'zrok relay' : 'WebRTC',
    room.isStudio ? 'studio' : '',
    `open ${formatDuration(now - room.createdAt)}`,
    themeText('{0} messages', room.chatMessages),
    readers > 0 ? `${room.mjpegReaders} MJPEG and ${room.rtspReaders} RTSP readers` : '',
    room.isControlEnabled ? 'remote control allowed' : ''
  ].filter(Boolean).join(' · ')));

  const buttons = createElement('div', 'admin-room-actions');
  buttons.append(createButton(`enter-${room.id}`, themeText('Enter room'), 'btn-primary', () => enterRoom(room.id)));
  if (room.hasController) {
    buttons.append(createButton(`control-${room.id}`, 'End remote control', 'btn-secondary', () => endControl(room.id)));
  }
  buttons.append(createButton(`close-${room.id}`, themeText('Close room'), 'btn-danger', () => confirmCloseRoom(room)));
  header.append(heading, buttons);

  const members = createElement('div', 'admin-list');
  members.append(...room.members.map((member) => buildMemberRow(member, now)));
  card.append(header, members);
  return card;
}

function describeCallerMedia({ hasCamera, isMicOn, facing }) {
  const camera = hasCamera ? `${facing === 'environment' ? 'back' : 'front'} camera` : 'no camera';
  return `${camera}, sound ${isMicOn ? 'on' : 'off'}`;
}

function buildCallCard(call, now) {
  const card = createElement('article', 'card admin-room');
  const header = createElement('div', 'admin-room-header');
  const heading = createElement('div', 'admin-row-content');
  heading.append(createElement('h3', 'admin-room-name', call.id), createElement('div', 'admin-row-details', `running for ${formatDuration(now - call.startedAt)}`));
  const buttons = createElement('div', 'admin-room-actions');
  buttons.append(
    createButton(`enter-call-${call.id}`, 'Join call', 'btn-primary', () => enterCall(call.id)),
    createButton(`end-call-${call.id}`, 'End call', 'btn-danger', () => confirmEndCall(call))
  );
  header.append(heading, buttons);

  const members = createElement('div', 'admin-list');
  members.append(...call.members.map((member) => buildPersonRow({
    title: getMemberName(member),
    tags: member.isSuperAdmin ? [createTag(themeText('Admin'), 'roster-tag-admin')] : [],
    details: [
      member.isWatching ? 'only watching' : describeCallerMedia(member.media),
      describeDevice(member.userAgent),
      member.address,
      member.connectedAt ? `connected ${formatDuration(now - member.connectedAt)}` : ''
    ],
    button: createButton(`kick-caller-${member.id}`, themeText('Remove'), 'btn-secondary', () => confirmRemoveCaller(member))
  })));
  card.append(header, members);
  return card;
}

function buildKeptOutRow(entry, now) {
  return buildPersonRow({
    title: entry.name || describeDevice(entry.userAgent),
    tags: [createTag(themeText(entry.role === 'sender' ? 'Sender' : 'Viewer'), `roster-tag-${entry.role}`)],
    details: [`"${entry.roomId}"`, describeDevice(entry.userAgent), entry.address, `${entry.attempts} attempts since ${formatDuration(now - entry.expelledAt)}`],
    button: createButton(`let-in-${entry.id}`, 'Let in', 'btn-secondary', () => sendAction('admin:let-in', { id: entry.id }))
  });
}

function buildIdleRow(connection, now) {
  return buildPersonRow({
    title: describeDevice(connection.userAgent),
    details: [connection.address, `connected ${formatDuration(now - connection.connectedAt)}`],
    button: createButton(`kick-${connection.id}`, themeText('Remove'), 'btn-secondary', () => confirmKick(connection))
  });
}

function buildVisitorRow(visitor, now) {
  return buildPersonRow({
    title: describeDevice(visitor.userAgent),
    details: [visitor.address, PageLabels[visitor.page], `${visitor.visits} page ${visitor.visits === 1 ? 'view' : 'views'}`, formatAge(now, visitor.lastSeenAt)]
  });
}

function describeActivity(entry) {
  const name = entry.name || 'Somebody';
  const texts = {
    joined: themeText('{0} joined "{1}"', name, entry.roomId),
    left: `${name} left "${entry.roomId}"`,
    kicked: themeText('{0} was removed from "{1}"', name, entry.roomId),
    'room-closed': themeText('The room "{0}" was closed by the super admin', entry.roomId),
    'control-ended': `Remote control was ended in "${entry.roomId}"`,
    'call-joined': `${name} joined the video call "${entry.roomId}"`,
    'call-left': `${name} left the video call "${entry.roomId}"`,
    'call-kicked': `${name} was removed from the video call "${entry.roomId}"`,
    'call-ended': themeText('The video call "{0}" was ended by the super admin', entry.roomId),
    'admin-login': themeText('The super admin logged in'),
    'admin-refused': themeText('Login with a wrong password')
  };
  return texts[entry.type] || entry.type;
}

function buildActivityRow(entry, now) {
  return buildPersonRow({
    title: describeActivity(entry),
    details: [entry.role ? themeText(entry.role === 'sender' ? 'Sender' : 'Viewer') : '', entry.address, formatAge(now, entry.at)]
  });
}

function renderSection(containerId, elements, emptyText) {
  const container = document.getElementById(containerId);
  const content = elements.length > 0 ? elements : [createElement('div', 'roster-empty', emptyText)];
  const signature = content.map((element) => element.outerHTML).join('');
  if (renderedSections.get(containerId) === signature) {
    return;
  }
  renderedSections.set(containerId, signature);
  const focusedKey = container.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  container.replaceChildren(...content);
  if (focusedKey) {
    const button = Array.from(container.querySelectorAll('[data-key]')).find((element) => element.dataset.key === focusedKey);
    if (button) {
      button.focus();
    }
  }
}

function renderState(state) {
  const { server, rooms, calls, idleConnections, keptOut, visitors, activity } = state;
  const members = rooms.flatMap((room) => room.members);
  const stats = [
    [themeText('Rooms'), rooms.length],
    [themeText('Senders'), members.filter((member) => member.role === 'sender').length],
    [themeText('Viewers'), members.filter((member) => member.role === 'viewer').length],
    ['People in calls', calls.reduce((sum, call) => sum + call.members.length, 0)],
    ['Stream readers', rooms.reduce((sum, room) => sum + room.mjpegReaders + room.rtspReaders, 0)],
    ['Visitors (24 h)', visitors.length],
    ['Uptime', formatDuration(server.uptimeSeconds * 1000)],
    ['Memory', `${server.memoryMb} MB`]
  ];
  renderSection('adminStats', stats.map(([label, value]) => {
    const tile = createElement('div', 'card admin-stat');
    tile.append(createElement('span', 'admin-stat-value', String(value)), createElement('span', 'vital-label', label));
    return tile;
  }), '');

  document.getElementById('adminRoomCount').textContent = String(rooms.length);
  document.getElementById('adminIdleCount').textContent = String(idleConnections.length);
  document.getElementById('adminVisitorCount').textContent = String(visitors.length);
  renderSection('adminRooms', rooms.map((room) => buildRoomCard(room, server.now)), themeText('No room is open. One appears here as soon as somebody starts streaming or joins.'));
  document.getElementById('adminCallCount').textContent = String(calls.length);
  renderSection('adminCalls', calls.map((call) => buildCallCard(call, server.now)), 'Nobody is in a video call.');
  document.getElementById('adminKeptOutCard').hidden = keptOut.length === 0;
  document.getElementById('adminKeptOutCount').textContent = String(keptOut.length);
  renderSection('adminKeptOut', keptOut.map((entry) => buildKeptOutRow(entry, server.now)), 'Nobody.');
  renderSection('adminIdle', idleConnections.map((connection) => buildIdleRow(connection, server.now)), 'Nobody.');
  renderSection('adminVisitors', visitors.map((visitor) => buildVisitorRow(visitor, server.now)), 'Nobody yet.');
  renderSection('adminActivity', activity.map((entry) => buildActivityRow(entry, server.now)), 'Nothing yet.');
}

function showGate(message) {
  closeConfirm();
  adminDashboard.hidden = true;
  btnAdminLogout.hidden = true;
  adminGate.hidden = false;
  btnAdminLogin.disabled = false;
  updateStatus('disconnected', 'Locked');
  if (message) {
    showError(message);
  }
  adminPassword.focus();
}

function showDashboard() {
  clearError();
  adminPassword.value = '';
  adminGate.hidden = true;
  adminDashboard.hidden = false;
  btnAdminLogout.hidden = false;
  updateStatus('live', themeText('Signed in'));
}

function endLocalSession(message) {
  setSuperAdminToken('');
  if (socket) {
    socket.off();
    socket.disconnect();
    socket = null;
  }
  showGate(message);
}

/** @param {{ token?: string, password?: string }} credentials */
function connect(credentials) {
  if (socket) {
    socket.off();
    socket.disconnect();
  }
  let password = credentials.password || '';
  btnAdminLogin.disabled = true;
  updateStatus('connecting', 'Connecting...');

  // The function is asked again for every reconnect: by then the token of the running session replaces the password.
  socket = io('/admin', { forceNew: true, auth: (done) => done(password ? { password } : { token: getSuperAdminToken() }) });

  socket.on('admin:session', ({ token }) => {
    password = '';
    setSuperAdminToken(token);
    showDashboard();
  });
  socket.on('admin:state', renderState);
  socket.on('admin:session-expired', () => endLocalSession(themeText('Your session has ended. Log in again.')));
  socket.on('disconnect', () => updateStatus('connecting', 'Connection lost - reconnecting...'));
  socket.on('connect_error', (err) => {
    if (!err.data) {
      btnAdminLogin.disabled = false;
      updateStatus('connecting', 'Server not reachable - retrying...');
      return;
    }
    const { code, retryAfterSeconds } = err.data;
    const message = code === 'LOCKED_OUT'
      ? `Too many wrong passwords. Wait ${retryAfterSeconds} seconds.`
      : RefusalTexts[code];
    endLocalSession(message || '');
  });
}

document.getElementById('adminLoginForm').addEventListener('submit', (event) => {
  event.preventDefault();
  clearError();
  const password = adminPassword.value.trim();
  if (!password) {
    showError('Enter the password.');
    adminPassword.focus();
    return;
  }
  connect({ password });
});

btnAdminLogout.addEventListener('click', () => {
  if (socket) {
    socket.emit('admin:logout');
  }
  endLocalSession('');
});

btnAdminConfirm.addEventListener('click', () => {
  const run = confirmedAction;
  closeConfirm();
  if (run) {
    run();
  }
});
document.getElementById('btnAdminCancel').addEventListener('click', closeConfirm);
confirmModal.addEventListener('click', (event) => {
  if (event.target === confirmModal) {
    closeConfirm();
  }
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    closeConfirm();
  }
});

setupPasswordToggle('btnToggleAdminPassword', 'adminPassword');

// Also without a token: the answer tells whether the role is switched on at all.
connect({ token: getSuperAdminToken() });
