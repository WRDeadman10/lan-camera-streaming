import test from 'node:test';
import assert from 'node:assert/strict';
import { io as Client } from 'socket.io-client';
import { loadConfig } from '../src/server/config.js';
import { Logger } from '../src/server/logger.js';
import { createServer } from '../src/server/server.js';
import { setupSignaling } from '../src/server/signaling.js';
import { SuperAdminAuth } from '../src/server/super-admin.js';
import { VisitorLog } from '../src/server/visitor-log.js';

const Password = 'test-incantation';
const Pin = 'testpass';

function nextEvent(client, eventName, predicate = () => true) {
  return new Promise((resolve) => {
    const handler = (payload) => {
      if (predicate(payload)) {
        client.off(eventName, handler);
        resolve(payload);
      }
    };
    client.on(eventName, handler);
  });
}

function ask(client, eventName, payload) {
  return new Promise((resolve) => {
    client.emit(eventName, payload, resolve);
  });
}

async function withServer(env, run) {
  const config = loadConfig({ PORT: '3010', ACCESS_PIN: Pin, ...env });
  const logger = new Logger('error');
  const { httpServer } = createServer(config, logger);
  setupSignaling(httpServer, config, logger);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${httpServer.address().port}`;
  const clients = [];
  const connect = (path = '', auth = {}) => {
    const client = Client(`${url}${path}`, { auth, forceNew: true, reconnection: false });
    clients.push(client);
    return client;
  };
  const connectMember = async (payload) => {
    const client = connect();
    await nextEvent(client, 'connect');
    const response = await ask(client, 'room:join', { pin: Pin, ...payload });
    assert.equal(response.success, true, response.error);
    return client;
  };
  const connectAdmin = async () => {
    const admin = connect('/admin', { password: Password });
    const state = nextEvent(admin, 'admin:state');
    const { token } = await nextEvent(admin, 'admin:session');
    return { admin, token, state: await state };
  };
  try {
    await run({ url, connect, connectMember, connectAdmin });
  } finally {
    clients.forEach((client) => client.disconnect());
    await new Promise((resolve) => httpServer.close(resolve));
  }
}

test('SUPER_ADMIN_PASSWORD: empty switches the role off, a short one or the access PIN is refused', () => {
  assert.equal(loadConfig({ ACCESS_PIN: Pin }).superAdminPassword, '');
  assert.equal(loadConfig({ ACCESS_PIN: Pin, SUPER_ADMIN_PASSWORD: Password }).superAdminPassword, Password);
  assert.throws(() => loadConfig({ ACCESS_PIN: Pin, SUPER_ADMIN_PASSWORD: 'short' }), /SUPER_ADMIN_PASSWORD/);
  assert.throws(() => loadConfig({ ACCESS_PIN: 'the-same-text', SUPER_ADMIN_PASSWORD: 'the-same-text' }), /SUPER_ADMIN_PASSWORD/);
});

test('a session ends by logout and by age, and guessing locks the address out', () => {
  let now = 1000;
  const auth = new SuperAdminAuth(Password, null, () => now);
  const first = auth.login('10.0.0.1', Password);
  const second = auth.login('10.0.0.1', ` ${Password} `);
  assert.equal(first.ok, true);
  assert.equal(auth.isValid(first.token), true);
  auth.logout(first.token);
  assert.equal(auth.isValid(first.token), false);
  assert.equal(auth.isValid(second.token), true);
  now += 13 * 60 * 60 * 1000;
  assert.equal(auth.isValid(second.token), false);
  assert.equal(auth.isValid(undefined), false);

  let result = auth.login('10.0.0.2', 'wrong');
  assert.equal(result.code, 'WRONG_PASSWORD');
  for (let attempt = 0; attempt < 50 && result.code !== 'LOCKED_OUT'; attempt += 1) {
    result = auth.login('10.0.0.2', `wrong ${attempt}`);
  }
  assert.equal(result.code, 'LOCKED_OUT');
  assert.equal(auth.login('10.0.0.2', Password).ok, false, 'the right password does not help while locked out');
});

test('the visitor log counts pages only, puts the latest visitor first and forgets after a day', () => {
  let now = 0;
  const log = new VisitorLog(() => now);
  log.record('10.0.0.1', 'Firefox', '/');
  log.record('10.0.0.2', 'Chrome', '/viewer');
  log.record('10.0.0.1', 'Firefox', '/sender');
  log.record('10.0.0.1', 'Firefox', '/css/style.css');
  assert.deepEqual(log.list().map(({ address, page, visits }) => [address, page, visits]), [['10.0.0.1', 'sender', 2], ['10.0.0.2', 'viewer', 1]]);
  now = 25 * 60 * 60 * 1000;
  assert.deepEqual(log.list(), []);
});

test('the admin namespace refuses a missing or wrong password and is closed without configuration', async () => {
  await withServer({ SUPER_ADMIN_PASSWORD: Password }, async ({ connect }) => {
    const nobody = await nextEvent(connect('/admin'), 'connect_error');
    assert.equal(nobody.data.code, 'AUTH_REQUIRED');
    const wrong = await nextEvent(connect('/admin', { password: Pin }), 'connect_error');
    assert.equal(wrong.data.code, 'WRONG_PASSWORD');
    const forged = await nextEvent(connect('/admin', { token: 'forged' }), 'connect_error');
    assert.equal(forged.data.code, 'AUTH_REQUIRED');
  });
  await withServer({}, async ({ connect }) => {
    const refusal = await nextEvent(connect('/admin', { password: Password }), 'connect_error');
    assert.equal(refusal.data.code, 'NOT_CONFIGURED');
  });
});

test('the state shows rooms, members, idle connections and visitors; a normal connection has no admin actions', async () => {
  await withServer({ SUPER_ADMIN_PASSWORD: Password }, async ({ url, connect, connectMember, connectAdmin }) => {
    await fetch(`${url}/viewer`, { headers: { 'user-agent': 'TestBrowser' } });
    const sender = await connectMember({ roomId: 'dungeon', role: 'sender', displayName: 'Severus' });
    const viewer = await connectMember({ roomId: 'dungeon', role: 'viewer', displayName: 'Draco' });
    const idle = connect();
    await nextEvent(idle, 'connect');

    const { state } = await connectAdmin();
    assert.equal(state.rooms.length, 1);
    assert.equal(state.rooms[0].id, 'dungeon');
    assert.deepEqual(state.rooms[0].members.map(({ id, role, name }) => [id, role, name]), [[sender.id, 'sender', 'Severus'], [viewer.id, 'viewer', 'Draco']]);
    assert.deepEqual(state.idleConnections.map(({ id }) => id), [idle.id]);
    assert.ok(state.visitors.some((visitor) => visitor.userAgent === 'TestBrowser' && visitor.page === 'viewer'));
    assert.ok(state.activity.some((entry) => entry.type === 'joined' && entry.name === 'Draco'));

    viewer.emit('admin:close-room', { roomId: 'dungeon' });
    viewer.emit('admin:kick', { socketId: sender.id });
    await ask(viewer, 'chat:history', { roomId: 'dungeon' });
    assert.equal(sender.connected, true);
  });
});

test('kick removes one member and tells the page why; the others stay', async () => {
  await withServer({ SUPER_ADMIN_PASSWORD: Password }, async ({ connectMember, connectAdmin }) => {
    const sender = await connectMember({ roomId: 'dungeon', role: 'sender', displayName: 'Severus' });
    const viewer = await connectMember({ roomId: 'dungeon', role: 'viewer', displayName: 'Draco' });
    const { admin } = await connectAdmin();

    const expelled = nextEvent(viewer, 'room:expelled');
    const gone = nextEvent(viewer, 'disconnect');
    const updated = nextEvent(admin, 'admin:state', (state) => state.rooms.length === 1 && state.rooms[0].members.length === 1);
    assert.equal((await ask(admin, 'admin:kick', { socketId: viewer.id })).success, true);
    assert.deepEqual(await expelled, { reason: 'kicked', roomId: 'dungeon' });
    await gone;
    const { activity } = await updated;
    assert.equal(activity.filter((entry) => entry.name === 'Draco' && entry.type === 'kicked').length, 1);
    assert.equal(activity.some((entry) => entry.name === 'Draco' && entry.type === 'left'), false);
    assert.equal(sender.connected, true);
    assert.equal((await ask(admin, 'admin:kick', { socketId: 'unknown' })).success, false);
  });
});

test('closing a room throws everybody out, stops the background sender and removes the room', async () => {
  await withServer({ SUPER_ADMIN_PASSWORD: Password }, async ({ connectMember, connectAdmin }) => {
    const sender = await connectMember({ roomId: 'dungeon', role: 'sender' });
    const viewer = await connectMember({ roomId: 'dungeon', role: 'viewer' });
    const other = await connectMember({ roomId: 'tower', role: 'viewer' });
    const { admin } = await connectAdmin();

    const notices = [nextEvent(sender, 'room:expelled'), nextEvent(viewer, 'room:expelled'), nextEvent(sender, 'sender:evicted')];
    const updated = nextEvent(admin, 'admin:state', (state) => state.rooms.length === 1);
    assert.equal((await ask(admin, 'admin:close-room', { roomId: 'dungeon' })).success, true);
    const [toSender, toViewer] = await Promise.all(notices);
    assert.equal(toSender.reason, 'room-closed');
    assert.equal(toViewer.reason, 'room-closed');
    assert.equal((await updated).rooms[0].id, 'tower');
    assert.equal(other.connected, true);
    assert.equal((await ask(admin, 'admin:close-room', { roomId: 'dungeon' })).success, false);
  });
});

test('the super admin enters a room under the fixed name; a forged token gives no badge and no entry', async () => {
  await withServer({ SUPER_ADMIN_PASSWORD: Password }, async ({ connect, connectMember, connectAdmin }) => {
    const sender = await connectMember({ roomId: 'dungeon', role: 'sender' });
    const { admin, token } = await connectAdmin();
    const entry = await ask(admin, 'admin:enter-room', { roomId: 'dungeon' });
    assert.equal(entry.success, true);
    assert.equal(entry.accessPin, Pin);

    const roster = nextEvent(sender, 'room:participants', (payload) => payload.viewers.length === 2);
    await connectMember({ roomId: 'dungeon', role: 'viewer', displayName: 'Impostor', adminToken: 'forged' });
    await connectMember({ roomId: 'dungeon', role: 'viewer', displayName: 'Tom', adminToken: token });
    const { viewers } = await roster;
    assert.deepEqual(viewers.map(({ name, isSuperAdmin }) => [name, Boolean(isSuperAdmin)]), [['Impostor', false], ['Lord Voldemort', true]]);

    const intruder = connect();
    await nextEvent(intruder, 'connect');
    const refused = await ask(intruder, 'room:join', { roomId: 'dungeon', role: 'viewer', pin: 'wrong-pin', adminToken: 'forged' });
    assert.equal(refused.success, false);
  });
});

test('the super admin ends remote control and both sides learn it', async () => {
  await withServer({ SUPER_ADMIN_PASSWORD: Password }, async ({ connectMember, connectAdmin }) => {
    const sender = await connectMember({ roomId: 'dungeon', role: 'sender' });
    const viewer = await connectMember({ roomId: 'dungeon', role: 'viewer' });
    const enabled = await ask(sender, 'control:enable', { roomId: 'dungeon', enabled: true });
    assert.equal(enabled.success, true, enabled.error);
    const granted = await ask(viewer, 'control:request-lease', { roomId: 'dungeon', credential: enabled.sessionPin });
    assert.equal(granted.success, true, granted.error);

    const { admin, state } = await connectAdmin();
    assert.equal(state.rooms[0].hasController, true);
    const revoked = nextEvent(viewer, 'control:revoked');
    const left = nextEvent(sender, 'control:controller-left');
    assert.equal((await ask(admin, 'admin:end-control', { roomId: 'dungeon' })).success, true);
    assert.equal((await revoked).reason, 'revoked_by_admin');
    assert.equal((await left).controllerId, viewer.id);
    assert.equal((await ask(admin, 'admin:end-control', { roomId: 'dungeon' })).success, false);
  });
});

test('logout ends the session for every tab that uses it', async () => {
  await withServer({ SUPER_ADMIN_PASSWORD: Password }, async ({ connect, connectAdmin }) => {
    const { admin, token } = await connectAdmin();
    const secondTab = connect('/admin', { token });
    await nextEvent(secondTab, 'admin:state');
    const expired = nextEvent(secondTab, 'admin:session-expired');
    admin.emit('admin:logout');
    await expired;
    const refused = await nextEvent(connect('/admin', { token }), 'connect_error');
    assert.equal(refused.data.code, 'AUTH_REQUIRED');
  });
});
