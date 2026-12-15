// Agent 编辑器中的知识库概览卡片：展示统计信息，点击进入独立的知识管理子页面。
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useLang } from '@/i18n';
import { getAgentKnowledge } from './api';
import type { Agent, AgentKnowledge } from './type';
import { formatDateTime, maxIsoDate } from './format';
import styles from './style.module.scss';

interface Props {
  agent: Agent;
}

function KnowledgeSummary({ agent }: Props) {
  const { t } = useLang();
  const navigate = useNavigate();
  const [knowledge, setKnowledge] = useState<AgentKnowledge>({ items: [], documents: [] });
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setFailed(false);
    getAgentKnowledge(agent.id)
      .then((data) => {
        if (!alive) return;
        setKnowledge(data);
      })
      .catch(() => {
        if (alive) setFailed(true);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [agent.id]);

  const stats = useMemo(() => {
    const items = knowledge.items;
    const docs = knowledge.documents;
    const itemFailed = items.filter((i) => i.status === 'failed').length;
    const itemPending = items.filter((i) => i.status === 'pending').length;
    const docFailed = docs.filter((d) => d.status === 'failed').length;
    const docPending = docs.filter(
      (d) => d.status === 'queued' || d.status === 'processing',
    ).length;
    return {
      itemCount: items.length,
      docCount: docs.length,
      chunkCount: docs.reduce((sum, d) => sum + (d.chunkCount || 0), 0),
      failedCount: itemFailed + docFailed,
      pendingCount: itemPending + docPending,
      lastUpdated: maxIsoDate([
        ...items.map((i) => i.updatedAt),
        ...docs.map((d) => d.updatedAt),
      ]),
    };
  }, [knowledge]);

  const openKnowledgePage = () => {
    navigate(`/agent/${agent.id}/knowledge`);
  };

  return (
    <section className={styles.knowledgeSummary} data-testid="knowledge-summary">
      <div className={styles.summaryHead}>
        <div className={styles.summaryTitleWrap}>
          <div className={styles.summaryIcon}>
            <i className="iconfont icon-folder" />
          </div>
          <div className={styles.summaryTitleText}>
            <div className={styles.sectionTitle}>{t('agent.knowledge.title')}</div>
            <div className={styles.sectionDesc}>{t('agent.knowledge.desc')}</div>
          </div>
        </div>
        <button
          type="button"
          className={styles.summaryAction}
          onClick={openKnowledgePage}
          data-testid="open-knowledge-page-btn"
        >
          {t('agent.knowledge.manage')}
          <span className={styles.summaryActionArrow} aria-hidden>
            →
          </span>
        </button>
      </div>

      <div className={styles.summaryStats}>
        <div className={styles.summaryStat} data-testid="summary-text-count">
          <span className={styles.summaryStatNum}>{stats.itemCount}</span>
          <span className={styles.summaryStatLabel}>{t('agent.knowledge.textItems')}</span>
        </div>
        <div className={styles.summaryStat} data-testid="summary-doc-count">
          <span className={styles.summaryStatNum}>{stats.docCount}</span>
          <span className={styles.summaryStatLabel}>{t('agent.knowledge.documents')}</span>
        </div>
        <div className={styles.summaryStat} data-testid="summary-chunk-count">
          <span className={styles.summaryStatNum}>{stats.chunkCount}</span>
          <span className={styles.summaryStatLabel}>{t('agent.knowledge.chunksLabel')}</span>
        </div>
      </div>

      <div className={styles.summaryFoot}>
        {loading ? (
          <span>{t('common.loading')}</span>
        ) : failed ? (
          <span className={styles.errorText}>{t('agent.knowledge.loadFail')}</span>
        ) : (
          <>
            {stats.failedCount > 0 && (
              <span className={styles.summaryWarn}>
                {t('agent.knowledge.summaryFailed', { count: stats.failedCount })}
              </span>
            )}
            {stats.pendingCount > 0 && (
              <span className={styles.summaryPending}>
                {t('agent.knowledge.summaryPending', { count: stats.pendingCount })}
              </span>
            )}
            {stats.itemCount + stats.docCount === 0 && (
              <span>{t('agent.knowledge.summaryEmpty')}</span>
            )}
            {stats.lastUpdated && (
              <span className={styles.summaryTime}>
                {t('agent.knowledge.lastUpdated', { time: formatDateTime(stats.lastUpdated) })}
              </span>
            )}
          </>
        )}
      </div>
    </section>
  );
}

export default KnowledgeSummary;
