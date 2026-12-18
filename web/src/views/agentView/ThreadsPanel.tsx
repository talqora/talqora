// 话题线程（threads）：线程卡片 + 展开时按需加载成员消息轨道 + 通用结构化渲染 + 分页。
// 列表 GET /agents/{id}/threads?groupId=&limit=&offset=；详情 GET /agents/{id}/threads/{threadId}。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLang } from '@/i18n';
import { getAgentThreadDetail, getAgentThreads } from './api';
import type { AgentThreadDetail, AgentThreadItem, AgentThreads } from './type';
import {
  DEFAULT_PAGE_SIZE,
  formatMemoryTime,
  formatTimeRange,
  parseStructuredFields,
} from './memoryUtils';
import { Pager, StateBlock } from './memoryShared';
import styles from './memory.module.scss';

interface Props {
  agentId: number;
  groupId: number | null;
  refreshKey: number;
}

interface ThreadStructuredProps {
  structured: Record<string, unknown>;
}

function ThreadStructured({ structured }: ThreadStructuredProps) {
  const { t } = useLang();
  const fields = useMemo(() => parseStructuredFields(structured), [structured]);
  if (fields.length === 0) {
    return <span className={styles.badgeMuted}>{t('agent.memory.threads.noStructured')}</span>;
  }
  return (
    <div className={styles.threadStructured}>
      {fields.map((field) => (
        <div key={field.key} className={styles.structuredGroup}>
          <span className={styles.structuredLabel}>{field.key}</span>
          {field.list && (
            <ul className={styles.structuredList}>
              {field.list.map((item, idx) => (
                <li key={`${field.key}-${idx}`}>
                  {item.text}
                  {item.seq ? ` (seq ${item.seq})` : ''}
                </li>
              ))}
            </ul>
          )}
          {!field.list && field.chips && (
            <div className={styles.chips}>
              {field.chips.map((chip, idx) => (
                <span key={`${field.key}-${idx}`} className={styles.chip}>
                  {chip}
                </span>
              ))}
            </div>
          )}
          {!field.list && !field.chips && field.text != null && (
            <span className={styles.threadNodeMeta}>{field.text}</span>
          )}
        </div>
      ))}
    </div>
  );
}

function ThreadsPanel({ agentId, groupId, refreshKey }: Props) {
  const { t } = useLang();
  const [data, setData] = useState<AgentThreads | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [offset, setOffset] = useState(0);
  const [detailOpen, setDetailOpen] = useState<Set<string>>(new Set());
  const [details, setDetails] = useState<Record<string, AgentThreadDetail>>({});
  const [detailLoading, setDetailLoading] = useState<Set<string>>(new Set());
  const [detailErrors, setDetailErrors] = useState<Set<string>>(new Set());
  const reqSeq = useRef(0);
  // 详情请求序号：每次重置（切群/刷新）推进 epoch，使在途详情响应失效，避免回写并被当成新详情复用。
  const detailEpoch = useRef(0);
  const detailSeq = useRef(new Map<string, number>());

  const load = useCallback(
    async (nextOffset: number) => {
      const seq = ++reqSeq.current;
      setLoading(true);
      setFailed(false);
      try {
        const result = await getAgentThreads(agentId, {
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

  // groupId / refreshKey 变化 → 重置 offset=0，并清空已展开的线程详情。
  useEffect(() => {
    setOffset(0);
    setDetailOpen(new Set());
    setDetails({});
    setDetailErrors(new Set());
    setDetailLoading(new Set());
    detailEpoch.current += 1;
    detailSeq.current = new Map();
    void load(0);
  }, [load, refreshKey]);

  const fetchDetail = useCallback(
    async (thread: AgentThreadItem) => {
      const threadId = thread.id;
      const seq = (detailSeq.current.get(threadId) ?? 0) + 1;
      detailSeq.current.set(threadId, seq);
      const epoch = detailEpoch.current;
      const isCurrent = () => detailEpoch.current === epoch && detailSeq.current.get(threadId) === seq;
      setDetailLoading((prev) => new Set(prev).add(threadId));
      setDetailErrors((prev) => {
        const next = new Set(prev);
        next.delete(threadId);
        return next;
      });
      try {
        const detail = await getAgentThreadDetail(agentId, threadId);
        if (!isCurrent()) return;
        setDetails((prev) => ({ ...prev, [threadId]: detail }));
      } catch {
        if (!isCurrent()) return;
        setDetailErrors((prev) => new Set(prev).add(threadId));
      } finally {
        if (isCurrent()) {
          setDetailLoading((prev) => {
            const next = new Set(prev);
            next.delete(threadId);
            return next;
          });
        }
      }
    },
    [agentId],
  );

  const toggleThread = (thread: AgentThreadItem) => {
    const threadId = thread.id;
    const isOpen = detailOpen.has(threadId);
    setDetailOpen((prev) => {
      const next = new Set(prev);
      if (isOpen) next.delete(threadId);
      else next.add(threadId);
      return next;
    });
    // 展开时按需拉取详情（已加载过则复用，除非之前失败过）。
    if (!isOpen && (!details[threadId] || detailErrors.has(threadId))) {
      void fetchDetail(thread);
    }
  };

  const items = data?.items ?? [];
  const total = data?.total ?? 0;
  const page = Math.floor(offset / DEFAULT_PAGE_SIZE) + 1;
  const totalPages = Math.max(1, Math.ceil(total / (data?.limit ?? DEFAULT_PAGE_SIZE)));

  if (loading && !data) {
    return <StateBlock kind="loading" testId="agent-threads-loading" />;
  }
  if (failed && items.length === 0) {
    return (
      <StateBlock kind="error" title={t('agent.memory.common.error')} testId="agent-threads-error">
        <button
          type="button"
          className={styles.pagerBtn}
          onClick={() => void load(offset)}
          data-testid="agent-threads-retry"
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
        title={t('agent.memory.threads.empty')}
        desc={t('agent.memory.threads.emptyDesc')}
        testId="agent-threads-empty"
      />
    );
  }

  return (
    <>
      {loading && (
        <div className={styles.inlineLoading} data-testid="agent-threads-inline-loading">
          {t('agent.memory.common.loading')}
        </div>
      )}
      {failed && (
        <div className={styles.failedHint}>
          <span>{t('agent.memory.common.error')}</span>
          <button type="button" className={styles.linkBtn} onClick={() => void load(offset)}>
            {t('agent.memory.common.retry')}
          </button>
        </div>
      )}

      <div className={styles.threadList} data-testid="agent-threads-list">
        {items.map((thread) => {
          const isOpen = detailOpen.has(thread.id);
          const detail = details[thread.id];
          const isLoading = detailLoading.has(thread.id);
          const isError = detailErrors.has(thread.id);
          const participants = thread.participants ?? [];
          const topicTags = thread.topicTags ?? [];
          return (
            <article
              key={thread.id}
              className={styles.threadCard}
              data-testid={`agent-thread-card-${thread.id}`}
            >
              <div className={styles.threadHead}>
                <span className={styles.threadTitle}>{thread.title || t('agent.memory.summaryTree.untitled')}</span>
                {thread.status && <span className={styles.badgeBlue}>{thread.status}</span>}
                <span className={styles.badgeMuted}>{t('agent.memory.threads.version', { version: thread.version })}</span>
                <span className={styles.badge}>
                  {t('agent.memory.threads.messageCount', { count: thread.messageCount })}
                </span>
                <span className={styles.badge}>
                  {t('agent.memory.threads.seqRange', { from: thread.seqFrom, to: thread.seqTo })}
                </span>
              </div>

              {(thread.timeFrom || thread.timeTo) && (
                <div className={styles.threadNodeMeta}>
                  {formatTimeRange(thread.timeFrom, thread.timeTo)}
                </div>
              )}

              {participants.length > 0 && (
                <div className={styles.chips}>
                  <span className={styles.structuredLabel}>{t('agent.memory.threads.participants')}:</span>
                  {participants.map((p, idx) => (
                    <span key={`${thread.id}-p-${idx}`} className={styles.chip}>
                      {t('agent.memory.threads.participantId', { id: p })}
                    </span>
                  ))}
                </div>
              )}

              {topicTags.length > 0 && (
                <div className={styles.chips}>
                  <span className={styles.structuredLabel}>{t('agent.memory.threads.topicTags')}:</span>
                  {topicTags.map((tag, idx) => (
                    <span key={`${thread.id}-t-${idx}`} className={styles.chip}>
                      {tag}
                    </span>
                  ))}
                </div>
              )}

              <div className={`${styles.threadSummary} ${isOpen ? '' : styles.threadSummaryClamped}`}>
                {thread.summary || t('agent.memory.threads.noSummary')}
              </div>

              <button
                type="button"
                className={styles.linkBtn}
                aria-expanded={isOpen}
                onClick={() => toggleThread(thread)}
                data-testid={`agent-thread-toggle-${thread.id}`}
              >
                {t(isOpen ? 'agent.memory.threads.collapseMessages' : 'agent.memory.threads.expandMessages')}
              </button>

              {isOpen && (
                <div data-testid={`agent-thread-detail-${thread.id}`}>
                  <div className={styles.threadStructured}>
                    <span className={styles.structuredLabel}>{t('agent.memory.threads.structured')}</span>
                    <ThreadStructured structured={thread.structured ?? {}} />
                  </div>

                  {isLoading ? (
                    <StateBlock kind="loading" title={t('agent.memory.threads.loadingMessages')} testId={`agent-thread-loading-${thread.id}`} />
                  ) : isError ? (
                    <StateBlock
                      kind="error"
                      title={t('agent.memory.threads.loadMessagesFail')}
                      testId={`agent-thread-detail-error-${thread.id}`}
                    >
                      <button
                        type="button"
                        className={styles.pagerBtn}
                        onClick={() => void fetchDetail(thread)}
                        data-testid={`agent-thread-detail-retry-${thread.id}`}
                      >
                        {t('agent.memory.common.retry')}
                      </button>
                    </StateBlock>
                  ) : detail && (detail.messages ?? []).length === 0 ? (
                    <StateBlock
                      kind="empty"
                      title={t('agent.memory.threads.messagesEmpty')}
                      testId={`agent-thread-messages-empty-${thread.id}`}
                    />
                  ) : (
                    <div className={styles.threadTrack} data-testid={`agent-thread-track-${thread.id}`}>
                      {(detail?.messages ?? []).map((message) => (
                        <div
                          key={message.id}
                          className={styles.threadNode}
                          data-testid={`agent-thread-msg-${message.id}`}
                        >
                          <div className={styles.threadNodeHead}>
                            <span className={styles.badgeGreen}>
                              {t('agent.memory.threads.seqRange', { from: message.seq, to: message.seq })}
                            </span>
                            <span>{t('agent.memory.threads.msgId', { id: message.msgId })}</span>
                            <span className={styles.badgeMuted}>
                              {t('agent.memory.threads.weight', { value: message.weight })}
                            </span>
                            {message.confidence != null && (
                              <span className={styles.badgeMuted}>
                                {t('agent.memory.threads.confidence', { value: message.confidence })}
                              </span>
                            )}
                          </div>
                          <div className={styles.threadNodeMeta}>
                            {t('agent.memory.threads.relationReason')}:{' '}
                            {message.relationReason || '—'}
                            {message.createdAt ? ` · ${formatMemoryTime(message.createdAt)}` : ''}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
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
        testId="agent-threads-pager"
      />
    </>
  );
}

export default ThreadsPanel;
