// 「知识库」二级面板：左侧知识库列表(新建/切换/编辑/删除)，右侧知识库详情(4 个子 tab)。
import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useLang } from '@/i18n';
import { useToast } from '@/globalComponents/toast';
import ConfirmDialog from '@/globalComponents/confirmDialog';
import { ensureAgentToken } from '@/views/agentView/agentAuth';
import KnowledgeDetail from './KnowledgeDetail';
import {
  createKnowledgeBase,
  deleteKnowledgeBase,
  listKnowledgeBases,
  updateKnowledgeBase,
} from './api';
import type { KnowledgeBase } from './type';
import styles from './knowledgePage.module.scss';

const NAME_MAX = 64;
const DESC_MAX = 500;

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function KnowledgeView() {
  const { t } = useLang();
  const toast = useToast();
  const [searchParams, setSearchParams] = useSearchParams();
  const [bases, setBases] = useState<KnowledgeBase[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<'auth' | 'load' | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [editState, setEditState] = useState<
    { mode: 'create' } | { mode: 'edit'; kb: KnowledgeBase } | null
  >(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<KnowledgeBase | null>(null);
  const [deleting, setDeleting] = useState(false);

  const selectKb = useCallback(
    (id: number | null) => {
      setSelectedId(id);
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (id == null) next.delete('kb');
          else next.set('kb', String(id));
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const loadBases = useCallback(
    async (preferredId?: number | null) => {
      try {
        await ensureAgentToken();
      } catch {
        setLoadError('auth');
        setLoading(false);
        return;
      }
      try {
        const rows = await listKnowledgeBases();
        setBases(rows);
        setLoadError(null);
        const queryId = Number(searchParams.get('kb'));
        const candidate = preferredId ?? (Number.isInteger(queryId) ? queryId : null);
        setSelectedId((prev) => {
          const wanted = candidate ?? prev;
          if (wanted != null && rows.some((kb) => kb.id === wanted)) return wanted;
          return rows[0]?.id ?? null;
        });
      } catch (e) {
        setLoadError('load');
        toast.err(`${t('agent.knowledge.loadFail')}: ${errorText(e)}`);
      } finally {
        setLoading(false);
      }
    },
    [searchParams, t, toast],
  );

  useEffect(() => {
    void loadBases();
    // 仅在首次进入时加载；后续由 CRUD 主动刷新
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (selectedId == null) return;
    const current = searchParams.get('kb');
    if (current !== String(selectedId)) {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set('kb', String(selectedId));
          return next;
        },
        { replace: true },
      );
    }
  }, [selectedId, searchParams, setSearchParams]);

  const openCreate = () => {
    setName('');
    setDescription('');
    setEditState({ mode: 'create' });
  };

  const openEdit = (kb: KnowledgeBase) => {
    setName(kb.name);
    setDescription(kb.description || '');
    setEditState({ mode: 'edit', kb });
  };

  const handleSave = async () => {
    const trimmedName = name.trim();
    if (!trimmedName || saving) return;
    setSaving(true);
    try {
      if (editState?.mode === 'edit') {
        const updated = await updateKnowledgeBase(editState.kb.id, {
          name: trimmedName,
          description: description.trim(),
        });
        setBases((prev) => prev.map((kb) => (kb.id === updated.id ? updated : kb)));
        toast.ok(t('knowledge.saved'));
      } else {
        const created = await createKnowledgeBase({
          name: trimmedName,
          description: description.trim(),
        });
        setBases((prev) => [...prev, created]);
        selectKb(created.id);
        toast.ok(t('knowledge.created'));
      }
      setEditState(null);
    } catch (e) {
      toast.err(`${t('knowledge.saveFail')}: ${errorText(e)}`);
    } finally {
      setSaving(false);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      await deleteKnowledgeBase(deleteTarget.id);
      toast.ok(t('knowledge.deleted'));
      const remaining = bases.filter((kb) => kb.id !== deleteTarget.id);
      setBases(remaining);
      const nextId =
        selectedId === deleteTarget.id ? (remaining[0]?.id ?? null) : selectedId;
      selectKb(nextId);
      setDeleteTarget(null);
    } catch (e) {
      toast.err(`${t('knowledge.deleteFail')}: ${errorText(e)}`);
    } finally {
      setDeleting(false);
    }
  };

  const selected = bases.find((kb) => kb.id === selectedId) ?? null;

  return (
    <div className={styles.kbPage} data-testid="knowledge-panel">
      <aside className={styles.kbSidebar}>
        <div className={styles.kbSidebarHead}>
          <div className={styles.kbSidebarTitleRow}>
            <span className={styles.kbSidebarBrandIcon}>
              <i className="iconfont icon-book-fill" />
            </span>
            <div>
              <div className={styles.kbSidebarTitle}>{t('layout.tab.knowledge')}</div>
              <div className={styles.kbSidebarSub}>{t('knowledge.sidebarDesc')}</div>
            </div>
          </div>
          <button
            type="button"
            className={`${styles.primaryBtn} ${styles.kbNewBtn}`}
            onClick={openCreate}
            data-testid="kb-new-btn"
          >
            <i className="iconfont icon-plus" />
            <span>{t('knowledge.new')}</span>
          </button>
        </div>

        {loading ? (
          <div className={styles.kbSidebarState}>
            <span className={styles.spinner} />
            <span>{t('common.loading')}</span>
          </div>
        ) : loadError ? (
          <div className={styles.kbSidebarState}>
            <div className={styles.stateTitle}>
              {t(loadError === 'auth' ? 'agent.authError' : 'agent.knowledge.loadFail')}
            </div>
            <button
              type="button"
              className={styles.secondaryBtn}
              onClick={() => {
                setLoading(true);
                setLoadError(null);
                void loadBases();
              }}
            >
              {t('common.retry')}
            </button>
          </div>
        ) : bases.length === 0 ? (
          <div className={styles.kbSidebarState} data-testid="kb-list-empty">
            <div className={styles.chatEmptyIcon}>
              <i className="iconfont icon-book-fill" />
            </div>
            <div className={styles.emptyTitle}>{t('knowledge.emptyTitle')}</div>
            <div className={styles.emptyDesc}>{t('knowledge.emptyDesc')}</div>
            <button type="button" className={styles.primaryBtn} onClick={openCreate}>
              + {t('knowledge.new')}
            </button>
          </div>
        ) : (
          <div className={styles.kbList} data-testid="kb-list">
            {bases.map((kb) => (
              <button
                key={kb.id}
                type="button"
                className={`${styles.kbItem} ${kb.id === selectedId ? styles.kbItemActive : ''}`}
                onClick={() => selectKb(kb.id)}
                data-testid={`kb-item-${kb.id}`}
              >
                <div className={styles.kbItemTop}>
                  <span className={styles.kbItemIcon}>
                    <i className="iconfont icon-book-fill" />
                  </span>
                  <span className={styles.kbItemName}>{kb.name}</span>
                </div>
                {kb.description && <div className={styles.kbItemDesc}>{kb.description}</div>}
                <div className={styles.kbItemMeta}>
                  <span>{t('knowledge.itemCount', { count: kb.itemCount })}</span>
                  <span>{t('knowledge.docCount', { count: kb.docCount })}</span>
                  <span>{t('knowledge.chunkCount', { count: kb.chunkCount })}</span>
                </div>
              </button>
            ))}
          </div>
        )}
      </aside>

      <main className={styles.kbMain}>
        {selected ? (
          <KnowledgeDetail
            key={selected.id}
            kbId={selected.id}
            kbName={selected.name}
            kbDescription={selected.description}
            onEditKb={() => openEdit(selected)}
            onDeleteKb={() => setDeleteTarget(selected)}
            onChanged={() => void loadBases(selected.id)}
          />
        ) : (
          <div className={styles.kbEmpty} data-testid="kb-detail-empty">
            <div className={styles.chatEmptyIcon}>
              <i className="iconfont icon-book-fill" />
            </div>
            <div className={styles.emptyTitle}>{t('knowledge.emptyTitle')}</div>
            <div className={styles.emptyDesc}>{t('knowledge.emptyDesc')}</div>
            <button
              type="button"
              className={styles.primaryBtn}
              onClick={openCreate}
              data-testid="kb-empty-create-btn"
            >
              + {t('knowledge.new')}
            </button>
          </div>
        )}
      </main>

      {editState && (
        <div
          className={styles.modalMask}
          data-testid="kb-edit-modal"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !saving) setEditState(null);
          }}
        >
          <div className={styles.drawer} role="dialog" aria-modal="true">
            <div className={styles.drawerHead}>
              <div>
                <div className={styles.drawerTitle}>
                  {editState.mode === 'create' ? t('knowledge.createTitle') : t('knowledge.editTitle')}
                </div>
                <div className={styles.drawerSub}>{t('knowledge.modalHint')}</div>
              </div>
              <button
                type="button"
                className={styles.iconBtn}
                onClick={() => !saving && setEditState(null)}
                aria-label={t('common.close')}
              >
                <i className="iconfont icon-close" />
              </button>
            </div>
            <div className={styles.drawerBody}>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>
                  {t('knowledge.nameLabel')}
                  <em className={styles.fieldRequired}>*</em>
                </span>
                <input
                  className={styles.input}
                  value={name}
                  maxLength={NAME_MAX}
                  placeholder={t('knowledge.namePlaceholder')}
                  onChange={(e) => setName(e.target.value)}
                  data-testid="kb-name-input"
                />
                <span className={styles.fieldCount}>
                  {name.length}/{NAME_MAX}
                </span>
              </label>
              <label className={`${styles.field} ${styles.fieldGrow}`}>
                <span className={styles.fieldLabel}>
                  {t('knowledge.descLabel')}
                  <em className={styles.fieldOptional}>{t('agent.knowledge.optional')}</em>
                </span>
                <textarea
                  className={`${styles.input} ${styles.textarea}`}
                  value={description}
                  maxLength={DESC_MAX}
                  placeholder={t('knowledge.descPlaceholder')}
                  onChange={(e) => setDescription(e.target.value)}
                  data-testid="kb-desc-input"
                />
                <span className={styles.fieldCount}>
                  {description.length}/{DESC_MAX}
                </span>
              </label>
            </div>
            <div className={styles.drawerFoot}>
              <button
                type="button"
                className={styles.secondaryBtn}
                onClick={() => setEditState(null)}
                disabled={saving}
                data-testid="kb-cancel-btn"
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className={styles.primaryBtn}
                onClick={() => void handleSave()}
                disabled={saving || !name.trim()}
                data-testid="kb-save-btn"
              >
                {saving ? t('common.submitting') : t('common.save')}
              </button>
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={deleteTarget !== null}
        title={t('knowledge.deleteTitle')}
        description={t('knowledge.deleteConfirm', { name: deleteTarget?.name || '' })}
        confirmText={t('common.delete')}
        danger
        busy={deleting}
        onCancel={() => {
          if (!deleting) setDeleteTarget(null);
        }}
        onConfirm={() => void confirmDelete()}
        testId="kb-delete-confirm"
      />
    </div>
  );
}

export default KnowledgeView;
