// 会话滚动摘要（summaries）：时间线卡片流 + 覆盖区间进度条 + 全文展开 + 分页。
// 数据来自 GET /agents/{id}/conversation-summaries?groupId=&limit=&offset=。

import { useCallback, useEffect, useRef, useState } from 'react';
import { useLang } from '@/i18n';
import { getAgentConversationSummaries } from './api';
import type { AgentConversationSummary, AgentConversationSummaries } from './type';
import { DEFAULT_PAGE_SIZE, formatMemoryTime } from './memoryUtils';
import { Pager, StateBlock } from './memoryShared';
import styles from './memory.module.scss';

interface Props {
  agentId: number;
  groupId: number | null;
  refreshKey: number;
}

function SummariesPanel({ agentId, groupId, refreshKey }: Props) {
  const { t } = useLang();
  const [data, setData] = useState<AgentConversationSummaries | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [offset, setOffset] = useState(0);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const reqSeq = useRef(0);

  const load = useCallback(
    async (nextOffset: number) => {
      const seq = ++reqSeq.current;
      setLoading(true);
      setFailed(false);
      try {
        const result = await getAgentConversationSummaries(agentId, {
          groupId: groupId ?? undefined,
          limit: DEFAULT_PAGE_SIZE,
          offset: nextOffset,
        });
        if (seq !== reqSeq.current) return;
        setData(result);
        setOffset(nextOffset);
      } catch {
        if (seq !== reqSeq.current) return;
        setFailed(true);
      } finally {
        if (seq === reqSeq.current) setLoading(false);
      }
    },
    [agentId, groupId],
  );

  // groupId 变化 → 重置 offset=0 并重新加载。
  useEffect(() => {
    setOffset(0);
    setExpanded(new Set());
    void load(0);
  }, [load, refreshKey]);

  const items = data?.items ?? [];
  const total = data?.total ?? 0;
  const page = Math.floor(offset / DEFAULT_PAGE_SIZE) + 1;
  const totalPages = Math.max(1, Math.ceil(total / (data?.limit ?? DEFAULT_PAGE_SIZE)));

  const toggle = (id: number) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  // 覆盖区间条：只展示真实起止 seq，不伪造百分比（系统没有会话总消息数上限）。
  const coverageRange = (item: AgentConversationSummary): { from: number | null; to: number } => {
    const through = Math.max(0, item.summarizedThroughSeq ?? 0);
    const from = item.summarizedFromSeq != null && item.summarizedFromSeq > 0 ? item.summarizedFromSeq : null;
    return { from, to: through };
  };

  if (loading && !data) {
    return <StateBlock kind="loading" testId="agent-summaries-loading" />;
  }
  if (failed && items.length === 0) {
    return (
      <StateBlock kind="error" title={t('agent.memory.common.error')} testId="agent-summaries-error">
        <button
          type="button"
          className={styles.pagerBtn}
          onClick={() => void load(offset)}
          data-testid="agent-summaries-retry"
        >
          {t('agent.memory.common.retry')}
        </button>
      </StateBlock>
    );
  }
  if (items.length === 0) {
    return (
      <StateBlock
        kind="empty"
        title={t('agent.memory.summaries.empty')}
        desc={t('agent.memory.summaries.emptyDesc')}
        testId="agent-summaries-empty"
      />
    );
  }

  return (
    <>
      {loading && (
        <div className={styles.inlineLoading} data-testid="agent-summaries-inline-loading">
          {t('agent.memory.common.loading')}
        </div>
      )}
      {failed && (
        <div className={styles.failedHint} data-testid="agent-summaries-refresh-failed">
          <span>{t('agent.memory.common.error')}</span>
          <button type="button" className={styles.linkBtn} onClick={() => void load(offset)}>
            {t('agent.memory.common.retry')}
          </button>
        </div>
      )}
      <div className={styles.summaryList} data-testid="agent-summaries-list">
        {items.map((item) => {
          const isExpanded = expanded.has(item.id);
          const range = coverageRange(item);
          const hasRange = range.to > 0;
          return (
            <article
              key={item.id}
              className={styles.summaryCard}
              data-testid={`agent-summary-card-${item.id}`}
            >
              <div className={styles.summaryHead}>
                <span className={styles.summaryConvId}>{item.conversationId}</span>
                <span className={styles.badge}>{t('agent.memory.summaries.groupId', { id: item.groupId })}</span>
                <span className={styles.badgeBlue}>
                  {t('agent.memory.summaries.messageCount', { count: item.messageCount })}
                </span>
              </div>

              <div className={styles.summaryCoverage} data-testid={`agent-summary-coverage-${item.id}`}>
                <div className={styles.coverageTrack} aria-hidden="true">
                  <div className={styles.coverageBar} data-active={hasRange} />
                </div>
                <div className={styles.coverageLabel}>
                  <span>
                    {range.from != null
                      ? t('agent.memory.summaries.coverageFrom', { from: range.from })
                      : t('agent.memory.summaries.coverageFromUnset')}
                  </span>
                  <span>
                    {hasRange
                      ? t('agent.memory.summaries.coverageTo', { to: range.to })
                      : t('agent.memory.summaries.coverageNone')}
                  </span>
                </div>
              </div>

              <div
                className={`${styles.summaryText} ${isExpanded ? '' : styles.summaryTextClamped}`}
                data-testid={`agent-summary-text-${item.id}`}
              >
                {item.summary}
              </div>
              <button
                type="button"
                className={styles.linkBtn}
                aria-expanded={isExpanded}
                onClick={() => toggle(item.id)}
                data-testid={`agent-summary-toggle-${item.id}`}
              >
                {t(isExpanded ? 'agent.memory.summaries.collapse' : 'agent.memory.summaries.expand')}
              </button>

              <div className={styles.summaryMetaRow}>
                {item.promptVersion && (
                  <span>{t('agent.memory.summaries.promptVersion', { version: item.promptVersion })}</span>
                )}
                {item.createdAt && (
                  <span>{t('agent.memory.summaries.createdAt', { time: formatMemoryTime(item.createdAt) })}</span>
                )}
                {item.updatedAt && (
                  <span>{t('agent.memory.summaries.updatedAt', { time: formatMemoryTime(item.updatedAt) })}</span>
                )}
              </div>
            </article>
          );
        })}
      </div>

      <Pager
        page={page}
        totalPages={totalPages}
        total={total}
        onPrev={() => void load(Math.max(0, offset - DEFAULT_PAGE_SIZE))}
        onNext={() => void load(offset + DEFAULT_PAGE_SIZE)}
        testId="agent-summaries-pager"
      />
    </>
  );
}

export default SummariesPanel;
