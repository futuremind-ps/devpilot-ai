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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Poll until fn() returns a truthy value (automation hooks may be async). */
async function waitFor(fn, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(100);
  }
  assert.fail(`timed out waiting for ${label}; last=${JSON.stringify(last)}`);
}
async function makeUser(label) {
  const email = `${label}-${uniq()}@example.test`;
  const r = await req('POST', '/auth/register', { body: { name: label, email, password: 'correct-horse-battery' } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return { email, token: r.json.token, id: r.json.user.id };
}
/** Owner + member in one workspace with one project; outsider elsewhere. */
async function setup() {
  const owner = await makeUser('owner');
  const member = await makeUser('member');
  const outsider = await makeUser('outsider');
  const ws = await req('POST', '/workspaces', { token: owner.token, body: { name: 'Phase6 Co' } });
  assert.equal(ws.status, 201, JSON.stringify(ws.json));
  const wsId = ws.json.workspace.id;
  const add = await req('POST', `/workspaces/${wsId}/members`, { token: owner.token, body: { email: member.email, role: 'member' } });
  assert.ok([200, 201].includes(add.status), JSON.stringify(add.json));
  const proj = await req('POST', '/projects', { token: owner.token, body: { workspaceId: wsId, name: 'Apollo' } });
  assert.equal(proj.status, 201, JSON.stringify(proj.json));
  return { owner, member, outsider, wsId, projectId: proj.json.project.id };
}
async function makeChannel(token, wsId, body = {}) {
  const r = await req('POST', `/workspaces/${wsId}/channels`, { token, body: { name: `chan-${uniq()}`, ...body } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.channel;
}
async function makeTask(token, projectId, body = {}) {
  const r = await req('POST', '/tasks', { token, body: { projectId, title: `task-${uniq()}`, ...body } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.task;
}
async function makeAutomation(token, wsId, body) {
  const r = await req('POST', `/workspaces/${wsId}/automations`, { token, body });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.automation ?? r.json.rule;
}
async function executions(token, automationId) {
  const r = await req('GET', `/automations/${automationId}/executions`, { token });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.executions;
}
async function notifications(token, wsId) {
  const r = await req('GET', `/notifications?workspaceId=${wsId}`, { token });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.notifications;
}

test('channel + message + @email mention notification; edit/delete rules; viewer cannot post', async () => {
  const { owner, member, wsId, projectId } = await setup();
  const channel = await makeChannel(owner.token, wsId, { name: 'general', projectId, topic: 'team chat' });
  assert.equal(channel.type, 'public');
  assert.ok(channel.memberIds.includes(owner.id));
  assert.equal(channel.projectId, projectId);

  const list = await req('GET', `/workspaces/${wsId}/channels`, { token: member.token });
  assert.equal(list.status, 200);
  assert.ok(list.json.channels.some((c) => c.id === channel.id));

  const posted = await req('POST', `/channels/${channel.id}/messages`, {
    token: owner.token, body: { body: `hi @${member.email} please review` },
  });
  assert.equal(posted.status, 201, JSON.stringify(posted.json));
  assert.deepEqual(posted.json.message.mentions, [member.id]);
  const messageId = posted.json.message.id;

  const inbox = await notifications(member.token, wsId);
  assert.ok(inbox.some((n) => n.type === 'mention' && n.entityId === messageId), JSON.stringify(inbox));

  // Explicit mentions array also notifies.
  const second = await req('POST', `/channels/${channel.id}/messages`, {
    token: member.token, body: { body: 'on it', mentions: [owner.id], parentId: messageId },
  });
  assert.equal(second.status, 201, JSON.stringify(second.json));
  assert.equal(second.json.message.parentId, messageId);
  assert.ok((await notifications(owner.token, wsId)).some((n) => n.type === 'mention'));

  const messages = await req('GET', `/channels/${channel.id}/messages`, { token: member.token });
  assert.equal(messages.json.messages.length, 2);
  assert.ok(messages.json.messages[0].createdAt <= messages.json.messages[1].createdAt, 'ascending order');

  // Author-only edit; oversize body rejected.
  assert.equal((await req('PATCH', `/messages/${messageId}`, { token: member.token, body: { body: 'hijack' } })).status, 403);
  const edited = await req('PATCH', `/messages/${messageId}`, { token: owner.token, body: { body: 'hi team, please review' } });
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  assert.ok(edited.json.message.editedAt);
  assert.equal((await req('POST', `/channels/${channel.id}/messages`, {
    token: owner.token, body: { body: 'x'.repeat(4001) },
  })).status, 400);

  // Viewer reads but cannot post or create channels.
  const viewer = await makeUser('viewer');
  await req('POST', `/workspaces/${wsId}/members`, { token: owner.token, body: { email: viewer.email, role: 'viewer' } });
  assert.equal((await req('GET', `/channels/${channel.id}/messages`, { token: viewer.token })).status, 200);
  assert.equal((await req('POST', `/channels/${channel.id}/messages`, { token: viewer.token, body: { body: 'hello' } })).status, 403);
  assert.equal((await req('POST', `/workspaces/${wsId}/channels`, { token: viewer.token, body: { name: 'nope' } })).status, 403);

  // Update + delete channel: member cannot delete, owner can.
  const patched = await req('PATCH', `/channels/${channel.id}`, { token: owner.token, body: { topic: 'updated topic' } });
  assert.equal(patched.json.channel.topic, 'updated topic');
  assert.equal((await req('DELETE', `/channels/${channel.id}`, { token: member.token })).status, 403);
  assert.equal((await req('DELETE', `/channels/${channel.id}`, { token: owner.token })).status, 200);
  assert.equal((await req('GET', `/channels/${channel.id}`, { token: owner.token })).status, 404);
});

test('private channel invisible to non-member member (404 + list/search exclusion), visible after add', async () => {
  const { owner, member, outsider, wsId } = await setup();
  const priv = await makeChannel(owner.token, wsId, { name: 'secret-plans', type: 'private' });
  await req('POST', `/channels/${priv.id}/messages`, { token: owner.token, body: { body: 'the launchcode is hunter2' } });

  const memberList = await req('GET', `/workspaces/${wsId}/channels`, { token: member.token });
  assert.ok(!memberList.json.channels.some((c) => c.id === priv.id), 'private channel must not be listed');
  assert.equal((await req('GET', `/channels/${priv.id}`, { token: member.token })).status, 404);
  assert.equal((await req('GET', `/channels/${priv.id}/messages`, { token: member.token })).status, 404);
  assert.equal((await req('POST', `/channels/${priv.id}/messages`, { token: member.token, body: { body: 'peek' } })).status, 404);
  const search = await req('GET', `/workspaces/${wsId}/chat/search?q=launchcode`, { token: member.token });
  assert.equal(search.status, 200);
  assert.equal(search.json.messages.length, 0, 'search must not leak private messages');

  // Tenant isolation: outsider gets 404 everywhere.
  assert.equal((await req('GET', `/workspaces/${wsId}/channels`, { token: outsider.token })).status, 404);
  assert.equal((await req('GET', `/channels/${priv.id}`, { token: outsider.token })).status, 404);
  assert.equal((await req('GET', `/workspaces/${wsId}/chat/search?q=launchcode`, { token: outsider.token })).status, 404);
  assert.equal((await req('GET', `/workspaces/${wsId}/automations`, { token: outsider.token })).status, 404);

  // Adding the member grants access; non-workspace-member target rejected.
  assert.equal((await req('POST', `/channels/${priv.id}/members`, { token: owner.token, body: { userId: outsider.id } })).status, 400);
  const added = await req('POST', `/channels/${priv.id}/members`, { token: owner.token, body: { userId: member.id } });
  assert.ok([200, 201].includes(added.status), JSON.stringify(added.json));
  assert.ok(added.json.channel.memberIds.includes(member.id));
  const msgs = await req('GET', `/channels/${priv.id}/messages`, { token: member.token });
  assert.equal(msgs.status, 200);
  assert.equal(msgs.json.messages.length, 1);
});

test('direct channel reuse, self-DM rejected; reaction toggle + pin + search', async () => {
  const { owner, member, wsId } = await setup();
  const dm1 = await req('POST', `/workspaces/${wsId}/channels/direct`, { token: owner.token, body: { userId: member.id } });
  assert.ok([200, 201].includes(dm1.status), JSON.stringify(dm1.json));
  assert.equal(dm1.json.channel.type, 'direct');
  const dm2 = await req('POST', `/workspaces/${wsId}/channels/direct`, { token: member.token, body: { userId: owner.id } });
  assert.equal(dm2.json.channel.id, dm1.json.channel.id, 'same pair must reuse the DM channel');
  assert.equal((await req('POST', `/workspaces/${wsId}/channels/direct`, { token: owner.token, body: { userId: owner.id } })).status, 400);

  const channel = await makeChannel(owner.token, wsId, { name: 'random' });
  const posted = await req('POST', `/channels/${channel.id}/messages`, {
    token: owner.token, body: { body: 'Deploy window moved to Friday' },
  });
  const messageId = posted.json.message.id;

  const react = await req('POST', `/messages/${messageId}/reactions`, { token: member.token, body: { emoji: '👍' } });
  assert.ok([200, 201].includes(react.status), JSON.stringify(react.json));
  const aggregated = react.json.reactions ?? react.json.message.reactions;
  assert.deepEqual(aggregated, [{ emoji: '👍', userIds: [member.id] }]);
  const unreact = await req('POST', `/messages/${messageId}/reactions`, { token: member.token, body: { emoji: '👍' } });
  assert.deepEqual(unreact.json.reactions ?? unreact.json.message.reactions, [], 'second toggle removes reaction');

  const pin = await req('POST', `/messages/${messageId}/pin`, { token: member.token });
  assert.ok([200, 201].includes(pin.status), JSON.stringify(pin.json));
  assert.ok(pin.json.message.pinnedAt);
  const unpin = await req('POST', `/messages/${messageId}/pin`, { token: member.token });
  assert.equal(unpin.json.message.pinnedAt, null);

  const search = await req('GET', `/workspaces/${wsId}/chat/search?q=deploy%20window`, { token: member.token });
  assert.equal(search.status, 200);
  assert.ok(search.json.messages.some((m) => m.id === messageId), 'case-insensitive substring search');

  assert.equal((await req('DELETE', `/messages/${messageId}`, { token: member.token })).status, 403);
  assert.equal((await req('DELETE', `/messages/${messageId}`, { token: owner.token })).status, 200);
});

test('SSE stream receives message.created for workspace subscribers', async () => {
  const { owner, member, wsId } = await setup();
  const channel = await makeChannel(owner.token, wsId, { name: 'live' });
  const controller = new AbortController();
  const res = await fetch(`${base}/workspaces/${wsId}/chat/stream`, {
    headers: { authorization: `Bearer ${member.token}` },
    signal: controller.signal,
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  // Background pump: a single reader loop feeding `buffer` (racing read()
  // against a timeout would let the abandoned read swallow a chunk).
  const pump = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
      }
    } catch { /* aborted at test end */ }
  })();
  try {
    await waitFor(() => buffer.includes('ready') || null, 'SSE ready event');
    const posted = await req('POST', `/channels/${channel.id}/messages`, {
      token: owner.token, body: { body: 'live hello over sse' },
    });
    assert.equal(posted.status, 201);
    await waitFor(() => buffer.includes('message.created') || null, 'SSE message.created', 5000)
      .catch(() => assert.fail(`SSE buffer: ${buffer.slice(0, 500)}`));
    assert.ok(buffer.includes('live hello over sse'));
  } finally {
    controller.abort();
    await reader.cancel().catch(() => undefined);
    await pump;
  }
});

test('automation: task.created -> notify execution recorded; templates; validation; member cannot write rules', async () => {
  const { owner, member, wsId, projectId } = await setup();
  const templates = await req('GET', `/workspaces/${wsId}/automations/templates`, { token: owner.token });
  assert.equal(templates.status, 200, JSON.stringify(templates.json));
  assert.ok(templates.json.templates.length >= 4);
  for (const t of templates.json.templates) {
    assert.ok(t.name && t.trigger?.type && Array.isArray(t.actions) && t.actions.length >= 1);
  }

  const rule = await makeAutomation(owner.token, wsId, {
    name: 'notify member on task',
    trigger: { type: 'task.created' },
    actions: [{ type: 'notify', userId: member.id, message: 'New task: {{title}}' }],
  });
  assert.equal(rule.status, 'active');

  const task = await makeTask(owner.token, projectId, { title: 'Ship the thing' });
  const execs = await waitFor(async () => {
    const list = await executions(owner.token, rule.id);
    return list.length ? list : null;
  }, 'automation execution');
  assert.equal(execs[0].status, 'succeeded');
  assert.equal(execs[0].workflowId, rule.id);
  const inbox = await notifications(member.token, wsId);
  assert.ok(inbox.some((n) => n.type === 'automation' && n.body.includes('Ship the thing')), JSON.stringify(inbox));
  assert.ok(task.id);

  // Validation + RBAC: bad trigger 400; member has automation:read only.
  assert.equal((await req('POST', `/workspaces/${wsId}/automations`, {
    token: owner.token,
    body: { name: 'bad', trigger: { type: 'nope.nope' }, actions: [{ type: 'notify' }] },
  })).status, 400);
  assert.equal((await req('POST', `/workspaces/${wsId}/automations`, {
    token: member.token,
    body: { name: 'member rule', trigger: { type: 'task.created' }, actions: [{ type: 'notify' }] },
  })).status, 403);
  assert.equal((await req('GET', `/workspaces/${wsId}/automations`, { token: member.token })).status, 200);

  // Pause stops execution; delete removes the rule.
  const paused = await req('PATCH', `/automations/${rule.id}`, { token: owner.token, body: { status: 'paused' } });
  assert.equal((paused.json.automation ?? paused.json.rule).status, 'paused');
  assert.equal((await req('DELETE', `/automations/${rule.id}`, { token: owner.token })).status, 200);
  assert.equal((await req('GET', `/automations/${rule.id}`, { token: owner.token })).status, 404);
});

test('automation condition filtering: priority eq critical only', async () => {
  const { owner, wsId, projectId } = await setup();
  const rule = await makeAutomation(owner.token, wsId, {
    name: 'critical only',
    trigger: { type: 'task.created' },
    conditions: [{ field: 'priority', op: 'eq', value: 'critical' }],
    actions: [{ type: 'notify', message: 'Critical: {{title}}' }],
  });
  await makeTask(owner.token, projectId, { title: 'routine task', priority: 'medium' });
  await sleep(400);
  assert.equal((await executions(owner.token, rule.id)).length, 0, 'non-matching condition must not execute');

  await makeTask(owner.token, projectId, { title: 'urgent task', priority: 'critical' });
  const execs = await waitFor(async () => {
    const list = await executions(owner.token, rule.id);
    return list.length ? list : null;
  }, 'critical execution');
  assert.equal(execs.length, 1);
  assert.equal(execs[0].status, 'succeeded');
});

test('automation create_task action with interpolation; loop prevention bounds task.created chains', async () => {
  const { owner, wsId, projectId } = await setup();
  const followUp = await makeAutomation(owner.token, wsId, {
    name: 'critical follow-up',
    trigger: { type: 'task.created' },
    conditions: [{ field: 'priority', op: 'eq', value: 'critical' }],
    actions: [{ type: 'create_task', title: 'Follow up: {{title}}', priority: 'high', projectId }],
  });
  await makeTask(owner.token, projectId, { title: 'prod outage', priority: 'critical' });
  const tasks = await waitFor(async () => {
    const r = await req('GET', `/tasks?projectId=${projectId}`, { token: owner.token });
    return r.json.tasks.some((t) => t.title === 'Follow up: prod outage') ? r.json.tasks : null;
  }, 'automation-created task');
  const created = tasks.find((t) => t.title === 'Follow up: prod outage');
  assert.equal(created.priority, 'high');
  assert.equal(created.clientVisible, false);
  assert.equal((await executions(owner.token, followUp.id)).filter((e) => e.status === 'succeeded').length, 1);

  // Loop: unconditional task.created -> create_task must terminate (depth cap).
  const loop = await setup();
  const loopRule = await makeAutomation(loop.owner.token, loop.wsId, {
    name: 'loop rule',
    trigger: { type: 'task.created' },
    actions: [{ type: 'create_task', title: 'Loop {{title}}', projectId: loop.projectId }],
  });
  await makeTask(loop.owner.token, loop.projectId, { title: 'seed' });
  const loopExecs = await waitFor(async () => {
    const list = await executions(loop.owner.token, loopRule.id);
    return list.length >= 2 ? list : null;
  }, 'loop executions');
  await sleep(500); // let any (bounded) chain settle
  const settled = await executions(loop.owner.token, loopRule.id);
  assert.ok(settled.length <= 5, `executions must be bounded by depth cap, got ${settled.length}`);
  assert.ok(loopExecs.length >= 2, 'chain should have run more than once before the cap');
  const loopTasks = await req('GET', `/tasks?projectId=${loop.projectId}`, { token: loop.owner.token });
  assert.ok(loopTasks.json.tasks.length <= 6, `tasks must be bounded, got ${loopTasks.json.tasks.length}`);
});

test('overdue sweep emits task.overdue and records execution', async () => {
  const { owner, member, wsId, projectId } = await setup();
  const rule = await makeAutomation(owner.token, wsId, {
    name: 'overdue notify',
    trigger: { type: 'task.overdue' },
    actions: [{ type: 'notify', message: 'Overdue: {{title}}' }],
  });
  await makeTask(owner.token, projectId, { title: 'late report', dueDate: '2020-01-01' });
  await makeTask(owner.token, projectId, { title: 'future report', dueDate: '2999-01-01' });

  assert.equal((await req('POST', `/workspaces/${wsId}/automations/run-overdue`, { token: member.token })).status, 403);
  const sweep = await req('POST', `/workspaces/${wsId}/automations/run-overdue`, { token: owner.token });
  assert.ok([200, 201].includes(sweep.status), JSON.stringify(sweep.json));
  assert.ok(sweep.json.checked >= 2, JSON.stringify(sweep.json));
  assert.equal(sweep.json.emitted, 1);

  const execs = await waitFor(async () => {
    const list = await executions(owner.token, rule.id);
    return list.length ? list : null;
  }, 'overdue execution');
  assert.equal(execs[0].status, 'succeeded');
  const inbox = await notifications(owner.token, wsId);
  assert.ok(inbox.some((n) => n.type === 'automation' && n.body.includes('late report')), JSON.stringify(inbox));
});
