// 原文分块（chunks）：seq 轨道 + 阅读流卡片 + 全文展开 + 状态筛选 + 分页。
// 数据来自 GET /agents/{id}/message-chunks?groupId=&status=&limit=&offset=。

import { useCallback, useEffect, useRef, useState } from 'react';
import { useLang } from '@/i18n';
import { getAgentMessageChunks } from './api';
import type { AgentMessageChunks } from './type';
import { DEFAULT_PAGE_SIZE, formatMemoryTime } from './memoryUtils';
import { Pager, StateBlock, StatusTabs } from './memoryShared';
import styles from './memory.module.scss';

interface Props {
  agentId: number;
  groupId: number | null;
  refreshKey: number;
}

type ChunkStatusFilter = '' | 'active' | 'stale';

function ChunksPanel({ agentId, groupId, refreshKey }: Props) {
  const { t } = useLang();
  const [data, setData] = useState<AgentMessageChunks | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [statusFilter, setStatusFilter] = useState<ChunkStatusFilter>('');
  const [offset, setOffset] = useState(0);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const reqSeq = useRef(0);

  const load = useCallback(
    async (nextOffset: number) => {
      const seq = ++reqSeq.current;
      setLoading(true);
      setFailed(false);
      try {
        const result = await getAgentMessageChunks(agentId, {
          groupId: groupId ?? undefined,
          status: statusFilter || undefined,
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
    [agentId, groupId, statusFilter],
  );

  // groupId / status 变化 → 重置 offset=0。
  useEffect(() => {
    setOffset(0);
    setExpanded(new Set());
    void load(0);
  }, [load, refreshKey]);

  const statusOptions = [
    { value: '', label: t('agent.memory.chunks.statusAll') },
    { value: 'active', label: t('agent.memory.chunks.statusActive') },
    { value: 'stale', label: t('agent.memory.chunks.statusStale') },
  ];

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

  const toolbar = (
    <div className={styles.toolbar}>
      <StatusTabs
        options={statusOptions}
        value={statusFilter}
        onChange={(value) => setStatusFilter(value as ChunkStatusFilter)}
        testId="agent-chunks-status-tabs"
      />
      <div className={styles.toolbarSpacer} />
      <div className={styles.toolbarMeta}>
        <span className={styles.badge}>{t('agent.memory.chunks.totalCount', { count: total })}</span>
      </div>
    </div>
  );

  // 三态优先级：无数据加载 → 错误 → 空 → 列表（toolbar 始终在最外层，保证空态/错误态也能切筛选）。
  if (loading && !data) {
    return (
      <>
        {toolbar}
        <StateBlock kind="loading" testId="agent-chunks-loading" />
      </>
    );
  }
  if (failed && items.length === 0) {
    return (
      <>
        {toolbar}
        <StateBlock kind="error" title={t('agent.memory.common.error')} testId="agent-chunks-error">
          <button
            type="button"
            className={styles.pagerBtn}
            onClick={() => void load(offset)}
            data-testid="agent-chunks-retry"
          >
            {t('agent.memory.common.retry')}
          </button>
        </StateBlock>
      </>
    );
  }
  if (items.length === 0) {
    return (
      <>
        {toolbar}
        <StateBlock
          kind="empty"
          title={t('agent.memory.chunks.empty')}
          desc={t('agent.memory.chunks.emptyDesc')}
          testId="agent-chunks-empty"
        />
      </>
    );
  }

  return (
    <>
      {toolbar}

      {loading && (
        <div className={styles.inlineLoading} data-testid="agent-chunks-inline-loading">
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

      <div className={styles.chunkStream} data-testid="agent-chunks-stream">
        {items.map((chunk) => {
          const isExpanded = expanded.has(chunk.id);
          const isStale = chunk.status === 'stale';
          return (
            <div key={chunk.id} className={styles.chunkRow} data-testid={`agent-chunk-row-${chunk.id}`}>
              <div className={styles.chunkSeqRail} aria-hidden="true">
                <span className={styles.chunkSeqBadge}>
                  {chunk.seqFrom === chunk.seqTo ? chunk.seqFrom : `${chunk.seqFrom}~${chunk.seqTo}`}
                </span>
              </div>
              <article
                className={`${styles.chunkCard} ${isStale ? styles.chunkCardStale : ''}`}
                data-testid={`agent-chunk-card-${chunk.id}`}
                data-status={chunk.status}
              >
                <div className={styles.chunkHead}>
                  <span className={`${styles.badge} ${isStale ? styles.badgeAmber : styles.badgeGreen}`}>
                    {isStale ? t('agent.memory.chunks.statusStale') : t('agent.memory.chunks.statusActive')}
                  </span>
                  <span className={styles.badgeMuted}>
                    {t('agent.memory.chunks.seqRange', { from: chunk.seqFrom, to: chunk.seqTo })}
                  </span>
                  <span className={styles.badgeMuted}>
                    {t('agent.memory.chunks.partIndex', { index: chunk.partIndex })}
                  </span>
                  <span className={styles.badgeBlue}>
                    {t('agent.memory.chunks.tokenCount', { count: chunk.tokenCount })}
                  </span>
                  {chunk.threadId != null && (
                    <span className={styles.badgeMuted}>
                      {t('agent.memory.chunks.threadId', { id: chunk.threadId })}
                    </span>
                  )}
                  {chunk.importance != null && (
                    <span className={styles.badgeMuted}>
                      {t('agent.memory.chunks.importance', { value: chunk.importance })}
                    </span>
                  )}
                </div>

                <div className={styles.chunkId}>chunk {chunk.chunkId}</div>

                <div
                  className={`${styles.chunkContent} ${isExpanded ? '' : styles.chunkContentClamped}`}
                  data-testid={`agent-chunk-content-${chunk.id}`}
                >
                  {chunk.content}
                </div>
                <button
                  type="button"
                  className={styles.linkBtn}
                  aria-expanded={isExpanded}
                  onClick={() => toggle(chunk.id)}
                  data-testid={`agent-chunk-toggle-${chunk.id}`}
                >
                  {t(isExpanded ? 'agent.memory.chunks.collapse' : 'agent.memory.chunks.expand')}
                </button>

                <div className={styles.chunkMeta}>
                  <span>{t('agent.memory.chunks.groupId', { id: chunk.groupId })}</span>
                  {chunk.senderIds.length > 0 && (
                    <span>
                      {t('agent.memory.chunks.senderIds')}: {chunk.senderIds.join(', ')}
                    </span>
                  )}
                  {chunk.msgIds.length > 0 && (
                    <span>
                      {t('agent.memory.chunks.msgIds')}: {chunk.msgIds.join(', ')}
                    </span>
                  )}
                </div>

                {isExpanded && (
                  <div className={styles.chunkDetail} data-testid={`agent-chunk-detail-${chunk.id}`}>
                    <div className={styles.chunkDetailRow}>
                      <span className={styles.chunkDetailKey}>{t('agent.memory.chunks.contentHash')}</span>
                      <span className={styles.chunkDetailVal}>{chunk.contentHash || '—'}</span>
                    </div>
                    <div className={styles.chunkDetailRow}>
                      <span className={styles.chunkDetailKey}>{t('agent.memory.chunks.timeFrom')}</span>
                      <span className={`${styles.chunkDetailVal} ${styles.chunkDetailValText}`}>
                        {chunk.timeFrom ? formatMemoryTime(chunk.timeFrom) : '—'}
                      </span>
                    </div>
                    <div className={styles.chunkDetailRow}>
                      <span className={styles.chunkDetailKey}>{t('agent.memory.chunks.timeTo')}</span>
                      <span className={`${styles.chunkDetailVal} ${styles.chunkDetailValText}`}>
                        {chunk.timeTo ? formatMemoryTime(chunk.timeTo) : '—'}
                      </span>
                    </div>
                    <div className={styles.chunkDetailRow}>
                      <span className={styles.chunkDetailKey}>{t('agent.memory.chunks.msgTypes')}</span>
                      <span className={`${styles.chunkDetailVal} ${styles.chunkDetailValText}`}>
                        {chunk.msgTypes.length > 0 ? chunk.msgTypes.join(', ') : '—'}
                      </span>
                    </div>
                    <div className={styles.chunkDetailRow}>
                      <span className={styles.chunkDetailKey}>{t('agent.memory.chunks.chunkerVersion')}</span>
                      <span className={`${styles.chunkDetailVal} ${styles.chunkDetailValText}`}>
                        {chunk.chunkerVersion || '—'}
                      </span>
                    </div>
                    {chunk.parentMsgId != null && (
                      <div className={styles.chunkDetailRow}>
                        <span className={styles.chunkDetailKey}>parentMsgId</span>
                        <span className={`${styles.chunkDetailVal} ${styles.chunkDetailValText}`}>
                          {t('agent.memory.chunks.parentMsgId', { id: chunk.parentMsgId })}
                        </span>
                      </div>
                    )}
                    <div className={styles.chunkDetailRow}>
                      <span className={styles.chunkDetailKey}>{t('agent.memory.chunks.createdAt')}</span>
                      <span className={`${styles.chunkDetailVal} ${styles.chunkDetailValText}`}>
                        {chunk.createdAt ? formatMemoryTime(chunk.createdAt) : '—'}
                      </span>
                    </div>
                    <div className={styles.chunkDetailRow}>
                      <span className={styles.chunkDetailKey}>{t('agent.memory.chunks.updatedAt')}</span>
                      <span className={`${styles.chunkDetailVal} ${styles.chunkDetailValText}`}>
                        {chunk.updatedAt ? formatMemoryTime(chunk.updatedAt) : '—'}
                      </span>
                    </div>
                  </div>
                )}
              </article>
            </div>
          );
        })}
      </div>

      <Pager
        page={page}
        totalPages={totalPages}
        total={total}
        onPrev={() => void load(Math.max(0, offset - DEFAULT_PAGE_SIZE))}
        onNext={() => void load(offset + DEFAULT_PAGE_SIZE)}
        testId="agent-chunks-pager"
      />
    </>
  );
}

export default ChunksPanel;
