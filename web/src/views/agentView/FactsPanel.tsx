// 时序事实（facts）：按 subject 分泳道 + 事件卡片 + 置信度 + 有效期 + 替代血缘 + 状态筛选 + 分页。
// 数据来自 GET /agents/{id}/facts?groupId=&status=&limit=&offset=。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLang } from '@/i18n';
import { getAgentFacts } from './api';
import type { AgentFacts, AgentFactItem } from './type';
import {
  confidencePercent,
  confidenceWidth,
  DEFAULT_PAGE_SIZE,
  formatMemoryTime,
  safeText,
} from './memoryUtils';
import { Pager, StateBlock, StatusTabs } from './memoryShared';
import styles from './memory.module.scss';

interface Props {
  agentId: number;
  groupId: number | null;
  refreshKey: number;
}

type FactStatusFilter = '' | 'active' | 'disputed' | 'superseded';

function factStatusClass(status: string): string {
  switch (status) {
    case 'active':
      return styles.badgeGreen;
    case 'disputed':
      return styles.badgeAmber;
    case 'superseded':
      return styles.badgeMuted;
    default:
      return styles.badgeBlue;
  }
}

function FactStatusBadge({ status }: { status: string }) {
  const { t } = useLang();
  let label = status;
  if (status === 'active') label = t('agent.memory.facts.statusActive');
  else if (status === 'disputed') label = t('agent.memory.facts.statusDisputed');
  else if (status === 'superseded') label = t('agent.memory.facts.statusSuperseded');
  return <span className={`${styles.badge} ${factStatusClass(status)}`}>{label}</span>;
}

function FactsPanel({ agentId, groupId, refreshKey }: Props) {
  const { t } = useLang();
  const [data, setData] = useState<AgentFacts | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [statusFilter, setStatusFilter] = useState<FactStatusFilter>('');
  const [offset, setOffset] = useState(0);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const reqSeq = useRef(0);

  const load = useCallback(
    async (nextOffset: number) => {
      const seq = ++reqSeq.current;
      setLoading(true);
      setFailed(false);
      try {
        const result = await getAgentFacts(agentId, {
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
    { value: '', label: t('agent.memory.facts.statusAll') },
    { value: 'active', label: t('agent.memory.facts.statusActive') },
    { value: 'disputed', label: t('agent.memory.facts.statusDisputed') },
    { value: 'superseded', label: t('agent.memory.facts.statusSuperseded') },
  ];

  const items = useMemo<AgentFactItem[]>(() => data?.items ?? [], [data]);
  const total = data?.total ?? 0;
  const page = Math.floor(offset / DEFAULT_PAGE_SIZE) + 1;
  const totalPages = Math.max(1, Math.ceil(total / (data?.limit ?? DEFAULT_PAGE_SIZE)));

  // 按 subject 分泳道（为空归「未分类」），保持出现顺序。
  const lanes = useMemo(() => {
    const map = new Map<string, AgentFactItem[]>();
    for (const item of items) {
      const subject = (item.subject ?? '').trim();
      const key = subject || '__uncategorized__';
      const list = map.get(key);
      if (list) list.push(item);
      else map.set(key, [item]);
    }
    return Array.from(map.entries());
  }, [items]);

  const toggle = (id: number) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const itemClass = (status: string): string => {
    if (status === 'disputed') return styles.factItemDisputed;
    if (status === 'superseded') return styles.factItemSuperseded;
    return '';
  };

  if (loading && !data) {
    return <StateBlock kind="loading" testId="agent-facts-loading" />;
  }
  if (failed && items.length === 0) {
    return (
      <StateBlock kind="error" title={t('agent.memory.common.error')} testId="agent-facts-error">
        <button
          type="button"
          className={styles.pagerBtn}
          onClick={() => void load(offset)}
          data-testid="agent-facts-retry"
        >
          {t('agent.memory.common.retry')}
        </button>
      </StateBlock>
    );
  }

  return (
    <>
      <div className={styles.toolbar}>
        <StatusTabs
          options={statusOptions}
          value={statusFilter}
          onChange={(value) => setStatusFilter(value as FactStatusFilter)}
          testId="agent-facts-status-tabs"
        />
        <div className={styles.toolbarSpacer} />
        <div className={styles.toolbarMeta}>
          <span className={styles.badge}>{t('agent.memory.common.count', { count: total })}</span>
        </div>
      </div>

      {loading && (
        <div className={styles.inlineLoading} data-testid="agent-facts-inline-loading">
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

      {!loading && items.length === 0 ? (
        <StateBlock
          kind="empty"
          title={t('agent.memory.facts.empty')}
          desc={t('agent.memory.facts.emptyDesc')}
          testId="agent-facts-empty"
        />
      ) : (
        <>
          <div className={styles.factLanes} data-testid="agent-facts-lanes">
            {lanes.map(([subjectKey, laneItems]) => (
              <section key={subjectKey} className={styles.factLane} data-testid={`agent-fact-lane-${subjectKey}`}>
                <div className={styles.factLaneHead}>
                  <span>
                    {subjectKey === '__uncategorized__'
                      ? t('agent.memory.facts.uncategorized')
                      : subjectKey}
                  </span>
                  <span className={styles.factLaneCount}>
                    {t('agent.memory.facts.laneCount', { count: laneItems.length })}
                  </span>
                </div>
                <div className={styles.factLaneTrack}>
                  {laneItems.map((item) => {
                    const isExpanded = expanded.has(item.id);
                    const percent = confidencePercent(item.confidence);
                    const hasPredicateObject = Boolean(item.predicate) || Boolean(item.object);
                    const hasMeta = Object.keys(item.meta ?? {}).length > 0;
                    return (
                      <article
                        key={item.id}
                        className={`${styles.factItem} ${itemClass(item.status)}`}
                        data-testid={`agent-fact-${item.id}`}
                        data-status={item.status}
                      >
                        <div className={styles.factHead}>
                          <FactStatusBadge status={item.status} />
                          {item.factType && <span className={styles.badgeMuted}>{item.factType}</span>}
                          {item.ownerProtected && (
                            <span className={styles.badgeIndigo}>
                              <span className={styles.badgeDot} aria-hidden="true" />
                              {t('agent.memory.facts.ownerProtected')}
                            </span>
                          )}
                          <span className={styles.badgeMuted}>
                            {t('agent.memory.facts.groupId', { id: item.groupId })}
                          </span>
                        </div>

                        <div className={styles.factText}>{item.canonicalText}</div>

                        {hasPredicateObject && (
                          <span className={styles.factPredicate}>
                            {t('agent.memory.facts.predicateTo', {
                              predicate: item.predicate ?? '—',
                              object: item.object ?? '—',
                            })}
                          </span>
                        )}

                        {percent != null && (
                          <div className={styles.factConfidence}>
                            <span className={styles.factConfidenceText}>
                              {t('agent.memory.facts.confidence')}
                            </span>
                            <div className={styles.factConfidenceTrack} aria-hidden="true">
                              <div
                                className={styles.factConfidenceFill}
                                style={{ width: confidenceWidth(item.confidence) }}
                              />
                            </div>
                            <span className={styles.factConfidenceText}>
                              {t('agent.memory.facts.confidenceValue', { value: percent })}
                            </span>
                          </div>
                        )}

                        <div className={styles.factMetaRow}>
                          {item.validFrom && (
                            <span>
                              {t('agent.memory.facts.validFrom', { time: formatMemoryTime(item.validFrom) })}
                            </span>
                          )}
                          {item.validTo && (
                            <span>
                              {t('agent.memory.facts.validTo', { time: formatMemoryTime(item.validTo) })}
                            </span>
                          )}
                          {item.recordedAt && (
                            <span>
                              {t('agent.memory.facts.recordedAt', { time: formatMemoryTime(item.recordedAt) })}
                            </span>
                          )}
                          {(item.sourceSeqFrom != null || item.sourceSeqTo != null) && (
                            <span>
                              {t('agent.memory.facts.sourceSeqRange', {
                                from: item.sourceSeqFrom ?? '?',
                                to: item.sourceSeqTo ?? '?',
                              })}
                            </span>
                          )}
                          {item.sourceMsgIds.length > 0 && (
                            <span>
                              {t('agent.memory.facts.sourceMsgs')}: {item.sourceMsgIds.join(', ')}
                            </span>
                          )}
                        </div>

                        {(item.supersedesId != null || item.supersededById != null) && (
                          <div className={styles.factLineage}>
                            {item.supersedesId != null && (
                              <span>{t('agent.memory.facts.supersedes', { id: item.supersedesId })}</span>
                            )}
                            {item.supersedesId != null && item.supersededById != null && <span>→</span>}
                            {item.supersededById != null && (
                              <span>{t('agent.memory.facts.supersededBy', { id: item.supersededById })}</span>
                            )}
                          </div>
                        )}

                        <button
                          type="button"
                          className={styles.linkBtn}
                          aria-expanded={isExpanded}
                          onClick={() => toggle(item.id)}
                          data-testid={`agent-fact-toggle-${item.id}`}
                        >
                          {t(isExpanded ? 'agent.memory.facts.collapseMeta' : 'agent.memory.facts.expandMeta')}
                        </button>

                        {isExpanded && (
                          <div className={styles.factDetail} data-testid={`agent-fact-detail-${item.id}`}>
                            <div className={styles.factDetailRow}>
                              <span className={styles.factDetailKey}>{t('agent.memory.facts.agentId')}</span>
                              <span className={styles.factDetailVal}>{item.agentId ?? '—'}</span>
                            </div>
                            <div className={styles.factDetailRow}>
                              <span className={styles.factDetailKey}>{t('agent.memory.facts.createdByKind')}</span>
                              <span className={styles.factDetailVal}>{safeText(item.createdByKind) || '—'}</span>
                            </div>
                            <div className={styles.factDetailRow}>
                              <span className={styles.factDetailKey}>{t('agent.memory.facts.promptVersion')}</span>
                              <span className={styles.factDetailVal}>{safeText(item.promptVersion) || '—'}</span>
                            </div>
                            <div className={styles.factDetailRow}>
                              <span className={styles.factDetailKey}>{t('agent.memory.facts.model')}</span>
                              <span className={styles.factDetailVal}>{safeText(item.model) || '—'}</span>
                            </div>
                            <div className={styles.factDetailRow}>
                              <span className={styles.factDetailKey}>{t('agent.memory.facts.lastConfirmedAt')}</span>
                              <span className={styles.factDetailVal}>
                                {item.lastConfirmedAt ? formatMemoryTime(item.lastConfirmedAt) : '—'}
                              </span>
                            </div>
                            <div className={styles.factDetailRow}>
                              <span className={styles.factDetailKey}>{t('agent.memory.facts.meta')}</span>
                              <span className={styles.factDetailVal}>
                                {hasMeta ? (
                                  <pre className={styles.codeBlock}>{safeText(item.meta)}</pre>
                                ) : (
                                  '—'
                                )}
                              </span>
                            </div>
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
              </section>
            ))}
          </div>

          <Pager
            page={page}
            totalPages={totalPages}
            total={total}
            onPrev={() => void load(Math.max(0, offset - DEFAULT_PAGE_SIZE))}
            onNext={() => void load(offset + DEFAULT_PAGE_SIZE)}
            testId="agent-facts-pager"
          />
        </>
      )}
    </>
  );
}

export default FactsPanel;
