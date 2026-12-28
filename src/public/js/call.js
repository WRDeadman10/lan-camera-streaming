/**
 * @file call.js
 * Video call page. One screen, one colour per action; whatever changes the device of somebody else asks that person first.
 */

import { CallMedia } from './call-media.js';
import { CallPeers } from './call-peers.js';
import { describeMediaError, describeRequest, describeResult, describeWaiting } from './call-texts.js';
import { getSuperAdminToken } from './super-admin-session.js';
import { WakeLockController, copyToClipboard, isLocalHostname } from './ui-utils.js';

const NameStorageKey = 'lancam_call_name';
const NoticeDurationMs = 6000;
const FinalStatuses = ['done', 'declined', 'expired', 'failed', 'cancelled', 'left'];

const byId = (id) => document.getElementById(id);
const startScreen = byId('startScreen');
const callScreen = byId('callScreen');
const stage = byId('stage');
const waiting = byId('waiting');
const notice = byId('notice');
const question = byId('question');
const selfVideo = byId('selfVideo');

const media = new CallMedia();
const wakeLock = new WakeLockController();
const clientId = createRandomText(24);
const people = new Map(); // person id -> { id, name, media, isWatching, connection, request, elements }

let socket = null;
let peers = null;
let call = readCallFromLink();
let isInCall = false;
let isWatching = false; // super admin without camera and microphone
let audioContext = null;
let noticeTimer = null;
let openQuestion = null;

function createRandomText(length) {
  const letters = 'abcdefghjkmnpqrstuvwxyz23456789';
  return Array.from(crypto.getRandomValues(new Uint8Array(length)), (value) => letters[value % letters.length]).join('');
}

// The key stands behind the "#", which browsers never send to a server.
function readCallFromLink() {
  return {
    id: new URLSearchParams(window.location.search).get('call') || '',
    key: new URLSearchParams(window.location.hash.slice(1)).get('key') || '',
    pin: ''
  };
}

// Only a tab that was opened from the admin page has the token; the server checks it.
function isSuperAdmin() {
  return getSuperAdminToken() !== '';
}

function getCallLink() {
  return `${window.location.origin}/call?call=${encodeURIComponent(call.id)}#key=${encodeURIComponent(call.key)}`;
}

/* ---------- Messages ---------- */

function showNotice(text, durationMs = NoticeDurationMs) {
  clearTimeout(noticeTimer);
  notice.textContent = text;
  notice.hidden = text === '';
  if (text !== '' && durationMs > 0) {
    noticeTimer = setTimeout(() => showNotice(''), durationMs);
  }
}

function showStartScreen({ title = 'Video Call', message = '', buttonText = 'Start call' } = {}) {
  callScreen.hidden = true;
  startScreen.hidden = false;
  byId('startTitle').textContent = title;
  byId('startMessage').textContent = message;
  byId('startMessage').hidden = message === '';
  byId('startButtonText').textContent = buttonText;
  byId('startButton').disabled = false;
  byId('watchButton').disabled = false;
  byId('watchButton').hidden = !isSuperAdmin();
  byId('nameGroup').hidden = isSuperAdmin();
  byId('pinGroup').hidden = call.key !== '';
}

function playTone(frequencies) {
  if (!audioContext) {
    return;
  }
  frequencies.forEach((frequency, index) => {
    const startAt = audioContext.currentTime + index * 0.22;
    const oscillator = audioContext.createOscillator();
    const gain = audioContext.createGain();
    oscillator.frequency.value = frequency;
    gain.gain.setValueAtTime(0.25, startAt);
    gain.gain.exponentialRampToValueAtTime(0.001, startAt + 0.2);
    oscillator.connect(gain).connect(audioContext.destination);
    oscillator.start(startAt);
    oscillator.stop(startAt + 0.2);
  });
}

function speak(text) {
  if ('speechSynthesis' in window) {
    window.speechSynthesis.cancel();
    if (text) {
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = 'en';
      utterance.rate = 0.9;
      window.speechSynthesis.speak(utterance);
    }
  }
}

/* ---------- Server ---------- */

function request(eventName, payload = {}) {
  return new Promise((resolve) => {
    socket.timeout(10000).emit(eventName, payload, (err, answer) => {
      resolve(err ? { success: false, code: 'NO_ANSWER', error: 'The connection is slow. Please try again.' } : answer);
    });
  });
}

async function fetchIceServers() {
  try {
    const response = await fetch('/api/config');
    return (await response.json()).iceServers;
  } catch (err) {
    console.warn('Could not load the connection settings; using the defaults:', err);
    return undefined;
  }
}

function openSocket() {
  socket = io('/call', { forceNew: true });
  socket.on('connect', enterCall);
  socket.on('disconnect', (reason) => {
    closeQuestion();
    if (reason === 'io server disconnect') {
      endCall({ title: 'The call has ended', message: 'The connection was closed.', buttonText: 'Call again' });
    } else if (isInCall) {
      showNotice('The internet is gone. Trying again by itself…', 0);
    }
  });
  socket.on('connect_error', () => {
    showNotice('No connection. Trying again by itself…', 0);
    byId('startMessage').textContent = 'No connection. Trying again by itself…';
    byId('startMessage').hidden = false;
  });
  socket.on('call:joined', (person) => {
    addPerson(person);
    playTone([660, 880]);
    showNotice(`${person.name} is here.`);
  });
  socket.on('call:left', ({ id }) => {
    const person = people.get(id);
    if (person) {
      removePerson(id);
      showNotice(`${person.name} has left.`);
    }
  });
  socket.on('call:media', ({ id, media: state }) => {
    const person = people.get(id);
    if (person) {
      person.media = state;
      renderPerson(person);
    }
  });
  socket.on('call:expelled', ({ reason }) => endCall({
    title: 'The call has ended',
    message: reason === 'removed' ? 'The admin has removed you from the call.' : 'The admin has ended the call.',
    buttonText: 'Call again'
  }));
  socket.on('call:signal', (message) => {
    if (peers && people.has(message.fromId)) {
      peers.handleSignal(message);
    }
  });
  socket.on('call:request', showQuestion);
  socket.on('call:request-closed', ({ requestId }) => {
    if (openQuestion && openQuestion.requestId === requestId) {
      closeQuestion();
    }
  });
  socket.on('call:request-result', handleRequestResult);
}

// Runs at the start and after every lost connection; the server then knows this page under a new id.
async function enterCall() {
  const answer = await request('call:join', {
    callId: call.id,
    key: call.key,
    pin: call.pin,
    clientId,
    name: byId('nameInput').value,
    adminToken: getSuperAdminToken(),
    isWatching,
    media: media.getState()
  });
  if (!media.stream) {
    return; // hung up in the meantime
  }
  if (!answer.success) {
    if (answer.code === 'NO_ANSWER' && socket.connected) {
      enterCall();
      return;
    }
    if (answer.code === 'PIN_REQUIRED' || answer.code === 'INVALID_PIN') {
      call.key = '';
    }
    endCall({ message: answer.error });
    return;
  }

  isInCall = true;
  call = { id: answer.callId, key: answer.key, pin: '' };
  window.history.replaceState(null, '', getCallLink());
  startScreen.hidden = true;
  callScreen.hidden = false;
  showNotice('');
  peers.closeAll();
  [...people.keys()].forEach(removePerson);
  for (const person of answer.participants) {
    addPerson(person);
    peers.connect(person.id);
  }
}

/* ---------- Start and end ---------- */

async function startCall({ onlyWatch = false } = {}) {
  const button = byId('startButton');
  isWatching = onlyWatch;
  if (!isWatching && (!window.isSecureContext || !navigator.mediaDevices)) {
    showStartScreen({ message: 'The camera works only with a link that starts with "https". Please ask your family for that link.' });
    return;
  }
  button.disabled = true;
  byId('watchButton').disabled = true;
  byId('startButtonText').textContent = 'Please wait…';
  storeName(byId('nameInput').value.trim());
  call.pin = byId('pinInput').value;
  call.id = call.id || `family-${createRandomText(8)}`;

  // Sound may only be prepared while the button is being pressed.
  audioContext = audioContext || new AudioContext();
  audioContext.resume().catch(() => {});
  try {
    if (isWatching) {
      media.startWithoutDevices();
    } else {
      await media.start();
    }
  } catch (err) {
    console.warn('Camera and microphone did not start:', err);
    showStartScreen({ message: describeMediaError(err) });
    return;
  }

  peers = new CallPeers({
    iceServers: await fetchIceServers(),
    getLocalStream: () => media.stream,
    sendSignal: (targetId, message) => socket.emit('call:signal', { targetId, ...message }),
    onStream: showStream,
    onStateChange: (id, state) => {
      const person = people.get(id);
      if (person) {
        person.connection = state;
        renderPerson(person);
      }
    }
  });
  renderSelf();
  wakeLock.request().catch(() => {});
  openSocket();
}

function endCall(startScreenTexts) {
  isInCall = false;
  closeQuestion();
  if (socket) {
    socket.removeAllListeners();
    socket.disconnect();
    socket = null;
  }
  if (peers) {
    peers.closeAll();
    peers = null;
  }
  [...people.keys()].forEach(removePerson);
  media.stop();
  selfVideo.srcObject = null;
  wakeLock.release().catch(() => {});
  showNotice('');
  showStartScreen(startScreenTexts);
}

function storeName(name) {
  try {
    localStorage.setItem(NameStorageKey, name);
  } catch (err) {
    // Storage blocked: the name has to be typed again next time.
  }
}

function readStoredName() {
  try {
    return localStorage.getItem(NameStorageKey) || '';
  } catch (err) {
    return '';
  }
}

async function sendLink() {
  const url = getCallLink();
  if (navigator.share) {
    try {
      await navigator.share({ title: 'Video Call', text: 'Press the link, then press the green button.', url });
      return;
    } catch (err) {
      if (err.name === 'AbortError') {
        return;
      }
    }
  }
  const isCopied = await copyToClipboard(url);
  showNotice(isCopied ? 'The link is copied. Paste it into a message to your family.' : 'The link could not be copied.');
}

/* ---------- Own camera and microphone ---------- */

function renderSelf() {
  const state = media.getState();
  if (selfVideo.srcObject !== media.stream) {
    selfVideo.srcObject = media.stream;
  }
  byId('selfView').hidden = !state.hasCamera;
  byId('selfView').classList.toggle('is-mirrored', state.facing === 'user');
  byId('flipButton').disabled = !state.canFlip;
  byId('micButton').setAttribute('aria-pressed', String(!state.isMicOn));
  byId('micButton').disabled = !media.getAudioTrack();
  byId('micIcon').textContent = state.isMicOn ? '🎤' : '🔇';
  byId('micText').textContent = state.isMicOn ? 'Sound is on' : 'Sound is OFF';
}

function announceMedia() {
  renderSelf();
  if (socket && isInCall) {
    socket.emit('call:media', media.getState());
  }
}

/** @returns {Promise<boolean>} Whether the other camera is in use now */
async function flipOwnCamera() {
  byId('flipButton').disabled = true;
  let isFlipped = false;
  try {
    await media.flip();
    isFlipped = true;
  } catch (err) {
    console.warn('Could not change the camera:', err);
    showNotice('The camera could not be turned.');
  }
  // Also after a failure: the first camera was closed and opened again, which gives a new track.
  await sendCurrentCamera();
  return isFlipped;
}

async function sendCurrentCamera() {
  const track = media.getVideoTrack();
  if (peers && track) {
    await peers.replaceVideoTrack(track).catch((err) => console.warn('Could not send the new picture:', err));
  }
  announceMedia();
}

function setMicOn(isOn) {
  const isMicOn = media.setMicOn(isOn);
  announceMedia();
  return isMicOn === isOn;
}

/* ---------- Other people ---------- */

function createButton(className, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.addEventListener('click', onClick);
  return button;
}

function addPerson({ id, name, media: state, isWatching: isWatcher = false }) {
  removePerson(id);
  const person = { id, name, media: state, isWatching: isWatcher, connection: 'new', request: null, elements: null };
  const tile = document.createElement('article');
  tile.className = 'person';
  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  const status = document.createElement('div');
  status.className = 'person-status';
  const bar = document.createElement('div');
  bar.className = 'person-bar';
  const label = document.createElement('span');
  label.className = 'person-name';
  const flip = createButton('button-orange', () => askPerson(person, 'flip-camera'));
  const unmute = createButton('button-purple', () => askPerson(person, 'unmute'));
  bar.append(label, flip, unmute);
  tile.append(video, status, bar);
  person.elements = { tile, video, status, label, flip, unmute };
  people.set(id, person);
  if (!isWatcher) {
    stage.append(tile);
  }
  renderPerson(person);
  renderStage();
}

function removePerson(id) {
  const person = people.get(id);
  if (!person) {
    return;
  }
  people.delete(id);
  if (peers) {
    peers.remove(id);
  }
  person.elements.video.srcObject = null;
  person.elements.tile.remove();
  renderStage();
}

function renderStage() {
  const everybody = [...people.values()];
  const watchers = everybody.filter((person) => person.isWatching).map((person) => person.name);
  const visibleCount = everybody.length - watchers.length;
  stage.dataset.people = String(visibleCount);
  waiting.hidden = visibleCount > 0;
  byId('watchers').hidden = watchers.length === 0;
  byId('watchers').textContent = `👁 ${watchers.join(', ')} can see and hear this call.`;
}

function describeConnection(person) {
  if (person.connection === 'failed' || person.connection === 'disconnected') {
    return `The connection to ${person.name} is weak. Trying again by itself…`;
  }
  if (person.connection !== 'connected') {
    return `Connecting to ${person.name}…`;
  }
  return person.media.hasCamera ? '' : `${person.name} has no camera. You can talk.`;
}

function renderPerson(person) {
  const { status, label, flip, unmute } = person.elements;
  const statusText = describeConnection(person);
  status.textContent = statusText;
  status.hidden = statusText === '';
  label.textContent = person.media.isMicOn ? person.name : `🔇 ${person.name}`;
  flip.hidden = !person.media.canFlip;
  flip.textContent = person.request === 'flip-camera' ? 'Please wait…' : `Turn ${person.name}'s camera`;
  flip.disabled = person.request !== null;
  unmute.hidden = person.media.isMicOn;
  unmute.textContent = person.request === 'unmute' ? 'Please wait…' : `Ask ${person.name} for sound`;
  unmute.disabled = person.request !== null;
}

function showStream(id, stream) {
  const person = people.get(id);
  if (!person) {
    return;
  }
  const { video } = person.elements;
  if (video.srcObject !== stream) {
    video.srcObject = stream;
  }
  video.play().catch((err) => {
    if (err.name === 'NotAllowedError') {
      showNotice('Touch the screen once to hear the others.', 0);
      document.addEventListener('pointerdown', () => {
        showNotice('');
        video.play().catch(() => {});
      }, { once: true });
    }
  });
}

/* ---------- Asking and answering ---------- */

async function askPerson(person, kind) {
  person.request = kind;
  renderPerson(person);
  const answer = await request('call:ask', { targetId: person.id, kind });
  if (!answer.success) {
    person.request = null;
    renderPerson(person);
    showNotice(answer.error);
    return;
  }
  if (person.request === kind) { // a very quick answer can arrive first
    showNotice(describeWaiting(kind, person.name), 0);
  }
}

function handleRequestResult(result) {
  const person = people.get(result.targetId);
  if (!person) {
    return;
  }
  if (FinalStatuses.includes(result.status)) {
    person.request = null;
    renderPerson(person);
  }
  showNotice(describeResult(result, person.name));
}

function showQuestion(incoming) {
  openQuestion = incoming;
  const texts = describeRequest(incoming, media.getState());
  byId('questionTitle').textContent = texts.title;
  byId('questionDetail').textContent = texts.detail;
  callScreen.inert = true;
  question.hidden = false;
  // Not on a button: a key pressed by accident must not count as an answer.
  byId('questionTitle').tabIndex = -1;
  byId('questionTitle').focus();
  playTone([880, 660, 880]);
  if (navigator.vibrate) {
    navigator.vibrate([300, 150, 300]);
  }
  speak(texts.spoken);
}

function closeQuestion() {
  openQuestion = null;
  question.hidden = true;
  callScreen.inert = false;
  speak('');
}

async function answerQuestion(isAccepted) {
  const answered = openQuestion;
  if (!answered) {
    return;
  }
  closeQuestion();
  const answer = await request('call:answer', { requestId: answered.requestId, isAccepted });
  if (!isAccepted) {
    return;
  }
  if (!answer.success) {
    // Nothing happens without a question that is still open.
    showNotice(answer.error);
    return;
  }
  const isDone = answered.kind === 'flip-camera' ? await flipOwnCamera() : setMicOn(true);
  socket?.emit('call:answer-done', { requestId: answered.requestId, isDone });
}

/* ---------- Page ---------- */

byId('startForm').addEventListener('submit', (event) => {
  event.preventDefault();
  startCall();
});
byId('watchButton').addEventListener('click', () => startCall({ onlyWatch: true }));
byId('flipButton').addEventListener('click', flipOwnCamera);
byId('micButton').addEventListener('click', () => setMicOn(!media.getState().isMicOn));
byId('hangUpButton').addEventListener('click', () => endCall({ title: 'You have hung up', buttonText: 'Call again' }));
byId('inviteButton').addEventListener('click', sendLink);
byId('acceptButton').addEventListener('click', () => answerQuestion(true));
byId('declineButton').addEventListener('click', () => answerQuestion(false));

document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible' || !isInCall) {
    return;
  }
  try {
    if (await media.restoreCamera()) {
      await sendCurrentCamera();
    }
  } catch (err) {
    console.warn('Could not open the camera again:', err);
    showNotice('The camera has stopped. Hang up and press "Call again".', 0);
  }
});

byId('nameInput').value = readStoredName();
byId('localhostHint').hidden = !isLocalHostname(window.location.hostname);
showStartScreen();
