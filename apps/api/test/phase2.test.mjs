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
/** Owner + member in one workspace with one project. */
async function setup() {
  const owner = await makeUser('owner');
  const member = await makeUser('member');
  const outsider = await makeUser('outsider');
  const ws = await req('POST', '/workspaces', { token: owner.token, body: { name: 'Phase2 Co' } });
  const wsId = ws.json.workspace.id;
  await req('POST', `/workspaces/${wsId}/members`, { token: owner.token, body: { email: member.email, role: 'member' } });
  const proj = await req('POST', '/projects', { token: owner.token, body: { workspaceId: wsId, name: 'Apollo' } });
  return { owner, member, outsider, wsId, projectId: proj.json.project.id };
}
async function makeTask(token, projectId, body = {}) {
  const r = await req('POST', '/tasks', { token, body: { projectId, title: `task-${uniq()}`, ...body } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.task;
}

test('sprints + milestones CRUD, task linking, counts, validation', async () => {
  const { owner, outsider, projectId } = await setup();
  const sp = await req('POST', `/projects/${projectId}/sprints`, { token: owner.token, body: { name: 'Sprint 1', goal: 'MVP', status: 'active', startDate: '2027-01-04', endDate: '2027-01-18' } });
  assert.equal(sp.status, 201, JSON.stringify(sp.json));
  const sprintId = sp.json.sprint.id;
  const badDates = await req('POST', `/projects/${projectId}/sprints`, { token: owner.token, body: { name: 'Bad', startDate: '2027-02-01', endDate: '2027-01-01' } });
  assert.equal(badDates.status, 400);
  const ms = await req('POST', `/projects/${projectId}/milestones`, { token: owner.token, body: { name: 'Launch', dueDate: '2027-03-01' } });
  assert.equal(ms.status, 201);
  const task = await makeTask(owner.token, projectId, { sprintId, milestoneId: ms.json.milestone.id, dueDate: '2020-01-01' });
  assert.equal(task.sprintId, sprintId);
  assert.equal(task.version, 1);
  const list = await req('GET', `/projects/${projectId}/sprints`, { token: owner.token });
  assert.equal(list.json.sprints[0].taskCount, 1);
  assert.equal(list.json.sprints[0].doneCount, 0);
  const patched = await req('PATCH', `/sprints/${sprintId}`, { token: owner.token, body: { status: 'completed' } });
  assert.equal(patched.json.sprint.status, 'completed');
  const msPatch = await req('PATCH', `/milestones/${ms.json.milestone.id}`, { token: owner.token, body: { status: 'completed' } });
  assert.equal(msPatch.json.milestone.status, 'completed');
  // Cross-tenant: outsider sees nothing (404, no leak)
  assert.equal((await req('GET', `/projects/${projectId}/sprints`, { token: outsider.token })).status, 404);
  assert.equal((await req('PATCH', `/sprints/${sprintId}`, { token: outsider.token, body: { name: 'x' } })).status, 404);
  assert.equal((await req('DELETE', `/milestones/${ms.json.milestone.id}`, { token: outsider.token })).status, 404);
  // Sprint from another project is rejected on task create
  const other = await setup();
  const foreign = await req('POST', '/tasks', { token: owner.token, body: { projectId, title: 'x', sprintId: (await req('POST', `/projects/${other.projectId}/sprints`, { token: other.owner.token, body: { name: 'Foreign' } })).json.sprint.id } });
  assert.equal(foreign.status, 400);
  // Delete sprint unlinks tasks
  assert.equal((await req('DELETE', `/sprints/${sprintId}`, { token: owner.token })).status, 200);
  const after = await req('GET', `/tasks/${task.id}`, { token: owner.token });
  assert.equal(after.json.task.sprintId, null);
});

test('labels CRUD + task labelIds + duplicate rejection + filter', async () => {
  const { owner, outsider, wsId, projectId } = await setup();
  const label = await req('POST', `/workspaces/${wsId}/labels`, { token: owner.token, body: { name: 'bug', color: '#EF4444' } });
  assert.equal(label.status, 201, JSON.stringify(label.json));
  const labelId = label.json.label.id;
  assert.equal((await req('POST', `/workspaces/${wsId}/labels`, { token: owner.token, body: { name: 'BUG' } })).status, 409);
  const task = await makeTask(owner.token, projectId, { labelIds: [labelId] });
  assert.deepEqual(task.labelIds, [labelId]);
  await makeTask(owner.token, projectId);
  const filtered = await req('GET', `/tasks?projectId=${projectId}&labelId=${labelId}`, { token: owner.token });
  assert.equal(filtered.json.tasks.length, 1);
  assert.equal((await req('GET', `/workspaces/${wsId}/labels`, { token: outsider.token })).status, 404);
  assert.equal((await req('DELETE', `/labels/${labelId}`, { token: owner.token })).status, 200);
  const after = await req('GET', `/tasks/${task.id}`, { token: owner.token });
  assert.deepEqual(after.json.task.labelIds, []);
});

test('kanban move: position order, version bump, stale version 409', async () => {
  const { owner, projectId } = await setup();
  const a = await makeTask(owner.token, projectId, { title: 'A' });
  const b = await makeTask(owner.token, projectId, { title: 'B' });
  const c = await makeTask(owner.token, projectId, { title: 'C' });
  assert.ok(a.position < b.position && b.position < c.position, 'append order by position');
  // Move C between A and B
  const mid = (a.position + b.position) / 2;
  const moved = await req('POST', `/tasks/${c.id}/move`, { token: owner.token, body: { status: 'todo', position: mid, version: c.version } });
  assert.equal(moved.status, 201, JSON.stringify(moved.json));
  assert.equal(moved.json.task.version, c.version + 1);
  const list = await req('GET', `/tasks?projectId=${projectId}`, { token: owner.token });
  assert.deepEqual(list.json.tasks.map((t) => t.title), ['A', 'C', 'B']);
  // Stale version rejected
  const stale = await req('POST', `/tasks/${c.id}/move`, { token: owner.token, body: { status: 'done', position: 1, version: c.version } });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error.code, 'version_conflict');
  // Move across columns with fresh version
  const done = await req('POST', `/tasks/${c.id}/move`, { token: owner.token, body: { status: 'done', position: 1000, version: moved.json.task.version } });
  assert.equal(done.json.task.status, 'done');
  // PATCH with stale version also conflicts
  assert.equal((await req('PATCH', `/tasks/${a.id}`, { token: owner.token, body: { title: 'A2', version: 99 } })).status, 409);
});

test('comments: create/list, author-or-admin delete, viewer cannot comment', async () => {
  const { owner, member, outsider, wsId, projectId } = await setup();
  const viewer = await makeUser('viewer');
  await req('POST', `/workspaces/${wsId}/members`, { token: owner.token, body: { email: viewer.email, role: 'viewer' } });
  const task = await makeTask(owner.token, projectId, { assigneeId: member.id });
  const comment = await req('POST', `/tasks/${task.id}/comments`, { token: member.token, body: { body: 'on it' } });
  assert.equal(comment.status, 201, JSON.stringify(comment.json));
  assert.equal(comment.json.comment.authorName, 'member');
  const list = await req('GET', `/tasks/${task.id}/comments`, { token: owner.token });
  assert.equal(list.json.comments.length, 1);
  assert.equal((await req('POST', `/tasks/${task.id}/comments`, { token: viewer.token, body: { body: 'hi' } })).status, 403);
  assert.equal((await req('GET', `/tasks/${task.id}/comments`, { token: outsider.token })).status, 404);
  // Member cannot delete owner's comment; owner (admin) can delete member's
  const ownerComment = await req('POST', `/tasks/${task.id}/comments`, { token: owner.token, body: { body: 'note' } });
  assert.equal((await req('DELETE', `/comments/${ownerComment.json.comment.id}`, { token: member.token })).status, 403);
  assert.equal((await req('DELETE', `/comments/${comment.json.comment.id}`, { token: owner.token })).status, 200);
});

test('dependencies: add/list/delete, self 400, duplicate 409, cycle 409, cross-tenant 404', async () => {
  const { owner, outsider, projectId } = await setup();
  const a = await makeTask(owner.token, projectId, { title: 'A' });
  const b = await makeTask(owner.token, projectId, { title: 'B' });
  const c = await makeTask(owner.token, projectId, { title: 'C' });
  assert.equal((await req('POST', `/tasks/${a.id}/dependencies`, { token: owner.token, body: { dependsOnId: a.id } })).status, 400);
  const dep = await req('POST', `/tasks/${a.id}/dependencies`, { token: owner.token, body: { dependsOnId: b.id } });
  assert.equal(dep.status, 201, JSON.stringify(dep.json));
  assert.equal((await req('POST', `/tasks/${a.id}/dependencies`, { token: owner.token, body: { dependsOnId: b.id } })).status, 409);
  await req('POST', `/tasks/${b.id}/dependencies`, { token: owner.token, body: { dependsOnId: c.id } });
  const cycle = await req('POST', `/tasks/${c.id}/dependencies`, { token: owner.token, body: { dependsOnId: a.id } });
  assert.equal(cycle.status, 409);
  assert.equal(cycle.json.error.code, 'dependency_cycle');
  const list = await req('GET', `/tasks/${a.id}/dependencies`, { token: owner.token });
  assert.equal(list.json.dependencies.length, 1);
  assert.equal((await req('GET', `/tasks/${a.id}/dependencies`, { token: outsider.token })).status, 404);
  // Cross-tenant dependsOn target: 404 no leak
  const other = await setup();
  const foreignTask = await makeTask(other.owner.token, other.projectId);
  assert.equal((await req('POST', `/tasks/${a.id}/dependencies`, { token: owner.token, body: { dependsOnId: foreignTask.id } })).status, 404);
  assert.equal((await req('DELETE', `/tasks/${a.id}/dependencies/${dep.json.dependency.id}`, { token: owner.token })).status, 200);
  assert.equal((await req('GET', `/tasks/${a.id}/dependencies`, { token: owner.token })).json.dependencies.length, 0);
});

test('notifications: assign/comment/status create, inbox isolation, mark read/all', async () => {
  const { owner, member, outsider, wsId, projectId } = await setup();
  const task = await makeTask(owner.token, projectId, { title: 'Ship it', assigneeId: member.id });
  let inbox = await req('GET', `/notifications?workspaceId=${wsId}`, { token: member.token });
  assert.equal(inbox.json.unreadCount, 1);
  assert.equal(inbox.json.notifications[0].type, 'task_assigned');
  // Actor does not notify themselves
  inbox = await req('GET', `/notifications?workspaceId=${wsId}`, { token: owner.token });
  assert.equal(inbox.json.unreadCount, 0);
  // Comment by owner notifies assignee; status change by member notifies creator
  await req('POST', `/tasks/${task.id}/comments`, { token: owner.token, body: { body: 'ping' } });
  const fresh = await req('GET', `/tasks/${task.id}`, { token: member.token });
  await req('POST', `/tasks/${task.id}/move`, { token: member.token, body: { status: 'in_progress', position: 1000, version: fresh.json.task.version } });
  inbox = await req('GET', `/notifications?workspaceId=${wsId}&unread=1`, { token: member.token });
  assert.equal(inbox.json.unreadCount, 2);
  assert.ok(inbox.json.notifications.some((n) => n.type === 'task_comment'));
  inbox = await req('GET', `/notifications?workspaceId=${wsId}`, { token: owner.token });
  assert.equal(inbox.json.unreadCount, 1);
  assert.equal(inbox.json.notifications[0].type, 'task_status_changed');
  // Outsider cannot read inbox of this workspace; cannot mark others' notifications
  assert.equal((await req('GET', `/notifications?workspaceId=${wsId}`, { token: outsider.token })).status, 404);
  const memberNotif = (await req('GET', `/notifications?workspaceId=${wsId}`, { token: member.token })).json.notifications[0];
  assert.equal((await req('POST', `/notifications/${memberNotif.id}/read`, { token: owner.token })).status, 404);
  assert.equal((await req('POST', `/notifications/${memberNotif.id}/read`, { token: member.token })).status, 201);
  const all = await req('POST', '/notifications/read-all', { token: member.token, body: { workspaceId: wsId } });
  assert.equal(all.json.updated, 1);
  inbox = await req('GET', `/notifications?workspaceId=${wsId}`, { token: member.token });
  assert.equal(inbox.json.unreadCount, 0);
});

test('task search/filter + dashboard progress/overdue/recent activity', async () => {
  const { owner, member, wsId, projectId } = await setup();
  await makeTask(owner.token, projectId, { title: 'Fix login bug', priority: 'critical', dueDate: '2020-01-01', assigneeId: member.id });
  const done = await makeTask(owner.token, projectId, { title: 'Write docs', status: 'done', dueDate: '2020-01-01' });
  await makeTask(owner.token, projectId, { title: 'Design landing', priority: 'low' });
  const search = await req('GET', `/tasks?projectId=${projectId}&q=login`, { token: owner.token });
  assert.equal(search.json.tasks.length, 1);
  const crit = await req('GET', `/tasks?projectId=${projectId}&priority=critical`, { token: owner.token });
  assert.equal(crit.json.tasks.length, 1);
  const overdue = await req('GET', `/tasks?projectId=${projectId}&overdue=1`, { token: owner.token });
  assert.equal(overdue.json.tasks.length, 1, 'done task is not overdue');
  const summary = await req('GET', `/dashboard/summary?workspaceId=${wsId}`, { token: owner.token });
  assert.equal(summary.json.summary.tasks.overdue, 1);
  assert.equal(summary.json.summary.tasks.byPriority.critical, 1);
  const progress = summary.json.summary.projectProgress.find((p) => p.projectId === projectId);
  assert.equal(progress.totalTasks, 3);
  assert.equal(progress.doneTasks, 1);
  assert.equal(progress.percent, 33);
  assert.ok(summary.json.summary.recentActivity.some((a) => a.action === 'task.create'));
  assert.ok(!summary.json.summary.recentActivity.some((a) => a.action.startsWith('member.')));
  assert.ok(done.id);
});
