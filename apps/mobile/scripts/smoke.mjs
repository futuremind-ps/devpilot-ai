// Smoke: drive the mobile ApiClient (same code the app uses) against a
// running DevPilot API. Usage: API_URL=http://localhost:4100 node scripts/smoke.mjs
// Node >=23 strips TS types, so the .ts import works without a build step.
import { ApiClient } from '../lib/api-core.ts';

const base = process.env.API_URL ?? 'http://localhost:4100';
const mem = new Map();
const storage = {
  get: async (k) => mem.get(k) ?? null,
  set: async (k, v) => { mem.set(k, v); },
  remove: async (k) => { mem.delete(k); },
};
const api = new ApiClient(() => base, storage);
const email = `mobile-smoke-${Date.now()}@futuremind.ps`;

const session = await api.register('Mobile Smoke', email, 'mobile-smoke-password-1');
console.log('register ok:', session.user.email);
const { data: ws } = await api.post('/workspaces', { name: 'Mobile Smoke WS' });
const workspaceId = ws.workspace.id;
console.log('workspace ok:', workspaceId);
const { data: proj } = await api.post('/projects', { workspaceId, name: 'Mobile Project' });
const { data: task } = await api.post('/tasks', { projectId: proj.project.id, title: 'From mobile client', priority: 'high' });
console.log('project+task ok:', task.task.title, task.task.status);
const moved = await api.post(`/tasks/${task.task.id}/move`, { status: 'in_progress', position: 1, version: task.task.version });
console.log('kanban move ok:', moved.data.task.status, 'v' + moved.data.task.version);
const { data: summary, cached } = await api.get(`/dashboard/summary?workspaceId=${workspaceId}`, true);
console.log('dashboard ok: open=%d total=%d cached=%s', summary.summary.tasks.open, summary.summary.tasks.total, cached);
const { data: devices } = await api.post('/devices', {
  token: 'ExponentPushToken[smoke-device-token-123]', platform: 'android', deviceName: 'Smoke',
});
console.log('device register ok:', devices.device.platform, 'token leaked:', JSON.stringify(devices).includes('smoke-device-token'));
const { data: notif } = await api.get(`/notifications?workspaceId=${workspaceId}`);
console.log('notifications ok: unread=%d', notif.unreadCount);
await api.logout();
console.log('logout ok, session cleared:', (await api.session()) === null);
console.log('SMOKE PASS');
