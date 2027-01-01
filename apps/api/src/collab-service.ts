import { randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import type {
  AutomationAction, AutomationCondition, AutomationExecution, AutomationRule,
  AutomationTriggerType, Channel, ChatMessage, MessageReaction, Task,
  TaskPriority, WorkspaceRole,
} from '@devpilot/shared';
import { emitAutomationEvent, registerAutomationHandler } from './automation-engine';
import type { BusinessRecord, Store, UserRecord } from './store';
import { getTenantContext, runWithSystemContext, runWithTenantContext } from './prisma-store';

function fail(status: number, code: string, message: string): never {
  throw new HttpException({ error: { code, message } }, status);
}
const now = () => new Date().toISOString();
type Gate = (userId: string, workspaceId: string, permission: string) => Promise<WorkspaceRole>;
type Audit = (workspaceId: string | null, actorId: string | null, action: string, entityType: string, entityId: string | null, metadata?: Record<string, unknown>) => Promise<void>;

const MAX_MESSAGE_BODY = 4000;
const MAX_CHANNELS_PER_WORKSPACE = 200;
const MAX_AUTOMATIONS_PER_WORKSPACE = 50;
const MAX_ACTIONS_PER_RULE = 10;
const DEDUPE_WINDOW_MS = 60_000;

const TRIGGER_TYPES: AutomationTriggerType[] = [
  'task.created', 'task.status_changed', 'task.overdue',
  'security.critical_finding', 'monitor.incident', 'repo.pr_merged',
  'crm.proposal_accepted',
];
const CONDITION_OPS: AutomationCondition['op'][] = ['eq', 'neq', 'contains', 'gte', 'lte'];
const ACTION_TYPES: AutomationAction['type'][] = ['create_task', 'notify', 'set_task_priority'];
const PRIORITIES: TaskPriority[] = ['low', 'medium', 'high', 'critical'];

const str = (v: unknown, field: string, max: number): string => {
  if (typeof v !== 'string' || !v.trim() || v.length > max) fail(400, 'validation', `${field} is required (max ${max} chars)`);
  return (v as string).trim();
};
const optStr = (v: unknown, field: string, max: number): string | null => {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || v.length > max) fail(400, 'validation', `${field} must be a string (max ${max} chars)`);
  return (v as string).trim() || null;
};
const strArray = (v: unknown, field: string): string[] => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x)) {
    fail(400, 'validation', `${field} must be an array of ids`);
  }
  return [...new Set(v as string[])];
};

/** Dotted-path lookup into an automation payload (e.g. "task.priority"). */
function lookup(payload: Record<string, unknown>, field: string): unknown {
  let cur: unknown = payload;
  for (const part of field.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/** {{title}} / {{task.title}} interpolation from the trigger payload. */
function interpolate(template: string, payload: Record<string, unknown>): string {
  return template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m, field: string) => {
    const v = lookup(payload, field);
    return v === undefined || v === null ? '' : String(v);
  }).trim();
}

function conditionMatches(cond: AutomationCondition, payload: Record<string, unknown>): boolean {
  const actual = lookup(payload, cond.field);
  const expected = cond.value;
  const eq = actual !== undefined && (actual === expected
    || (typeof actual !== 'object' && typeof expected !== 'object'
      && String(actual).toLowerCase() === String(expected).toLowerCase()));
  switch (cond.op) {
    case 'eq': return eq;
    case 'neq': return !eq;
    case 'contains':
      if (typeof actual === 'string') return actual.toLowerCase().includes(String(expected).toLowerCase());
      if (Array.isArray(actual)) return actual.some((x) => String(x) === String(expected));
      return false;
    case 'gte': return Number.isFinite(Number(actual)) && Number(actual) >= Number(expected);
    case 'lte': return Number.isFinite(Number(actual)) && Number(actual) <= Number(expected);
    default: return false;
  }
}

interface Subscriber { userId: string; send: (event: string, data: unknown) => void }

/**
 * Phase 6 collaboration chat + automation rules.
 *
 * Chat: public/private/direct channels, threaded replies (parentId),
 * mentions (explicit userIds and/or @<email> tokens) with notifications,
 * reactions, pins, search, and SSE fan-out. Message attachments are NOT
 * supported in this phase (no upload/storage surface yet) — bodies are
 * plain text up to 4000 chars.
 *
 * Automation: rules are evaluated in-process when domain services emit
 * events through automation-engine. Loop safety = depth cap in the bus +
 * per-rule/per-entity 60s dedupe here (recorded as skipped executions).
 * runAutomations never throws into emitter paths.
 */
export class CollabService {
  private subscribers = new Map<string, Set<Subscriber>>();
  /** ruleId:entityId -> last execution timestamp (dedupe window). */
  private recentRuns = new Map<string, number>();

  constructor(
    private readonly store: Store,
    private readonly gate: Gate,
    private readonly audit: Audit,
  ) {
    registerAutomationHandler((workspaceId, triggerType, payload, depth) =>
      this.runAutomations(workspaceId, triggerType, payload, depth));
  }

  // ---------------------------------------------------------- store helpers
  // Business records are the shared shapes; the index-signature cast is the
  // repository boundary (PrismaStore maps kinds to real tables/columns).
  private put(kind: 'channel' | 'message' | 'messageReaction' | 'automation' | 'automationExecution', record: object) {
    return this.store.putBusinessEntity(kind, record as BusinessRecord);
  }
  // Phase 10 RLS lane: these three by-id record loads are ONLY used to
  // discover the entity's workspace before the gate (channelFor /
  // messageFor / deleteChannel / ruleFor), so they run on the explicit
  // system lane; the gate immediately after binds the tenant context and
  // 404s non-members (and invisible private channels) before exposure.
  private async getChannelRecord(id: string): Promise<Channel | undefined> {
    return runWithSystemContext(async () =>
      (await this.store.getBusinessEntity('channel', id)) as unknown as Channel | undefined);
  }
  private async getMessageRecord(id: string): Promise<ChatMessage | undefined> {
    const m = await runWithSystemContext(async () =>
      (await this.store.getBusinessEntity('message', id)) as unknown as ChatMessage | undefined);
    if (m) delete m.reactions; // reactions are separate records, never stored on the message
    return m;
  }
  private async getRuleRecord(id: string): Promise<AutomationRule | undefined> {
    return runWithSystemContext(async () =>
      (await this.store.getBusinessEntity('automation', id)) as unknown as AutomationRule | undefined);
  }
  private async listChannelsRaw(workspaceId: string): Promise<Channel[]> {
    return (await this.store.listBusinessEntities('channel', workspaceId)) as unknown as Channel[];
  }
  private async listMessagesRaw(workspaceId: string): Promise<ChatMessage[]> {
    const msgs = (await this.store.listBusinessEntities('message', workspaceId)) as unknown as ChatMessage[];
    for (const m of msgs) delete m.reactions;
    return msgs;
  }
  private async listReactionsRaw(workspaceId: string): Promise<MessageReaction[]> {
    return (await this.store.listBusinessEntities('messageReaction', workspaceId)) as unknown as MessageReaction[];
  }
  private async listRulesRaw(workspaceId: string): Promise<AutomationRule[]> {
    return (await this.store.listBusinessEntities('automation', workspaceId)) as unknown as AutomationRule[];
  }

  private visible(channel: Channel, userId: string): boolean {
    return channel.type === 'public' || channel.memberIds.includes(userId);
  }

  /**
   * Load a channel enforcing tenant isolation + visibility: non-members get
   * 404 from the gate, members who cannot see a private/direct channel also
   * get 404 (existence is not leaked). Returns the caller's role.
   */
  private async channelFor(user: UserRecord, channelId: string): Promise<{ channel: Channel; role: WorkspaceRole }> {
    const channel = await this.getChannelRecord(channelId);
    if (!channel) fail(404, 'not_found', 'channel not found');
    const role = await this.gate(user.id, channel!.workspaceId, 'chat:read');
    if (!this.visible(channel!, user.id)) fail(404, 'not_found', 'channel not found');
    return { channel: channel!, role };
  }

  private async messageFor(user: UserRecord, messageId: string): Promise<{ message: ChatMessage; channel: Channel; role: WorkspaceRole }> {
    const message = await this.getMessageRecord(messageId);
    if (!message) fail(404, 'not_found', 'message not found');
    const { channel, role } = await this.channelFor(user, message!.channelId);
    return { message: message!, channel, role };
  }

  private aggregateReactions(reactions: MessageReaction[], messageId: string) {
    const byEmoji = new Map<string, string[]>();
    for (const r of reactions.filter((x) => x.messageId === messageId)) {
      byEmoji.set(r.emoji, [...(byEmoji.get(r.emoji) ?? []), r.userId]);
    }
    return [...byEmoji.entries()].map(([emoji, userIds]) => ({ emoji, userIds }));
  }

  private async withReactions(message: ChatMessage): Promise<ChatMessage> {
    const reactions = await this.listReactionsRaw(message.workspaceId);
    return { ...message, reactions: this.aggregateReactions(reactions, message.id) };
  }

  private enrichChannel(channel: Channel, workspaceMemberCount: number, messages: ChatMessage[]) {
    const own = messages.filter((m) => m.channelId === channel.id);
    return {
      ...channel,
      memberCount: channel.type === 'public' ? workspaceMemberCount : channel.memberIds.length,
      lastMessageAt: own.length ? own.map((m) => m.createdAt).sort().at(-1)! : null,
    };
  }

  // ------------------------------------------------------------------- SSE
  async authorizeStream(user: UserRecord, workspaceId: string) {
    const role = await this.gate(user.id, workspaceId, 'chat:read');
    return { workspaceId, role };
  }

  /** Register an SSE subscriber; returns the unsubscribe function. */
  subscribe(workspaceId: string, userId: string, send: (event: string, data: unknown) => void): () => void {
    const sub: Subscriber = { userId, send };
    if (!this.subscribers.has(workspaceId)) this.subscribers.set(workspaceId, new Set());
    this.subscribers.get(workspaceId)!.add(sub);
    return () => { this.subscribers.get(workspaceId)?.delete(sub); };
  }

  /**
   * Fan out to workspace subscribers. Public channels go to everyone in the
   * workspace; private/direct channels only to channel members (checked
   * against memberIds at broadcast time, so removals take effect at once).
   */
  private broadcast(channel: Channel, event: string, data: unknown) {
    const subs = this.subscribers.get(channel.workspaceId);
    if (!subs) return;
    for (const sub of [...subs]) {
      if (channel.type !== 'public' && !channel.memberIds.includes(sub.userId)) continue;
      try { sub.send(event, data); } catch { subs.delete(sub); }
    }
  }

  // ------------------------------------------------------------------ chat
  private async validateMemberIds(workspaceId: string, memberIds: string[]): Promise<void> {
    if (!memberIds.length) return;
    const members = await this.store.listMembers(workspaceId);
    const ids = new Set(members.map((m) => m.userId));
    if (memberIds.some((id) => !ids.has(id))) {
      fail(400, 'validation', 'memberIds must all be workspace members');
    }
  }

  private async validateProject(workspaceId: string, projectId: unknown): Promise<string | null> {
    if (projectId === undefined || projectId === null || projectId === '') return null;
    const id = str(projectId, 'projectId', 100);
    const project = await this.store.findProject(id);
    if (!project || project.workspaceId !== workspaceId) fail(404, 'not_found', 'project not found');
    return id;
  }

  async createChannel(user: UserRecord, workspaceId: string, body: Record<string, unknown>) {
    await this.gate(user.id, workspaceId, 'chat:write');
    const type = body?.type === undefined ? 'public' : body.type;
    if (type !== 'public' && type !== 'private') {
      fail(400, 'validation', 'type must be public or private (use the direct endpoint for DMs)');
    }
    const existing = await this.listChannelsRaw(workspaceId);
    if (existing.length >= MAX_CHANNELS_PER_WORKSPACE) {
      fail(409, 'limit', `channel limit (${MAX_CHANNELS_PER_WORKSPACE}) reached for this workspace`);
    }
    const memberIds = strArray(body?.memberIds, 'memberIds');
    await this.validateMemberIds(workspaceId, memberIds);
    const ts = now();
    const channel: Channel = {
      id: randomUUID(), workspaceId,
      projectId: await this.validateProject(workspaceId, body?.projectId),
      name: str(body?.name, 'name', 80),
      type: type as Channel['type'],
      topic: optStr(body?.topic, 'topic', 200),
      memberIds: [...new Set([user.id, ...memberIds])],
      createdAt: ts, updatedAt: ts,
    };
    await this.put('channel', channel);
    await this.audit(workspaceId, user.id, 'chat.channel_create', 'channel', channel.id, { name: channel.name, type: channel.type });
    const members = await this.store.listMembers(workspaceId);
    return { channel: this.enrichChannel(channel, members.length, []) };
  }

  async listChannels(user: UserRecord, workspaceId: string) {
    await this.gate(user.id, workspaceId, 'chat:read');
    const [channels, messages, members] = await Promise.all([
      this.listChannelsRaw(workspaceId),
      this.listMessagesRaw(workspaceId),
      this.store.listMembers(workspaceId),
    ]);
    return {
      channels: channels
        .filter((c) => this.visible(c, user.id))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((c) => this.enrichChannel(c, members.length, messages)),
    };
  }

  async getChannel(user: UserRecord, channelId: string) {
    const { channel } = await this.channelFor(user, channelId);
    const [messages, members] = await Promise.all([
      this.listMessagesRaw(channel.workspaceId),
      this.store.listMembers(channel.workspaceId),
    ]);
    return { channel: this.enrichChannel(channel, members.length, messages) };
  }

  async updateChannel(user: UserRecord, channelId: string, body: Record<string, unknown>) {
    const { channel, role } = await this.channelFor(user, channelId);
    if (role !== 'owner' && role !== 'admin') {
      // Non-admins: must be an explicit channel member with chat:write.
      await this.gate(user.id, channel.workspaceId, 'chat:write');
      if (!channel.memberIds.includes(user.id)) {
        fail(403, 'forbidden', 'only channel members or workspace admins can update this channel');
      }
    }
    const next: Channel = { ...channel, updatedAt: now() };
    if (body?.name !== undefined) next.name = str(body.name, 'name', 80);
    if (body?.topic !== undefined) next.topic = optStr(body.topic, 'topic', 200);
    if (body?.projectId !== undefined) next.projectId = await this.validateProject(channel.workspaceId, body.projectId);
    if (body?.type !== undefined && body.type !== channel.type) {
      if (channel.type === 'direct' || (body.type !== 'public' && body.type !== 'private')) {
        fail(400, 'validation', 'type can only change between public and private');
      }
      next.type = body.type as Channel['type'];
    }
    if (body?.memberIds !== undefined) {
      const memberIds = strArray(body.memberIds, 'memberIds');
      await this.validateMemberIds(channel.workspaceId, memberIds);
      next.memberIds = [...new Set(memberIds)];
    }
    if (next.type !== 'public' && !next.memberIds.includes(user.id)) next.memberIds.push(user.id);
    await this.put('channel', next);
    const members = await this.store.listMembers(channel.workspaceId);
    return { channel: this.enrichChannel(next, members.length, await this.listMessagesRaw(channel.workspaceId)) };
  }

  async deleteChannel(user: UserRecord, channelId: string) {
    const channel = await this.getChannelRecord(channelId);
    if (!channel) fail(404, 'not_found', 'channel not found');
    const role = await this.gate(user.id, channel!.workspaceId, 'chat:read');
    if (role !== 'owner' && role !== 'admin') {
      if (!this.visible(channel!, user.id)) fail(404, 'not_found', 'channel not found');
      fail(403, 'forbidden', 'only workspace owners/admins can delete channels');
    }
    const messages = (await this.listMessagesRaw(channel!.workspaceId)).filter((m) => m.channelId === channelId);
    const messageIds = new Set(messages.map((m) => m.id));
    for (const r of await this.listReactionsRaw(channel!.workspaceId)) {
      if (messageIds.has(r.messageId)) await this.store.deleteBusinessEntity('messageReaction', r.id);
    }
    for (const m of messages) await this.store.deleteBusinessEntity('message', m.id);
    await this.store.deleteBusinessEntity('channel', channelId);
    await this.audit(channel!.workspaceId, user.id, 'chat.channel_delete', 'channel', channelId, { name: channel!.name });
    this.broadcast(channel!, 'channel.deleted', { channelId });
    return { deleted: true, id: channelId };
  }

  async addChannelMember(user: UserRecord, channelId: string, body: Record<string, unknown>) {
    const { channel } = await this.channelFor(user, channelId);
    await this.gate(user.id, channel.workspaceId, 'chat:write');
    if (channel.type === 'direct') fail(400, 'validation', 'direct channels have exactly two members');
    const userId = str(body?.userId, 'userId', 100);
    await this.validateMemberIds(channel.workspaceId, [userId]);
    const next: Channel = channel.memberIds.includes(userId)
      ? channel
      : { ...channel, memberIds: [...channel.memberIds, userId], updatedAt: now() };
    if (next !== channel) await this.put('channel', next);
    const members = await this.store.listMembers(channel.workspaceId);
    return { channel: this.enrichChannel(next, members.length, await this.listMessagesRaw(channel.workspaceId)) };
  }

  async createDirectChannel(user: UserRecord, workspaceId: string, body: Record<string, unknown>) {
    await this.gate(user.id, workspaceId, 'chat:write');
    const targetId = str(body?.userId, 'userId', 100);
    if (targetId === user.id) fail(400, 'validation', 'cannot open a direct channel with yourself');
    await this.validateMemberIds(workspaceId, [targetId]);
    const existing = (await this.listChannelsRaw(workspaceId)).find((c) =>
      c.type === 'direct' && c.memberIds.length === 2
      && c.memberIds.includes(user.id) && c.memberIds.includes(targetId));
    const members = await this.store.listMembers(workspaceId);
    if (existing) {
      return { channel: this.enrichChannel(existing, members.length, await this.listMessagesRaw(workspaceId)), reused: true };
    }
    // Co-member display name (target validated as a workspace member
    // above; User is self-only under RLS) — narrow system lane, name use.
    const target = await runWithSystemContext(() => this.store.findUserById(targetId));
    const ts = now();
    const channel: Channel = {
      id: randomUUID(), workspaceId, projectId: null,
      name: target ? `${user.name} / ${target.name}`.slice(0, 80) : 'Direct message',
      type: 'direct', topic: null,
      memberIds: [user.id, targetId],
      createdAt: ts, updatedAt: ts,
    };
    await this.put('channel', channel);
    return { channel: this.enrichChannel(channel, members.length, []), reused: false };
  }

  async listMessages(user: UserRecord, channelId: string, query: Record<string, unknown> = {}) {
    const { channel } = await this.channelFor(user, channelId);
    const rawLimit = Number(query.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 50;
    let messages = (await this.listMessagesRaw(channel.workspaceId))
      .filter((m) => m.channelId === channelId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    if (typeof query.before === 'string' && query.before) {
      const cursor = messages.find((m) => m.id === query.before);
      const cutoff = cursor ? cursor.createdAt : query.before;
      messages = messages.filter((m) => m.createdAt < cutoff || (cursor !== undefined && m.createdAt === cutoff && m.id < cursor.id));
    }
    const page = messages.slice(-limit); // most recent page, ascending order
    const reactions = await this.listReactionsRaw(channel.workspaceId);
    return { messages: page.map((m) => ({ ...m, reactions: this.aggregateReactions(reactions, m.id) })) };
  }

  /**
   * Resolve mentions: explicit body.mentions userIds (validated as workspace
   * members) plus @<email> tokens in the body matching member emails.
   */
  private async resolveMentions(workspaceId: string, bodyText: string, explicit: unknown): Promise<string[]> {
    const mentioned = new Set(strArray(explicit, 'mentions'));
    await this.validateMemberIds(workspaceId, [...mentioned]);
    const emails = new Set(
      [...bodyText.matchAll(/@([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g)]
        .map((m) => m[1].toLowerCase()),
    );
    if (emails.size) {
      for (const member of await this.store.listMembers(workspaceId)) {
        // Member email match for @mentions: ids come from this tenant's
        // member list after the chat gate; User is self-only under RLS.
        const memberUser = await runWithSystemContext(() => this.store.findUserById(member.userId));
        if (memberUser && emails.has(memberUser.email.toLowerCase())) mentioned.add(member.userId);
      }
    }
    return [...mentioned];
  }

  private async notifyMentions(channel: Channel, message: ChatMessage, author: UserRecord, userIds: string[]) {
    for (const userId of userIds.filter((id) => id !== author.id)) {
      await this.store.createNotification({
        id: randomUUID(), workspaceId: channel.workspaceId, userId, type: 'mention',
        title: `Mention in #${channel.name}`,
        body: `${author.name}: ${message.body.slice(0, 200)}`,
        entityType: 'message', entityId: message.id, readAt: null, createdAt: now(),
      });
    }
  }

  async createMessage(user: UserRecord, channelId: string, body: Record<string, unknown>) {
    const { channel } = await this.channelFor(user, channelId);
    await this.gate(user.id, channel.workspaceId, 'chat:write');
    // Attachments are intentionally unsupported this phase (plain text only).
    const text = str(body?.body, 'body', MAX_MESSAGE_BODY);
    let parentId: string | null = null;
    if (body?.parentId !== undefined && body.parentId !== null && body.parentId !== '') {
      parentId = str(body.parentId, 'parentId', 100);
      const parent = await this.getMessageRecord(parentId);
      if (!parent || parent.channelId !== channelId) fail(400, 'validation', 'parentId must be a message in this channel');
    }
    const mentions = await this.resolveMentions(channel.workspaceId, text, body?.mentions);
    const ts = now();
    const message: ChatMessage = {
      id: randomUUID(), workspaceId: channel.workspaceId, channelId,
      authorId: user.id, authorName: user.name, parentId, body: text,
      mentions, pinnedAt: null, editedAt: null, createdAt: ts, updatedAt: ts,
    };
    await this.put('message', message);
    await this.notifyMentions(channel, message, user, mentions);
    const enriched = { ...message, reactions: [] as Array<{ emoji: string; userIds: string[] }> };
    this.broadcast(channel, 'message.created', { message: enriched, channelId });
    return { message: enriched };
  }

  async updateMessage(user: UserRecord, messageId: string, body: Record<string, unknown>) {
    const { message, channel } = await this.messageFor(user, messageId);
    if (message.authorId !== user.id) fail(403, 'forbidden', 'only the author can edit this message');
    const text = str(body?.body, 'body', MAX_MESSAGE_BODY);
    const mentions = await this.resolveMentions(channel.workspaceId, text, body?.mentions);
    const ts = now();
    const next: ChatMessage = { ...message, body: text, mentions, editedAt: ts, updatedAt: ts };
    await this.put('message', next);
    await this.notifyMentions(channel, next, user, mentions.filter((id) => !message.mentions.includes(id)));
    const enriched = await this.withReactions(next);
    this.broadcast(channel, 'message.updated', { message: enriched, channelId: channel.id });
    return { message: enriched };
  }

  async deleteMessage(user: UserRecord, messageId: string) {
    const { message, channel, role } = await this.messageFor(user, messageId);
    if (message.authorId !== user.id && role !== 'owner' && role !== 'admin') {
      fail(403, 'forbidden', 'only the author or a workspace admin can delete this message');
    }
    for (const r of await this.listReactionsRaw(channel.workspaceId)) {
      if (r.messageId === messageId) await this.store.deleteBusinessEntity('messageReaction', r.id);
    }
    await this.store.deleteBusinessEntity('message', messageId);
    this.broadcast(channel, 'message.deleted', { messageId, channelId: channel.id });
    return { deleted: true, id: messageId };
  }

  async toggleReaction(user: UserRecord, messageId: string, body: Record<string, unknown>) {
    const { message, channel } = await this.messageFor(user, messageId);
    await this.gate(user.id, channel.workspaceId, 'chat:write');
    const emoji = str(body?.emoji, 'emoji', 8);
    const reactions = await this.listReactionsRaw(channel.workspaceId);
    const own = reactions.find((r) => r.messageId === messageId && r.userId === user.id && r.emoji === emoji);
    if (own) await this.store.deleteBusinessEntity('messageReaction', own.id);
    else {
      const reaction: MessageReaction = {
        id: randomUUID(), workspaceId: channel.workspaceId, messageId,
        userId: user.id, emoji, createdAt: now(),
      };
      await this.put('messageReaction', reaction);
    }
    const enriched = await this.withReactions(message);
    this.broadcast(channel, 'message.reaction', { message: enriched, channelId: channel.id });
    return { message: enriched, reactions: enriched.reactions };
  }

  async pinMessage(user: UserRecord, messageId: string) {
    const { message, channel } = await this.messageFor(user, messageId);
    await this.gate(user.id, channel.workspaceId, 'chat:write');
    const ts = now();
    const next: ChatMessage = { ...message, pinnedAt: message.pinnedAt ? null : ts, updatedAt: ts };
    await this.put('message', next);
    const enriched = await this.withReactions(next);
    this.broadcast(channel, 'message.updated', { message: enriched, channelId: channel.id });
    return { message: enriched };
  }

  async searchMessages(user: UserRecord, workspaceId: string, query: Record<string, unknown> = {}) {
    await this.gate(user.id, workspaceId, 'chat:read');
    const q = typeof query.q === 'string' ? query.q.trim().toLowerCase() : '';
    if (!q) fail(400, 'validation', 'q query parameter is required');
    const channels = (await this.listChannelsRaw(workspaceId)).filter((c) => this.visible(c, user.id));
    const byId = new Map(channels.map((c) => [c.id, c]));
    const reactions = await this.listReactionsRaw(workspaceId);
    const messages = (await this.listMessagesRaw(workspaceId))
      .filter((m) => byId.has(m.channelId) && m.body.toLowerCase().includes(q))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
      .slice(0, 50)
      .map((m) => ({
        ...m,
        channelName: byId.get(m.channelId)!.name,
        reactions: this.aggregateReactions(reactions, m.id),
      }));
    return { messages };
  }

  // ------------------------------------------------------------ automation
  private async validateActions(workspaceId: string, raw: unknown): Promise<AutomationAction[]> {
    if (!Array.isArray(raw) || !raw.length || raw.length > MAX_ACTIONS_PER_RULE) {
      fail(400, 'validation', `actions must be an array of 1-${MAX_ACTIONS_PER_RULE} actions`);
    }
    const actions: AutomationAction[] = [];
    for (const item of raw as Array<Record<string, unknown>>) {
      if (!item || typeof item !== 'object' || !ACTION_TYPES.includes(item.type as AutomationAction['type'])) {
        fail(400, 'validation', `action type must be one of: ${ACTION_TYPES.join(', ')}`);
      }
      const action: AutomationAction = { type: item.type as AutomationAction['type'] };
      if (item.title !== undefined) action.title = str(item.title, 'actions[].title', 240);
      if (item.message !== undefined) action.message = str(item.message, 'actions[].message', 500);
      if (item.priority !== undefined) {
        if (!PRIORITIES.includes(item.priority as TaskPriority)) {
          fail(400, 'validation', `actions[].priority must be one of: ${PRIORITIES.join(', ')}`);
        }
        action.priority = item.priority as TaskPriority;
      }
      if (action.type === 'set_task_priority' && !action.priority) {
        fail(400, 'validation', 'set_task_priority actions require a priority');
      }
      if (item.projectId !== undefined && item.projectId !== null && item.projectId !== '') {
        const projectId = str(item.projectId, 'actions[].projectId', 100);
        const project = await this.store.findProject(projectId);
        if (!project || project.workspaceId !== workspaceId) fail(404, 'not_found', 'project not found');
        action.projectId = projectId;
      }
      if (item.userId !== undefined && item.userId !== null && item.userId !== '') {
        action.userId = str(item.userId, 'actions[].userId', 100);
        await this.validateMemberIds(workspaceId, [action.userId]);
      }
      actions.push(action);
    }
    return actions;
  }

  private validateConditions(raw: unknown): AutomationCondition[] {
    if (raw === undefined) return [];
    if (!Array.isArray(raw) || raw.length > 10) fail(400, 'validation', 'conditions must be an array of at most 10 conditions');
    return (raw as Array<Record<string, unknown>>).map((c) => {
      if (!c || typeof c !== 'object') fail(400, 'validation', 'each condition must be an object');
      const field = str(c!.field, 'conditions[].field', 100);
      if (!/^[\w.]+$/.test(field)) fail(400, 'validation', 'conditions[].field must be a dotted field path');
      if (!CONDITION_OPS.includes(c!.op as AutomationCondition['op'])) {
        fail(400, 'validation', `conditions[].op must be one of: ${CONDITION_OPS.join(', ')}`);
      }
      if (c!.value === undefined) fail(400, 'validation', 'conditions[].value is required');
      return { field, op: c!.op as AutomationCondition['op'], value: c!.value };
    });
  }

  private validateTrigger(raw: unknown): { type: AutomationTriggerType } {
    const type = (raw as Record<string, unknown> | undefined)?.type;
    if (!TRIGGER_TYPES.includes(type as AutomationTriggerType)) {
      fail(400, 'validation', `trigger.type must be one of: ${TRIGGER_TYPES.join(', ')}`);
    }
    return { type: type as AutomationTriggerType };
  }

  private validateStatus(raw: unknown, fallback: AutomationRule['status']): AutomationRule['status'] {
    if (raw === undefined) return fallback;
    if (raw !== 'active' && raw !== 'paused' && raw !== 'draft') {
      fail(400, 'validation', 'status must be active, paused or draft');
    }
    return raw as AutomationRule['status'];
  }

  async listAutomations(user: UserRecord, workspaceId: string) {
    await this.gate(user.id, workspaceId, 'automation:read');
    const rules = (await this.listRulesRaw(workspaceId))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return { automations: rules, rules };
  }

  async createAutomation(user: UserRecord, workspaceId: string, body: Record<string, unknown>) {
    await this.gate(user.id, workspaceId, 'automation:write');
    const existing = await this.listRulesRaw(workspaceId);
    if (existing.length >= MAX_AUTOMATIONS_PER_WORKSPACE) {
      fail(409, 'limit', `automation limit (${MAX_AUTOMATIONS_PER_WORKSPACE}) reached for this workspace`);
    }
    const ts = now();
    const rule: AutomationRule = {
      id: randomUUID(), workspaceId,
      name: str(body?.name, 'name', 120),
      description: optStr(body?.description, 'description', 500),
      status: this.validateStatus(body?.status, 'active'),
      trigger: this.validateTrigger(body?.trigger),
      conditions: this.validateConditions(body?.conditions),
      actions: await this.validateActions(workspaceId, body?.actions),
      createdAt: ts, updatedAt: ts,
    };
    await this.put('automation', rule);
    await this.audit(workspaceId, user.id, 'automation.create', 'automation', rule.id, { name: rule.name, trigger: rule.trigger.type });
    return { automation: rule, rule };
  }

  private async ruleFor(user: UserRecord, automationId: string, permission: string): Promise<AutomationRule> {
    const rule = await this.getRuleRecord(automationId);
    if (!rule) fail(404, 'not_found', 'automation not found');
    await this.gate(user.id, rule!.workspaceId, permission);
    return rule!;
  }

  async getAutomation(user: UserRecord, automationId: string) {
    const rule = await this.ruleFor(user, automationId, 'automation:read');
    return { automation: rule, rule };
  }

  async updateAutomation(user: UserRecord, automationId: string, body: Record<string, unknown>) {
    const rule = await this.ruleFor(user, automationId, 'automation:write');
    const next: AutomationRule = { ...rule, updatedAt: now() };
    if (body?.name !== undefined) next.name = str(body.name, 'name', 120);
    if (body?.description !== undefined) next.description = optStr(body.description, 'description', 500);
    if (body?.status !== undefined) next.status = this.validateStatus(body.status, rule.status);
    if (body?.trigger !== undefined) next.trigger = this.validateTrigger(body.trigger);
    if (body?.conditions !== undefined) next.conditions = this.validateConditions(body.conditions);
    if (body?.actions !== undefined) next.actions = await this.validateActions(rule.workspaceId, body.actions);
    await this.put('automation', next);
    await this.audit(rule.workspaceId, user.id, 'automation.update', 'automation', rule.id, { name: next.name, status: next.status });
    return { automation: next, rule: next };
  }

  async deleteAutomation(user: UserRecord, automationId: string) {
    const rule = await this.ruleFor(user, automationId, 'automation:write');
    const executions = (await this.store.listBusinessEntities('automationExecution', rule.workspaceId)) as unknown as AutomationExecution[];
    for (const e of executions.filter((x) => x.workflowId === automationId)) {
      await this.store.deleteBusinessEntity('automationExecution', e.id);
    }
    await this.store.deleteBusinessEntity('automation', automationId);
    await this.audit(rule.workspaceId, user.id, 'automation.delete', 'automation', automationId, { name: rule.name });
    return { deleted: true, id: automationId };
  }

  async listExecutions(user: UserRecord, automationId: string) {
    const rule = await this.ruleFor(user, automationId, 'automation:read');
    const executions = ((await this.store.listBusinessEntities('automationExecution', rule.workspaceId)) as unknown as AutomationExecution[])
      .filter((e) => e.workflowId === automationId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
      .slice(0, 100);
    return { executions };
  }

  /**
   * Ready-made rule templates. These are definitions only — creating a rule
   * from one is a normal createAutomation call; nothing executes here.
   */
  async automationTemplates(user?: UserRecord, workspaceId?: string) {
    if (user && workspaceId) await this.gate(user.id, workspaceId, 'automation:read');
    const templates: Array<Pick<AutomationRule, 'name' | 'description' | 'trigger' | 'conditions' | 'actions'>> = [
      {
        name: 'Critical finding → task + notify',
        description: 'When a critical security finding is detected, open a critical task and notify workspace admins.',
        trigger: { type: 'security.critical_finding' },
        conditions: [{ field: 'severity', op: 'eq', value: 'critical' }],
        actions: [
          { type: 'create_task', title: 'Fix critical finding: {{title}}', priority: 'critical' },
          { type: 'notify', message: 'Critical security finding: {{title}}' },
        ],
      },
      {
        name: 'Overdue task → notify',
        description: 'Notify workspace admins when the overdue sweep finds a task past its due date.',
        trigger: { type: 'task.overdue' },
        conditions: [],
        actions: [{ type: 'notify', message: 'Task overdue: {{title}} (due {{dueDate}})' }],
      },
      {
        name: 'PR merged → notify',
        description: 'Notify workspace admins when a pull request is merged.',
        trigger: { type: 'repo.pr_merged' },
        conditions: [],
        actions: [{ type: 'notify', message: 'Pull request merged: {{title}}' }],
      },
      {
        name: 'Proposal accepted → kickoff task',
        description: 'When a CRM proposal is accepted, create a kickoff task in the linked project and notify admins.',
        trigger: { type: 'crm.proposal_accepted' },
        conditions: [],
        actions: [
          { type: 'create_task', title: 'Kick off accepted proposal: {{title}}', priority: 'high' },
          { type: 'notify', message: 'Proposal accepted: {{title}}' },
        ],
      },
      {
        name: 'Critical task created → notify',
        description: 'Notify workspace admins immediately when a critical-priority task is created.',
        trigger: { type: 'task.created' },
        conditions: [{ field: 'priority', op: 'eq', value: 'critical' }],
        actions: [{ type: 'notify', message: 'Critical task created: {{title}}' }],
      },
    ];
    return { templates };
  }

  /**
   * Manual overdue sweep (no background scheduler in this phase): emit
   * task.overdue for every open task past its due date. The 60s dedupe in
   * runAutomations makes repeated sweeps safe.
   */
  async runOverdueSweep(user: UserRecord, workspaceId: string) {
    await this.gate(user.id, workspaceId, 'automation:write');
    const tasks = await this.store.listTasks({ workspaceId });
    const cutoff = Date.now();
    const overdue = tasks.filter((t) =>
      t.status !== 'done' && t.dueDate && new Date(t.dueDate).getTime() < cutoff);
    for (const task of overdue) {
      await emitAutomationEvent(workspaceId, 'task.overdue', {
        taskId: task.id, entityId: task.id, id: task.id, projectId: task.projectId,
        title: task.title, priority: task.priority, status: task.status,
        dueDate: task.dueDate, assigneeId: task.assigneeId,
      }, 0);
    }
    return { checked: tasks.length, emitted: overdue.length, overdue: overdue.length };
  }

  // ------------------------------------------------------- rule evaluation
  private async recordExecution(
    rule: AutomationRule, triggerType: string, payload: Record<string, unknown>,
    depth: number, status: AutomationExecution['status'],
    output: Record<string, unknown> | null, error: string | null,
  ) {
    const ts = now();
    const execution: AutomationExecution = {
      id: randomUUID(), workspaceId: rule.workspaceId, workflowId: rule.id, status,
      trigger: { type: triggerType, depth, payload },
      output, error, createdAt: ts, completedAt: ts,
    };
    await this.put('automationExecution', execution);
  }

  /**
   * Evaluate active rules for one emitted event. Never throws: per-rule
   * failures are recorded as failed executions, duplicates inside the
   * dedupe window as skipped ones. Condition mismatches are not executions
   * (the rule simply did not match).
   */
  async runAutomations(
    workspaceId: string, triggerType: string,
    payload: Record<string, unknown>, depth = 0,
  ): Promise<void> {
    // Phase 10 RLS lane: automation evaluation is workspace-scoped by
    // construction (rules/actions are validated against this workspace),
    // so bind that tenant explicitly instead of inheriting whatever lane
    // the emitter ran on (request tenant, webhook/monitor system lane, or
    // — for a future scheduler — no context at all, which strict mode
    // would deny). The emitter's userId is preserved only when it already
    // belongs to this same workspace context.
    const inherited = getTenantContext();
    const userId = inherited && !inherited.bypass && inherited.workspaceId === workspaceId
      ? inherited.userId : undefined;
    return runWithTenantContext({ workspaceId, userId }, () =>
      this.runAutomationsInner(workspaceId, triggerType, payload, depth));
  }

  private async runAutomationsInner(
    workspaceId: string, triggerType: string,
    payload: Record<string, unknown>, depth = 0,
  ): Promise<void> {
    try {
      const rules = (await this.listRulesRaw(workspaceId))
        .filter((r) => r.status === 'active' && r.trigger?.type === triggerType);
      if (!rules.length) return;
      const entityIdRaw = payload.taskId ?? payload.entityId ?? payload.id;
      const entityId = entityIdRaw === undefined || entityIdRaw === null ? null : String(entityIdRaw);
      for (const rule of rules) {
        if (!(rule.conditions ?? []).every((c) => conditionMatches(c, payload))) continue;
        if (entityId) {
          const key = `${workspaceId}:${rule.id}:${entityId}`;
          const last = this.recentRuns.get(key);
          if (last !== undefined && Date.now() - last < DEDUPE_WINDOW_MS) {
            await this.recordExecution(rule, triggerType, payload, depth, 'skipped',
              { reason: 'duplicate', dedupeWindowSeconds: DEDUPE_WINDOW_MS / 1000, depth }, null)
              .catch(() => undefined);
            continue;
          }
          this.recentRuns.set(key, Date.now());
          if (this.recentRuns.size > 5000) {
            const cutoff = Date.now() - DEDUPE_WINDOW_MS;
            for (const [k, v] of this.recentRuns) if (v < cutoff) this.recentRuns.delete(k);
          }
        }
        const results: Array<Record<string, unknown>> = [];
        try {
          for (const action of rule.actions ?? []) {
            results.push(await this.executeAction(rule, triggerType, payload, depth, action));
          }
          await this.recordExecution(rule, triggerType, payload, depth, 'succeeded',
            { actions: results, depth }, null);
        } catch (e) {
          await this.recordExecution(rule, triggerType, payload, depth, 'failed',
            { actions: results, depth }, (e as Error).message?.slice(0, 500) ?? 'automation failed')
            .catch(() => undefined);
        }
      }
    } catch {
      // Never throw into emitter paths (task creation, scans, sweeps).
    }
  }

  private async executeAction(
    rule: AutomationRule, triggerType: string, payload: Record<string, unknown>,
    depth: number, action: AutomationAction,
  ): Promise<Record<string, unknown>> {
    const workspaceId = rule.workspaceId;
    if (action.type === 'create_task') {
      const projectId = action.projectId
        ?? (typeof payload.projectId === 'string' ? payload.projectId : null);
      if (!projectId) return { type: action.type, status: 'skipped', note: 'skipped-no-project' };
      const project = await this.store.findProject(projectId);
      if (!project || project.workspaceId !== workspaceId) {
        return { type: action.type, status: 'skipped', note: 'skipped-invalid-project', projectId };
      }
      const members = await this.store.listMembers(workspaceId);
      const candidate = [payload.createdBy, payload.actorId, payload.userId]
        .find((v): v is string => typeof v === 'string' && members.some((m) => m.userId === v));
      const createdBy = candidate
        ?? members.find((m) => m.role === 'owner')?.userId
        ?? members[0]?.userId
        ?? 'automation';
      const title = (interpolate(action.title ?? 'Automation task: {{title}}', payload)
        || `Automation: ${rule.name}`).slice(0, 240);
      const ts = now();
      const task: Task = {
        id: randomUUID(), workspaceId, projectId, title,
        description: `Created by automation "${rule.name}" (${triggerType}).`,
        status: 'todo', priority: action.priority ?? 'medium',
        assigneeId: null, createdBy, sprintId: null, milestoneId: null,
        dueDate: null, position: 1000, version: 1, labelIds: [],
        clientVisible: false, createdAt: ts, updatedAt: ts,
      };
      await this.store.createTask(task);
      await this.audit(workspaceId, null, 'automation.create_task', 'task', task.id,
        { ruleId: rule.id, trigger: triggerType, depth }).catch(() => undefined);
      // Re-emit at depth + 1: chained rules can react, but the bus depth cap
      // guarantees a task.created -> create_task loop terminates.
      await emitAutomationEvent(workspaceId, 'task.created', {
        taskId: task.id, entityId: task.id, id: task.id, projectId,
        title: task.title, priority: task.priority, status: task.status, createdBy,
      }, depth + 1);
      return { type: action.type, status: 'done', taskId: task.id, projectId, title: task.title };
    }
    if (action.type === 'notify') {
      const members = await this.store.listMembers(workspaceId);
      let recipients: string[];
      if (action.userId) {
        if (!members.some((m) => m.userId === action.userId)) {
          return { type: action.type, status: 'skipped', note: 'skipped-recipient-not-member', userId: action.userId };
        }
        recipients = [action.userId];
      } else {
        recipients = members.filter((m) => m.role === 'owner' || m.role === 'admin').map((m) => m.userId);
      }
      const message = interpolate(
        action.message ?? `Automation "${rule.name}" triggered by ${triggerType}: {{title}}`, payload,
      ).slice(0, 500);
      for (const userId of recipients) {
        await this.store.createNotification({
          id: randomUUID(), workspaceId, userId, type: 'automation',
          title: `Automation: ${rule.name}`.slice(0, 200), body: message,
          entityType: 'automation', entityId: rule.id, readAt: null, createdAt: now(),
        });
      }
      return { type: action.type, status: 'done', notified: recipients };
    }
    // set_task_priority
    const taskIdRaw = payload.taskId ?? payload.entityId;
    if (typeof taskIdRaw !== 'string' || !taskIdRaw) {
      return { type: action.type, status: 'skipped', note: 'skipped-no-task' };
    }
    const task = await this.store.findTask(taskIdRaw);
    if (!task || task.workspaceId !== workspaceId) {
      return { type: action.type, status: 'skipped', note: 'skipped-task-not-found', taskId: taskIdRaw };
    }
    const priority = action.priority ?? 'medium';
    await this.store.updateTask({ ...task, priority, version: task.version + 1, updatedAt: now() });
    return { type: action.type, status: 'done', taskId: task.id, priority };
  }
}
