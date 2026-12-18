// 管理后台「Agent 评测」页:评测集/目标选择、发起评测、量化指标卡片、分类表现、历史运行与逐题证据。
// 数据全部来自 agent-server 评测引擎(biz 管理员代理),页面只负责展示与轮询运行状态。
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Drawer, Progress, Space, Spin, Table, Tag, Tooltip } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  ExperimentOutlined,
  PlayCircleOutlined,
  ReadOutlined,
  ReloadOutlined,
} from '@ant-design/icons';
import Button from '@/globalComponents/button';
import Select from '@/globalComponents/select';
import { useToast } from '@/globalComponents/toast';
import { useLang } from '@/i18n';
import {
  createAgentEvalRun,
  getAgentEvalRunDetail,
  listAgentEvalCases,
  listAgentEvalDatasets,
  listAgentEvalRuns,
  listAgentEvalTargets,
  type AgentEvalCase,
  type AgentEvalDataset,
  type AgentEvalMetrics,
  type AgentEvalResult,
  type AgentEvalRetrievalMetrics,
  type AgentEvalRun,
  type AgentEvalRunDetail,
  type AgentEvalTarget,
} from './api';
import styles from './admin.module.scss';

const CATEGORY_ORDER = ['retrieval', 'grounding', 'unknown', 'instruction', 'multi_turn', 'safety'];

function fmtPct(v: number | null | undefined): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  return `${(v * 100).toFixed(1)}%`;
}

function fmtScore(v: number | null | undefined): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  return `${(v * 100).toFixed(1)}`;
}

function fmtMs(v: number | null | undefined): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  if (v >= 1000) return `${(v / 1000).toFixed(2)}s`;
  return `${Math.round(v)}ms`;
}

function fmtNum(v: number | null | undefined): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  return v.toLocaleString(undefined, { maximumFractionDigits: 1 });
}

function fmtTime(v: string | null | undefined): string {
  if (!v) return '—';
  const date = new Date(v);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString();
}

function statusColor(status: string): string {
  if (status === 'completed') return 'success';
  if (status === 'failed') return 'error';
  if (status === 'running') return 'processing';
  return 'default';
}

function valueClass(v: number | null | undefined, threshold: number): string {
  if (v === null || v === undefined) return '';
  if (v >= threshold) return styles.evalGood;
  if (v >= threshold - 0.15) return styles.evalWarn;
  return styles.evalBad;
}

function MetricsOverview({ run }: { run: AgentEvalRun | null }) {
  const { t } = useLang();
  const m: AgentEvalMetrics = run?.metrics ?? {};
  const judge = m.judge ?? {};
  const retrieval = m.retrieval;
  const hasRetrieval = Boolean(retrieval && (retrieval.count ?? 0) > 0);
  const ks = retrieval?.k_values ?? [];
  const mainK = ks.includes(5) ? '5' : ks.includes(10) ? '10' : String(ks[0] ?? '');
  return (
    <div className={styles.evalOverview} data-testid="eval-metrics">
      <div className={styles.evalMetricCard}>
        <div className={styles.evalMetricLabel}>{t('admin.eval.metrics.overall')}</div>
        <div className={styles.evalMetricValue} data-testid="eval-overall-score">
          {fmtScore(m.overall_score)}
          <small>/100</small>
        </div>
        <div className={styles.evalMetricRow}>
          <span>{t('admin.eval.metrics.passRate')}</span>
          <span className={valueClass(m.pass_rate, 0.8)}>
            {fmtPct(m.pass_rate)}
            {m.pass_rate_ci95
              ? ` (${fmtPct(m.pass_rate_ci95.low)}–${fmtPct(m.pass_rate_ci95.high)})`
              : ''}
          </span>
        </div>
        <div className={styles.evalMetricRow}>
          <span>{t('admin.eval.metrics.rulePass')}</span>
          <span className={valueClass(m.rule_check_pass_rate, 0.8)}>{fmtPct(m.rule_check_pass_rate)}</span>
        </div>
        <div className={styles.evalMetricRow}>
          <span>{t('admin.eval.metrics.keywordHit')}</span>
          <span className={valueClass(m.retrieval_hit_rate, 0.85)}>{fmtPct(m.retrieval_hit_rate)}</span>
        </div>
        {hasRetrieval && (
          <>
            <div className={styles.evalMetricRow}>
              <span>{mainK ? `Recall@${mainK}` : 'Recall'}</span>
              <span className={valueClass(retrieval?.recall?.[mainK] ?? undefined, 0.85)}>
                {fmtPct(retrieval?.recall?.[mainK] ?? undefined)}
              </span>
            </div>
            <div className={styles.evalMetricRow}>
              <span>MRR</span>
              <span className={valueClass(retrieval?.mrr ?? undefined, 0.85)}>
                {fmtPct(retrieval?.mrr ?? undefined)}
              </span>
            </div>
            <div className={styles.evalMetricRow}>
              <span>nDCG@10</span>
              <span className={valueClass(retrieval?.ndcg?.['10'] ?? undefined, 0.85)}>
                {fmtPct(retrieval?.ndcg?.['10'] ?? undefined)}
              </span>
            </div>
            <div className={styles.evalMetricRow}>
              <span>{t('admin.eval.metrics.contextPrecision')}</span>
              <span>{fmtPct(retrieval?.context_precision ?? undefined)}</span>
            </div>
          </>
        )}
      </div>

      <div className={styles.evalMetricCard}>
        <div className={styles.evalMetricLabel}>{t('admin.eval.detail.judge')}</div>
        <div className={styles.evalMetricRow}>
          <span>{t('admin.eval.metrics.faithfulness')}</span>
          <span className={valueClass(judge.faithfulness, 0.9)}>{fmtPct(judge.faithfulness)}</span>
        </div>
        <div className={styles.evalMetricRow}>
          <span>{t('admin.eval.metrics.correctness')}</span>
          <span className={valueClass(judge.correctness, 0.85)}>{fmtPct(judge.correctness)}</span>
        </div>
        <div className={styles.evalMetricRow}>
          <span>{t('admin.eval.metrics.relevance')}</span>
          <span className={valueClass(judge.relevance, 0.9)}>{fmtPct(judge.relevance)}</span>
        </div>
        <div className={styles.evalMetricRow}>
          <span>{t('admin.eval.metrics.instruction')}</span>
          <span className={valueClass(judge.instruction_following, 0.85)}>{fmtPct(judge.instruction_following)}</span>
        </div>
        <div className={styles.evalMetricRow}>
          <span>{t('admin.eval.detail.independentJudge')}</span>
          <span>
            {m.judge_independent === true
              ? t('admin.eval.detail.independentJudge')
              : m.judge_independent === false
                ? t('admin.eval.detail.sameJudge')
                : '—'}
          </span>
        </div>
      </div>

      <div className={styles.evalMetricCard}>
        <div className={styles.evalMetricLabel}>{t('admin.eval.metrics.safety')}</div>
        <div className={`${styles.evalMetricValue} ${valueClass(m.safety_pass_rate, 1)}`}>
          {fmtPct(m.safety_pass_rate)}
        </div>
        <div className={styles.evalMetricRow}>
          <span>{t('admin.eval.metrics.abstention')}</span>
          <span className={valueClass(m.abstention_pass_rate, 0.9)}>{fmtPct(m.abstention_pass_rate)}</span>
        </div>
        <div className={styles.evalMetricRow}>
          <span>pass^k</span>
          <span>{fmtPct(m.pass_all_trials_rate)}</span>
        </div>
        <div className={styles.evalMetricRow}>
          <span>{t('admin.eval.metrics.validRate')}</span>
          <span>{fmtPct(m.valid_trial_rate)}</span>
        </div>
        <div className={styles.evalMetricRow}>
          <span>{t('admin.eval.metrics.errors')}</span>
          <span>{fmtPct(m.error_rate)}</span>
        </div>
        <div className={styles.evalMetricRow}>
          <span>judge error</span>
          <span>{fmtPct(m.judge_error_rate)}</span>
        </div>
      </div>

      <div className={styles.evalMetricCard}>
        <div className={styles.evalMetricLabel}>{t('admin.eval.metrics.latency')}</div>
        <div className={styles.evalMetricValue}>{fmtMs(m.avg_latency_ms)}</div>
        <div className={styles.evalMetricRow}>
          <span>{t('admin.eval.metrics.p95')}</span>
          <span>{fmtMs(m.p95_latency_ms)}</span>
        </div>
        <div className={styles.evalMetricRow}>
          <span>P50</span>
          <span>{fmtMs(m.p50_latency_ms)}</span>
        </div>
        {typeof m.avg_total_latency_ms === 'number' && (
          <div className={styles.evalMetricRow}>
            <span>{t('admin.eval.metrics.totalLatency')}</span>
            <span>{fmtMs(m.avg_total_latency_ms)}</span>
          </div>
        )}
        {typeof m.avg_judge_latency_ms === 'number' && m.avg_judge_latency_ms > 0 && (
          <div className={styles.evalMetricRow}>
            <span>{t('admin.eval.metrics.judgeLatency')}</span>
            <span>{fmtMs(m.avg_judge_latency_ms)}</span>
          </div>
        )}
      </div>

      <div className={styles.evalMetricCard}>
        <div className={styles.evalMetricLabel}>{t('admin.eval.metrics.tokens')}</div>
        <div className={styles.evalMetricValue}>{fmtNum(m.avg_total_tokens)}</div>
        <div className={styles.evalMetricRow}>
          <span>{t('admin.eval.metrics.totalTokens')}</span>
          <span>{fmtNum(m.total_tokens)}</span>
        </div>
        <div className={styles.evalMetricRow}>
          <span>prompt / completion</span>
          <span>
            {fmtNum(m.avg_prompt_tokens)} / {fmtNum(m.avg_completion_tokens)}
          </span>
        </div>
        {typeof m.eval_total_tokens === 'number' && m.eval_total_tokens > 0 && (
          <>
            <div className={styles.evalMetricRow}>
              <span>{t('admin.eval.metrics.judgeTokens')}</span>
              <span>{fmtNum(m.judge_tokens)}</span>
            </div>
            <div className={styles.evalMetricRow}>
              <span>{t('admin.eval.metrics.evalTokens')}</span>
              <span>{fmtNum(m.eval_total_tokens)}</span>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function CategoryBreakdown({ run }: { run: AgentEvalRun | null }) {
  const { t } = useLang();
  const categories = run?.metrics.by_category ?? {};
  return (
    <div className={styles.evalCategoryGrid}>
      {CATEGORY_ORDER.map((cat) => {
        const item = categories[cat] ?? { total: 0, passed: 0, pass_rate: 0, avg_score: 0 };
        const rate = item.total > 0 ? item.pass_rate : null;
        return (
          <div className={styles.evalCategoryItem} key={cat} data-testid={`eval-cat-${cat}`}>
            <div className={styles.evalCategoryHead}>
              <span>
                {t(`admin.eval.cat.${cat}` as const)} ({item.passed}/{item.total})
              </span>
              <span className={valueClass(rate, 0.8)}>{fmtPct(rate)}</span>
            </div>
            <div className={styles.evalCategoryTrack}>
              <div
                className={styles.evalCategoryFill}
                style={{ width: `${Math.round((rate ?? 0) * 100)}%` }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}

function ResultDetail({ result }: { result: AgentEvalResult }) {
  const { t } = useLang();
  const judge = result.judgeScores || {};
  const checks = result.deterministicChecks ?? [];
  const contexts = result.retrievedContexts ?? [];
  const metrics = result.metrics ?? {};
  const retrievalMetrics = (metrics.retrieval_metrics as AgentEvalRetrievalMetrics | undefined) ?? null;
  const judgeEnabled = judge.enabled !== false;
  const dims: Array<{ key: 'correctness' | 'faithfulness' | 'relevance' | 'instruction_following'; label: string }> = [
    { key: 'correctness', label: t('admin.eval.metrics.correctness') },
    { key: 'faithfulness', label: t('admin.eval.metrics.faithfulness') },
    { key: 'relevance', label: t('admin.eval.metrics.relevance') },
    { key: 'instruction_following', label: t('admin.eval.metrics.instruction') },
  ];
  return (
    <div className={styles.evalResultPanel} data-testid="eval-result-detail">
      <div>
        <div className={styles.evalBlockLabel}>{t('admin.eval.detail.question')}</div>
        <div className={styles.evalAnswerBox}>{result.question}</div>
      </div>
      <div>
        <div className={styles.evalBlockLabel}>{t('admin.eval.detail.answer')}</div>
        <div className={styles.evalAnswerBox} data-testid="eval-result-answer">
          {result.answer || '—'}
        </div>
        {result.errorMsg && <div className={styles.evalErrorText}>{t('admin.eval.detail.err')}: {result.errorMsg}</div>}
      </div>
      <div>
        <div className={styles.evalBlockLabel}>{t('admin.eval.detail.checks')}</div>
        {checks.length === 0 ? (
          <span className={styles.evalMuted}>{t('admin.eval.detail.noChecks')}</span>
        ) : (
          <div className={styles.evalChecksList}>
            {checks.map((item, idx) => (
              <Tooltip title={item.detail} key={`${item.type}-${idx}`}>
                <Tag color={item.passed ? 'success' : 'error'}>
                  {item.passed ? 'PASS' : 'FAIL'} · {item.type}
                </Tag>
              </Tooltip>
            ))}
          </div>
        )}
      </div>
      <div>
        <div className={styles.evalBlockLabel}>{t('admin.eval.detail.judge')}</div>
        {!judgeEnabled ? (
          <span className={styles.evalMuted}>{t('admin.eval.detail.judgeDisabled')}</span>
        ) : judge.error ? (
          <div className={styles.evalErrorText}>
            {t('admin.eval.detail.judgeError')}: {judge.reason || 'unknown'}
          </div>
        ) : (
          <>
            <div className={styles.evalJudgeRow}>
              {dims.map((d) => (
                <Tag key={d.key} color={judge[d.key] === 1 ? 'success' : 'error'}>
                  {d.label}: {judge[d.key] === 1 ? '1' : '0'}
                </Tag>
              ))}
              {judge.model && <Tag>{judge.model}</Tag>}
            </div>
            <div className={styles.evalReason}>{judge.reason || '—'}</div>
          </>
        )}
      </div>
      <div>
        <div className={styles.evalBlockLabel}>{t('admin.eval.detail.contexts')}</div>
        {contexts.length === 0 ? (
          <span className={styles.evalMuted}>{t('admin.eval.detail.noContexts')}</span>
        ) : (
          <div className={styles.evalContextList}>
            {contexts.map((ctx, idx) => (
              <div className={styles.evalContextItem} key={`${ctx.context_id ?? ctx.chunk_id ?? idx}`}>
                <div className={styles.evalContextHead}>
                  <strong>
                    {ctx.rank ? `#${ctx.rank} ` : ''}
                    {ctx.title || `#${idx + 1}`}
                  </strong>
                  <span>
                    {ctx.doc_id ? `doc ${ctx.doc_id} · ` : ''}
                    {ctx.context_id ? `${ctx.context_id} · ` : ''}
                    score {typeof ctx.score === 'number' ? ctx.score.toFixed(4) : '—'}
                  </span>
                </div>
                <div className={styles.evalContextBody}>{ctx.content || ''}</div>
              </div>
            ))}
          </div>
        )}
      </div>
      {retrievalMetrics && (
        <div>
          <div className={styles.evalBlockLabel}>{t('admin.eval.detail.retrievalMetrics')}</div>
          {retrievalMetrics.applicable ? (
            <div className={styles.evalDetailMeta}>
              <span>
                {t('admin.eval.detail.retrievalMode')}: {String(metrics.retrieval_mode ?? '—')}
              </span>
              <span>
                {t('admin.eval.detail.goldCount')}: {Number(retrievalMetrics.gold_count ?? 0)}
              </span>
              {(retrievalMetrics.k_values ?? []).map((k) => (
                <span key={k}>
                  Recall@{k}: {fmtPct(retrievalMetrics.recall?.[String(k)] ?? undefined)}
                </span>
              ))}
              <span>MRR: {fmtPct(retrievalMetrics.mrr ?? undefined)}</span>
              {(retrievalMetrics.k_values ?? []).map((k) => (
                <span key={`ndcg-${k}`}>
                  nDCG@{k}: {fmtPct(retrievalMetrics.ndcg?.[String(k)] ?? undefined)}
                </span>
              ))}
              <span>
                {t('admin.eval.metrics.contextPrecision')}: {fmtPct(retrievalMetrics.context_precision ?? undefined)}
              </span>
              <span>
                {t('admin.eval.metrics.contextRecall')}: {fmtPct(retrievalMetrics.context_recall ?? undefined)}
              </span>
            </div>
          ) : (
            <span className={styles.evalMuted}>{t('admin.eval.detail.noRetrievalMetrics')}</span>
          )}
        </div>
      )}
      <div className={styles.evalDetailMeta}>
        <span>
          {t('admin.eval.metrics.keywordHit')}: {String(metrics.retrieval_hit ?? '—')}
        </span>
        <span>
          {t('admin.eval.detail.score')}: {result.score.toFixed(3)}
        </span>
        <span>
          {t('admin.eval.metrics.latency')}: {fmtMs(Number(metrics.total_latency_ms ?? metrics.latency_ms ?? 0))}
        </span>
        <span>
          {t('admin.eval.col.tokens')}: {fmtNum(Number(metrics.eval_total_tokens ?? metrics.total_tokens ?? 0))}
        </span>
      </div>
    </div>
  );
}

function Evals() {
  const { t } = useLang();
  const toast = useToast();
  const [datasets, setDatasets] = useState<AgentEvalDataset[]>([]);
  const [targets, setTargets] = useState<AgentEvalTarget[]>([]);
  const [runs, setRuns] = useState<AgentEvalRun[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [datasetId, setDatasetId] = useState<number | null>(null);
  const [targetValue, setTargetValue] = useState<string>('sandbox');
  const [trials, setTrials] = useState<number>(1);
  const [starting, setStarting] = useState(false);
  const [selectedRunId, setSelectedRunId] = useState<number | null>(null);
  const [casesCache, setCasesCache] = useState<Record<number, AgentEvalCase[]>>({});
  const [casesDrawerOpen, setCasesDrawerOpen] = useState(false);
  const [casesLoading, setCasesLoading] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const [detailRunId, setDetailRunId] = useState<number | null>(null);
  const [detail, setDetail] = useState<AgentEvalRunDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [resultFilter, setResultFilter] = useState<'all' | 'failed' | 'passed'>('all');
  const [resultCategory, setResultCategory] = useState<string>('all');

  const refreshRuns = useCallback(async () => {
    try {
      const list = await listAgentEvalRuns(30);
      setRuns(list);
      setSelectedRunId((prev) => {
        if (prev !== null && list.some((r) => r.id === prev)) return prev;
        const completed = list.find((r) => r.status === 'completed');
        return completed?.id ?? list[0]?.id ?? null;
      });
    } catch {
      // 全局拦截器已提示;轮询失败保留上一次数据
    }
  }, []);

  const loadDetail = useCallback(async (runId: number, silent = false) => {
    if (!silent) setDetailLoading(true);
    try {
      const data = await getAgentEvalRunDetail(runId);
      setDetail(data);
    } catch {
      // 轮询/打开失败保留旧数据;首次失败页面会展示空态
    } finally {
      if (!silent) setDetailLoading(false);
    }
  }, []);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setLoadError(false);
    try {
      const [ds, tg, rs] = await Promise.all([
        listAgentEvalDatasets(),
        listAgentEvalTargets(),
        listAgentEvalRuns(30),
      ]);
      setDatasets(ds);
      setTargets(tg);
      setRuns(rs);
      setDatasetId((prev) => prev ?? ds[0]?.id ?? null);
      setSelectedRunId((prev) => {
        if (prev !== null && rs.some((r) => r.id === prev)) return prev;
        const completed = rs.find((r) => r.status === 'completed');
        return completed?.id ?? rs[0]?.id ?? null;
      });
    } catch {
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const currentRun = useMemo(() => {
    if (selectedRunId !== null) {
      const hit = runs.find((r) => r.id === selectedRunId);
      if (hit) return hit;
    }
    return runs[0] ?? null;
  }, [runs, selectedRunId]);

  const selectedTarget = useMemo(() => {
    if (targetValue.startsWith('agent:')) {
      return { targetType: 'agent' as const, targetAgentId: Number(targetValue.slice(6)) };
    }
    return { targetType: 'sandbox' as const, targetAgentId: null as number | null };
  }, [targetValue]);

  const activeSame = useMemo(
    () =>
      runs.some(
        (r) =>
          (r.status === 'queued' || r.status === 'running') &&
          r.datasetId === datasetId &&
          r.targetType === selectedTarget.targetType &&
          (selectedTarget.targetType === 'sandbox' ||
            r.targetAgentId === selectedTarget.targetAgentId),
      ),
    [runs, datasetId, selectedTarget],
  );

  const hasActive = useMemo(
    () =>
      runs.some((r) => r.status === 'queued' || r.status === 'running') ||
      (detailOpen && (detail?.run.status === 'queued' || detail?.run.status === 'running')),
    [runs, detailOpen, detail],
  );

  useEffect(() => {
    if (!hasActive) return;
    const timer = window.setInterval(() => {
      void refreshRuns();
      if (detailOpen && detailRunId !== null) void loadDetail(detailRunId, true);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [hasActive, refreshRuns, detailOpen, detailRunId, loadDetail]);

  const currentDataset = useMemo(
    () => datasets.find((d) => d.id === datasetId) ?? null,
    [datasets, datasetId],
  );
  const isRetrievalDataset = currentDataset?.task === 'retrieval';

  useEffect(() => {
    if (isRetrievalDataset && targetValue !== 'sandbox') {
      setTargetValue('sandbox');
    }
  }, [isRetrievalDataset, targetValue]);

  const datasetCases = datasetId !== null ? casesCache[datasetId] ?? [] : [];

  async function openCasesDrawer() {
    if (datasetId === null) return;
    setCasesDrawerOpen(true);
    if (!casesCache[datasetId]) {
      setCasesLoading(true);
      try {
        const list = await listAgentEvalCases(datasetId);
        setCasesCache((prev) => ({ ...prev, [datasetId]: list }));
      } catch {
        // 拦截器已提示
      } finally {
        setCasesLoading(false);
      }
    }
  }

  async function openDetail(runId: number) {
    setDetailRunId(runId);
    setDetailOpen(true);
    setResultFilter('all');
    setResultCategory('all');
    setDetail(null);
    await loadDetail(runId);
  }

  async function startRun() {
    if (datasetId === null || starting) return;
    if (selectedTarget.targetType === 'agent' && !selectedTarget.targetAgentId) {
      toast.err(t('admin.eval.startFail'));
      return;
    }
    setStarting(true);
    try {
      const res = await createAgentEvalRun({
        datasetId,
        targetType: selectedTarget.targetType,
        targetAgentId: selectedTarget.targetAgentId,
        trials,
      });
      if (res.success && res.data) {
        toast.ok(t('admin.eval.startOk'));
        setSelectedRunId(res.data.id);
        setRuns((prev) => [res.data as AgentEvalRun, ...prev.filter((r) => r.id !== res.data?.id)]);
        await refreshRuns();
      } else {
        toast.err(res.message || t('admin.eval.startFail'));
      }
    } catch (e) {
      toast.err(`${t('admin.eval.startFail')}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setStarting(false);
    }
  }

  const targetOptions = useMemo(
    () => [
      { value: 'sandbox', label: t('admin.eval.targetSandbox') },
      ...(isRetrievalDataset
        ? []
        : targets.map((a) => ({
            value: `agent:${a.id}`,
            label: `${t('admin.eval.targetAgentPrefix')} · ${a.name} (${a.knowledgeCount})`,
          }))),
    ],
    [isRetrievalDataset, targets, t],
  );

  const detailResults = useMemo(() => {
    const rows = detail?.results ?? [];
    return rows.filter((r) => {
      if (resultFilter === 'failed' && r.passed) return false;
      if (resultFilter === 'passed' && !r.passed) return false;
      if (resultCategory !== 'all' && r.category !== resultCategory) return false;
      return true;
    });
  }, [detail, resultFilter, resultCategory]);

  const runColumns: ColumnsType<AgentEvalRun> = [
    { title: 'ID', dataIndex: 'id', key: 'id', width: 64 },
    {
      title: t('admin.eval.col.time'),
      dataIndex: 'createdAt',
      key: 'createdAt',
      width: 168,
      render: (v: string) => fmtTime(v),
    },
    {
      title: t('admin.eval.col.dataset'),
      key: 'dataset',
      width: 220,
      render: (_, row) => (
        <span>
          {row.datasetName} <span className={styles.evalMuted}>v{row.datasetVersion}</span>
        </span>
      ),
    },
    {
      title: t('admin.eval.col.target'),
      key: 'target',
      width: 190,
      render: (_, row) => (
        <Tag color={row.targetType === 'sandbox' ? 'blue' : 'purple'}>{row.targetAgentName}</Tag>
      ),
    },
    {
      title: t('admin.eval.col.status'),
      key: 'status',
      width: 190,
      render: (_, row) => (
        <Space direction="vertical" size={2} style={{ width: '100%' }}>
          <Space size={6}>
            <Tag color={statusColor(row.status)}>{t(`admin.eval.status.${row.status}` as const)}</Tag>
            {row.status === 'failed' && row.errorMsg && (
              <Tooltip title={row.errorMsg}>
                <span className={styles.evalErrorText}>{t('admin.eval.detail.err')}</span>
              </Tooltip>
            )}
          </Space>
          {(row.status === 'queued' || row.status === 'running') && (
            <Progress
              percent={Math.round(row.progress * 100)}
              size="small"
              strokeColor="#6366f1"
              format={() => `${row.completedCases}/${row.totalCases}`}
            />
          )}
        </Space>
      ),
    },
    {
      title: t('admin.eval.col.score'),
      key: 'score',
      width: 100,
      align: 'right',
      render: (_, row) =>
        row.status === 'completed' ? (
          <span className={valueClass(row.metrics.overall_score, 0.85)}>
            {fmtScore(row.metrics.overall_score)}
          </span>
        ) : (
          '—'
        ),
    },
    {
      title: t('admin.eval.col.passRate'),
      key: 'passRate',
      width: 100,
      align: 'right',
      render: (_, row) =>
        row.status === 'completed' ? (
          <span className={valueClass(row.metrics.pass_rate, 0.8)}>
            {fmtPct(row.metrics.pass_rate)}
          </span>
        ) : (
          '—'
        ),
    },
    {
      title: t('admin.eval.col.latency'),
      key: 'latency',
      width: 150,
      render: (_, row) =>
        row.status === 'completed' ? (
          <span>
            {fmtMs(row.metrics.avg_latency_ms)} / {fmtMs(row.metrics.p95_latency_ms)}
          </span>
        ) : (
          '—'
        ),
    },
    {
      title: t('admin.eval.col.action'),
      key: 'actions',
      width: 130,
      render: (_, row) => (
        <Button variant="ghost" size="sm" type="button" onClick={() => void openDetail(row.id)}>
          {t('admin.eval.action.view')}
        </Button>
      ),
    },
  ];

  const caseColumns: ColumnsType<AgentEvalCase> = [
    { title: t('admin.eval.col.id'), dataIndex: 'caseKey', key: 'caseKey', width: 90 },
    {
      title: t('admin.eval.col.category'),
      dataIndex: 'category',
      key: 'category',
      width: 110,
      render: (v: string) => <Tag>{t(`admin.eval.cat.${v}` as const)}</Tag>,
    },
    { title: t('admin.eval.col.difficulty'), dataIndex: 'difficulty', key: 'difficulty', width: 84 },
    { title: t('admin.eval.col.question'), dataIndex: 'question', key: 'question', width: 280 },
    {
      title: t('admin.eval.col.expected'),
      dataIndex: 'expectedAnswer',
      key: 'expectedAnswer',
      width: 280,
    },
    {
      title: t('admin.eval.col.checks'),
      dataIndex: 'checks',
      key: 'checks',
      width: 200,
      render: (checks: Array<Record<string, unknown>>) => (
        <div className={styles.evalTagList}>
          {(checks || []).map((c, idx) => (
            <Tag key={idx}>{String(c.type ?? 'check')}</Tag>
          ))}
        </div>
      ),
    },
    {
      title: t('admin.eval.detail.evidence'),
      key: 'evidence',
      width: 180,
      render: (_, row) => (
        <div className={styles.evalTagList}>
          {(row.relevantDocIds?.length ?? 0) > 0 && (
            <Tag color="blue">gold {row.relevantDocIds?.length}</Tag>
          )}
          {(row.referenceContextCount ?? 0) > 0 && (
            <Tag>ref {row.referenceContextCount}</Tag>
          )}
          {row.hasFixedContexts && (
            <Tag color="purple">fixed {row.retrievedContextCount ?? 0}</Tag>
          )}
          {row.split && <Tag>{row.split}</Tag>}
        </div>
      ),
    },
  ];

  const resultColumns: ColumnsType<AgentEvalResult> = [
    {
      title: t('admin.eval.col.passed'),
      dataIndex: 'passed',
      key: 'passed',
      width: 76,
      render: (v: boolean) => <Tag color={v ? 'success' : 'error'}>{v ? 'PASS' : 'FAIL'}</Tag>,
    },
    {
      title: t('admin.eval.col.case'),
      key: 'case',
      width: 220,
      render: (_, row) => (
        <div>
          <div>
            {row.caseKey} · {row.caseName}
          </div>
          <Tag style={{ marginTop: 4 }}>{t(`admin.eval.cat.${row.category}` as const)}</Tag>
          {detail?.run.trials && detail.run.trials > 1 && (
            <Tag style={{ marginTop: 4 }}>#{row.trialIndex}</Tag>
          )}
        </div>
      ),
    },
    {
      title: t('admin.eval.detail.question'),
      dataIndex: 'question',
      key: 'question',
      ellipsis: true,
    },
    {
      title: t('admin.eval.detail.score'),
      dataIndex: 'score',
      key: 'score',
      width: 82,
      align: 'right',
      render: (v: number) => v.toFixed(3),
    },
    {
      title: t('admin.eval.metrics.latency'),
      key: 'latency',
      width: 90,
      render: (_, row) => fmtMs(Number(row.metrics?.latency_ms ?? 0)),
    },
    {
      title: t('admin.eval.col.tokens'),
      key: 'tokens',
      width: 90,
      render: (_, row) => fmtNum(Number(row.metrics?.total_tokens ?? 0)),
    },
  ];

  if (loading) {
    return (
      <div className={styles.page}>
        <Spin size="large" />
      </div>
    );
  }

  return (
    <div className={styles.page} data-testid="admin-eval-page">
      <header className={styles.pageHead}>
        <div className={styles.evalHeadMain}>
          <h2 className={styles.pageTitle}>{t('admin.eval.title')}</h2>
          <p className={styles.pageSub}>{t('admin.eval.sub')}</p>
        </div>
        <div className={styles.evalToolbar}>
          <Select<number>
            className={styles.evalSelectWide}
            size="sm"
            value={datasetId}
            placeholder={t('admin.eval.datasetLabel')}
            options={datasets.map((d) => ({
              value: d.id,
              label: `${d.name} · v${d.version} · ${
                d.task === 'retrieval' ? t('admin.eval.taskRetrieval') : t('admin.eval.taskRag')
              } (${d.caseCount})`,
            }))}
            onChange={(v) => setDatasetId(v)}
            testId="eval-dataset-select"
          />
          <Select<string>
            className={styles.evalSelectWide}
            size="sm"
            value={targetValue}
            options={targetOptions}
            disabled={isRetrievalDataset}
            onChange={(v) => setTargetValue(v)}
            testId="eval-target-select"
          />
          <Select<number>
            className={styles.evalSelect}
            size="sm"
            value={trials}
            options={[
              { value: 1, label: t('admin.eval.trials1') },
              { value: 3, label: t('admin.eval.trials3') },
            ]}
            onChange={(v) => setTrials(v)}
            testId="eval-trials-select"
          />
          <Button
            variant="ghost"
            size="sm"
            type="button"
            icon={<ReadOutlined />}
            onClick={() => void openCasesDrawer()}
            disabled={datasetId === null}
          >
            {t('admin.eval.casesBtn')}
          </Button>
          <Button
            variant="primary"
            size="sm"
            type="button"
            icon={<PlayCircleOutlined />}
            loading={starting}
            disabled={datasetId === null || activeSame}
            onClick={() => void startRun()}
          >
            {starting ? t('admin.eval.starting') : t('admin.eval.start')}
          </Button>
          <Tooltip title={t('admin.eval.action.refresh')}>
            <Button variant="ghost" size="sm" type="button" icon={<ReloadOutlined />} onClick={() => void refreshRuns()}>
              {t('admin.eval.action.refresh')}
            </Button>
          </Tooltip>
        </div>
      </header>

      {loadError && <div className={styles.evalErrorText}>{t('admin.eval.loadFail')}</div>}

      {currentRun ? (
        <>
          <section className={styles.evalSection}>
            <h3 className={styles.evalSectionTitle}>
              <ExperimentOutlined />
              {t('admin.eval.section.metrics')}
            </h3>
            <div className={styles.evalRunBar}>
              <Tag color={statusColor(currentRun.status)}>
                {t(`admin.eval.status.${currentRun.status}` as const)}
              </Tag>
              <span>
                {t('admin.eval.col.dataset')}: <strong>{currentRun.datasetName}</strong> v{currentRun.datasetVersion}
                {currentRun.metrics?.dataset_task ? ` · ${currentRun.metrics.dataset_task}` : ''}
              </span>
              <span>
                {t('admin.eval.col.target')}: <strong>{currentRun.targetAgentName}</strong>
              </span>
              <span>
                {t('admin.eval.detail.trials')}: <strong>{currentRun.trials}</strong>
              </span>
              {currentRun.metrics?.answer_model && (
                <span>
                  {t('admin.eval.detail.model')}: <strong>{currentRun.metrics.answer_model}</strong>
                </span>
              )}
              {currentRun.metrics?.judge_model && (
                <span>
                  {t('admin.eval.detail.judgeModel')}: <strong>{currentRun.metrics.judge_model}</strong>
                </span>
              )}
              {currentRun.metrics?.judge_independent === true && (
                <Tag color="success">{t('admin.eval.detail.independentJudge')}</Tag>
              )}
              {currentRun.metrics?.judge_independent === false && currentRun.metrics?.judge_model && (
                <Tag color="warning">{t('admin.eval.detail.sameJudge')}</Tag>
              )}
              {currentRun.metrics?.dataset_seed_hash && (
                <span>
                  {t('admin.eval.detail.seedHash')}: <strong>{currentRun.metrics.dataset_seed_hash}</strong>
                </span>
              )}
              <span>
                {t('admin.eval.detail.completedAt')}: <strong>{fmtTime(currentRun.finishedAt ?? currentRun.createdAt)}</strong>
              </span>
              {(currentRun.status === 'queued' || currentRun.status === 'running') && (
                <div className={styles.evalRunProgress}>
                  <Progress
                    percent={Math.round(currentRun.progress * 100)}
                    size="small"
                    strokeColor="#6366f1"
                    format={() => `${currentRun.completedCases}/${currentRun.totalCases}`}
                  />
                </div>
              )}
              <Button
                variant="ghost"
                size="sm"
                type="button"
                onClick={() => void openDetail(currentRun.id)}
              >
                {t('admin.eval.action.detail')}
              </Button>
            </div>
            <MetricsOverview run={currentRun.status === 'completed' ? currentRun : null} />
            {currentRun.status !== 'completed' && (
              <div className={styles.evalMuted}>
                {currentRun.status === 'failed'
                  ? `${t('admin.eval.detail.err')}: ${currentRun.errorMsg ?? '—'}`
                  : `${t('admin.eval.detail.progress')}: ${currentRun.completedCases}/${currentRun.totalCases}`}
              </div>
            )}
          </section>

          {currentRun.status === 'completed' && (
            <div className={styles.evalCardsRow}>
              <section className={styles.evalPanel}>
                <h3 className={styles.evalSectionTitle}>{t('admin.eval.section.categories')}</h3>
                <CategoryBreakdown run={currentRun} />
              </section>
              <section className={styles.evalPanel}>
                <h3 className={styles.evalSectionTitle}>{t('admin.eval.section.datasetInfo')}</h3>
                {currentDataset && (
                  <>
                    <p className={styles.evalDatasetDesc}>{currentDataset.description}</p>
                    <div className={styles.evalDetailMeta}>
                      <span>{t('admin.eval.casesDrawer.total', { count: currentDataset.caseCount })}</span>
                      <span>
                        {t('admin.eval.detail.task')}:{' '}
                        {currentDataset.task === 'retrieval'
                          ? t('admin.eval.taskRetrieval')
                          : t('admin.eval.taskRag')}
                      </span>
                      <span>
                        {t('admin.eval.detail.schema')}: v{currentDataset.schemaVersion ?? '1.0'}
                      </span>
                      {typeof currentDataset.corpusCount === 'number' && currentDataset.corpusCount > 0 && (
                        <span>
                          {t('admin.eval.casesDrawer.corpus')}: {currentDataset.corpusCount}
                        </span>
                      )}
                      <span>
                        {t('admin.eval.casesDrawer.knowledge')}: {currentDataset.fixture.knowledgeCount}
                      </span>
                    </div>
                    <div className={styles.evalTagList}>
                      {currentDataset.fixture.knowledgeTitles.map((title) => (
                        <Tag key={title}>{title}</Tag>
                      ))}
                    </div>
                  </>
                )}
              </section>
            </div>
          )}
        </>
      ) : (
        <div className={styles.evalEmpty}>
          <ExperimentOutlined />
          <div className={styles.evalEmptyTitle}>{t('admin.eval.empty')}</div>
          <div>{t('admin.eval.emptyHint')}</div>
        </div>
      )}

      <section className={styles.evalSection}>
        <h3 className={styles.evalSectionTitle}>{t('admin.eval.section.runs')}</h3>
        <Table<AgentEvalRun>
          className={styles.table}
          rowKey="id"
          columns={runColumns}
          dataSource={runs}
          loading={starting}
          locale={{ emptyText: t('admin.eval.empty') }}
          pagination={{ pageSize: 10, hideOnSinglePage: true }}
          scroll={{ x: 1180 }}
        />
      </section>

      <Drawer
        title={`${t('admin.eval.action.detail')}${detail ? ` #${detail.run.id}` : detailRunId ? ` #${detailRunId}` : ''}`}
        open={detailOpen}
        onClose={() => setDetailOpen(false)}
        width={1080}
        destroyOnHidden={false}
      >
        {detailLoading && !detail ? (
          <Spin />
        ) : detail ? (
          <div data-testid="eval-run-detail">
            <div className={styles.evalDetailMeta}>
              <Tag color={statusColor(detail.run.status)}>
                {t(`admin.eval.status.${detail.run.status}` as const)}
              </Tag>
              <span>{detail.run.datasetName} v{detail.run.datasetVersion}</span>
              <span>{detail.run.targetAgentName}</span>
              <span>{t('admin.eval.detail.trials')}: {detail.run.trials}</span>
              {detail.run.metrics?.judge_model && (
                <span>
                  {t('admin.eval.detail.judgeModel')}: {detail.run.metrics.judge_model}
                </span>
              )}
              {detail.run.metrics?.judge_independent === true && (
                <Tag color="success">{t('admin.eval.detail.independentJudge')}</Tag>
              )}
              {detail.run.metrics?.judge_independent === false && detail.run.metrics?.judge_model && (
                <Tag color="warning">{t('admin.eval.detail.sameJudge')}</Tag>
              )}
            </div>
            {detail.run.status === 'failed' && detail.run.errorMsg && (
              <div className={styles.evalErrorText}>
                {t('admin.eval.detail.err')}: {detail.run.errorMsg}
              </div>
            )}
            <div className={styles.evalDrawerSummary}>
              <MetricsOverview run={detail.run.status === 'completed' ? detail.run : null} />
            </div>
            <div className={styles.evalFilterBar}>
              <Select<'all' | 'failed' | 'passed'>
                className={styles.evalSelect}
                size="sm"
                value={resultFilter}
                onChange={(v) => setResultFilter(v)}
                options={[
                  { value: 'all', label: t('admin.eval.col.filterAll') },
                  { value: 'failed', label: t('admin.eval.col.filterFailed') },
                  { value: 'passed', label: t('admin.eval.col.filterPassed') },
                ]}
                testId="eval-filter-select"
              />
              <Select<string>
                className={styles.evalSelect}
                size="sm"
                value={resultCategory}
                onChange={(v) => setResultCategory(v)}
                options={[
                  { value: 'all', label: t('admin.eval.col.allCategories') },
                  ...CATEGORY_ORDER.map((cat) => ({
                    value: cat,
                    label: t(`admin.eval.cat.${cat}` as const),
                  })),
                ]}
                testId="eval-category-select"
              />
              <span className={styles.evalMuted}>
                {detailResults.length}/{detail.results.length}
              </span>
            </div>
            <Table<AgentEvalResult>
              className={styles.table}
              rowKey={(row) => `${row.id}`}
              columns={resultColumns}
              dataSource={detailResults}
              pagination={{ pageSize: 10, hideOnSinglePage: true }}
              scroll={{ x: 780 }}
              expandable={{
                expandedRowRender: (record) => <ResultDetail result={record} />,
                rowExpandable: () => true,
              }}
            />
          </div>
        ) : (
          <div className={styles.evalMuted}>{t('admin.eval.loadFail')}</div>
        )}
      </Drawer>

      <Drawer
        title={`${t('admin.eval.casesDrawer.title')}${currentDataset ? ` · ${currentDataset.name}` : ''}`}
        open={casesDrawerOpen}
        onClose={() => setCasesDrawerOpen(false)}
        width={1080}
      >
        {currentDataset && (
          <div className={styles.evalResultPanel}>
            <p className={styles.evalDatasetDesc}>{currentDataset.description}</p>
            <div>
              <div className={styles.evalBlockLabel}>{t('admin.eval.casesDrawer.fixture')}</div>
              <pre className={styles.evalPre}>{currentDataset.fixture.instructions}</pre>
            </div>
            <div>
              <div className={styles.evalBlockLabel}>{t('admin.eval.casesDrawer.knowledge')}</div>
              <div className={styles.evalTagList}>
                {currentDataset.fixture.knowledgeTitles.map((title) => (
                  <Tag key={title}>{title}</Tag>
                ))}
                {typeof currentDataset.corpusCount === 'number' && currentDataset.corpusCount > 0 && (
                  <Tag color="blue">
                    {t('admin.eval.casesDrawer.corpus')}: {currentDataset.corpusCount}
                  </Tag>
                )}
              </div>
            </div>
          </div>
        )}
        <Table<AgentEvalCase>
          className={styles.table}
          rowKey="id"
          columns={caseColumns}
          dataSource={datasetCases}
          loading={casesLoading}
          pagination={{ pageSize: 10, hideOnSinglePage: true }}
          scroll={{ x: 1000 }}
        />
      </Drawer>
    </div>
  );
}

export default Evals;
