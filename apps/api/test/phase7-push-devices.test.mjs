import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../dist/create-app.js';

let app, base;
before(async () => {
  app = await createApp();
  await app.listen(0);
  base = `http://127.0.0.1:${app.getHttpServer().address().port}/api/v1`;
});
after(async () => { await app.close(); });

async function req(method, path, { token, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
const uniq = () => Math.random().toString(36).slice(2, 10);
async function makeUser(label) {
  const email = `${label}-${uniq()}@example.test`;
  const r = await req('POST', '/auth/register', { body: { name: label, email, password: 'correct-horse-battery' } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return { email, token: r.json.token, id: r.json.user.id };
}
const expoToken = (seed) => `ExponentPushToken[${seed}-${uniq()}-abcdefghij]`;

test('push devices require authentication (401)', async () => {
  const body = { token: expoToken('noauth'), platform: 'ios' };
  assert.equal((await req('POST', '/devices', { body })).status, 401);
  assert.equal((await req('GET', '/devices')).status, 401);
  assert.equal((await req('DELETE', '/devices/some-id')).status, 401);
  assert.equal((await req('GET', '/devices', { token: 'not-a-jwt' })).status, 401);
});

test('register + upsert updates in place; response never contains the token', async () => {
  const user = await makeUser('dev-owner');
  const token = expoToken('iphone');

  const created = await req('POST', '/devices', {
    token: user.token,
    body: { token, platform: 'ios', deviceName: 'iPhone 13 Pro Max' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const device = created.json.device;
  assert.ok(device.id);
  assert.equal(device.platform, 'ios');
  assert.equal(device.deviceName, 'iPhone 13 Pro Max');
  assert.ok(device.lastSeenAt && device.createdAt && device.updatedAt);
  assert.equal(device.token, undefined);
  assert.ok(!JSON.stringify(created.json).includes(token), 'raw token must not be returned');

  // Re-registering the same token updates the same device (no duplicate).
  const updated = await req('POST', '/devices', {
    token: user.token,
    body: { token, platform: 'ios', deviceName: 'Renamed iPhone' },
  });
  assert.equal(updated.status, 201, JSON.stringify(updated.json));
  assert.equal(updated.json.device.id, device.id);
  assert.equal(updated.json.device.deviceName, 'Renamed iPhone');
  assert.equal(updated.json.device.createdAt, device.createdAt);

  // ExpoPushToken[...] variant + web platform are accepted too.
  const web = await req('POST', '/devices', {
    token: user.token,
    body: { token: `ExpoPushToken[web-${uniq()}-abcdefghij]`, platform: 'web' },
  });
  assert.equal(web.status, 201, JSON.stringify(web.json));
  assert.equal(web.json.device.platform, 'web');
  assert.equal(web.json.device.deviceName, null);

  const list = await req('GET', '/devices', { token: user.token });
  assert.equal(list.status, 200);
  assert.equal(list.json.devices.length, 2);
  assert.ok(list.json.devices.every((d) => d.token === undefined));
  assert.ok(!JSON.stringify(list.json).includes(token), 'list must not leak the raw token');
});

test('list is owner-scoped; same token under another user transfers ownership', async () => {
  const alice = await makeUser('alice');
  const bob = await makeUser('bob');
  const sharedToken = expoToken('shared-phone');
  const aliceOnlyToken = expoToken('alice-tablet');

  const a1 = await req('POST', '/devices', { token: alice.token, body: { token: sharedToken, platform: 'android', deviceName: 'Shared phone' } });
  assert.equal(a1.status, 201, JSON.stringify(a1.json));
  const a2 = await req('POST', '/devices', { token: alice.token, body: { token: aliceOnlyToken, platform: 'ios' } });
  assert.equal(a2.status, 201, JSON.stringify(a2.json));

  // Bob sees none of Alice's devices.
  const bobList = await req('GET', '/devices', { token: bob.token });
  assert.equal(bobList.status, 200);
  assert.deepEqual(bobList.json.devices, []);

  // Bob signs in on the same phone and registers the same token:
  // ownership moves to Bob, device id is preserved, Alice keeps her tablet.
  const b1 = await req('POST', '/devices', { token: bob.token, body: { token: sharedToken, platform: 'android', deviceName: 'Bob phone' } });
  assert.equal(b1.status, 201, JSON.stringify(b1.json));
  assert.equal(b1.json.device.id, a1.json.device.id);
  assert.equal(b1.json.device.deviceName, 'Bob phone');

  const aliceList = await req('GET', '/devices', { token: alice.token });
  assert.deepEqual(aliceList.json.devices.map((d) => d.id), [a2.json.device.id]);
  const bobList2 = await req('GET', '/devices', { token: bob.token });
  assert.deepEqual(bobList2.json.devices.map((d) => d.id), [a1.json.device.id]);
  assert.ok(!JSON.stringify(bobList2.json).includes(sharedToken));
  assert.ok(!JSON.stringify(aliceList.json).includes(aliceOnlyToken));
});

test('delete: non-owner and unknown id get 404, owner succeeds', async () => {
  const owner = await makeUser('del-owner');
  const other = await makeUser('del-other');
  const created = await req('POST', '/devices', {
    token: owner.token,
    body: { token: expoToken('to-delete'), platform: 'android' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const id = created.json.device.id;

  assert.equal((await req('DELETE', `/devices/${id}`, { token: other.token })).status, 404);
  assert.equal((await req('DELETE', '/devices/does-not-exist', { token: owner.token })).status, 404);
  // Still there after the failed attempts.
  assert.equal((await req('GET', '/devices', { token: owner.token })).json.devices.length, 1);

  const deleted = await req('DELETE', `/devices/${id}`, { token: owner.token });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.json));
  assert.deepEqual(deleted.json, { deleted: true, id });
  assert.deepEqual((await req('GET', '/devices', { token: owner.token })).json.devices, []);
  assert.equal((await req('DELETE', `/devices/${id}`, { token: owner.token })).status, 404);
});

test('validation: bad token shape, platform, and deviceName are 400', async () => {
  const user = await makeUser('dev-validation');
  const badTokens = [
    undefined, '', 'not-a-token', 'ExponentPushToken[]', 'ExponentPushToken[has space inside]',
    'ExponentPushToken[unclosed', 'FCMToken[abcdefghij]', 42,
  ];
  for (const token of badTokens) {
    const r = await req('POST', '/devices', { token: user.token, body: { token, platform: 'ios' } });
    assert.equal(r.status, 400, `token=${JSON.stringify(token)} -> ${JSON.stringify(r.json)}`);
  }
  const good = expoToken('valid');
  assert.equal((await req('POST', '/devices', { token: user.token, body: { token: good } })).status, 400, 'missing platform');
  assert.equal((await req('POST', '/devices', { token: user.token, body: { token: good, platform: 'windows' } })).status, 400);
  assert.equal((await req('POST', '/devices', { token: user.token, body: { token: good, platform: 'IOS' } })).status, 400, 'platform is lowercase enum');
  assert.equal((await req('POST', '/devices', { token: user.token, body: { token: good, platform: 'ios', deviceName: 42 } })).status, 400);
  assert.equal((await req('POST', '/devices', { token: user.token, body: { token: good, platform: 'ios', deviceName: 'x'.repeat(121) } })).status, 400);
  // Nothing was registered by the rejected requests.
  assert.deepEqual((await req('GET', '/devices', { token: user.token })).json.devices, []);
});
