// 持久化记忆总览页 + 6 个功能子页的统一壳。
// 路由：
//   /agent/:agentId/memory           → 总览
//   /agent/:agentId/memory/:feature  → 功能子页（summary-tree / summaries / group-memories / facts / threads / chunks）
//
// 进入页面先 ensureAgentToken() 再 getAgent(agentId) 确认归属与取名称；
// 失败/非法 agentId/未知 feature 都给出友好提示并可返回 /agent。

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useLang } from '@/i18n';
import Select from '@/globalComponents/select';
import { ensureAgentToken } from './agentAuth';
import { getAgent, getAgentMemoryOverview } from './api';
import type { Agent, AgentMemoryOverview } from './type';
import { StateBlock } from './memoryShared';
import SummaryTreePanel from './SummaryTreePanel';
import SummariesPanel from './SummariesPanel';
import GroupMemoriesPanel from './GroupMemoriesPanel';
import FactsPanel from './FactsPanel';
import ThreadsPanel from './ThreadsPanel';
import ChunksPanel from './ChunksPanel';
import styles from './memory.module.scss';

type FeatureKey =
  | 'summary-tree'
  | 'summaries'
  | 'group-memories'
  | 'facts'
  | 'threads'
  | 'chunks';

interface FeatureMeta {
  key: FeatureKey;
  accent: string;
  /** 卡片左上角的字标（一个中文单字），不依赖 emoji 字体。 */
  glyph: string;
  count: (overview: AgentMemoryOverview) => { value: string; totalText?: string };
}

// 计数读取用可选链兜底：overview 的 totals 字段缺省时按 0 展示。
const FEATURES: FeatureMeta[] = [
  {
    key: 'summary-tree',
    accent: 'tree',
    glyph: '树',
    count: (o) => ({ value: String(o.totals?.summaryNodes ?? 0) }),
  },
  {
    key: 'summaries',
    accent: 'rolling',
    glyph: '摘',
    count: (o) => ({ value: String(o.totals?.summaries ?? 0) }),
  },
  {
    key: 'group-memories',
    accent: 'memory',
    glyph: '记',
    count: (o) => ({
      value: String(o.totals?.memoryActiveCount ?? 0),
      totalText: ` / ${o.totals?.memoryTotalCount ?? 0}`,
    }),
  },
  {
    key: 'facts',
    accent: 'fact',
    glyph: '实',
    count: (o) => ({
      value: String(o.totals?.factActiveCount ?? 0),
      totalText: ` / ${o.totals?.factTotalCount ?? 0}`,
    }),
  },
  {
    key: 'threads',
    accent: 'thread',
    glyph: '线',
    count: (o) => ({ value: String(o.totals?.threads ?? 0) }),
  },
  {
    key: 'chunks',
    accent: 'chunk',
    glyph: '块',
    count: (o) => ({
      value: String(o.totals?.chunkActiveCount ?? 0),
      totalText: ` / ${o.totals?.chunkTotalCount ?? 0}`,
    }),
  },
];

const FEATURE_KEYS = new Set<string>(FEATURES.map((f) => f.key));

function isFeatureKey(value: string | undefined): value is FeatureKey {
  return value != null && FEATURE_KEYS.has(value);
}

// 把 getAgent 的底层错误映射为面向用户的友好文案（不直接展示原始 HTTP/JSON）。
function friendlyAgentError(raw: string): string | null {
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (lower.includes('unauthorized') || /\b401\b/.test(lower)) return 'unauthorized';
  if (/\b404\b/.test(lower) || lower.includes('not found')) return 'not-found';
  return null;
}

function agentErrorDesc(raw: string, t: (key: string) => string): string | undefined {
  const kind = friendlyAgentError(raw);
  if (kind === 'unauthorized') return t('agent.memory.page.agentUnauthorizedDesc');
  if (kind === 'not-found') return t('agent.memory.page.agentNotFoundDesc');
  if (raw === 'invalid-agent-id') return undefined;
  return raw;
}

function AgentMemoryPage() {
  const { t } = useLang();
  const navigate = useNavigate();
  const params = useParams();
  const rawAgentId = params.agentId ?? '';
  const rawFeature = params.feature;
  const agentId = Number(rawAgentId);
  const agentIdValid = Number.isInteger(agentId) && agentId > 0;
  const feature: FeatureKey | null = isFeatureKey(rawFeature) ? rawFeature : null;
  const featureKnown = rawFeature == null || feature != null;

  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [agent, setAgent] = useState<Agent | null>(null);
  const [errorText, setErrorText] = useState('');
  const [overview, setOverview] = useState<AgentMemoryOverview | null>(null);
  // 初值 true：overview 未就绪前不发子面板请求（见下方统一门控）。
  const [overviewLoading, setOverviewLoading] = useState(true);
  const [overviewFailed, setOverviewFailed] = useState(false);
  const [groupId, setGroupId] = useState<number | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  // 最新 feature 的引用：overview 加载回调里据此决定默认群，不作为依赖以避免重复拉取。
  const featureRef = useRef<FeatureKey | null>(feature);
  featureRef.current = feature;
  // overview 请求序号：只让最新请求回写，避免旧失败/旧成功覆盖新结果。
  const overviewSeq = useRef(0);

  // 1) 鉴权 → 确认 Agent 归属/取名称
  useEffect(() => {
    let cancelled = false;
    if (!agentIdValid) {
      setStatus('error');
      setErrorText('invalid-agent-id');
      return;
    }
    setStatus('loading');
    setErrorText('');
    // 切换 Agent：重置上一个 Agent 残留的 overview/群选择/失败状态，避免旧数据串页。
    overviewSeq.current += 1;
    setAgent(null);
    setOverview(null);
    setOverviewFailed(false);
    setOverviewLoading(true);
    setGroupId(null);
    void (async () => {
      try {
        await ensureAgentToken();
        const found = await getAgent(agentId);
        if (cancelled) return;
        setAgent(found);
        setStatus('ready');
      } catch (e) {
        if (cancelled) return;
        setErrorText(e instanceof Error ? e.message : String(e));
        setStatus('error');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [agentId, agentIdValid]);

  // 2) overview（计数 + 群列表）
  const loadOverview = useCallback(async () => {
    if (!agentIdValid) return;
    const seq = ++overviewSeq.current;
    setOverviewLoading(true);
    setOverviewFailed(false);
    try {
      const result = await getAgentMemoryOverview(agentId);
      if (seq !== overviewSeq.current) return;
      setOverview(result);
      // 群选择状态：保留仍然存在的已选群；否则仅在 summary-tree 时默认选第一个群。
      setGroupId((prev) => {
        if (prev != null && result.groups.some((g) => g.groupId === prev)) return prev;
        if (featureRef.current === 'summary-tree') return result.groups[0]?.groupId ?? null;
        return null;
      });
    } catch {
      if (seq !== overviewSeq.current) return;
      setOverviewFailed(true);
    } finally {
      if (seq === overviewSeq.current) setOverviewLoading(false);
    }
  }, [agentId, agentIdValid]);

  useEffect(() => {
    if (status !== 'ready') return;
    if (!agentIdValid) return;
    void loadOverview();
  }, [status, agentIdValid, loadOverview, refreshKey]);

  // 进入 summary-tree 子页时，若尚未选中具体群则默认第一个群。
  useEffect(() => {
    if (feature !== 'summary-tree') return;
    const first = overview?.groups[0]?.groupId;
    if (first == null) return;
    setGroupId((prev) =>
      prev != null && overview?.groups.some((g) => g.groupId === prev) ? prev : first,
    );
  }, [feature, overview]);

  const groups = overview?.groups ?? [];
  const refresh = () => {
    setRefreshKey((k) => k + 1);
  };

  const goBackToAgent = () => navigate(`/agent?agent=${agentId}`);
  const goOverview = () => navigate(`/agent/${agentId}/memory`);

  const headerTitle = feature
    ? t(`agent.memory.features.${feature}.name`)
    : t('agent.memory.page.title');
  const headerSubtitle = agent
    ? feature
      ? t(`agent.memory.features.${feature}.desc`)
      : t('agent.memory.overview.desc', { name: agent.name })
    : '';

  const renderShell = (children: ReactNode) => (
    <div className={styles.page} data-testid="agent-memory-page">
      <header className={styles.header}>
        <div className={styles.headerTop}>
          <div className={styles.headerTitleWrap}>
            <div className={styles.headerEyebrow}>
              <span>{t('agent.memory.entry.title')}</span>
              {agent && <span>· {agent.name}</span>}
            </div>
            <div className={styles.headerTitle}>
              <span className={styles.headerTitleText}>{headerTitle}</span>
            </div>
            {headerSubtitle && <div className={styles.headerSubtitle}>{headerSubtitle}</div>}
          </div>
          <div className={styles.headerActions}>
            {feature ? (
              <button
                type="button"
                className={styles.backBtn}
                onClick={goOverview}
                data-testid="agent-memory-back-overview"
              >
                ← {t('agent.memory.page.backToOverview')}
              </button>
            ) : null}
            <button
              type="button"
              className={styles.backBtn}
              onClick={goBackToAgent}
              data-testid="agent-memory-back-agent"
            >
              ← {t('agent.memory.page.backToAgent')}
            </button>
            <button
              type="button"
              className={styles.ghostBtn}
              onClick={refresh}
              data-testid="agent-memory-refresh"
            >
              {t('agent.memory.common.refresh')}
            </button>
          </div>
        </div>
        <span className={styles.ownerNote}>
          <span className={styles.ownerNoteDot} aria-hidden="true" />
          {t('agent.memory.page.ownerOnly')}
        </span>
      </header>
      <main className={styles.body}>
        <div className={styles.inner}>{children}</div>
      </main>
    </div>
  );

  // ── 非法 agentId ────────────────────────────────────────────────
  if (!agentIdValid) {
    return (
      <div className={styles.page} data-testid="agent-memory-invalid-agent">
        <header className={styles.header}>
          <div className={styles.headerTop}>
            <div className={styles.headerTitle}>{t('agent.memory.page.title')}</div>
            <button
              type="button"
              className={styles.backBtn}
              onClick={() => navigate('/agent')}
              data-testid="agent-memory-back-list"
            >
              ← {t('agent.memory.page.backToList')}
            </button>
          </div>
        </header>
        <main className={styles.body}>
          <div className={styles.inner}>
            <StateBlock
              kind="error"
              title={t('agent.memory.page.invalidAgentId')}
              desc={t('agent.memory.page.invalidAgentIdDesc')}
              testId="agent-memory-invalid-agent-state"
            >
              <button type="button" className={styles.backBtn} onClick={() => navigate('/agent')}>
                {t('agent.memory.page.backToList')}
              </button>
            </StateBlock>
          </div>
        </main>
      </div>
    );
  }

  // ── 鉴权 / 加载 Agent 信息 ──────────────────────────────────────
  if (status === 'loading') {
    return renderShell(<StateBlock kind="loading" testId="agent-memory-agent-loading" />);
  }
  if (status === 'error') {
    return renderShell(
      <StateBlock
        kind="error"
        title={t('agent.memory.page.loadFail')}
        desc={agentErrorDesc(errorText, t)}
        testId="agent-memory-agent-error"
      >
        <button
          type="button"
          className={styles.primaryBtn}
          onClick={() => navigate('/agent')}
          data-testid="agent-memory-back-list"
        >
          {t('agent.memory.page.backToList')}
        </button>
      </StateBlock>,
    );
  }

  // ── 未知 feature ────────────────────────────────────────────────
  if (!featureKnown) {
    return renderShell(
      <StateBlock
        kind="error"
        title={t('agent.memory.page.unknownFeature')}
        desc={t('agent.memory.page.unknownFeatureDesc')}
        testId="agent-memory-unknown-feature"
      >
        <button type="button" className={styles.primaryBtn} onClick={goOverview}>
          {t('agent.memory.page.backToOverview')}
        </button>
      </StateBlock>,
    );
  }

  // ── 总览 ─────────────────────────────────────────────────────────
  if (!feature) {
    if (!overview && (overviewLoading || !overviewFailed)) {
      return renderShell(<StateBlock kind="loading" testId="agent-memory-overview-loading" />);
    }
    if (overviewFailed && !overview) {
      return renderShell(
        <StateBlock
          kind="error"
          title={t('agent.memory.overview.loadFail')}
          testId="agent-memory-overview-error"
        >
          <button
            type="button"
            className={styles.primaryBtn}
            onClick={() => void loadOverview()}
            data-testid="agent-memory-overview-retry"
          >
            {t('agent.memory.overview.retry')}
          </button>
        </StateBlock>,
      );
    }
    const data = overview;
    const isEmpty = !data || data.groups.length === 0;
    return renderShell(
      <>
        <div className={styles.overviewIntro}>
          <div>
            <div className={styles.overviewTitle}>{t('agent.memory.overview.title')}</div>
            <div className={styles.overviewDesc}>
              {t('agent.memory.overview.desc', { name: agent?.name ?? '' })}
            </div>
          </div>
        </div>

        {overviewFailed && (
          <div className={styles.failedHint} data-testid="agent-memory-overview-refresh-failed">
            <span>{t('agent.memory.overview.loadFailKeepHint')}</span>
            <button type="button" className={styles.linkBtn} onClick={() => void loadOverview()}>
              {t('agent.memory.common.retry')}
            </button>
          </div>
        )}

        {isEmpty && (
          <StateBlock
            kind="empty"
            title={t('agent.memory.overview.empty')}
            desc={t('agent.memory.overview.emptyDesc')}
            testId="agent-memory-overview-empty"
          />
        )}

        <div className={styles.statRow} data-testid="agent-memory-stats">
          <StatCell label={t('agent.memory.overview.totalGroups')} value={data?.groupCount ?? 0} />
          <StatCell
            label={t('agent.memory.overview.totalSummaryNodes')}
            value={data?.totals?.summaryNodes ?? 0}
          />
          <StatCell label={t('agent.memory.overview.totalSummaries')} value={data?.totals?.summaries ?? 0} />
          <StatCell
            label={t('agent.memory.overview.totalMemories')}
            value={`${data?.totals?.memoryActiveCount ?? 0} / ${data?.totals?.memoryTotalCount ?? 0}`}
          />
          <StatCell
            label={t('agent.memory.overview.totalFacts')}
            value={`${data?.totals?.factActiveCount ?? 0} / ${data?.totals?.factTotalCount ?? 0}`}
          />
          <StatCell label={t('agent.memory.overview.totalThreads')} value={data?.totals?.threads ?? 0} />
          <StatCell
            label={t('agent.memory.overview.totalChunks')}
            value={`${data?.totals?.chunkActiveCount ?? 0} / ${data?.totals?.chunkTotalCount ?? 0}`}
          />
        </div>

        <div className={styles.featureGrid} data-testid="agent-memory-feature-grid">
          {FEATURES.map((item) => {
            const count = data ? item.count(data) : { value: '0' };
            return (
              <button
                key={item.key}
                type="button"
                className={`${styles.featureCard} ${styles[`featureCard_accent_${item.accent}`] ?? ''}`}
                onClick={() => navigate(`/agent/${agentId}/memory/${item.key}`)}
                data-testid={`agent-memory-feature-${item.key}`}
              >
                <div className={styles.featureCardHead}>
                  <span className={styles.featureCardTitle}>
                    <span className={styles.featureCardIcon} aria-hidden="true">
                      {item.glyph}
                    </span>
                    {t(`agent.memory.features.${item.key}.name`)}
                  </span>
                  <span className={styles.featureCardCount}>
                    {count.value}
                    {count.totalText}
                  </span>
                </div>
                <div className={styles.featureCardDesc}>
                  {t(`agent.memory.features.${item.key}.desc`)}
                </div>
                <div className={styles.featureCardFoot}>
                  <span className={styles.featureCardLink}>
                    {t('agent.memory.overview.cardsEnter')} →
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </>,
    );
  }

  // ── 功能子页 ────────────────────────────────────────────────────
  // 统一门控：overview 未就绪（loading 或尚未完成）且无数据时先显示 loading，
  // 避免子面板在 groupId 未确定时以 groupId=null 多发一次错误口径请求。
  if (!overview && (overviewLoading || !overviewFailed)) {
    return renderShell(<StateBlock kind="loading" testId="agent-memory-feature-loading" />);
  }
  if (overviewFailed && !overview) {
    return renderShell(
      <StateBlock
        kind="error"
        title={t('agent.memory.overview.loadFail')}
        testId="agent-memory-feature-error"
      >
        <button
          type="button"
          className={styles.primaryBtn}
          onClick={() => void loadOverview()}
          data-testid="agent-memory-feature-retry"
        >
          {t('agent.memory.common.retry')}
        </button>
      </StateBlock>,
    );
  }

  const head = overview;
  const groupOptions = [
    ...(feature !== 'summary-tree'
      ? [{ value: '', label: t('agent.memory.common.allGroups') }]
      : []),
    ...groups.map((g) => ({
      value: String(g.groupId),
      label: t('agent.memory.common.groupOption', { id: g.groupId }),
    })),
  ];

  const groupSelect = (
    <label className={styles.toolbarGroup}>
      <span>{t('agent.memory.common.groupLabel')}</span>
      <Select<string>
        className={styles.select}
        size="sm"
        value={groupId == null ? '' : String(groupId)}
        options={groupOptions}
        onChange={(raw) => setGroupId(raw === '' ? null : Number(raw))}
        testId="agent-memory-group-select"
      />
    </label>
  );

  const body = (() => {
    switch (feature) {
      case 'summary-tree':
        return (
          <SummaryTreePanel
            agentId={agentId}
            groups={groups}
            groupId={groupId}
            onGroupChange={setGroupId}
            refreshKey={refreshKey}
          />
        );
      case 'summaries':
        return <SummariesPanel agentId={agentId} groupId={groupId} refreshKey={refreshKey} />;
      case 'group-memories':
        return <GroupMemoriesPanel agentId={agentId} groupId={groupId} refreshKey={refreshKey} />;
      case 'facts':
        return <FactsPanel agentId={agentId} groupId={groupId} refreshKey={refreshKey} />;
      case 'threads':
        return <ThreadsPanel agentId={agentId} groupId={groupId} refreshKey={refreshKey} />;
      case 'chunks':
        return <ChunksPanel agentId={agentId} groupId={groupId} refreshKey={refreshKey} />;
      default:
        return null;
    }
  })();

  return renderShell(
    <>
      {overviewFailed && (
        <div className={styles.failedHint} data-testid="agent-memory-feature-refresh-failed">
          <span>{t('agent.memory.overview.loadFailKeepHint')}</span>
          <button type="button" className={styles.linkBtn} onClick={() => void loadOverview()}>
            {t('agent.memory.common.retry')}
          </button>
        </div>
      )}
      {head && groups.length > 0 && feature !== 'summary-tree' && (
        <div className={styles.toolbar}>
          {groupSelect}
          <div className={styles.toolbarSpacer} />
        </div>
      )}
      {body}
    </>,
  );
}

interface StatCellProps {
  label: string;
  value: number | string;
}

function StatCell({ label, value }: StatCellProps) {
  return (
    <div className={styles.statCell}>
      <span className={styles.statValue}>{value}</span>
      <span className={styles.statLabel}>{label}</span>
    </div>
  );
}

export default AgentMemoryPage;
