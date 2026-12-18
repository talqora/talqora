// 群级长期记忆（group-memories）：便签式卡片网格 + 状态 Tab + 来源标识 + 元数据展开 + 客户端分页。
// 数据来自 GET /agents/{id}/memories?groupId=&status=（返回数组，无分页信封）。

import { useCallback, useEffect, useRef, useState } from 'react';
import { useLang } from '@/i18n';
import { getAgentMemories } from './api';
import type { AgentMemoryItem } from './type';
import { DEFAULT_PAGE_SIZE, formatMemoryTime, pageSlice } from './memoryUtils';
import { Pager, StateBlock, StatusTabs } from './memoryShared';
import { memoryStatusClass } from './memoryStatus';
import styles from './memory.module.scss';

interface Props {
  agentId: number;
  groupId: number | null;
  refreshKey: number;
}

type StatusFilter = '' | 'active' | 'superseded' | 'forgotten';

function GroupMemoriesPanel({ agentId, groupId, refreshKey }: Props) {
  const { t } = useLang();
  const [items, setItems] = useState<AgentMemoryItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('');
  const [offset, setOffset] = useState(0);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const reqSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++reqSeq.current;
    setLoading(true);
    setFailed(false);
    try {
      const list = await getAgentMemories(agentId, {
        groupId: groupId ?? undefined,
        status: statusFilter || undefined,
      });
      if (seq !== reqSeq.current) return;
      setItems(list);
    } catch {
      if (seq !== reqSeq.current) return;
      setFailed(true);
    } finally {
      if (seq === reqSeq.current) setLoading(false);
    }
  }, [agentId, groupId, statusFilter]);

  // groupId / status 变化 → 重置 offset=0。
  useEffect(() => {
    setOffset(0);
    setExpanded(new Set());
    void load();
  }, [load, refreshKey]);

  const statusOptions = [
    { value: '', label: t('agent.memory.memories.statusAll') },
    { value: 'active', label: t('agent.memory.memories.statusActive') },
    { value: 'superseded', label: t('agent.memory.memories.statusSuperseded') },
    { value: 'forgotten', label: t('agent.memory.memories.statusForgotten') },
  ];

  const total = items.length;
  const page = Math.floor(offset / DEFAULT_PAGE_SIZE) + 1;
  const totalPages = Math.max(1, Math.ceil(total / DEFAULT_PAGE_SIZE));
  const pageItems = pageSlice(items, offset, DEFAULT_PAGE_SIZE);

  const toggleMeta = (id: number) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const sourceBadge = (kind: string) => {
    if (kind === 'owner') return t('agent.memory.memories.sourceOwner');
    if (kind === 'llm') return t('agent.memory.memories.sourceLlm');
    return kind || t('agent.memory.common.unknown');
  };

  const statusLabel = (status: string): string => {
    switch (status) {
      case 'active': return t('agent.memory.memories.statusActive');
      case 'superseded': return t('agent.memory.memories.statusSuperseded');
      case 'forgotten': return t('agent.memory.memories.statusForgotten');
      default: return status;
    }
  };

  const noteClass = (status: string): string => {
    if (status === 'superseded' || status === 'forgotten') return styles.memoryNoteHistorical;
    if (status === 'disputed') return styles.memoryNoteDisputed;
    return '';
  };

  return (
    <>
      <div className={styles.toolbar}>
        <StatusTabs
          options={statusOptions}
          value={statusFilter}
          onChange={(value) => setStatusFilter(value as StatusFilter)}
          testId="agent-memories-status-tabs"
        />
        <div className={styles.toolbarSpacer} />
        <div className={styles.toolbarMeta}>
          <span className={styles.badge}>{t('agent.memory.common.count', { count: total })}</span>
        </div>
      </div>

      {loading ? (
        <StateBlock kind="loading" testId="agent-memories-loading" />
      ) : failed ? (
        <StateBlock kind="error" title={t('agent.memory.common.error')} testId="agent-memories-error">
          <button
            type="button"
            className={styles.pagerBtn}
            onClick={() => void load()}
            data-testid="agent-memories-retry"
          >
            {t('agent.memory.common.retry')}
          </button>
        </StateBlock>
      ) : total === 0 ? (
        <StateBlock
          kind="empty"
          title={t('agent.memory.memories.empty')}
          desc={t('agent.memory.memories.emptyDesc')}
          testId="agent-memories-empty"
        />
      ) : (
        <>
          <div className={styles.memoryGrid} data-testid="agent-memories-grid">
            {pageItems.map((item) => {
              const isExpanded = expanded.has(item.id);
              const isOwner = item.sourceKind === 'owner';
              return (
                <article
                  key={item.id}
                  className={`${styles.memoryNote} ${noteClass(item.status)}`}
                  data-testid={`agent-memory-card-${item.id}`}
                  data-status={item.status}
                >
                  <div className={styles.memoryNoteHead}>
                    <span className={`${styles.badge} ${memoryStatusClass(item.status)}`}>
                      {statusLabel(item.status)}
                    </span>
                    <span
                      className={`${styles.badge} ${isOwner ? styles.badgeIndigo : styles.badgeBlue}`}
                      data-testid={`agent-memory-source-${item.id}`}
                    >
                      {t('agent.memory.memories.sourceLabel')}: {sourceBadge(item.sourceKind)}
                    </span>
                    {isOwner && (
                      <span className={styles.badgeMuted} data-testid={`agent-memory-protected-${item.id}`}>
                        <span className={styles.badgeDot} aria-hidden="true" />
                        {t('agent.memory.memories.ownerProtected')}
                      </span>
                    )}
                  </div>

                  <div className={styles.memoryNoteContent}>{item.content}</div>

                  <div className={styles.memoryNoteMeta}>
                    <span>{t('agent.memory.memories.groupId', { id: item.groupId })}</span>
                    {item.sourceSeq != null && (
                      <span>{t('agent.memory.memories.sourceSeq', { seq: item.sourceSeq })}</span>
                    )}
                    {item.sourceServerMsgId && (
                      <span>{t('agent.memory.memories.sourceMsgId', { id: item.sourceServerMsgId })}</span>
                    )}
                    {item.createdAt && (
                      <span>{t('agent.memory.memories.createdAt')}: {formatMemoryTime(item.createdAt)}</span>
                    )}
                    {item.lastConfirmedAt && (
                      <span>
                        {t('agent.memory.memories.lastConfirmedAt')}: {formatMemoryTime(item.lastConfirmedAt)}
                      </span>
                    )}
                  </div>

                  <button
                    type="button"
                    className={styles.linkBtn}
                    aria-expanded={isExpanded}
                    onClick={() => toggleMeta(item.id)}
                    data-testid={`agent-memory-meta-toggle-${item.id}`}
                  >
                    {t(isExpanded ? 'agent.memory.memories.collapseMeta' : 'agent.memory.memories.expandMeta')}
                  </button>

                  {isExpanded && (
                    <div className={styles.memoryNoteDetail} data-testid={`agent-memory-meta-${item.id}`}>
                      {item.statusReason && (
                        <div className={styles.memoryNoteDetailRow}>
                          <span className={styles.memoryNoteDetailKey}>
                            {t('agent.memory.memories.statusReason')}
                          </span>
                          <span className={styles.memoryNoteDetailVal}>{item.statusReason}</span>
                        </div>
                      )}
                      {item.supersededById != null && (
                        <div className={styles.memoryNoteDetailRow}>
                          <span className={styles.memoryNoteDetailKey}>supersededById</span>
                          <span className={styles.memoryNoteDetailVal}>
                            {t('agent.memory.memories.supersededBy', { id: item.supersededById })}
                          </span>
                        </div>
                      )}
                      {item.createdByBizUserId != null && (
                        <div className={styles.memoryNoteDetailRow}>
                          <span className={styles.memoryNoteDetailKey}>createdBy</span>
                          <span className={styles.memoryNoteDetailVal}>
                            {t('agent.memory.memories.createdBy', { id: item.createdByBizUserId })}
                          </span>
                        </div>
                      )}
                      {item.deactivatedByBizUserId != null && (
                        <div className={styles.memoryNoteDetailRow}>
                          <span className={styles.memoryNoteDetailKey}>deactivatedBy</span>
                          <span className={styles.memoryNoteDetailVal}>
                            {t('agent.memory.memories.deactivatedBy', { id: item.deactivatedByBizUserId })}
                          </span>
                        </div>
                      )}
                      {item.deactivatedAt && (
                        <div className={styles.memoryNoteDetailRow}>
                          <span className={styles.memoryNoteDetailKey}>
                            {t('agent.memory.memories.deactivatedAt')}
                          </span>
                          <span className={styles.memoryNoteDetailVal}>{formatMemoryTime(item.deactivatedAt)}</span>
                        </div>
                      )}
                      {item.updatedAt && (
                        <div className={styles.memoryNoteDetailRow}>
                          <span className={styles.memoryNoteDetailKey}>
                            {t('agent.memory.memories.updatedAt')}
                          </span>
                          <span className={styles.memoryNoteDetailVal}>{formatMemoryTime(item.updatedAt)}</span>
                        </div>
                      )}
                      <div className={styles.memoryNoteDetailRow}>
                        <span className={styles.memoryNoteDetailKey}>id</span>
                        <span className={styles.memoryNoteDetailVal}>#{item.id}</span>
                      </div>
                    </div>
                  )}
                </article>
              );
            })}
          </div>

          {total > DEFAULT_PAGE_SIZE && (
            <Pager
              page={page}
              totalPages={totalPages}
              total={total}
              onPrev={() => setOffset(Math.max(0, offset - DEFAULT_PAGE_SIZE))}
              onNext={() => setOffset(offset + DEFAULT_PAGE_SIZE)}
              testId="agent-memories-pager"
            />
          )}
        </>
      )}
    </>
  );
}

export default GroupMemoriesPanel;
