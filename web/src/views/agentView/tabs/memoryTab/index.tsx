// 「记忆管理」tab(S6):kind 过滤 + 关键词搜索 + 记忆卡片(编辑/删除)+ 清空全部 + 画像区。
import { useCallback, useEffect, useState } from 'react';
import { useToast } from '@/globalComponents/toast';
import { useLang } from '@/i18n';
import {
  clearMemories,
  deleteMemory,
  getProfile,
  listMemories,
  updateMemory,
  updateProfile,
} from '../../api';
import type { MemoryItem, MemoryKind } from '../../type';
import styles from './style.module.scss';

const KINDS: Array<{ key: MemoryKind | ''; label: string }> = [
  { key: '', label: 'kindAll' },
  { key: 'facts', label: 'kindFacts' },
  { key: 'episodic', label: 'kindEpisodic' },
  { key: 'correction', label: 'kindCorrection' },
];

function MemoryTab() {
  const { t } = useLang();
  const toast = useToast();

  const [kind, setKind] = useState<MemoryKind | ''>('');
  const [q, setQ] = useState('');
  const [items, setItems] = useState<MemoryItem[]>([]);
  const [loading, setLoading] = useState(false);

  // 编辑态:记忆 id -> 正在编辑的文案
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editText, setEditText] = useState('');

  // 画像
  const [facts, setFacts] = useState('');
  const [prefs, setPrefs] = useState('');
  const [savingProfile, setSavingProfile] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await listMemories(kind || undefined, q.trim() || undefined);
      setItems(res.data ?? []);
    } catch (e) {
      toast.err(`${t('agent.memory.loadFail')}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setLoading(false);
    }
  }, [kind, q, toast, t]);

  const loadProfile = useCallback(async () => {
    try {
      const res = await getProfile();
      const p = res.data;
      if (p) {
        setFacts((p.facts ?? []).join('\n'));
        setPrefs((p.preferences ?? []).join('\n'));
      }
    } catch {
      // 画像拉取失败静默
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    void loadProfile();
  }, [loadProfile]);

  const startEdit = (m: MemoryItem) => {
    setEditingId(m.id);
    setEditText(m.content);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditText('');
  };

  const saveEdit = async (m: MemoryItem) => {
    const content = editText.trim();
    if (!content) return;
    try {
      await updateMemory(m.id, content);
      toast.ok(t('agent.memory.editOk'));
      setItems((xs) => xs.map((x) => (x.id === m.id ? { ...x, content } : x)));
      setEditingId(null);
      setEditText('');
    } catch (e) {
      toast.err(`${t('agent.memory.editFail')}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const onDelete = async (m: MemoryItem) => {
    try {
      await deleteMemory(m.id);
      toast.ok(t('agent.memory.deleteOk'));
      setItems((xs) => xs.filter((x) => x.id !== m.id));
    } catch (e) {
      toast.err(`${t('agent.memory.deleteFail')}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const onClearAll = async () => {
    if (!confirm(t('agent.memory.clearConfirm'))) return;
    try {
      await clearMemories();
      toast.ok(t('agent.memory.clearOk'));
      setItems([]);
    } catch (e) {
      toast.err(`${t('agent.memory.clearFail')}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const onSaveProfile = async () => {
    setSavingProfile(true);
    try {
      await updateProfile({
        facts: facts.split('\n').map((s) => s.trim()).filter(Boolean),
        preferences: prefs.split('\n').map((s) => s.trim()).filter(Boolean),
      });
      toast.ok(t('agent.memory.profileSaveOk'));
    } catch (e) {
      toast.err(`${t('agent.memory.profileSaveFail')}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSavingProfile(false);
    }
  };

  return (
    <div className={`${styles.wrap} memory_tab`}>
      {/* 过滤 + 搜索 */}
      <div className={styles.toolbar}>
        <div className={styles.kindTabs}>
          {KINDS.map((k) => (
            <button
              key={k.key}
              type="button"
              className={`${styles.kindBtn} ${kind === k.key ? styles.kindBtnActive : ''}`}
              onClick={() => setKind(k.key)}
            >
              {t(`agent.memory.${k.label}`)}
            </button>
          ))}
        </div>
        <input
          type="text"
          className={styles.search}
          placeholder={t('agent.memory.searchPlaceholder')}
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <button
          type="button"
          className={`${styles.clearBtn} memory_clear_btn`}
          onClick={() => void onClearAll()}
        >
          {t('agent.memory.clearAll')}
        </button>
      </div>

      {/* 记忆列表 */}
      {items.length === 0 && !loading ? (
        <div className={styles.empty}>{t('agent.memory.empty')}</div>
      ) : (
        <div className={styles.list}>
          {items.map((m) => (
            <div key={m.id} className={`${styles.card} memory_card`}>
              <div className={styles.cardHead}>
                <span className={`${styles.kindTag} ${styles[`kind-${m.kind}`]}`}>
                  {t(`agent.memory.kind${cap(m.kind)}`)}
                </span>
                <span className={styles.confidence}>
                  {t('agent.memory.confidence')}: {formatConfidence(m.confidence)}
                </span>
              </div>

              {editingId === m.id ? (
                <textarea
                  className={styles.editArea}
                  value={editText}
                  onChange={(e) => setEditText(e.target.value)}
                  autoFocus
                />
              ) : (
                <div className={styles.cardContent}>{m.content}</div>
              )}

              {m.sourceRef && Object.keys(m.sourceRef).length > 0 && (
                <div className={styles.source}>
                  {t('agent.memory.source')}:{' '}
                  {typeof m.sourceRef.conversationId !== 'undefined'
                    ? `#${m.sourceRef.conversationId}`
                    : JSON.stringify(m.sourceRef)}
                </div>
              )}
              <div className={styles.cardTime}>{new Date(m.createdAt).toLocaleString()}</div>

              <div className={styles.cardActions}>
                {editingId === m.id ? (
                  <>
                    <button
                      type="button"
                      className={styles.saveEditBtn}
                      onClick={() => void saveEdit(m)}
                    >
                      {t('common.save')}
                    </button>
                    <button type="button" className={styles.cancelBtn} onClick={cancelEdit}>
                      {t('common.cancel')}
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      className={`${styles.iconBtn} memory_edit_btn`}
                      onClick={() => startEdit(m)}
                      title={t('agent.memory.edit')}
                    >
                      <i className="iconfont icon-edit" />
                    </button>
                    <button
                      type="button"
                      className={`${styles.iconBtn} ${styles.danger} memory_del_btn`}
                      onClick={() => void onDelete(m)}
                      title={t('agent.memory.delete')}
                    >
                      <i className="iconfont icon-delete" />
                    </button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* 画像区 */}
      <section className={styles.profile}>
        <h3 className={styles.sectionTitle}>{t('agent.memory.profileTitle')}</h3>
        <label className={styles.profileField}>
          <span className={styles.profileLabel}>{t('agent.memory.factsLabel')}</span>
          <textarea
            className={styles.profileArea}
            value={facts}
            onChange={(e) => setFacts(e.target.value)}
            rows={4}
          />
        </label>
        <label className={styles.profileField}>
          <span className={styles.profileLabel}>{t('agent.memory.preferencesLabel')}</span>
          <textarea
            className={styles.profileArea}
            value={prefs}
            onChange={(e) => setPrefs(e.target.value)}
            rows={4}
          />
        </label>
        <button
          type="button"
          className={styles.profileSaveBtn}
          onClick={() => void onSaveProfile()}
          disabled={savingProfile}
        >
          {t('agent.memory.profileSave')}
        </button>
      </section>
    </div>
  );
}

function cap(k: string): string {
  return k ? k.charAt(0).toUpperCase() + k.slice(1) : k;
}

function formatConfidence(c: number): string {
  if (!Number.isFinite(c)) return '—';
  return `${(c * 100).toFixed(0)}%`;
}

export default MemoryTab;
