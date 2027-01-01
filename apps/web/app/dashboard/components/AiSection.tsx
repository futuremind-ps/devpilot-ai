'use client';
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { useTranslations } from 'next-intl';
import { ApiError, api, apiFetch } from '../../../lib/api';
import { useLocale } from '../../../lib/i18n';
import type {
  AiConversation, AiMessage, AiProvider, AiProviderInput, AiProviderKind,
  AiProvidersResponse, AiUsage, CodeReview, CodeReviewFinding, CodeReviewSeverity,
  KnowledgeAskResult, KnowledgeChunkResult, KnowledgeDocument,
  KnowledgeSearchResult, ProjectDraft, ProjectDraftApproveResult, WorkspaceRole,
} from '../../../lib/types';

const enc = encodeURIComponent;
const PROVIDER_KINDS: AiProviderKind[] = [
  'openai', 'anthropic', 'gemini', 'ollama', 'openai-compatible',
];
const SEVERITIES: CodeReviewSeverity[] = ['critical', 'high', 'medium', 'low', 'info'];
const SEVERITY_COLORS: Record<CodeReviewSeverity, string> = {
  critical: 'var(--error)',
  high: 'var(--error)',
  medium: 'var(--warning)',
  low: 'var(--lavender)',
  info: 'var(--muted)',
};
const PRIORITIES = ['low', 'medium', 'high', 'critical'];

const preStyle: CSSProperties = {
  whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', overflowX: 'auto',
  background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 10,
  padding: '10px 12px', fontSize: 13, lineHeight: 1.6, margin: '8px 0',
};
const monoStyle: CSSProperties = {
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 13,
};

type AiTab = 'providers' | 'reviews' | 'drafts' | 'knowledge' | 'chat';
const TABS: AiTab[] = ['providers', 'reviews', 'drafts', 'knowledge', 'chat'];

interface ProviderForm {
  name: string;
  kind: AiProviderKind;
  baseUrl: string;
  apiKey: string;
  modelChat: string;
  modelCodeReview: string;
  modelProjectManager: string;
  modelEmbeddings: string;
  temperature: string;
  maxTokens: string;
  monthlyTokenLimit: string;
  monthlyCostLimitUsd: string;
  inputCostPer1k: string;
  outputCostPer1k: string;
  isActive: boolean;
}

const EMPTY_PROVIDER_FORM: ProviderForm = {
  name: '', kind: 'openai', baseUrl: '', apiKey: '',
  modelChat: '', modelCodeReview: '', modelProjectManager: '', modelEmbeddings: '',
  temperature: '0.7', maxTokens: '4096',
  monthlyTokenLimit: '', monthlyCostLimitUsd: '',
  inputCostPer1k: '0', outputCostPer1k: '0', isActive: true,
};

interface Props {
  workspaceId: string;
  role?: WorkspaceRole;
}

/**
 * Phase 4 AI section: providers + usage, code review, project-manager drafts,
 * knowledge base, and chat. Self-contained data loading per tab (lazy, cached
 * until refresh); API errors surface inline per tab with their error code.
 * viewer is read-only, member uses features, owner/admin manage providers.
 * Mount with key={workspaceId} so state resets when the workspace changes.
 */
export default function AiSection({ workspaceId, role }: Props) {
  const t = useTranslations();
  const { locale } = useLocale();
  const canManageProviders = role === 'owner' || role === 'admin';
  const canUse = role === 'owner' || role === 'admin' || role === 'member';

  const [tab, setTab] = useState<AiTab>('providers');
  const [errors, setErrors] = useState<Partial<Record<AiTab, string>>>({});
  const [notices, setNotices] = useState<Partial<Record<AiTab, string>>>({});
  const [loading, setLoading] = useState<Partial<Record<AiTab, boolean>>>({});
  const [busy, setBusy] = useState('');
  const loadedRef = useRef<Set<AiTab>>(new Set());

  // Providers + usage.
  const [providers, setProviders] = useState<AiProvider[]>([]);
  const [encryptionConfigured, setEncryptionConfigured] = useState<boolean | null>(null);
  const [usage, setUsage] = useState<AiUsage | null>(null);
  const [providersLoaded, setProvidersLoaded] = useState(false);
  const [providerForm, setProviderForm] = useState<ProviderForm>(EMPTY_PROVIDER_FORM);
  const [editingProviderId, setEditingProviderId] = useState<string | null>(null);
  const [providerFormOpen, setProviderFormOpen] = useState(false);
  const providerFormRef = useRef<HTMLDivElement>(null);

  // Code reviews.
  const [reviews, setReviews] = useState<CodeReview[]>([]);
  const [selectedReview, setSelectedReview] = useState<CodeReview | null>(null);
  const [reviewTitle, setReviewTitle] = useState('');
  const [reviewCode, setReviewCode] = useState('');
  const [reviewUseAi, setReviewUseAi] = useState(true);

  // Project drafts.
  const [drafts, setDrafts] = useState<ProjectDraft[]>([]);
  const [selectedDraft, setSelectedDraft] = useState<ProjectDraft | null>(null);
  const [draftDescription, setDraftDescription] = useState('');
  const [draftNotConfigured, setDraftNotConfigured] = useState(false);

  // Knowledge base.
  const [documents, setDocuments] = useState<KnowledgeDocument[]>([]);
  const [docTitle, setDocTitle] = useState('');
  const [docContent, setDocContent] = useState('');
  const [docFileName, setDocFileName] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchLimit, setSearchLimit] = useState('5');
  const [searchResults, setSearchResults] = useState<KnowledgeChunkResult[] | null>(null);
  const [searchMethod, setSearchMethod] = useState('');
  const [askQuery, setAskQuery] = useState('');
  const [askResult, setAskResult] = useState<KnowledgeAskResult | null>(null);

  // Chat.
  const [conversations, setConversations] = useState<AiConversation[]>([]);
  const [selectedConversationId, setSelectedConversationId] = useState('');
  const [messages, setMessages] = useState<AiMessage[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [newConversationTitle, setNewConversationTitle] = useState('');
  const [messageDraft, setMessageDraft] = useState('');
  const [chatNotConfigured, setChatNotConfigured] = useState(false);
  // Phase 10: SSE streaming mode for chat (POST .../ai/chat/stream).
  const [streaming, setStreaming] = useState(false);
  const [streamingText, setStreamingText] = useState<string | null>(null);

  const hasActiveProvider = providers.some((p) => p.isActive);
  const showNotConfiguredHint = providersLoaded && !hasActiveProvider;

  const fmtNum = useCallback(
    (n: number) => new Intl.NumberFormat(locale === 'ar' ? 'ar' : 'en').format(n),
    [locale],
  );
  const fmtUsd = useCallback(
    (n: number) => new Intl.NumberFormat(locale === 'ar' ? 'ar' : 'en', {
      style: 'currency', currency: 'USD',
      minimumFractionDigits: 2, maximumFractionDigits: 4,
    }).format(n),
    [locale],
  );
  const fmtDateTime = useCallback((iso: string | null | undefined): string => {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return new Intl.DateTimeFormat(locale === 'ar' ? 'ar' : 'en', {
      dateStyle: 'medium', timeStyle: 'short',
    }).format(d);
  }, [locale]);

  const setTabError = useCallback((forTab: AiTab, message: string) => {
    setErrors((e) => ({ ...e, [forTab]: message }));
  }, []);
  const setTabNotice = useCallback((forTab: AiTab, message: string) => {
    setNotices((n) => ({ ...n, [forTab]: message }));
  }, []);
  const clearTabMessages = useCallback((forTab: AiTab) => {
    setErrors((e) => ({ ...e, [forTab]: '' }));
    setNotices((n) => ({ ...n, [forTab]: '' }));
  }, []);

  /** Surface API errors with their code; flag ai_not_configured explicitly. */
  const fail = useCallback((forTab: AiTab, e: unknown) => {
    if (e instanceof ApiError && e.code === 'ai_not_configured') {
      if (forTab === 'drafts') setDraftNotConfigured(true);
      if (forTab === 'chat') setChatNotConfigured(true);
    }
    const message = e instanceof ApiError
      ? (e.code ? `${e.message} (${e.code})` : e.message)
      : e instanceof Error ? e.message : t('common.requestFailed');
    setTabError(forTab, message);
  }, [setTabError, t]);

  const loadProviders = useCallback(async () => {
    const r = await api<AiProvidersResponse>(`/workspaces/${enc(workspaceId)}/ai/providers`);
    setProviders(r.providers ?? []);
    setEncryptionConfigured(r.encryptionConfigured ?? null);
    setUsage(r.usage ?? null);
    setProvidersLoaded(true);
  }, [workspaceId]);

  const loadReviews = useCallback(async () => {
    const r = await api<{ reviews: CodeReview[] }>(
      `/workspaces/${enc(workspaceId)}/ai/code-reviews`,
    );
    setReviews(r.reviews ?? []);
  }, [workspaceId]);

  const loadDrafts = useCallback(async () => {
    const r = await api<{ drafts: ProjectDraft[] }>(
      `/workspaces/${enc(workspaceId)}/ai/project-drafts`,
    );
    setDrafts(r.drafts ?? []);
  }, [workspaceId]);

  const loadDocuments = useCallback(async () => {
    const r = await api<{ documents: KnowledgeDocument[] }>(
      `/workspaces/${enc(workspaceId)}/ai/documents`,
    );
    setDocuments(r.documents ?? []);
  }, [workspaceId]);

  const loadConversations = useCallback(async () => {
    const r = await api<{ conversations: AiConversation[] }>(
      `/workspaces/${enc(workspaceId)}/ai/conversations`,
    );
    setConversations(r.conversations ?? []);
  }, [workspaceId]);

  const loadTab = useCallback(async (forTab: AiTab, force = false) => {
    if (!force && loadedRef.current.has(forTab)) return;
    setLoading((l) => ({ ...l, [forTab]: true }));
    try {
      if (forTab === 'providers') await loadProviders();
      else if (forTab === 'reviews') await loadReviews();
      else if (forTab === 'drafts') await loadDrafts();
      else if (forTab === 'knowledge') await loadDocuments();
      else await loadConversations();
      loadedRef.current.add(forTab);
    } catch (e) {
      fail(forTab, e);
    } finally {
      setLoading((l) => ({ ...l, [forTab]: false }));
    }
  }, [fail, loadConversations, loadDocuments, loadDrafts, loadProviders, loadReviews]);

  useEffect(() => { void loadTab(tab); }, [loadTab, tab]);

  async function refreshCurrentTab() {
    clearTabMessages(tab);
    await loadTab(tab, true);
    if (tab === 'chat' && selectedConversationId) {
      await loadMessages(selectedConversationId).catch((e) => fail('chat', e));
    }
  }

  /* ---- Providers ---- */

  function openAddProvider() {
    setEditingProviderId(null);
    setProviderForm(EMPTY_PROVIDER_FORM);
    setProviderFormOpen(true);
  }

  function openEditProvider(provider: AiProvider) {
    const models = provider.models ?? {};
    setEditingProviderId(provider.id);
    setProviderForm({
      name: provider.name,
      kind: provider.kind,
      baseUrl: provider.baseUrl ?? '',
      apiKey: '',
      modelChat: models.chat ?? '',
      modelCodeReview: models.code_review ?? '',
      modelProjectManager: models.project_manager ?? '',
      modelEmbeddings: models.embeddings ?? '',
      temperature: String(provider.temperature ?? ''),
      maxTokens: String(provider.maxTokens ?? ''),
      monthlyTokenLimit: provider.monthlyTokenLimit == null ? '' : String(provider.monthlyTokenLimit),
      monthlyCostLimitUsd: provider.monthlyCostLimitUsd == null ? '' : String(provider.monthlyCostLimitUsd),
      inputCostPer1k: String(provider.inputCostPer1k ?? 0),
      outputCostPer1k: String(provider.outputCostPer1k ?? 0),
      isActive: provider.isActive,
    });
    setProviderFormOpen(true);
    providerFormRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function closeProviderForm() {
    setProviderFormOpen(false);
    setEditingProviderId(null);
    setProviderForm(EMPTY_PROVIDER_FORM);
  }

  async function submitProvider() {
    clearTabMessages('providers');
    if (!providerForm.name.trim()) {
      setTabError('providers', t('ai.nameRequired'));
      return;
    }
    // Empty optional numeric fields mean "no limit"; required ones must parse.
    const parse = (value: string, optional: boolean): number | null | undefined => {
      if (!value.trim()) return optional ? null : undefined;
      const n = Number(value);
      return Number.isFinite(n) && n >= 0 ? n : undefined;
    };
    const temperature = parse(providerForm.temperature, false);
    const maxTokens = parse(providerForm.maxTokens, false);
    const monthlyTokenLimit = parse(providerForm.monthlyTokenLimit, true);
    const monthlyCostLimitUsd = parse(providerForm.monthlyCostLimitUsd, true);
    const inputCostPer1k = parse(providerForm.inputCostPer1k, false);
    const outputCostPer1k = parse(providerForm.outputCostPer1k, false);
    if (
      temperature == null || maxTokens == null || maxTokens <= 0
      || monthlyTokenLimit === undefined || monthlyCostLimitUsd === undefined
      || inputCostPer1k == null || outputCostPer1k == null
    ) {
      setTabError('providers', t('ai.invalidNumber'));
      return;
    }
    const models: AiProviderInput['models'] = {};
    if (providerForm.modelChat.trim()) models.chat = providerForm.modelChat.trim();
    if (providerForm.modelCodeReview.trim()) models.code_review = providerForm.modelCodeReview.trim();
    if (providerForm.modelProjectManager.trim()) {
      models.project_manager = providerForm.modelProjectManager.trim();
    }
    if (providerForm.modelEmbeddings.trim()) models.embeddings = providerForm.modelEmbeddings.trim();
    const body: AiProviderInput = {
      name: providerForm.name.trim(),
      kind: providerForm.kind,
      baseUrl: providerForm.baseUrl.trim() || null,
      models,
      temperature,
      maxTokens: Math.trunc(maxTokens),
      monthlyTokenLimit: monthlyTokenLimit == null ? null : Math.trunc(monthlyTokenLimit),
      monthlyCostLimitUsd,
      inputCostPer1k,
      outputCostPer1k,
      isActive: providerForm.isActive,
    };
    // Empty apiKey is omitted: on PATCH that keeps the stored key.
    if (providerForm.apiKey.trim()) body.apiKey = providerForm.apiKey.trim();
    setBusy('provider-save');
    try {
      const r = editingProviderId
        ? await api<{ provider: AiProvider }>(`/ai/providers/${enc(editingProviderId)}`, {
          method: 'PATCH', body,
        })
        : await api<{ provider: AiProvider }>(`/workspaces/${enc(workspaceId)}/ai/providers`, {
          method: 'POST', body,
        });
      setProviders((ps) => {
        const exists = ps.some((p) => p.id === r.provider.id);
        return exists
          ? ps.map((p) => (p.id === r.provider.id ? r.provider : p))
          : [...ps, r.provider];
      });
      setTabNotice('providers', t('ai.providerSaved', { name: r.provider.name }));
      closeProviderForm();
    } catch (e) { fail('providers', e); } finally { setBusy(''); }
  }

  async function deleteProvider(provider: AiProvider) {
    if (!window.confirm(t('ai.providerDeleteConfirm', { name: provider.name }))) return;
    clearTabMessages('providers');
    setBusy(`provider-delete:${provider.id}`);
    try {
      await api<{ deleted: boolean }>(`/ai/providers/${enc(provider.id)}`, { method: 'DELETE' });
      setProviders((ps) => ps.filter((p) => p.id !== provider.id));
      if (editingProviderId === provider.id) closeProviderForm();
      setTabNotice('providers', t('ai.providerDeleted', { name: provider.name }));
    } catch (e) { fail('providers', e); } finally { setBusy(''); }
  }

  /* ---- Code review ---- */

  async function runCodeReview() {
    clearTabMessages('reviews');
    if (!reviewCode.trim()) {
      setTabError('reviews', t('ai.codeRequired'));
      return;
    }
    setBusy('review-run');
    try {
      const r = await api<{ review: CodeReview }>(
        `/workspaces/${enc(workspaceId)}/ai/code-reviews`,
        {
          method: 'POST',
          body: {
            ...(reviewTitle.trim() ? { title: reviewTitle.trim() } : {}),
            code: reviewCode,
            useAi: reviewUseAi,
          },
        },
      );
      setReviews((rs) => [r.review, ...rs.filter((x) => x.id !== r.review.id)]);
      setSelectedReview(r.review);
      setReviewTitle('');
      setReviewCode('');
      setTabNotice('reviews', t('ai.reviewDone'));
    } catch (e) { fail('reviews', e); } finally { setBusy(''); }
  }

  /* ---- Project drafts ---- */

  async function generateDraft() {
    clearTabMessages('drafts');
    if (!draftDescription.trim()) {
      setTabError('drafts', t('ai.descriptionRequired'));
      return;
    }
    setBusy('draft-generate');
    try {
      const r = await api<{ draft: ProjectDraft }>(
        `/workspaces/${enc(workspaceId)}/ai/project-drafts`,
        { method: 'POST', body: { description: draftDescription.trim() } },
      );
      setDrafts((ds) => [r.draft, ...ds.filter((x) => x.id !== r.draft.id)]);
      setSelectedDraft(r.draft);
      setDraftDescription('');
      setDraftNotConfigured(false);
      setTabNotice('drafts', t('ai.draftGenerated'));
    } catch (e) { fail('drafts', e); } finally { setBusy(''); }
  }

  function replaceDraft(draft: ProjectDraft) {
    setDrafts((ds) => ds.map((d) => (d.id === draft.id ? draft : d)));
    setSelectedDraft((cur) => (cur && cur.id === draft.id ? draft : cur));
  }

  async function approveDraft(draft: ProjectDraft) {
    if (!window.confirm(t('ai.approveConfirm'))) return;
    clearTabMessages('drafts');
    setBusy(`draft-approve:${draft.id}`);
    try {
      const r = await api<ProjectDraftApproveResult>(
        `/ai/project-drafts/${enc(draft.id)}/approve`, { method: 'POST' },
      );
      replaceDraft(r.draft);
      setTabNotice('drafts', t('ai.approvedNotice', {
        project: r.project?.name ?? r.draft.plan?.title ?? '',
        count: (r.tasks ?? []).length,
      }));
    } catch (e) { fail('drafts', e); } finally { setBusy(''); }
  }

  async function discardDraft(draft: ProjectDraft) {
    if (!window.confirm(t('ai.discardConfirm'))) return;
    clearTabMessages('drafts');
    setBusy(`draft-discard:${draft.id}`);
    try {
      const r = await api<{ draft: ProjectDraft }>(
        `/ai/project-drafts/${enc(draft.id)}/discard`, { method: 'POST' },
      );
      replaceDraft(r.draft);
      setTabNotice('drafts', t('ai.discardedNotice'));
    } catch (e) { fail('drafts', e); } finally { setBusy(''); }
  }

  /* ---- Knowledge base ---- */

  function onDocumentFile(file: File | undefined) {
    if (!file) return;
    clearTabMessages('knowledge');
    const reader = new FileReader();
    reader.onload = () => {
      setDocContent(typeof reader.result === 'string' ? reader.result : '');
      setDocFileName(file.name);
      setDocTitle((cur) => cur.trim() || file.name.replace(/\.[^.]+$/, ''));
      setTabNotice('knowledge', t('ai.fileLoaded', { name: file.name }));
    };
    reader.onerror = () => setTabError('knowledge', t('ai.fileReadError', { name: file.name }));
    reader.readAsText(file);
  }

  async function addDocument() {
    clearTabMessages('knowledge');
    if (!docTitle.trim() || !docContent.trim()) {
      setTabError('knowledge', t('ai.titleContentRequired'));
      return;
    }
    setBusy('doc-add');
    try {
      const r = await api<{ document: KnowledgeDocument }>(
        `/workspaces/${enc(workspaceId)}/ai/documents`,
        { method: 'POST', body: { title: docTitle.trim(), content: docContent } },
      );
      setDocuments((ds) => [r.document, ...ds.filter((x) => x.id !== r.document.id)]);
      setDocTitle('');
      setDocContent('');
      setDocFileName('');
      setTabNotice('knowledge', t('ai.documentAdded', { title: r.document.title }));
    } catch (e) { fail('knowledge', e); } finally { setBusy(''); }
  }

  async function deleteDocument(doc: KnowledgeDocument) {
    if (!window.confirm(t('ai.documentDeleteConfirm', { title: doc.title }))) return;
    clearTabMessages('knowledge');
    setBusy(`doc-delete:${doc.id}`);
    try {
      await api<{ deleted: boolean }>(`/ai/documents/${enc(doc.id)}`, { method: 'DELETE' });
      setDocuments((ds) => ds.filter((d) => d.id !== doc.id));
      setSearchResults(null);
      setAskResult(null);
      setTabNotice('knowledge', t('ai.documentDeleted', { title: doc.title }));
    } catch (e) { fail('knowledge', e); } finally { setBusy(''); }
  }

  async function searchKnowledge() {
    clearTabMessages('knowledge');
    if (!searchQuery.trim()) {
      setTabError('knowledge', t('ai.queryRequired'));
      return;
    }
    const limit = Number(searchLimit);
    setBusy('knowledge-search');
    try {
      const r = await api<KnowledgeSearchResult>(
        `/workspaces/${enc(workspaceId)}/ai/knowledge/search`,
        {
          method: 'POST',
          body: {
            query: searchQuery.trim(),
            ...(Number.isFinite(limit) && limit > 0 ? { limit: Math.trunc(limit) } : {}),
          },
        },
      );
      setSearchResults(r.results ?? []);
      setSearchMethod(r.method ?? '');
    } catch (e) { fail('knowledge', e); } finally { setBusy(''); }
  }

  async function askKnowledge() {
    clearTabMessages('knowledge');
    if (!askQuery.trim()) {
      setTabError('knowledge', t('ai.queryRequired'));
      return;
    }
    setBusy('knowledge-ask');
    try {
      const r = await api<KnowledgeAskResult>(
        `/workspaces/${enc(workspaceId)}/ai/knowledge/ask`,
        { method: 'POST', body: { query: askQuery.trim() } },
      );
      setAskResult({ ...r, citations: r.citations ?? [] });
    } catch (e) { fail('knowledge', e); } finally { setBusy(''); }
  }

  /* ---- Chat ---- */

  const loadMessages = useCallback(async (conversationId: string) => {
    setMessagesLoading(true);
    try {
      const r = await api<{ conversation: AiConversation; messages: AiMessage[] }>(
        `/ai/conversations/${enc(conversationId)}`,
      );
      setMessages(r.messages ?? []);
      if (r.conversation) {
        setConversations((cs) => cs.map((c) => (c.id === r.conversation.id ? r.conversation : c)));
      }
    } finally {
      setMessagesLoading(false);
    }
  }, []);

  function selectConversation(conversationId: string) {
    setSelectedConversationId(conversationId);
    setMessages([]);
    clearTabMessages('chat');
    loadMessages(conversationId).catch((e) => fail('chat', e));
  }

  async function createConversation() {
    clearTabMessages('chat');
    setBusy('chat-create');
    try {
      const r = await api<{ conversation: AiConversation }>(
        `/workspaces/${enc(workspaceId)}/ai/conversations`,
        {
          method: 'POST',
          body: newConversationTitle.trim() ? { title: newConversationTitle.trim() } : {},
        },
      );
      setConversations((cs) => [r.conversation, ...cs.filter((c) => c.id !== r.conversation.id)]);
      setNewConversationTitle('');
      setSelectedConversationId(r.conversation.id);
      setMessages([]);
    } catch (e) { fail('chat', e); } finally { setBusy(''); }
  }

  async function sendMessageRegular(content: string) {
    const r = await api<{ userMessage: AiMessage; assistantMessage: AiMessage }>(
      `/ai/conversations/${enc(selectedConversationId)}/messages`,
      { method: 'POST', body: { content } },
    );
    setMessages((ms) => {
      const ids = new Set(ms.map((m) => m.id));
      return [...ms, ...[r.userMessage, r.assistantMessage].filter((m) => m && !ids.has(m.id))];
    });
  }

  /**
   * Phase 10 streaming send: POST /workspaces/:id/ai/chat/stream (SSE).
   * Contract: body { conversationId, content }; events are `data:` lines of
   * JSON — { delta } (also content/token/text) for chunks, { done: true }
   * or event: done to finish, { error: { code, message } } / event: error
   * on failure. Plain-text data lines are treated as deltas. On success the
   * conversation is reloaded from the server (source of truth). If the
   * stream fails before any chunk arrives (e.g. 404/501/503 while the
   * endpoint is not built/configured), fall back to the regular send path
   * with an explicit notice; a failure after partial output keeps the
   * partial reply visible and does NOT resend (no duplicate message).
   */
  async function sendMessageStreaming(content: string) {
    const res = await apiFetch(`/workspaces/${enc(workspaceId)}/ai/chat/stream`, {
      method: 'POST',
      body: { conversationId: selectedConversationId, content },
    });
    if (!res.ok || !res.body) {
      const payload = (await res.json().catch(() => ({}))) as {
        error?: { code?: string; message?: string };
      };
      throw new ApiError(
        payload.error?.message ?? `Request failed (${res.status})`,
        res.status, payload.error?.code,
      );
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let received = '';
    let streamError: ApiError | null = null;
    setStreamingText('');
    const handleEvent = (rawEvent: string) => {
      let eventName = '';
      const dataLines: string[] = [];
      for (const line of rawEvent.split('\n')) {
        if (line.startsWith('event:')) eventName = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      }
      const data = dataLines.join('\n');
      if (!data || data === '[DONE]') return;
      let parsed: Record<string, unknown> | null = null;
      try { parsed = JSON.parse(data) as Record<string, unknown>; } catch { parsed = null; }
      if (eventName === 'error' || parsed?.error) {
        const e = (parsed?.error ?? {}) as { code?: string; message?: string };
        streamError = new ApiError(e.message ?? data, 502, e.code);
        return;
      }
      const delta = parsed
        ? (parsed.delta ?? parsed.content ?? parsed.token ?? parsed.text)
        : data;
      if (typeof delta === 'string' && delta) {
        received += delta;
        setStreamingText(received);
      }
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let idx = buffer.indexOf('\n\n');
        while (idx >= 0) {
          handleEvent(buffer.slice(0, idx));
          buffer = buffer.slice(idx + 2);
          idx = buffer.indexOf('\n\n');
        }
      }
      if (buffer.trim()) handleEvent(buffer);
    } finally {
      reader.releaseLock();
    }
    if (streamError) {
      // Tag whether partial output arrived so the caller can decide fallback.
      (streamError as ApiError & { partial?: string }).partial = received || undefined;
      throw streamError;
    }
    return received;
  }

  async function sendMessage() {
    if (!selectedConversationId || !messageDraft.trim()) return;
    const content = messageDraft.trim();
    clearTabMessages('chat');
    setBusy('chat-send');
    try {
      if (streaming) {
        try {
          await sendMessageStreaming(content);
          setMessageDraft('');
          setChatNotConfigured(false);
          await loadMessages(selectedConversationId).catch(() => {});
        } catch (streamErr) {
          const partial = (streamErr as { partial?: string }).partial;
          if (partial) {
            // Keep the partial reply; never resend (would duplicate).
            setMessages((ms) => [...ms, {
              id: `stream-partial-${Date.now()}`, role: 'assistant',
              content: partial, createdAt: new Date().toISOString(),
            }]);
            setMessageDraft('');
            setTabError('chat', t('ai.streamingFailed'));
          } else if (streamErr instanceof ApiError && streamErr.code === 'ai_not_configured') {
            throw streamErr;
          } else {
            setTabNotice('chat', t('ai.streamingFallback'));
            await sendMessageRegular(content);
            setMessageDraft('');
            setChatNotConfigured(false);
          }
        } finally {
          setStreamingText(null);
        }
      } else {
        await sendMessageRegular(content);
        setMessageDraft('');
        setChatNotConfigured(false);
      }
    } catch (e) { fail('chat', e); } finally { setBusy(''); }
  }

  /* ---- Shared render helpers ---- */

  const chunkList = (chunks: KnowledgeChunkResult[]) => (
    <ul className="clean">
      {chunks.map((chunk) => (
        <li key={chunk.chunkId} style={{ display: 'block' }}>
          <div className="row" style={{ gap: 6 }}>
            <strong>{chunk.documentTitle}</strong>
            <span className="chip">{t('ai.chunk', { index: chunk.chunkIndex })}</span>
            <span className="chip">
              {t('ai.score')}: <span dir="ltr">{Number(chunk.score ?? 0).toFixed(3)}</span>
            </span>
          </div>
          <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: '8px 0 0' }}>
            {chunk.content}
          </p>
        </li>
      ))}
    </ul>
  );

  const tabMessages = (forTab: AiTab) => (
    <>
      {errors[forTab] && <p className="error" role="alert">{errors[forTab]}</p>}
      {notices[forTab] && <p className="notice" role="status">{notices[forTab]}</p>}
      {loading[forTab] && <p className="muted">{t('common.loading')}</p>}
    </>
  );

  const notConfiguredBanner = (flagged: boolean) => (
    (flagged || showNotConfiguredHint) && (
      <p className="notice" role="alert" style={{ borderColor: 'var(--warning)' }}>
        {t('ai.notConfigured')}
      </p>
    )
  );

  const providerField = (
    id: string, label: string, value: string,
    onChange: (value: string) => void,
    options: { type?: string; placeholder?: string; dir?: 'ltr'; step?: string; min?: string } = {},
  ) => (
    <div>
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type={options.type ?? 'text'}
        placeholder={options.placeholder}
        dir={options.dir}
        step={options.step}
        min={options.min}
        autoComplete="off"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );

  const findingItem = (finding: CodeReviewFinding) => (
    <li key={finding.id} style={{ display: 'block' }}>
      <div className="row" style={{ gap: 6 }}>
        <span className="badge">
          {SEVERITIES.includes(finding.severity)
            ? t(`ai.severity.${finding.severity}`) : finding.severity}
        </span>
        <span className="badge">
          {finding.source === 'ai' || finding.source === 'static'
            ? t(`ai.source.${finding.source}`) : finding.source}
        </span>
        <span className="chip">{t('ai.category')}: {finding.category}</span>
        {finding.filePath && (
          <span className="chip">
            <code dir="ltr">
              {finding.filePath}
              {finding.line != null ? `:${finding.line}` : ''}
            </code>
          </span>
        )}
        <span className="chip">
          {t('ai.confidence')}:{' '}
          {fmtNum(Math.round(
            (finding.confidence ?? 0) <= 1
              ? (finding.confidence ?? 0) * 100
              : finding.confidence ?? 0,
          ))}%
        </span>
      </div>
      {finding.evidence && (
        <>
          <p className="muted" style={{ margin: '10px 0 0' }}>{t('ai.evidence')}</p>
          <pre dir="ltr" style={{ ...preStyle, ...monoStyle }}>{finding.evidence}</pre>
        </>
      )}
      <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
        <strong>{t('ai.explanation')}: </strong>{finding.explanation}
      </p>
      <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
        <strong>{t('ai.suggestion')}: </strong>{finding.suggestion}
      </p>
    </li>
  );

  return (
    <section className="panel">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h2 style={{ margin: 0 }}>{t('ai.title')}</h2>
        <button
          className="btn secondary small"
          disabled={!!loading[tab]}
          onClick={() => void refreshCurrentTab()}
        >
          {t('common.refresh')}
        </button>
      </div>
      <p className="muted">{t('ai.subtitle')}</p>
      {!canUse && <p className="muted">{t('ai.viewerReadOnly')}</p>}

      <div className="tabs" role="group" aria-label={t('ai.title')}>
        {TABS.map((key) => (
          <button
            key={key}
            className="btn secondary"
            type="button"
            aria-pressed={tab === key}
            onClick={() => setTab(key)}
          >
            {t(`ai.tabs.${key}`)}
          </button>
        ))}
      </div>

      {tab === 'providers' && (
        <div>
          {tabMessages('providers')}
          {encryptionConfigured === false && (
            <p className="notice" role="alert" style={{ borderColor: 'var(--error)' }}>
              {t('ai.encryptionWarning')}
            </p>
          )}
          {!canManageProviders && canUse && (
            <p className="muted">{t('ai.providersManageNote')}</p>
          )}

          {usage && (
            <>
              <h3>{t('ai.usageTitle')}</h3>
              <div className="row" style={{ gap: 6 }}>
                <span className="chip">{t('ai.monthTokens')}: {fmtNum(usage.monthTokens ?? 0)}</span>
                <span className="chip">{t('ai.monthCost')}: {fmtUsd(usage.monthCostUsd ?? 0)}</span>
              </div>
              {Object.keys(usage.byFeature ?? {}).length > 0 ? (
                <table className="list">
                  <thead>
                    <tr>
                      <th>{t('ai.feature')}</th>
                      <th>{t('ai.tokens')}</th>
                      <th>{t('ai.cost')}</th>
                      <th>{t('ai.calls')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {Object.entries(usage.byFeature).map(([feature, stats]) => (
                      <tr key={feature}>
                        <td><code dir="ltr">{feature}</code></td>
                        <td>{fmtNum(stats.tokens ?? 0)}</td>
                        <td>{fmtUsd(stats.costUsd ?? 0)}</td>
                        <td>{fmtNum(stats.calls ?? 0)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p className="muted">{t('ai.noUsage')}</p>
              )}
            </>
          )}

          {canManageProviders && !providerFormOpen && (
            <div className="row" style={{ marginTop: 14 }}>
              <button className="btn" onClick={openAddProvider}>{t('ai.addProvider')}</button>
            </div>
          )}

          {canManageProviders && providerFormOpen && (
            <div ref={providerFormRef} style={{ marginTop: 14 }}>
              <h3>{editingProviderId ? t('ai.editProvider') : t('ai.addProvider')}</h3>
              <div className="form-grid">
                {providerField('ai-provider-name', t('ai.providerName'), providerForm.name,
                  (v) => setProviderForm((f) => ({ ...f, name: v })))}
                <div>
                  <label htmlFor="ai-provider-kind">{t('ai.providerKind')}</label>
                  <select
                    id="ai-provider-kind"
                    value={providerForm.kind}
                    onChange={(e) => setProviderForm((f) => ({
                      ...f, kind: e.target.value as AiProviderKind,
                    }))}
                  >
                    {PROVIDER_KINDS.map((kind) => (
                      <option key={kind} value={kind}>{t(`ai.kindName.${kind}`)}</option>
                    ))}
                  </select>
                </div>
                {providerField('ai-provider-base-url', t('ai.baseUrl'), providerForm.baseUrl,
                  (v) => setProviderForm((f) => ({ ...f, baseUrl: v })),
                  { placeholder: t('ai.baseUrlPlaceholder'), dir: 'ltr' })}
                {providerField('ai-provider-api-key', t('ai.apiKey'), providerForm.apiKey,
                  (v) => setProviderForm((f) => ({ ...f, apiKey: v })),
                  {
                    type: 'password',
                    placeholder: editingProviderId
                      ? t('ai.apiKeyPlaceholderEdit') : t('ai.apiKeyPlaceholderNew'),
                    dir: 'ltr',
                  })}
              </div>
              <p className="muted">{t('ai.keyNote')}</p>
              <h3>{t('ai.modelsTitle')}</h3>
              <div className="form-grid">
                {providerField('ai-model-chat', t('ai.modelChat'), providerForm.modelChat,
                  (v) => setProviderForm((f) => ({ ...f, modelChat: v })),
                  { placeholder: t('ai.modelPlaceholder'), dir: 'ltr' })}
                {providerField('ai-model-code-review', t('ai.modelCodeReview'),
                  providerForm.modelCodeReview,
                  (v) => setProviderForm((f) => ({ ...f, modelCodeReview: v })),
                  { placeholder: t('ai.modelPlaceholder'), dir: 'ltr' })}
                {providerField('ai-model-project-manager', t('ai.modelProjectManager'),
                  providerForm.modelProjectManager,
                  (v) => setProviderForm((f) => ({ ...f, modelProjectManager: v })),
                  { placeholder: t('ai.modelPlaceholder'), dir: 'ltr' })}
                {providerField('ai-model-embeddings', t('ai.modelEmbeddings'),
                  providerForm.modelEmbeddings,
                  (v) => setProviderForm((f) => ({ ...f, modelEmbeddings: v })),
                  { placeholder: t('ai.modelPlaceholder'), dir: 'ltr' })}
              </div>
              <div className="form-grid">
                {providerField('ai-provider-temperature', t('ai.temperature'),
                  providerForm.temperature,
                  (v) => setProviderForm((f) => ({ ...f, temperature: v })),
                  { type: 'number', step: '0.1', min: '0', dir: 'ltr' })}
                {providerField('ai-provider-max-tokens', t('ai.maxTokens'),
                  providerForm.maxTokens,
                  (v) => setProviderForm((f) => ({ ...f, maxTokens: v })),
                  { type: 'number', step: '1', min: '1', dir: 'ltr' })}
                {providerField('ai-provider-token-limit', t('ai.monthlyTokenLimit'),
                  providerForm.monthlyTokenLimit,
                  (v) => setProviderForm((f) => ({ ...f, monthlyTokenLimit: v })),
                  {
                    type: 'number', step: '1', min: '0', dir: 'ltr',
                    placeholder: t('ai.noLimitPlaceholder'),
                  })}
                {providerField('ai-provider-cost-limit', t('ai.monthlyCostLimit'),
                  providerForm.monthlyCostLimitUsd,
                  (v) => setProviderForm((f) => ({ ...f, monthlyCostLimitUsd: v })),
                  {
                    type: 'number', step: '0.01', min: '0', dir: 'ltr',
                    placeholder: t('ai.noLimitPlaceholder'),
                  })}
                {providerField('ai-provider-input-cost', t('ai.inputCost'),
                  providerForm.inputCostPer1k,
                  (v) => setProviderForm((f) => ({ ...f, inputCostPer1k: v })),
                  { type: 'number', step: '0.0001', min: '0', dir: 'ltr' })}
                {providerField('ai-provider-output-cost', t('ai.outputCost'),
                  providerForm.outputCostPer1k,
                  (v) => setProviderForm((f) => ({ ...f, outputCostPer1k: v })),
                  { type: 'number', step: '0.0001', min: '0', dir: 'ltr' })}
              </div>
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={providerForm.isActive}
                  onChange={(e) => setProviderForm((f) => ({ ...f, isActive: e.target.checked }))}
                />
                {t('ai.isActive')}
              </label>
              <div className="row" style={{ marginTop: 12 }}>
                <button
                  className="btn"
                  disabled={busy === 'provider-save'}
                  onClick={() => void submitProvider()}
                >
                  {busy === 'provider-save' ? t('ai.saving') : t('common.save')}
                </button>
                <button className="btn secondary" onClick={closeProviderForm}>
                  {t('common.cancel')}
                </button>
              </div>
            </div>
          )}

          {!loading.providers && providers.length === 0 && !errors.providers && (
            <p className="muted">{t('ai.emptyProviders')}</p>
          )}
          <ul className="clean">
            {providers.map((provider) => {
              const models = provider.models ?? {};
              const modelEntries = ([
                ['chat', models.chat],
                ['code_review', models.code_review],
                ['project_manager', models.project_manager],
                ['embeddings', models.embeddings],
              ] as [string, string | undefined][]).filter(([, model]) => !!model);
              return (
                <li key={provider.id} style={{ display: 'block' }}>
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <span>
                      <strong>{provider.name}</strong>{' '}
                      <span className="badge">
                        {PROVIDER_KINDS.includes(provider.kind)
                          ? t(`ai.kindName.${provider.kind}`) : provider.kind}
                      </span>{' '}
                      <span className="badge">
                        {provider.isActive ? t('ai.active') : t('ai.inactive')}
                      </span>
                    </span>
                    <span className="chip">
                      {provider.hasKey
                        ? t('ai.keySaved', { last4: provider.keyLast4 ?? '••••' })
                        : t('ai.keyMissing')}
                    </span>
                  </div>
                  {provider.baseUrl && (
                    <p className="muted" style={{ margin: '6px 0' }}>
                      {t('ai.baseUrl')}: <code dir="ltr">{provider.baseUrl}</code>
                    </p>
                  )}
                  <div className="row" style={{ gap: 6, marginTop: 6 }}>
                    {modelEntries.map(([feature, model]) => (
                      <span key={feature} className="chip">
                        <code dir="ltr">{feature}</code>: <code dir="ltr">{model}</code>
                      </span>
                    ))}
                    <span className="chip">{t('ai.temperature')}: {provider.temperature}</span>
                    <span className="chip">
                      {t('ai.maxTokens')}: {fmtNum(provider.maxTokens ?? 0)}
                    </span>
                    <span className="chip">
                      {t('ai.monthlyTokenLimit')}:{' '}
                      {provider.monthlyTokenLimit == null
                        ? t('ai.noLimit') : fmtNum(provider.monthlyTokenLimit)}
                    </span>
                    <span className="chip">
                      {t('ai.monthlyCostLimit')}:{' '}
                      {provider.monthlyCostLimitUsd == null
                        ? t('ai.noLimit') : fmtUsd(provider.monthlyCostLimitUsd)}
                    </span>
                    <span className="chip">
                      {t('ai.inputCost')}: {fmtUsd(provider.inputCostPer1k ?? 0)}
                    </span>
                    <span className="chip">
                      {t('ai.outputCost')}: {fmtUsd(provider.outputCostPer1k ?? 0)}
                    </span>
                  </div>
                  {canManageProviders && (
                    <div className="row" style={{ marginTop: 10 }}>
                      <button
                        className="btn secondary small"
                        onClick={() => openEditProvider(provider)}
                      >
                        {t('common.edit')}
                      </button>
                      <button
                        className="btn danger small"
                        disabled={busy === `provider-delete:${provider.id}`}
                        onClick={() => void deleteProvider(provider)}
                      >
                        {t('common.delete')}
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {tab === 'reviews' && (
        <div>
          {tabMessages('reviews')}
          {canUse && (
            <div>
              <label htmlFor="ai-review-title">{t('ai.reviewTitle')}</label>
              <input
                id="ai-review-title"
                placeholder={t('ai.reviewTitlePlaceholder')}
                value={reviewTitle}
                onChange={(e) => setReviewTitle(e.target.value)}
              />
              <label htmlFor="ai-review-code">{t('ai.codeLabel')}</label>
              <textarea
                id="ai-review-code"
                dir="ltr"
                rows={12}
                style={monoStyle}
                placeholder={t('ai.codePlaceholder')}
                value={reviewCode}
                onChange={(e) => setReviewCode(e.target.value)}
              />
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={reviewUseAi}
                  onChange={(e) => setReviewUseAi(e.target.checked)}
                />
                {t('ai.useAi')}
              </label>
              {reviewUseAi && showNotConfiguredHint && (
                <p className="muted">{t('ai.reviewNoProviderHint')}</p>
              )}
              <div className="row" style={{ marginTop: 10 }}>
                <button
                  className="btn"
                  disabled={!reviewCode.trim() || busy === 'review-run'}
                  onClick={() => void runCodeReview()}
                >
                  {busy === 'review-run' ? t('ai.runningReview') : t('ai.runReview')}
                </button>
              </div>
            </div>
          )}

          <h3>{t('ai.pastReviews')}</h3>
          {!loading.reviews && reviews.length === 0 && !errors.reviews && (
            <p className="muted">{t('ai.emptyReviews')}</p>
          )}
          <ul className="clean">
            {reviews.map((review) => (
              <li key={review.id}>
                <span>
                  <button
                    className="btn secondary small"
                    aria-pressed={selectedReview?.id === review.id}
                    onClick={() => setSelectedReview(review)}
                  >
                    {review.title || t('ai.untitledReview')}
                  </button>{' '}
                  <span className="badge">{review.status}</span>{' '}
                  <span className="badge">
                    {review.aiUsed ? t('ai.aiUsed') : t('ai.aiNotUsed')}
                  </span>
                </span>
                <span className="muted">{fmtDateTime(review.createdAt)}</span>
              </li>
            ))}
          </ul>

          {selectedReview && (
            <div style={{ marginTop: 16 }}>
              <h3>{selectedReview.title || t('ai.untitledReview')}</h3>
              <div className="row" style={{ gap: 6 }}>
                <span className="badge">{selectedReview.status}</span>
                <span className="badge">
                  {selectedReview.aiUsed ? t('ai.aiUsed') : t('ai.aiNotUsed')}
                </span>
                <span className="chip">{fmtDateTime(selectedReview.createdAt)}</span>
              </div>
              {selectedReview.aiError && (
                <p className="notice" role="alert" style={{ borderColor: 'var(--warning)' }}>
                  {t('ai.aiError')}: {selectedReview.aiError}
                </p>
              )}
              {selectedReview.summary && (
                <>
                  <h3>{t('ai.summary')}</h3>
                  <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                    {selectedReview.summary}
                  </p>
                </>
              )}
              <h3>{t('ai.findings')}</h3>
              {selectedReview.findings === undefined && (
                <p className="muted">{t('ai.findingsUnavailable')}</p>
              )}
              {selectedReview.findings !== undefined && selectedReview.findings.length === 0 && (
                <p className="muted">{t('ai.noFindings')}</p>
              )}
              {SEVERITIES.map((severity) => {
                const group = (selectedReview.findings ?? [])
                  .filter((f) => f.severity === severity);
                if (group.length === 0) return null;
                return (
                  <div key={severity}>
                    <h3 style={{ color: SEVERITY_COLORS[severity] }}>
                      {t(`ai.severity.${severity}`)} ({fmtNum(group.length)})
                    </h3>
                    <ul className="clean">{group.map(findingItem)}</ul>
                  </div>
                );
              })}
              {(selectedReview.findings ?? []).some(
                (f) => !SEVERITIES.includes(f.severity),
              ) && (
                <div>
                  <h3>{t('ai.unknownSeverityFindings')}</h3>
                  <ul className="clean">
                    {(selectedReview.findings ?? [])
                      .filter((f) => !SEVERITIES.includes(f.severity))
                      .map(findingItem)}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {tab === 'drafts' && (
        <div>
          {tabMessages('drafts')}
          {notConfiguredBanner(draftNotConfigured)}
          {canUse && (
            <div>
              <label htmlFor="ai-draft-description">{t('ai.descriptionLabel')}</label>
              <textarea
                id="ai-draft-description"
                rows={5}
                placeholder={t('ai.descriptionPlaceholder')}
                value={draftDescription}
                onChange={(e) => setDraftDescription(e.target.value)}
              />
              <div className="row" style={{ marginTop: 10 }}>
                <button
                  className="btn"
                  disabled={!draftDescription.trim() || busy === 'draft-generate'}
                  onClick={() => void generateDraft()}
                >
                  {busy === 'draft-generate' ? t('ai.generatingDraft') : t('ai.generateDraft')}
                </button>
              </div>
            </div>
          )}

          <h3>{t('ai.draftsList')}</h3>
          {!loading.drafts && drafts.length === 0 && !errors.drafts && (
            <p className="muted">{t('ai.emptyDrafts')}</p>
          )}
          <ul className="clean">
            {drafts.map((draft) => (
              <li key={draft.id}>
                <span>
                  <button
                    className="btn secondary small"
                    aria-pressed={selectedDraft?.id === draft.id}
                    onClick={() => setSelectedDraft(draft)}
                  >
                    {draft.plan?.title || t('ai.untitledDraft')}
                  </button>{' '}
                  <span className="badge">
                    {['draft', 'approved', 'discarded'].includes(draft.status)
                      ? t(`ai.draftStatus.${draft.status}`) : draft.status}
                  </span>
                </span>
                <span className="muted">{fmtDateTime(draft.createdAt)}</span>
              </li>
            ))}
          </ul>

          {selectedDraft && (
            <div style={{ marginTop: 16 }}>
              <h3>{selectedDraft.plan?.title || t('ai.untitledDraft')}</h3>
              <div className="row" style={{ gap: 6 }}>
                <span className="badge">
                  {['draft', 'approved', 'discarded'].includes(selectedDraft.status)
                    ? t(`ai.draftStatus.${selectedDraft.status}`) : selectedDraft.status}
                </span>
                <span className="chip">{fmtDateTime(selectedDraft.createdAt)}</span>
                {selectedDraft.projectId && (
                  <span className="chip">
                    {t('ai.linkedProjectId')}: <code dir="ltr">{selectedDraft.projectId}</code>
                  </span>
                )}
              </div>
              <p className="muted" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                {t('ai.originalDescription')}: {selectedDraft.description}
              </p>
              {selectedDraft.plan?.summary && (
                <>
                  <h3>{t('ai.summary')}</h3>
                  <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                    {selectedDraft.plan.summary}
                  </p>
                </>
              )}
              {(selectedDraft.plan?.functionalRequirements ?? []).length > 0 && (
                <>
                  <h3>{t('ai.functionalRequirements')}</h3>
                  <ul>
                    {selectedDraft.plan.functionalRequirements.map((item, i) => (
                      <li key={i}>{item}</li>
                    ))}
                  </ul>
                </>
              )}
              {(selectedDraft.plan?.nonFunctionalRequirements ?? []).length > 0 && (
                <>
                  <h3>{t('ai.nonFunctionalRequirements')}</h3>
                  <ul>
                    {selectedDraft.plan.nonFunctionalRequirements.map((item, i) => (
                      <li key={i}>{item}</li>
                    ))}
                  </ul>
                </>
              )}
              {(selectedDraft.plan?.phases ?? []).length > 0 && (
                <>
                  <h3>{t('ai.phases')}</h3>
                  {selectedDraft.plan.phases.map((phase, phaseIndex) => (
                    <div key={phaseIndex} style={{ marginTop: 12 }}>
                      <strong>{phase.name}</strong>
                      {phase.description && (
                        <p className="muted" style={{ margin: '4px 0' }}>{phase.description}</p>
                      )}
                      <ul className="clean">
                        {(phase.tasks ?? []).map((task, taskIndex) => (
                          <li key={taskIndex} style={{ display: 'block' }}>
                            <div className="row" style={{ gap: 6 }}>
                              <strong>{task.title}</strong>
                              <span className="chip">
                                {t('taskForm.priority')}:{' '}
                                {PRIORITIES.includes(task.priority)
                                  ? t(`priority.${task.priority}`) : task.priority}
                              </span>
                              <span className="chip">
                                {t('ai.taskEstimate', {
                                  min: task.estimateDaysMin, max: task.estimateDaysMax,
                                })}
                              </span>
                            </div>
                            {task.description && (
                              <p
                                className="muted"
                                style={{
                                  margin: '6px 0 0', whiteSpace: 'pre-wrap',
                                  overflowWrap: 'anywhere',
                                }}
                              >
                                {task.description}
                              </p>
                            )}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </>
              )}
              {(selectedDraft.plan?.risks ?? []).length > 0 && (
                <>
                  <h3>{t('ai.risks')}</h3>
                  <ul className="clean">
                    {selectedDraft.plan.risks.map((risk, i) => (
                      <li key={i} style={{ display: 'block' }}>
                        <strong>{risk.title}</strong>
                        <p className="muted" style={{ margin: '4px 0 0' }}>
                          {t('ai.mitigation')}: {risk.mitigation}
                        </p>
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {(selectedDraft.plan?.assumptions ?? []).length > 0 && (
                <>
                  <h3>{t('ai.assumptions')}</h3>
                  <ul>
                    {selectedDraft.plan.assumptions.map((item, i) => <li key={i}>{item}</li>)}
                  </ul>
                </>
              )}
              {selectedDraft.plan?.estimate && (
                <>
                  <h3>{t('ai.estimate')}</h3>
                  <p>
                    {t('ai.estimateDays', {
                      min: selectedDraft.plan.estimate.daysMin,
                      max: selectedDraft.plan.estimate.daysMax,
                    })}
                    {selectedDraft.plan.estimate.currencyNote
                      ? ` — ${selectedDraft.plan.estimate.currencyNote}` : ''}
                  </p>
                </>
              )}
              {canUse && selectedDraft.status === 'draft' && (
                <div className="row" style={{ marginTop: 14 }}>
                  <button
                    className="btn"
                    disabled={busy === `draft-approve:${selectedDraft.id}`}
                    onClick={() => void approveDraft(selectedDraft)}
                  >
                    {busy === `draft-approve:${selectedDraft.id}`
                      ? t('ai.approving') : t('ai.approve')}
                  </button>
                  <button
                    className="btn danger"
                    disabled={busy === `draft-discard:${selectedDraft.id}`}
                    onClick={() => void discardDraft(selectedDraft)}
                  >
                    {busy === `draft-discard:${selectedDraft.id}`
                      ? t('ai.discarding') : t('ai.discard')}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {tab === 'knowledge' && (
        <div>
          {tabMessages('knowledge')}
          {canUse && (
            <div>
              <h3>{t('ai.addDocumentTitle')}</h3>
              <label htmlFor="ai-doc-file">{t('ai.uploadFile')}</label>
              <input
                id="ai-doc-file"
                type="file"
                accept=".txt,.md,.markdown,text/plain,text/markdown"
                onChange={(e) => {
                  onDocumentFile(e.target.files?.[0]);
                  e.target.value = '';
                }}
              />
              {docFileName && (
                <p className="muted">{t('ai.fileLoaded', { name: docFileName })}</p>
              )}
              <label htmlFor="ai-doc-title">{t('ai.documentTitle')}</label>
              <input
                id="ai-doc-title"
                placeholder={t('ai.documentTitlePlaceholder')}
                value={docTitle}
                onChange={(e) => setDocTitle(e.target.value)}
              />
              <label htmlFor="ai-doc-content">{t('ai.documentContent')}</label>
              <textarea
                id="ai-doc-content"
                rows={8}
                placeholder={t('ai.documentContentPlaceholder')}
                value={docContent}
                onChange={(e) => setDocContent(e.target.value)}
              />
              <div className="row" style={{ marginTop: 10 }}>
                <button
                  className="btn"
                  disabled={!docTitle.trim() || !docContent.trim() || busy === 'doc-add'}
                  onClick={() => void addDocument()}
                >
                  {busy === 'doc-add' ? t('ai.addingDocument') : t('ai.addDocument')}
                </button>
              </div>
            </div>
          )}

          <h3>{t('ai.documentsList')}</h3>
          {!loading.knowledge && documents.length === 0 && !errors.knowledge && (
            <p className="muted">{t('ai.emptyDocuments')}</p>
          )}
          <ul className="clean">
            {documents.map((doc) => (
              <li key={doc.id}>
                <span>
                  <strong>{doc.title}</strong>{' '}
                  <span className="chip">{t('ai.chunks', { count: doc.chunkCount ?? 0 })}</span>{' '}
                  <span className="badge">
                    {doc.embeddingMethod === 'provider' || doc.embeddingMethod === 'local-hash'
                      ? t(`ai.embeddingMethod.${doc.embeddingMethod}`) : doc.embeddingMethod}
                  </span>{' '}
                  <span className="muted">{fmtDateTime(doc.createdAt)}</span>
                </span>
                {canUse && (
                  <button
                    className="btn danger small"
                    disabled={busy === `doc-delete:${doc.id}`}
                    onClick={() => void deleteDocument(doc)}
                  >
                    {t('common.delete')}
                  </button>
                )}
              </li>
            ))}
          </ul>

          {canUse && (
            <>
              <h3>{t('ai.searchTitle')}</h3>
              <div className="row">
                <input
                  aria-label={t('ai.searchQuery')}
                  placeholder={t('ai.searchPlaceholder')}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && searchQuery.trim() && busy !== 'knowledge-search') {
                      void searchKnowledge();
                    }
                  }}
                />
                <input
                  aria-label={t('ai.searchLimit')}
                  type="number"
                  min="1"
                  dir="ltr"
                  style={{ flex: '0 0 110px', minWidth: 110 }}
                  value={searchLimit}
                  onChange={(e) => setSearchLimit(e.target.value)}
                />
                <button
                  className="btn"
                  disabled={!searchQuery.trim() || busy === 'knowledge-search'}
                  onClick={() => void searchKnowledge()}
                >
                  {busy === 'knowledge-search' ? t('ai.searching') : t('ai.search')}
                </button>
              </div>
              {searchResults !== null && (
                <div style={{ marginTop: 12 }}>
                  <div className="row" style={{ gap: 6 }}>
                    <strong>{t('ai.searchResults')}</strong>
                    {searchMethod && (
                      <span className="chip">
                        {t('ai.methodLabel')}: <code dir="ltr">{searchMethod}</code>
                      </span>
                    )}
                  </div>
                  {searchResults.length === 0
                    ? <p className="muted">{t('ai.noResults')}</p>
                    : chunkList(searchResults)}
                </div>
              )}

              <h3>{t('ai.askTitle')}</h3>
              <div className="row">
                <input
                  aria-label={t('ai.askQuery')}
                  placeholder={t('ai.askPlaceholder')}
                  value={askQuery}
                  onChange={(e) => setAskQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && askQuery.trim() && busy !== 'knowledge-ask') {
                      void askKnowledge();
                    }
                  }}
                />
                <button
                  className="btn"
                  disabled={!askQuery.trim() || busy === 'knowledge-ask'}
                  onClick={() => void askKnowledge()}
                >
                  {busy === 'knowledge-ask' ? t('ai.asking') : t('ai.ask')}
                </button>
              </div>
              {askResult && (
                <div style={{ marginTop: 12 }}>
                  <div className="row" style={{ gap: 6 }}>
                    <strong>{t('ai.answer')}</strong>
                    <span className="badge">
                      {askResult.mode === 'ai' || askResult.mode === 'extractive'
                        ? t(`ai.mode.${askResult.mode}`) : askResult.mode}
                    </span>
                  </div>
                  <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                    {askResult.answer}
                  </p>
                  <h3>{t('ai.citations')}</h3>
                  {askResult.citations.length === 0
                    ? <p className="muted">{t('ai.noCitations')}</p>
                    : chunkList(askResult.citations)}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {tab === 'chat' && (
        <div>
          {tabMessages('chat')}
          {notConfiguredBanner(chatNotConfigured)}
          {canUse && (
            <div className="row">
              <input
                aria-label={t('ai.newConversationTitle')}
                placeholder={t('ai.newConversationPlaceholder')}
                value={newConversationTitle}
                onChange={(e) => setNewConversationTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && busy !== 'chat-create') void createConversation();
                }}
              />
              <button
                className="btn"
                disabled={busy === 'chat-create'}
                onClick={() => void createConversation()}
              >
                {busy === 'chat-create' ? t('ai.creatingConversation') : t('ai.createConversation')}
              </button>
            </div>
          )}

          <h3>{t('ai.conversationsList')}</h3>
          {!loading.chat && conversations.length === 0 && !errors.chat && (
            <p className="muted">{t('ai.emptyConversations')}</p>
          )}
          <ul className="clean">
            {conversations.map((conversation) => (
              <li key={conversation.id}>
                <button
                  className="btn secondary small"
                  aria-pressed={selectedConversationId === conversation.id}
                  onClick={() => selectConversation(conversation.id)}
                >
                  {conversation.title || t('ai.untitledConversation')}
                </button>
                <span className="muted">{fmtDateTime(conversation.createdAt)}</span>
              </li>
            ))}
          </ul>

          {selectedConversationId ? (
            <div style={{ marginTop: 16 }}>
              {messagesLoading && <p className="muted">{t('common.loading')}</p>}
              {!messagesLoading && messages.length === 0 && (
                <p className="muted">{t('ai.noMessages')}</p>
              )}
              <div>
                {messages.map((message) => (
                  <div
                    key={message.id}
                    style={{
                      maxWidth: '85%',
                      marginInlineStart: message.role === 'user' ? 'auto' : 0,
                      marginTop: 10,
                      background: message.role === 'user' ? 'var(--navy)' : 'transparent',
                      border: '1px solid var(--border)',
                      borderRadius: 12,
                      padding: '10px 14px',
                    }}
                  >
                    <div className="row" style={{ gap: 6 }}>
                      <span className="badge">
                        {['user', 'assistant', 'system'].includes(message.role)
                          ? t(`ai.messageRole.${message.role}`) : message.role}
                      </span>
                      <span className="muted" style={{ fontSize: 12 }}>
                        {fmtDateTime(message.createdAt)}
                      </span>
                    </div>
                    <p style={{
                      whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: '8px 0 0',
                    }}>
                      {message.content}
                    </p>
                  </div>
                ))}
              </div>
              {canUse && (
                <div style={{ marginTop: 14 }}>
                  <label htmlFor="ai-chat-message">{t('ai.messageLabel')}</label>
                  <textarea
                    id="ai-chat-message"
                    rows={3}
                    placeholder={t('ai.messagePlaceholder')}
                    value={messageDraft}
                    onChange={(e) => setMessageDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        if (messageDraft.trim() && busy !== 'chat-send') void sendMessage();
                      }
                    }}
                  />
                  <label className="check-row">
                    <input
                      type="checkbox" checked={streaming}
                      onChange={(e) => setStreaming(e.target.checked)}
                    />
                    {t('ai.streaming')}
                  </label>
                  <p className="muted">{t('ai.streamingHint')}</p>
                  {streamingText !== null && (
                    <div
                      aria-live="polite"
                      style={{
                        maxWidth: '85%', marginTop: 10, border: '1px solid var(--border)',
                        borderRadius: 12, padding: '10px 14px',
                      }}
                    >
                      <span className="badge">{t('ai.messageRole.assistant')}</span>
                      <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: '8px 0 0' }}>
                        {streamingText || '…'}
                      </p>
                    </div>
                  )}
                  <div className="row" style={{ marginTop: 10 }}>
                    <button
                      className="btn"
                      disabled={!messageDraft.trim() || busy === 'chat-send'}
                      onClick={() => void sendMessage()}
                    >
                      {busy === 'chat-send' ? t('ai.sending') : t('ai.send')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            conversations.length > 0 && <p className="muted">{t('ai.selectConversation')}</p>
          )}
        </div>
      )}
    </section>
  );
}
