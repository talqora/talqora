// Agent 知识库授权卡片：Agent 面板不再上传/管理文件；由用户勾选允许该 Agent 检索的知识库(query 只读)。
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useLang } from '@/i18n';
import { useToast } from '@/globalComponents/toast';
import { listKnowledgeBases } from '@/views/knowledgeView/api';
import type { KnowledgeBase } from '@/views/knowledgeView/type';
import { getAgentKnowledgeBases, updateAgentKnowledgeBases } from './api';
import styles from './style.module.scss';

interface Props {
  agentId: number | null;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function AgentKnowledgeCard({ agentId }: Props) {
  const { t } = useLang();
  const toast = useToast();
  const navigate = useNavigate();
  const [bases, setBases] = useState<KnowledgeBase[]>([]);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [savingId, setSavingId] = useState<number | null>(null);

  const load = useCallback(async () => {
    if (agentId == null) return;
    setLoading(true);
    setFailed(false);
    try {
      const [allBases, grants] = await Promise.all([
        listKnowledgeBases(),
        getAgentKnowledgeBases(agentId),
      ]);
      setBases(allBases);
      setSelected(new Set(grants.map((g) => g.kbId)));
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, [agentId]);

  useEffect(() => {
    void load();
  }, [load]);

  const toggle = async (kbId: number) => {
    if (agentId == null || savingId != null) return;
    const next = new Set(selected);
    if (next.has(kbId)) next.delete(kbId);
    else next.add(kbId);
    setSavingId(kbId);
    const prev = selected;
    setSelected(next);
    try {
      const grants = await updateAgentKnowledgeBases(agentId, Array.from(next));
      setSelected(new Set(grants.map((g) => g.kbId)));
      toast.ok(t('agent.knowledgeAuth.saved'));
    } catch (e) {
      setSelected(prev);
      toast.err(`${t('agent.knowledgeAuth.saveFail')}: ${errorText(e)}`);
    } finally {
      setSavingId(null);
    }
  };

  return (
    <section className={styles.editorCard} data-testid="agent-knowledge-auth-card">
      <div className={styles.cardHead}>
        <div className={styles.sectionTitle}>{t('agent.knowledgeAuth.title')}</div>
        <div className={styles.knowledgeAuthHead}>
          <span className={styles.sectionDesc}>{t('agent.knowledgeAuth.desc')}</span>
          <button
            type="button"
            className={styles.linkBtn}
            onClick={() => navigate('/knowledge')}
            data-testid="agent-knowledge-manage-link"
          >
            {t('agent.knowledgeAuth.manage')} →
          </button>
        </div>
      </div>

      {agentId == null ? (
        <div className={styles.knowledgeAuthHint} data-testid="agent-knowledge-auth-after-create">
          {t('agent.knowledgeAuth.afterCreate')}
        </div>
      ) : loading ? (
        <div className={styles.knowledgeAuthHint}>{t('common.loading')}</div>
      ) : failed ? (
        <div className={styles.knowledgeAuthHint}>
          <span className={styles.errorText}>{t('agent.knowledgeAuth.loadFail')}</span>
          <button type="button" className={styles.linkBtn} onClick={() => void load()}>
            {t('common.retry')}
          </button>
        </div>
      ) : bases.length === 0 ? (
        <div className={styles.knowledgeAuthHint} data-testid="agent-knowledge-auth-empty">
          <span>{t('agent.knowledgeAuth.noBases')}</span>
          <button
            type="button"
            className={styles.linkBtn}
            onClick={() => navigate('/knowledge')}
          >
            {t('agent.knowledgeAuth.goCreate')}
          </button>
        </div>
      ) : (
        <>
          <div className={styles.knowledgeAuthMeta} data-testid="agent-knowledge-auth-count">
            {t('agent.knowledgeAuth.selectedCount', { count: selected.size })}
          </div>
          <div className={styles.knowledgeAuthList}>
            {bases.map((kb) => {
              const checked = selected.has(kb.id);
              return (
                <label
                  key={kb.id}
                  className={`${styles.knowledgeAuthItem} ${checked ? styles.knowledgeAuthItemOn : ''}`}
                  data-testid={`agent-kb-grant-${kb.id}`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={savingId != null}
                    onChange={() => void toggle(kb.id)}
                  />
                  <span className={styles.knowledgeAuthItemBody}>
                    <span className={styles.knowledgeAuthItemName}>
                      {kb.name}
                      <span className={styles.knowledgeAuthBadge}>
                        {t('agent.knowledgeAuth.queryOnly')}
                      </span>
                    </span>
                    {kb.description && (
                      <span className={styles.knowledgeAuthItemDesc}>{kb.description}</span>
                    )}
                    <span className={styles.knowledgeAuthItemMeta}>
                      {t('knowledge.itemCount', { count: kb.itemCount })} ·{' '}
                      {t('knowledge.docCount', { count: kb.docCount })}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>
        </>
      )}
      <div className={styles.knowledgeAuthFootnote}>
        {t('agent.knowledgeAuth.footnote')}
      </div>
    </section>
  );
}

export default AgentKnowledgeCard;
