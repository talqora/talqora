// Agent 知识管理子页面：文本知识 / 知识文档 / 变更历史三视图。
// - 从 Agent 面板进入（/agent/:agentId/knowledge），返回时带 ?agent=<id> 保持选中；
// - 文本知识：搜索、状态筛选、右侧抽屉新建/编辑、失败重试、删除确认；
// - 知识文档：拖拽/多选上传、解析状态轮询、删除确认；
// - 变更历史：结构化快照时间线（新增/修改/重试/删除/上传/解析成功/失败），游标加载更多。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, DragEvent } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useLang } from '@/i18n';
import { useToast } from '@/globalComponents/toast';
import ConfirmDialog from '@/globalComponents/confirmDialog';
import { ensureAgentToken } from './agentAuth';
import AgentAvatar from './AgentAvatar';
import KnowledgeItemModal from './KnowledgeItemModal';
import {
  createKnowledgeItem,
  deleteAgentDocument,
  deleteKnowledgeItem,
  getAgent,
  getAgentDocument,
  getAgentKnowledge,
  getKnowledgeHistory,
  updateKnowledgeItem,
  uploadAgentDocument,
} from './api';
import type {
  Agent,
  AgentDocument,
  AgentKnowledge,
  AgentKnowledgeEvent,
  AgentKnowledgeItem,
} from './type';
import { formatBytes, formatDateTime } from './format';
import styles from './knowledgePage.module.scss';

type TabKey = 'text' | 'docs' | 'history';
type ItemFilter = 'all' | 'ready' | 'progress' | 'failed';
type DocFilter = 'all' | 'ready' | 'progress' | 'failed';

const HISTORY_PAGE_SIZE = 50;
const UPLOAD_ACCEPT = '.pdf,.doc,.docx,.txt,.md';
const UPLOAD_RE = /\.(pdf|docx?|txt|md)$/i;

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function fileBadge(filename: string): { label: string; tone: string } {
  const ext = filename.split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'pdf') return { label: 'PDF', tone: 'filePdf' };
  if (ext === 'doc' || ext === 'docx') return { label: 'DOC', tone: 'fileDoc' };
  if (ext === 'md') return { label: 'MD', tone: 'fileMd' };
  return { label: 'TXT', tone: 'fileTxt' };
}

function historyTone(action: string): string {
  if (action.includes('failed') || action.includes('deleted')) return 'danger';
  if (action === 'item_created' || action === 'document_ready') return 'success';
  if (action === 'item_updated' || action === 'document_uploaded') return 'info';
  return 'warning';
}

function AgentKnowledgePage() {
  const { t } = useLang();
  const toast = useToast();
  const navigate = useNavigate();
  const { agentId: agentIdParam } = useParams();
  const agentId = Number(agentIdParam);
  const [searchParams, setSearchParams] = useSearchParams();
  const rawTab = searchParams.get('tab');
  const tab: TabKey = rawTab === 'docs' || rawTab === 'history' ? rawTab : 'text';

  const [agent, setAgent] = useState<Agent | null>(null);
  const [knowledge, setKnowledge] = useState<AgentKnowledge>({ items: [], documents: [] });
  const knowledgeRef = useRef<AgentKnowledge>({ items: [], documents: [] });
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<'auth' | 'notFound' | 'load' | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [dataVersion, setDataVersion] = useState(0);

  const [itemQuery, setItemQuery] = useState('');
  const [itemFilter, setItemFilter] = useState<ItemFilter>('all');
  const [docQuery, setDocQuery] = useState('');
  const [docFilter, setDocFilter] = useState<DocFilter>('all');
  const [expandedItems, setExpandedItems] = useState<Record<number, boolean>>({});

  const [itemModal, setItemModal] = useState<
    { mode: 'create' } | { mode: 'edit'; item: AgentKnowledgeItem } | null
  >(null);
  const [itemSaving, setItemSaving] = useState(false);
  const [itemBusyId, setItemBusyId] = useState<number | null>(null);

  const [uploading, setUploading] = useState<{ done: number; total: number; name: string } | null>(
    null,
  );
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [deleteTarget, setDeleteTarget] = useState<
    { kind: 'item'; item: AgentKnowledgeItem } | { kind: 'doc'; doc: AgentDocument } | null
  >(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const [history, setHistory] = useState<AgentKnowledgeEvent[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState(false);
  const [historyHasMore, setHistoryHasMore] = useState(false);
  const [historyCursor, setHistoryCursor] = useState<number | null>(null);
  const [historyMoreLoading, setHistoryMoreLoading] = useState(false);
  const [expandedEvents, setExpandedEvents] = useState<Record<number, boolean>>({});

  const applyKnowledge = useCallback((next: AgentKnowledge) => {
    knowledgeRef.current = next;
    setKnowledge(next);
  }, []);

  const setTab = (key: TabKey) => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (key === 'text') next.delete('tab');
        else next.set('tab', key);
        return next;
      },
      { replace: true },
    );
  };

  // 首次进入：一键鉴权 → 拉取 Agent 信息 + 知识概览
  useEffect(() => {
    let alive = true;
    if (!Number.isInteger(agentId) || agentId <= 0) {
      setLoadError('notFound');
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    void (async () => {
      try {
        await ensureAgentToken();
      } catch {
        if (alive) {
          setLoadError('auth');
          setLoading(false);
        }
        return;
      }
      try {
        const [agentInfo, overview] = await Promise.all([
          getAgent(agentId),
          getAgentKnowledge(agentId),
        ]);
        if (!alive) return;
        setAgent(agentInfo);
        applyKnowledge(overview);
      } catch (e) {
        if (alive) {
          const msg = errorText(e);
          setLoadError(msg.includes('HTTP 404') ? 'notFound' : 'load');
        }
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [agentId, applyKnowledge]);

  const refreshKnowledge = useCallback(async () => {
    if (!Number.isInteger(agentId) || agentId <= 0) return;
    setRefreshing(true);
    try {
      const next = await getAgentKnowledge(agentId);
      applyKnowledge(next);
      setDataVersion((v) => v + 1);
    } catch (e) {
      toast.err(`${t('agent.knowledge.loadFail')}: ${errorText(e)}`);
    } finally {
      setRefreshing(false);
    }
  }, [agentId, applyKnowledge, t, toast]);

  // 有 queued/processing 文档时每 2s 轮询状态，到达终态后自动刷新历史
  const pendingDocIds = knowledge.documents
    .filter((d) => d.status === 'queued' || d.status === 'processing')
    .map((d) => d.id);
  const pendingDocKey = pendingDocIds.join(',');

  useEffect(() => {
    if (!pendingDocKey) return;
    const ids = pendingDocKey.split(',').map(Number);
    let alive = true;
    const poll = async () => {
      const updates = await Promise.all(
        ids.map((id) => getAgentDocument(agentId, id).catch(() => null)),
      );
      if (!alive) return;
      const current = knowledgeRef.current;
      let changed = false;
      const nextDocs = current.documents.map((doc) => {
        const idx = ids.indexOf(doc.id);
        const patch = idx >= 0 ? updates[idx] : null;
        if (!patch) return doc;
        if (
          patch.status !== doc.status ||
          patch.chunkCount !== doc.chunkCount ||
          patch.errorMsg !== doc.errorMsg ||
          patch.updatedAt !== doc.updatedAt
        ) {
          changed = true;
          return { ...doc, ...patch, id: doc.id };
        }
        return doc;
      });
      if (changed) {
        applyKnowledge({ ...current, documents: nextDocs });
        setDataVersion((v) => v + 1);
      }
    };
    const timer = window.setInterval(() => void poll(), 2000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [agentId, pendingDocKey, applyKnowledge]);

  // 历史标签页加载：首次/数据变更时重新拉最新一页
  useEffect(() => {
    if (tab !== 'history' || loadError !== null) return;
    let alive = true;
    setHistoryLoading(true);
    setHistoryError(false);
    getKnowledgeHistory(agentId, { limit: HISTORY_PAGE_SIZE })
      .then((res) => {
        if (!alive) return;
        setHistory(res.items);
        setHistoryHasMore(res.hasMore);
        setHistoryCursor(res.nextBeforeId ?? null);
      })
      .catch(() => {
        if (alive) setHistoryError(true);
      })
      .finally(() => {
        if (alive) setHistoryLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [agentId, tab, dataVersion, loadError]);

  const loadMoreHistory = async () => {
    if (historyMoreLoading || !historyHasMore || historyCursor === null) return;
    setHistoryMoreLoading(true);
    try {
      const res = await getKnowledgeHistory(agentId, {
        limit: HISTORY_PAGE_SIZE,
        beforeId: historyCursor,
      });
      setHistory((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        return [...prev, ...res.items.filter((item) => !seen.has(item.id))];
      });
      setHistoryHasMore(res.hasMore);
      setHistoryCursor(res.nextBeforeId ?? null);
    } catch (e) {
      toast.err(`${t('agent.knowledge.history.loadMoreFail')}: ${errorText(e)}`);
    } finally {
      setHistoryMoreLoading(false);
    }
  };

  // ── 文本知识操作 ──
  const openCreateItem = () => setItemModal({ mode: 'create' });
  const openEditItem = (item: AgentKnowledgeItem) => setItemModal({ mode: 'edit', item });

  const handleSaveItem = async (title: string, content: string) => {
    if (!itemModal || itemSaving) return;
    setItemSaving(true);
    try {
      if (itemModal.mode === 'create') {
        await createKnowledgeItem(agentId, { title, content });
        toast.ok(t('agent.knowledge.itemAdded'));
      } else {
        await updateKnowledgeItem(agentId, itemModal.item.id, { title, content });
        toast.ok(t('agent.knowledge.itemUpdated'));
        setExpandedItems((prev) => ({ ...prev, [itemModal.item.id]: false }));
      }
      setItemModal(null);
      await refreshKnowledge();
    } catch (e) {
      toast.err(
        `${t(
          itemModal.mode === 'create'
            ? 'agent.knowledge.itemCreateFail'
            : 'agent.knowledge.itemUpdateFail',
        )}: ${errorText(e)}`,
      );
    } finally {
      setItemSaving(false);
    }
  };

  const retryItem = async (item: AgentKnowledgeItem) => {
    if (itemBusyId !== null) return;
    setItemBusyId(item.id);
    try {
      await updateKnowledgeItem(agentId, item.id, { title: item.title, content: item.content });
      toast.ok(t('agent.knowledge.itemRetried'));
      await refreshKnowledge();
    } catch (e) {
      toast.err(`${t('agent.knowledge.itemUpdateFail')}: ${errorText(e)}`);
    } finally {
      setItemBusyId(null);
    }
  };

  // ── 文档上传/删除 ──
  const uploadFiles = async (rawFiles: File[]) => {
    if (uploading || rawFiles.length === 0) return;
    const allowed = rawFiles.filter((file) => UPLOAD_RE.test(file.name));
    if (allowed.length < rawFiles.length) {
      toast.err(t('agent.knowledge.uploadUnsupported'));
    }
    if (allowed.length === 0) return;
    const files = allowed.slice(0, 10);
    let okCount = 0;
    for (let i = 0; i < files.length; i += 1) {
      setUploading({ done: i, total: files.length, name: files[i].name });
      try {
        await uploadAgentDocument(agentId, files[i]);
        okCount += 1;
      } catch (e) {
        toast.err(`${files[i].name}: ${errorText(e)}`);
      }
    }
    setUploading(null);
    if (okCount > 0) {
      toast.ok(t('agent.knowledge.uploadOkMulti', { count: okCount }));
      setTab('docs');
      await refreshKnowledge();
    }
  };

  const onPickFiles = (e: ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    void uploadFiles(files);
  };

  const onDropFiles = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    void uploadFiles(Array.from(e.dataTransfer.files ?? []));
  };

  const confirmDelete = async () => {
    if (!deleteTarget || deleteBusy) return;
    setDeleteBusy(true);
    try {
      if (deleteTarget.kind === 'item') {
        await deleteKnowledgeItem(agentId, deleteTarget.item.id);
        toast.ok(t('agent.knowledge.itemDeleted'));
      } else {
        await deleteAgentDocument(agentId, deleteTarget.doc.id);
        toast.ok(t('agent.knowledge.documentDeleted'));
      }
      setDeleteTarget(null);
      await refreshKnowledge();
    } catch (e) {
      toast.err(
        `${t(
          deleteTarget.kind === 'item'
            ? 'agent.knowledge.itemDeleteFail'
            : 'agent.knowledge.documentDeleteFail',
        )}: ${errorText(e)}`,
      );
    } finally {
      setDeleteBusy(false);
    }
  };

  // ── 派生数据 ──
  const statusCounts = useMemo(() => {
    const items = knowledge.items;
    const docs = knowledge.documents;
    const itemReady = items.filter((i) => i.status === 'ready').length;
    const itemFailed = items.filter((i) => i.status === 'failed').length;
    const itemPending = items.filter((i) => i.status === 'pending').length;
    const docReady = docs.filter((d) => d.status === 'ready').length;
    const docFailed = docs.filter((d) => d.status === 'failed').length;
    const docProcessing = docs.filter(
      (d) => d.status === 'queued' || d.status === 'processing',
    ).length;
    return {
      itemReady,
      itemFailed,
      itemPending,
      docReady,
      docFailed,
      docProcessing,
      chunks: docs.reduce((sum, d) => sum + (d.chunkCount || 0), 0),
      failed: itemFailed + docFailed,
      pending: itemPending + docProcessing,
    };
  }, [knowledge]);

  const sortedItems = useMemo(
    () =>
      [...knowledge.items].sort(
        (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
      ),
    [knowledge.items],
  );

  const filteredItems = useMemo(() => {
    const kw = itemQuery.trim().toLowerCase();
    return sortedItems.filter((item) => {
      const statusOk =
        itemFilter === 'all' ||
        (itemFilter === 'progress' ? item.status === 'pending' : item.status === itemFilter);
      if (!statusOk) return false;
      if (!kw) return true;
      return (
        (item.title || '').toLowerCase().includes(kw) ||
        item.content.toLowerCase().includes(kw)
      );
    });
  }, [sortedItems, itemQuery, itemFilter]);

  const sortedDocs = useMemo(
    () =>
      [...knowledge.documents].sort(
        (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
      ),
    [knowledge.documents],
  );

  const filteredDocs = useMemo(() => {
    const kw = docQuery.trim().toLowerCase();
    return sortedDocs.filter((doc) => {
      const statusOk =
        docFilter === 'all' ||
        (docFilter === 'progress'
          ? doc.status === 'queued' || doc.status === 'processing'
          : doc.status === docFilter);
      if (!statusOk) return false;
      if (!kw) return true;
      return doc.filename.toLowerCase().includes(kw);
    });
  }, [sortedDocs, docQuery, docFilter]);

  const goBack = () => {
    navigate(Number.isInteger(agentId) && agentId > 0 ? `/agent?agent=${agentId}` : '/agent');
  };

  if (loading) {
    return (
      <div className={styles.page} data-testid="agent-knowledge-page">
        <div className={styles.pageState}>
          <span className={styles.spinner} />
          <span>{t('common.loading')}</span>
        </div>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className={styles.page} data-testid="agent-knowledge-page">
        <div className={styles.pageState}>
          <div className={styles.stateIcon}>
            <i className="iconfont icon-folder" />
          </div>
          <div className={styles.stateTitle}>
            {t(
              loadError === 'auth'
                ? 'agent.authError'
                : loadError === 'notFound'
                  ? 'agent.knowledge.notFound'
                  : 'agent.knowledge.loadFail',
            )}
          </div>
          <div className={styles.stateActions}>
            <button type="button" className={styles.secondaryBtn} onClick={goBack}>
              {t('agent.knowledge.backToAgent')}
            </button>
            {loadError === 'load' && (
              <button
                type="button"
                className={styles.primaryBtn}
                onClick={() => navigate(0)}
              >
                {t('common.retry')}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  const itemStatusText = (status: AgentKnowledgeItem['status']) =>
    t(`agent.knowledge.itemStatus.${status}`);
  const docStatusText = (status: AgentDocument['status']) =>
    t(`agent.knowledge.docStatus.${status}`);

  const historyActionLabel = (action: string) =>
    t(`agent.knowledge.history.action.${action}`, { defaultValue: action });

  const historySummary = (ev: AgentKnowledgeEvent): string => {
    const data = ev.data || {};
    if (ev.action === 'item_created') {
      const chars = asNumber(data.charCount);
      const status = asString(data.status);
      const statusText = status
        ? t(`agent.knowledge.itemStatus.${status}`, { defaultValue: status })
        : '';
      return [t('agent.knowledge.history.charCount', { count: chars }), statusText]
        .filter(Boolean)
        .join(' · ');
    }
    if (ev.action === 'item_updated') {
      const titleChanged = Boolean(data.titleChanged);
      const contentChanged = Boolean(data.contentChanged);
      if (titleChanged && contentChanged) return t('agent.knowledge.history.updatedBoth');
      if (titleChanged) return t('agent.knowledge.history.updatedTitle');
      if (contentChanged) return t('agent.knowledge.history.updatedContent');
      return t('agent.knowledge.history.charCount', { count: asNumber(data.charCount) });
    }
    if (ev.action === 'item_retried') {
      const chars = asNumber(data.charCount);
      const status = asString(data.status);
      const statusText = status
        ? t(`agent.knowledge.itemStatus.${status}`, { defaultValue: status })
        : '';
      return [t('agent.knowledge.history.retried'), t('agent.knowledge.history.charCount', { count: chars }), statusText]
        .filter(Boolean)
        .join(' · ');
    }
    if (ev.action === 'item_deleted') {
      return t('agent.knowledge.history.deletedSnapshot', {
        count: asNumber(data.charCount),
      });
    }
    if (ev.action === 'document_uploaded') {
      return formatBytes(asNumber(data.sizeBytes));
    }
    if (ev.action === 'document_ready') {
      return t('agent.knowledge.history.readySummary', {
        count: asNumber(data.chunkCount),
      });
    }
    if (ev.action === 'document_failed') {
      return asString(data.errorMsg) || ev.detail || t('agent.knowledge.history.failed');
    }
    if (ev.action === 'document_deleted') {
      return `${formatBytes(asNumber(data.sizeBytes))} · ${t('agent.knowledge.chunks', {
        count: asNumber(data.chunkCount),
      })}`;
    }
    return ev.detail || '';
  };

  const renderItemSnapshot = (ev: AgentKnowledgeEvent) => {
    const data = ev.data || {};
    const content = asString(data.content);
    const title = asString(data.title) || ev.title;
    const previous =
      data.previous && typeof data.previous === 'object'
        ? (data.previous as Record<string, unknown>)
        : null;
    return (
      <div className={styles.snapshot} data-testid="knowledge-history-snapshot">
        {ev.action === 'item_updated' && previous ? (
          <div className={styles.snapshotCompare}>
            <div className={styles.snapshotBlock}>
              <div className={styles.snapshotLabel}>{t('agent.knowledge.history.before')}</div>
              <div className={styles.snapshotTitle}>{asString(previous.title) || t('agent.knowledge.untitled')}</div>
              <pre className={styles.snapshotText}>{asString(previous.content)}</pre>
            </div>
            <div className={styles.snapshotBlock}>
              <div className={styles.snapshotLabel}>{t('agent.knowledge.history.after')}</div>
              <div className={styles.snapshotTitle}>{title || t('agent.knowledge.untitled')}</div>
              <pre className={styles.snapshotText}>{content}</pre>
            </div>
          </div>
        ) : (
          <>
            <div className={styles.snapshotTitle}>{title || t('agent.knowledge.untitled')}</div>
            {content && <pre className={styles.snapshotText}>{content}</pre>}
          </>
        )}
        {asString(data.errorMsg) && (
          <div className={styles.cardError}>{asString(data.errorMsg)}</div>
        )}
      </div>
    );
  };

  const renderDocSnapshot = (ev: AgentKnowledgeEvent) => {
    const data = ev.data || {};
    return (
      <div className={styles.snapshot} data-testid="knowledge-history-snapshot">
        <div className={styles.snapshotGrid}>
          <span className={styles.snapshotKey}>{t('agent.knowledge.history.filename')}</span>
          <span>{asString(data.filename) || ev.title}</span>
          <span className={styles.snapshotKey}>{t('agent.knowledge.history.size')}</span>
          <span>{formatBytes(asNumber(data.sizeBytes))}</span>
          <span className={styles.snapshotKey}>{t('agent.knowledge.history.chunks')}</span>
          <span>{asNumber(data.chunkCount)}</span>
          <span className={styles.snapshotKey}>{t('agent.knowledge.history.status')}</span>
          <span>{asString(data.status) || '—'}</span>
        </div>
        {(asString(data.errorMsg) || ev.detail) && (
          <div className={styles.cardError}>{asString(data.errorMsg) || ev.detail}</div>
        )}
      </div>
    );
  };

  const viewFailed = () => {
    if (statusCounts.itemFailed > 0) {
      setTab('text');
      setItemFilter('failed');
    } else if (statusCounts.docFailed > 0) {
      setTab('docs');
      setDocFilter('failed');
    } else {
      setTab('docs');
      setDocFilter('progress');
    }
  };

  const confirmDeleteTitle =
    deleteTarget?.kind === 'item'
      ? t('agent.knowledge.deleteItemTitle')
      : t('agent.knowledge.deleteDocumentTitle');
  const confirmDeleteDesc =
    deleteTarget?.kind === 'item'
      ? t('agent.knowledge.deleteItemConfirmNamed', {
          name: deleteTarget.item.title || t('agent.knowledge.untitled'),
        })
      : deleteTarget?.kind === 'doc'
        ? t('agent.knowledge.deleteDocumentConfirmNamed', { name: deleteTarget.doc.filename })
        : '';

  return (
    <div className={styles.page} data-testid="agent-knowledge-page">
      <header className={styles.topbar}>
        <button
          type="button"
          className={styles.backBtn}
          onClick={goBack}
          data-testid="knowledge-back-btn"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true" className={styles.backIcon}>
            <path
              d="M14.5 5.5 8 12l6.5 6.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.9"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <span>{t('agent.knowledge.backToAgent')}</span>
        </button>
        <div className={styles.topbarRight}>
          <button
            type="button"
            className={styles.secondaryBtn}
            onClick={() => void refreshKnowledge()}
            disabled={refreshing}
            data-testid="knowledge-refresh-btn"
          >
            <i className={`iconfont icon-refresh ${refreshing ? styles.spin : ''}`} />
            <span>{t('agent.refresh')}</span>
          </button>
        </div>
      </header>

      <div className={styles.content}>
        <section className={styles.hero}>
          <div className={styles.heroLeft}>
            <AgentAvatar avatar={agent?.avatar} size="lg" />
            <div className={styles.heroText}>
              <div className={styles.breadcrumb}>
                <span>{t('agent.brand')}</span>
                <span className={styles.breadcrumbSep}>/</span>
                <span>{agent?.name || t('agent.untitled')}</span>
                <span className={styles.breadcrumbSep}>/</span>
                <span className={styles.breadcrumbCurrent}>{t('agent.knowledge.pageTitle')}</span>
              </div>
              <h1 className={styles.pageTitle}>
                {agent?.name || t('agent.untitled')}
                <span className={styles.pageTitleSuffix}> · {t('agent.knowledge.pageTitle')}</span>
              </h1>
              <p className={styles.pageDesc}>{t('agent.knowledge.pageDesc')}</p>
            </div>
          </div>
          <div className={styles.heroBadge}>
            <span className={`${styles.statusPill} ${styles.status_active}`}>
              {t(`agent.status.${agent?.status ?? 'active'}`, {
                defaultValue: agent?.status ?? '',
              })}
            </span>
          </div>
        </section>

        <section className={styles.statsRow}>
          <div className={styles.statCard} data-testid="knowledge-stat-items">
            <div className={styles.statCardLabel}>{t('agent.knowledge.textItems')}</div>
            <div className={styles.statCardValue}>{knowledge.items.length}</div>
            <div className={styles.statCardSub}>
              {t('agent.knowledge.statReadyCount', { count: statusCounts.itemReady })}
              {statusCounts.itemFailed > 0 && (
                <span className={styles.statDanger}>
                  {' · '}
                  {t('agent.knowledge.statFailedCount', { count: statusCounts.itemFailed })}
                </span>
              )}
            </div>
          </div>
          <div className={styles.statCard} data-testid="knowledge-stat-docs">
            <div className={styles.statCardLabel}>{t('agent.knowledge.documents')}</div>
            <div className={styles.statCardValue}>{knowledge.documents.length}</div>
            <div className={styles.statCardSub}>
              {t('agent.knowledge.statReadyCount', { count: statusCounts.docReady })}
              {statusCounts.docProcessing > 0 && (
                <span className={styles.statWarn}>
                  {' · '}
                  {t('agent.knowledge.statPendingCount', { count: statusCounts.docProcessing })}
                </span>
              )}
              {statusCounts.docFailed > 0 && (
                <span className={styles.statDanger}>
                  {' · '}
                  {t('agent.knowledge.statFailedCount', { count: statusCounts.docFailed })}
                </span>
              )}
            </div>
          </div>
          <div className={styles.statCard} data-testid="knowledge-stat-chunks">
            <div className={styles.statCardLabel}>{t('agent.knowledge.chunksLabel')}</div>
            <div className={styles.statCardValue}>{statusCounts.chunks}</div>
            <div className={styles.statCardSub}>{t('agent.knowledge.chunksHint')}</div>
          </div>
          <div
            className={`${styles.statCard} ${statusCounts.failed + statusCounts.pending > 0 ? styles.statCardWarn : ''}`}
            data-testid="knowledge-stat-health"
          >
            <div className={styles.statCardLabel}>{t('agent.knowledge.healthLabel')}</div>
            <div className={styles.statCardValue}>
              {statusCounts.failed > 0
                ? t('agent.knowledge.healthFailed', { count: statusCounts.failed })
                : statusCounts.pending > 0
                  ? t('agent.knowledge.healthPending', { count: statusCounts.pending })
                  : t('agent.knowledge.healthGood')}
            </div>
            <div className={styles.statCardSub}>
              {statusCounts.failed > 0 || statusCounts.pending > 0
                ? t('agent.knowledge.healthActionHint')
                : t('agent.knowledge.healthGoodHint')}
            </div>
          </div>
        </section>

        {(statusCounts.failed > 0 || statusCounts.pending > 0) && (
          <div className={styles.issueBanner} data-testid="knowledge-issue-banner">
            <span>
              {statusCounts.failed > 0
                ? t('agent.knowledge.issueFailedBanner', { count: statusCounts.failed })
                : t('agent.knowledge.issuePendingBanner', { count: statusCounts.pending })}
            </span>
            <button type="button" className={styles.bannerAction} onClick={viewFailed}>
              {statusCounts.failed > 0
                ? t('agent.knowledge.viewFailed')
                : t('agent.knowledge.viewProcessing')}
            </button>
          </div>
        )}

        <div className={styles.tabs} role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'text'}
            className={`${styles.tab} ${tab === 'text' ? styles.tabActive : ''}`}
            onClick={() => setTab('text')}
            data-testid="knowledge-tab-text"
          >
            {t('agent.knowledge.textItems')}
            <span className={styles.tabCount}>{knowledge.items.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'docs'}
            className={`${styles.tab} ${tab === 'docs' ? styles.tabActive : ''}`}
            onClick={() => setTab('docs')}
            data-testid="knowledge-tab-docs"
          >
            {t('agent.knowledge.documents')}
            <span className={styles.tabCount}>{knowledge.documents.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'history'}
            className={`${styles.tab} ${tab === 'history' ? styles.tabActive : ''}`}
            onClick={() => setTab('history')}
            data-testid="knowledge-tab-history"
          >
            {t('agent.knowledge.history.tab')}
          </button>
        </div>

        {tab === 'text' && (
          <section className={styles.panel} data-testid="knowledge-text-panel">
            <div className={styles.toolbar}>
              <div className={styles.searchBox}>
                <i className="iconfont icon-search" />
                <input
                  value={itemQuery}
                  onChange={(e) => setItemQuery(e.target.value)}
                  placeholder={t('agent.knowledge.searchItemsPlaceholder')}
                  data-testid="knowledge-item-search"
                />
                {itemQuery && (
                  <button
                    type="button"
                    className={styles.searchClear}
                    onClick={() => setItemQuery('')}
                    aria-label={t('common.clear')}
                  >
                    <i className="iconfont icon-close" />
                  </button>
                )}
              </div>
              <div className={styles.filterChips}>
                {(
                  [
                    ['all', 'agent.knowledge.filterAll'],
                    ['ready', 'agent.knowledge.filterReady'],
                    ['progress', 'agent.knowledge.filterProgress'],
                    ['failed', 'agent.knowledge.filterFailed'],
                  ] as Array<[ItemFilter, string]>
                ).map(([key, labelKey]) => (
                  <button
                    key={key}
                    type="button"
                    className={`${styles.chip} ${itemFilter === key ? styles.chipActive : ''}`}
                    onClick={() => setItemFilter(key)}
                  >
                    {t(labelKey)}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className={styles.primaryBtn}
                onClick={openCreateItem}
                data-testid="knowledge-add-item-btn"
              >
                <i className="iconfont icon-add" />
                <span>{t('agent.knowledge.addItem')}</span>
              </button>
            </div>

            {knowledge.items.length === 0 ? (
              <div className={styles.emptyState} data-testid="knowledge-items-empty">
                <div className={styles.emptyIcon}>
                  <i className="iconfont icon-folder" />
                </div>
                <div className={styles.emptyTitle}>{t('agent.knowledge.itemsEmpty')}</div>
                <div className={styles.emptyDesc}>{t('agent.knowledge.itemsEmptyDesc')}</div>
                <button
                  type="button"
                  className={styles.primaryBtn}
                  onClick={openCreateItem}
                >
                  {t('agent.knowledge.addFirstItem')}
                </button>
              </div>
            ) : filteredItems.length === 0 ? (
              <div className={styles.emptyState}>
                <div className={styles.emptyTitle}>{t('agent.knowledge.noMatch')}</div>
                <div className={styles.emptyDesc}>{t('agent.knowledge.noMatchDesc')}</div>
              </div>
            ) : (
              <div className={styles.cardList}>
                {filteredItems.map((item) => {
                  const expanded = Boolean(expandedItems[item.id]);
                  const isLong = item.content.length > 180;
                  return (
                    <article
                      key={item.id}
                      className={styles.itemCard}
                      data-testid="knowledge-item-row"
                      data-item-id={item.id}
                      data-status={item.status}
                    >
                      <div className={styles.cardHead}>
                        <div className={styles.cardTitleRow}>
                          <span className={styles.cardTitle}>
                            {item.title || t('agent.knowledge.untitled')}
                          </span>
                          <span
                            className={`${styles.statusPill} ${styles[`status_${item.status}`] ?? ''}`}
                          >
                            {itemStatusText(item.status)}
                          </span>
                        </div>
                        <div className={styles.cardMeta}>
                          <span>{t('agent.knowledge.charCount', { count: item.content.length })}</span>
                          <span>{formatDateTime(item.updatedAt)}</span>
                        </div>
                      </div>
                      <div
                        className={`${styles.cardContent} ${expanded ? styles.cardContentOpen : ''}`}
                      >
                        {item.content}
                      </div>
                      {item.status === 'failed' && item.errorMsg && (
                        <div className={styles.cardError}>{item.errorMsg}</div>
                      )}
                      <div className={styles.cardFoot}>
                        <div className={styles.cardFootLeft}>
                          {isLong && (
                            <button
                              type="button"
                              className={styles.textBtn}
                              onClick={() =>
                                setExpandedItems((prev) => ({
                                  ...prev,
                                  [item.id]: !expanded,
                                }))
                              }
                            >
                              {expanded ? t('common.collapse') : t('common.expand')}
                            </button>
                          )}
                        </div>
                        <div className={styles.cardActions}>
                          {item.status === 'failed' && (
                            <button
                              type="button"
                              className={`${styles.cardBtn} ${styles.cardBtnAccent}`}
                              onClick={() => void retryItem(item)}
                              disabled={itemBusyId === item.id}
                              data-testid="knowledge-item-retry-btn"
                            >
                              {itemBusyId === item.id
                                ? t('common.submitting')
                                : t('agent.knowledge.retry')}
                            </button>
                          )}
                          <button
                            type="button"
                            className={styles.cardBtn}
                            onClick={() => openEditItem(item)}
                            disabled={itemBusyId === item.id}
                            data-testid="knowledge-item-edit-btn"
                          >
                            {t('agent.knowledge.editItem')}
                          </button>
                          <button
                            type="button"
                            className={`${styles.cardBtn} ${styles.cardBtnDanger}`}
                            onClick={() => setDeleteTarget({ kind: 'item', item })}
                            disabled={itemBusyId === item.id}
                            data-testid="knowledge-item-delete-btn"
                          >
                            {t('agent.knowledge.deleteItem')}
                          </button>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {tab === 'docs' && (
          <section className={styles.panel} data-testid="knowledge-docs-panel">
            <div className={styles.uploadRow}>
              <div
                className={`${styles.dropzone} ${dragOver ? styles.dropzoneActive : ''}`}
                onClick={() => !uploading && fileInputRef.current?.click()}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (!uploading) setDragOver(true);
                }}
                onDragLeave={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                }}
                onDrop={onDropFiles}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    if (!uploading) fileInputRef.current?.click();
                  }
                }}
                data-testid="knowledge-upload-dropzone"
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  className={styles.hiddenInput}
                  accept={UPLOAD_ACCEPT}
                  multiple
                  onChange={onPickFiles}
                  data-testid="knowledge-doc-input"
                />
                <div className={styles.dropIcon}>
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path
                      d="M12 16V6m0 0-4 4m4-4 4 4M5 17.5v1A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5v-1"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </div>
                <div className={styles.dropText}>
                  {uploading
                    ? t('agent.knowledge.uploadingFile', {
                        name: uploading.name,
                        done: uploading.done + 1,
                        total: uploading.total,
                      })
                    : t('agent.knowledge.uploadTitle')}
                </div>
                <div className={styles.dropHint}>{t('agent.knowledge.uploadHint')}</div>
              </div>
              <button
                type="button"
                className={styles.primaryBtn}
                onClick={() => fileInputRef.current?.click()}
                disabled={Boolean(uploading)}
                data-testid="knowledge-upload-btn"
              >
                {uploading ? t('agent.knowledge.uploading') : t('agent.knowledge.uploadDocument')}
              </button>
            </div>

            <div className={styles.toolbar}>
              <div className={styles.searchBox}>
                <i className="iconfont icon-search" />
                <input
                  value={docQuery}
                  onChange={(e) => setDocQuery(e.target.value)}
                  placeholder={t('agent.knowledge.searchDocsPlaceholder')}
                  data-testid="knowledge-doc-search"
                />
                {docQuery && (
                  <button
                    type="button"
                    className={styles.searchClear}
                    onClick={() => setDocQuery('')}
                    aria-label={t('common.clear')}
                  >
                    <i className="iconfont icon-close" />
                  </button>
                )}
              </div>
              <div className={styles.filterChips}>
                {(
                  [
                    ['all', 'agent.knowledge.filterAll'],
                    ['ready', 'agent.knowledge.filterReady'],
                    ['progress', 'agent.knowledge.filterProgress'],
                    ['failed', 'agent.knowledge.filterFailed'],
                  ] as Array<[DocFilter, string]>
                ).map(([key, labelKey]) => (
                  <button
                    key={key}
                    type="button"
                    className={`${styles.chip} ${docFilter === key ? styles.chipActive : ''}`}
                    onClick={() => setDocFilter(key)}
                  >
                    {t(labelKey)}
                  </button>
                ))}
              </div>
            </div>

            {knowledge.documents.length === 0 ? (
              <div className={styles.emptyState} data-testid="knowledge-docs-empty">
                <div className={styles.emptyIcon}>
                  <i className="iconfont icon-folder" />
                </div>
                <div className={styles.emptyTitle}>{t('agent.knowledge.documentsEmpty')}</div>
                <div className={styles.emptyDesc}>{t('agent.knowledge.documentsEmptyDesc')}</div>
              </div>
            ) : filteredDocs.length === 0 ? (
              <div className={styles.emptyState}>
                <div className={styles.emptyTitle}>{t('agent.knowledge.noMatch')}</div>
                <div className={styles.emptyDesc}>{t('agent.knowledge.noMatchDesc')}</div>
              </div>
            ) : (
              <div className={styles.cardList}>
                {filteredDocs.map((doc) => {
                  const badge = fileBadge(doc.filename);
                  const processing = doc.status === 'queued' || doc.status === 'processing';
                  return (
                    <article
                      key={doc.id}
                      className={styles.docCard}
                      data-testid="knowledge-doc-row"
                      data-doc-id={doc.id}
                      data-status={doc.status}
                      data-filename={doc.filename}
                    >
                      <div className={`${styles.fileBadge} ${styles[badge.tone]}`}>
                        {badge.label}
                      </div>
                      <div className={styles.docMain}>
                        <div className={styles.cardHead}>
                          <div className={styles.cardTitleRow}>
                            <span className={styles.cardTitle}>{doc.filename}</span>
                            <span
                              className={`${styles.statusPill} ${styles[`status_${doc.status}`] ?? ''}`}
                            >
                              {processing && <span className={styles.pillSpinner} />}
                              {docStatusText(doc.status)}
                            </span>
                          </div>
                          <div className={styles.cardMeta}>
                            <span>{formatBytes(doc.sizeBytes)}</span>
                            <span>{t('agent.knowledge.chunks', { count: doc.chunkCount })}</span>
                            <span>{formatDateTime(doc.updatedAt)}</span>
                          </div>
                        </div>
                        {processing && (
                          <div className={styles.progressTrack}>
                            <span className={styles.progressBar} />
                          </div>
                        )}
                        {doc.status === 'failed' && doc.errorMsg && (
                          <div className={styles.cardError}>{doc.errorMsg}</div>
                        )}
                      </div>
                      <div className={styles.docActions}>
                        <button
                          type="button"
                          className={`${styles.cardBtn} ${styles.cardBtnDanger}`}
                          onClick={() => setDeleteTarget({ kind: 'doc', doc })}
                          data-testid="knowledge-doc-delete-btn"
                        >
                          {t('agent.knowledge.deleteDocument')}
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {tab === 'history' && (
          <section className={styles.panel} data-testid="knowledge-history-panel">
            {historyLoading ? (
              <div className={styles.stateInline}>
                <span className={styles.spinner} />
                <span>{t('common.loading')}</span>
              </div>
            ) : historyError ? (
              <div className={styles.emptyState}>
                <div className={styles.emptyTitle}>{t('agent.knowledge.history.loadFail')}</div>
                <div className={styles.emptyDesc}>{t('agent.knowledge.history.loadFailDesc')}</div>
                <button
                  type="button"
                  className={styles.primaryBtn}
                  onClick={() => setDataVersion((v) => v + 1)}
                >
                  {t('common.retry')}
                </button>
              </div>
            ) : history.length === 0 ? (
              <div className={styles.emptyState} data-testid="knowledge-history-empty">
                <div className={styles.emptyIcon}>
                  <i className="iconfont icon-folder" />
                </div>
                <div className={styles.emptyTitle}>{t('agent.knowledge.history.empty')}</div>
                <div className={styles.emptyDesc}>{t('agent.knowledge.history.emptyDesc')}</div>
              </div>
            ) : (
              <>
                <div className={styles.historyHint}>{t('agent.knowledge.history.hint')}</div>
                <div className={styles.timeline} data-testid="knowledge-history-list">
                  {history.map((ev) => {
                    const tone = historyTone(ev.action);
                    const expanded = Boolean(expandedEvents[ev.id]);
                    return (
                      <div
                        key={ev.id}
                        className={styles.timelineItem}
                        data-testid="knowledge-history-row"
                        data-action={ev.action}
                        data-target-type={ev.targetType}
                      >
                        <div className={`${styles.timelineDot} ${styles[`tone_${tone}`]}`}>
                          <span />
                        </div>
                        <div className={styles.timelineCard}>
                          <div className={styles.timelineHead}>
                            <div className={styles.timelineTitleRow}>
                              <span className={`${styles.actionBadge} ${styles[`tone_${tone}`]}`}>
                                {historyActionLabel(ev.action)}
                              </span>
                              <span className={styles.timelineTitle}>
                                {ev.title || t('agent.knowledge.untitled')}
                              </span>
                            </div>
                            <span className={styles.timelineTime}>
                              {formatDateTime(ev.createdAt)}
                            </span>
                          </div>
                          <div className={styles.timelineSummary}>{historySummary(ev)}</div>
                          <div className={styles.timelineFoot}>
                            <span className={styles.timelineType}>
                              {t(
                                ev.targetType === 'text'
                                  ? 'agent.knowledge.history.targetText'
                                  : 'agent.knowledge.history.targetDoc',
                              )}
                            </span>
                            <button
                              type="button"
                              className={styles.textBtn}
                              onClick={() =>
                                setExpandedEvents((prev) => ({
                                  ...prev,
                                  [ev.id]: !expanded,
                                }))
                              }
                              data-testid="knowledge-history-toggle"
                            >
                              {expanded
                                ? t('common.collapse')
                                : t('agent.knowledge.history.viewSnapshot')}
                            </button>
                          </div>
                          {expanded &&
                            (ev.targetType === 'text'
                              ? renderItemSnapshot(ev)
                              : renderDocSnapshot(ev))}
                        </div>
                      </div>
                    );
                  })}
                </div>
                {historyHasMore && (
                  <div className={styles.loadMoreWrap}>
                    <button
                      type="button"
                      className={styles.secondaryBtn}
                      onClick={() => void loadMoreHistory()}
                      disabled={historyMoreLoading}
                      data-testid="knowledge-history-load-more"
                    >
                      {historyMoreLoading ? t('common.loading') : t('agent.knowledge.history.loadMore')}
                    </button>
                  </div>
                )}
              </>
            )}
          </section>
        )}
      </div>

      <KnowledgeItemModal
        open={itemModal !== null}
        mode={itemModal?.mode ?? 'create'}
        initialTitle={itemModal?.mode === 'edit' ? itemModal.item.title : ''}
        initialContent={itemModal?.mode === 'edit' ? itemModal.item.content : ''}
        saving={itemSaving}
        onClose={() => {
          if (!itemSaving) setItemModal(null);
        }}
        onSave={(title, content) => void handleSaveItem(title, content)}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        title={confirmDeleteTitle}
        description={confirmDeleteDesc}
        confirmText={t('common.delete')}
        danger
        busy={deleteBusy}
        onCancel={() => {
          if (!deleteBusy) setDeleteTarget(null);
        }}
        onConfirm={() => void confirmDelete()}
        testId="delete-knowledge-confirm"
      />
    </div>
  );
}

export default AgentKnowledgePage;
