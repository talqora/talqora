// Agent 知识库面板:文本知识条目(增/改/删/失败重试)+ 文档上传/轮询/删除。
// 轮询只在存在 queued/processing 文档时开启,每 2s 刷新状态,不阻塞其它操作。

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { useLang } from '@/i18n';
import { useToast } from '@/globalComponents/toast';
import {
  createKnowledgeItem,
  deleteAgentDocument,
  deleteKnowledgeItem,
  getAgentDocument,
  getAgentKnowledge,
  updateKnowledgeItem,
  uploadAgentDocument,
} from './api';
import type { AgentDocument, AgentKnowledge, AgentKnowledgeItem } from './type';
import styles from './style.module.scss';

const MAX_ITEM_CONTENT = 8000;
const POLL_INTERVAL_MS = 2000;

interface Props {
  agentId: number;
}

interface ItemForm {
  mode: 'create' | 'edit';
  id?: number;
  title: string;
  content: string;
}

function formatBytes(bytes: number): string {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${parseFloat((bytes / Math.pow(1024, i)).toFixed(1))} ${units[i]}`;
}

function KnowledgePanel({ agentId }: Props) {
  const { t } = useLang();
  const toast = useToast();
  const [knowledge, setKnowledge] = useState<AgentKnowledge>({ items: [], documents: [] });
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [itemForm, setItemForm] = useState<ItemForm | null>(null);
  const [itemSaving, setItemSaving] = useState(false);
  const [itemBusyId, setItemBusyId] = useState<number | null>(null);
  const [uploading, setUploading] = useState(false);
  const [docBusyId, setDocBusyId] = useState<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

  const load = useCallback(async () => {
    try {
      const data = await getAgentKnowledge(agentId);
      setKnowledge(data);
      setLoadError(false);
    } catch {
      setLoadError(true);
    }
  }, [agentId]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void load().finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [load]);

  // 有未完成文档时每 2s 轮询状态;全部 ready/failed 后自动停。
  const pendingDocIds = knowledge.documents
    .filter((d) => d.status === 'queued' || d.status === 'processing')
    .map((d) => d.id);
  const pendingKey = pendingDocIds.join(',');

  useEffect(() => {
    if (!pendingKey) return;
    const ids = pendingKey.split(',').map(Number);
    let alive = true;
    const timer = window.setInterval(() => {
      void Promise.all(
        ids.map(async (id) => {
          try {
            return await getAgentDocument(agentId, id);
          } catch {
            return null;
          }
        }),
      ).then((updates) => {
        if (!alive) return;
        setKnowledge((prev) => ({
          ...prev,
          documents: prev.documents.map((doc) => {
            const idx = ids.indexOf(doc.id);
            const patch = idx >= 0 ? updates[idx] : null;
            if (!patch) return doc;
            return { ...doc, ...patch, id: doc.id };
          }),
        }));
      });
    }, POLL_INTERVAL_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [agentId, pendingKey]);

  // ── 文本知识条目 ──────────────────────────────────────────────────
  const openCreateItem = () => setItemForm({ mode: 'create', title: '', content: '' });
  const openEditItem = (item: AgentKnowledgeItem) =>
    setItemForm({ mode: 'edit', id: item.id, title: item.title, content: item.content });

  const submitItem = async () => {
    if (!itemForm || itemSaving) return;
    const content = itemForm.content.trim();
    if (!content) return;
    setItemSaving(true);
    try {
      const title = itemForm.title.trim();
      if (itemForm.mode === 'create') {
        await createKnowledgeItem(agentId, { title, content });
        toast.ok(t('agent.knowledge.itemAdded'));
      } else if (itemForm.id !== undefined) {
        await updateKnowledgeItem(agentId, itemForm.id, { title, content });
        toast.ok(t('agent.knowledge.itemUpdated'));
      }
      setItemForm(null);
      await load();
    } catch (e) {
      toast.err(`${t(itemForm.mode === 'create' ? 'agent.knowledge.itemCreateFail' : 'agent.knowledge.itemUpdateFail')}: ${errText(e)}`);
    } finally {
      setItemSaving(false);
    }
  };

  const retryItem = async (item: AgentKnowledgeItem) => {
    if (itemBusyId !== null) return;
    setItemBusyId(item.id);
    try {
      await updateKnowledgeItem(agentId, item.id, { title: item.title, content: item.content });
      await load();
    } catch (e) {
      toast.err(`${t('agent.knowledge.itemUpdateFail')}: ${errText(e)}`);
    } finally {
      setItemBusyId(null);
    }
  };

  const removeItem = async (item: AgentKnowledgeItem) => {
    if (!confirm(t('agent.knowledge.deleteItemConfirm'))) return;
    if (itemBusyId !== null) return;
    setItemBusyId(item.id);
    try {
      await deleteKnowledgeItem(agentId, item.id);
      setKnowledge((prev) => ({ ...prev, items: prev.items.filter((x) => x.id !== item.id) }));
      toast.ok(t('agent.knowledge.itemDeleted'));
    } catch (e) {
      toast.err(`${t('agent.knowledge.itemDeleteFail')}: ${errText(e)}`);
    } finally {
      setItemBusyId(null);
    }
  };

  // ── 文档 ──────────────────────────────────────────────────────────
  const onPickFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || uploading) return;
    setUploading(true);
    try {
      await uploadAgentDocument(agentId, file);
      toast.ok(t('agent.knowledge.uploadOk'));
      await load();
    } catch (err) {
      toast.err(`${t('agent.knowledge.uploadFail')}: ${errText(err)}`);
    } finally {
      setUploading(false);
    }
  };

  const removeDocument = async (doc: AgentDocument) => {
    if (!confirm(t('agent.knowledge.deleteDocumentConfirm'))) return;
    if (docBusyId !== null) return;
    setDocBusyId(doc.id);
    try {
      await deleteAgentDocument(agentId, doc.id);
      setKnowledge((prev) => ({
        ...prev,
        documents: prev.documents.filter((x) => x.id !== doc.id),
      }));
      toast.ok(t('agent.knowledge.itemDeleted'));
    } catch (e) {
      toast.err(`${t('agent.knowledge.documentDeleteFail')}: ${errText(e)}`);
    } finally {
      setDocBusyId(null);
    }
  };

  const itemStatusText = (status: AgentKnowledgeItem['status']) =>
    t(`agent.knowledge.itemStatus.${status}`);
  const docStatusText = (status: AgentDocument['status']) =>
    t(`agent.knowledge.docStatus.${status}`);

  return (
    <div className={styles.knowledge}>
      <div className={styles.knowledgeHead}>
        <div>
          <div className={styles.sectionTitle}>{t('agent.knowledge.title')}</div>
          <div className={styles.sectionDesc}>{t('agent.knowledge.desc')}</div>
        </div>
        <button
          type="button"
          className={styles.ghostBtn}
          onClick={() => void load()}
          disabled={loading}
        >
          {t('agent.refresh')}
        </button>
      </div>

      {loadError && <div className={styles.errorText}>{t('agent.knowledge.loadFail')}</div>}
      {loading && <div className={styles.mutedText}>{t('common.loading')}</div>}

      {/* 文本知识条目 */}
      <div className={styles.subSection}>
        <div className={styles.subHead}>
          <span className={styles.subTitle}>{t('agent.knowledge.textItems')}</span>
          <button
            type="button"
            className={styles.primaryBtn}
            onClick={openCreateItem}
            disabled={itemForm !== null}
            data-testid="knowledge-add-item-btn"
          >
            {t('agent.knowledge.addItem')}
          </button>
        </div>

        {itemForm && (
          <div className={styles.itemForm}>
            <input
              className={styles.input}
              value={itemForm.title}
              maxLength={120}
              placeholder={t('agent.knowledge.itemTitlePlaceholder')}
              onChange={(e) => setItemForm({ ...itemForm, title: e.target.value })}
              data-testid="knowledge-item-title-input"
            />
            <textarea
              className={styles.textarea}
              value={itemForm.content}
              maxLength={MAX_ITEM_CONTENT}
              rows={4}
              placeholder={t('agent.knowledge.itemContentPlaceholder')}
              onChange={(e) => setItemForm({ ...itemForm, content: e.target.value })}
              data-testid="knowledge-item-content-input"
            />
            <div className={styles.formActions}>
              <span className={styles.charCount}>
                {itemForm.content.length}/{MAX_ITEM_CONTENT}
              </span>
              <button
                type="button"
                className={styles.ghostBtn}
                onClick={() => setItemForm(null)}
                disabled={itemSaving}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className={styles.primaryBtn}
                onClick={() => void submitItem()}
                disabled={itemSaving || !itemForm.content.trim()}
                data-testid="knowledge-item-save-btn"
              >
                {t('common.save')}
              </button>
            </div>
          </div>
        )}

        {knowledge.items.length === 0 && !itemForm && (
          <div className={styles.mutedText}>{t('agent.knowledge.itemsEmpty')}</div>
        )}

        <div className={styles.knowledgeList}>
          {knowledge.items.map((item) => (
            <div
              className={styles.knowledgeRow}
              key={item.id}
              data-testid="knowledge-item-row"
              data-item-id={item.id}
              data-status={item.status}
            >
              <div className={styles.rowMain}>
                <div className={styles.rowTitleLine}>
                  <span className={styles.rowTitle}>
                    {item.title || t('agent.knowledge.untitled')}
                  </span>
                  <span className={`${styles.statusPill} ${styles[`status_${item.status}`] ?? ''}`}>
                    {itemStatusText(item.status)}
                  </span>
                </div>
                <div className={styles.rowContent}>{item.content}</div>
                {item.status === 'failed' && item.errorMsg && (
                  <div className={styles.errorText}>{item.errorMsg}</div>
                )}
              </div>
              <div className={styles.rowActions}>
                {item.status === 'failed' && (
                  <button
                    type="button"
                    className={styles.linkBtn}
                    onClick={() => void retryItem(item)}
                    disabled={itemBusyId === item.id}
                    data-testid="knowledge-item-retry-btn"
                  >
                    {t('agent.knowledge.retry')}
                  </button>
                )}
                <button
                  type="button"
                  className={styles.linkBtn}
                  onClick={() => openEditItem(item)}
                  disabled={itemBusyId === item.id || itemForm !== null}
                  data-testid="knowledge-item-edit-btn"
                >
                  {t('agent.knowledge.editItem')}
                </button>
                <button
                  type="button"
                  className={`${styles.linkBtn} ${styles.dangerLink}`}
                  onClick={() => void removeItem(item)}
                  disabled={itemBusyId === item.id}
                  data-testid="knowledge-item-delete-btn"
                >
                  {t('agent.knowledge.deleteItem')}
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* 文档 */}
      <div className={styles.subSection}>
        <div className={styles.subHead}>
          <span className={styles.subTitle}>{t('agent.knowledge.documents')}</span>
          <input
            ref={fileInputRef}
            type="file"
            className={styles.hiddenInput}
            accept=".pdf,.doc,.docx,.txt,.md"
            onChange={(e) => void onPickFile(e)}
            data-testid="knowledge-doc-input"
          />
          <button
            type="button"
            className={styles.primaryBtn}
            onClick={() => fileInputRef.current?.click()}
            disabled={uploading}
          >
            {uploading ? t('agent.knowledge.uploading') : t('agent.knowledge.uploadDocument')}
          </button>
        </div>

        {knowledge.documents.length === 0 && (
          <div className={styles.mutedText}>{t('agent.knowledge.documentsEmpty')}</div>
        )}

        <div className={styles.knowledgeList}>
          {knowledge.documents.map((doc) => (
            <div
              className={styles.knowledgeRow}
              key={doc.id}
              data-testid="knowledge-doc-row"
              data-doc-id={doc.id}
              data-status={doc.status}
              data-filename={doc.filename}
            >
              <div className={styles.rowMain}>
                <div className={styles.rowTitleLine}>
                  <span className={styles.rowTitle}>{doc.filename}</span>
                  <span className={`${styles.statusPill} ${styles[`status_${doc.status}`] ?? ''}`}>
                    {docStatusText(doc.status)}
                  </span>
                </div>
                <div className={styles.rowMeta}>
                  <span>{formatBytes(doc.sizeBytes)}</span>
                  <span>{t('agent.knowledge.chunks', { count: doc.chunkCount })}</span>
                </div>
                {doc.status === 'failed' && doc.errorMsg && (
                  <div className={styles.errorText}>{doc.errorMsg}</div>
                )}
              </div>
              <div className={styles.rowActions}>
                <button
                  type="button"
                  className={`${styles.linkBtn} ${styles.dangerLink}`}
                  onClick={() => void removeDocument(doc)}
                  disabled={docBusyId === doc.id}
                  data-testid="knowledge-doc-delete-btn"
                >
                  {t('agent.knowledge.deleteDocument')}
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export default KnowledgePanel;
