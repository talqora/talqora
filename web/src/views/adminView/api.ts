import axios from 'axios';
import { post, get, put } from '@/utils/http';
import { API_BASE_URL } from '@/utils/runtime';

// ── 管理员会话 ──
export interface AdminProfile {
  id: number;
  username: string;
  email: string | null;
  nickname: string | null;
  avatar: string | null;
  status: string;
  isAdmin: boolean;
}

export const adminLogin = (username: string, password: string) =>
  post<AdminProfile>('/api/admin/login', { username, password });

// 会话探测走裸 axios(不走全局拦截器):未登录时返回 null 而不是触发 401 → 跳 /auth,
// 否则 /admin 页面会在未登录时被全局拦截器劫持到主站登录页。
export const adminMe = async (): Promise<AdminProfile | null> => {
  try {
    const res = await axios.get<{ data: AdminProfile }>(`${API_BASE_URL}/api/admin/me`, {
      withCredentials: true,
      timeout: 10000,
    });
    return res.data?.data ?? null;
  } catch {
    return null;
  }
};

export const adminLogout = () => post('/api/logout');

// ── 邀请码 ──
export interface InviteCodeItem {
  id: number;
  code: string;
  status: 'active' | 'used';
  createdBy: number | null;
  usedBy: number | null;
  createdAt: string;
  usedAt: string | null;
}

export const listInviteCodes = (params?: { status?: string; limit?: number; offset?: number }) =>
  get<{ items: InviteCodeItem[]; total: number }>('/api/admin/invite-codes', { params });

export const createInviteCode = () =>
  post<InviteCodeItem>('/api/admin/invite-codes');

// ── 用户 token 用量与限额 ──
export interface UserUsageItem {
  id: number;
  username: string;
  email: string | null;
  isAdmin: boolean;
  aiEnabled: boolean;
  dailyCostLimit: number | null;
  todayPromptTokens: number;
  todayCompletionTokens: number;
  todayCost: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalCost: number;
  createdAt: string;
}

export const listUsers = () => get<{ items: UserUsageItem[] }>('/api/admin/users');

export const setUserQuota = (userId: number, dailyCostLimit: number | null) =>
  put(`/api/admin/users/${userId}/quota`, { dailyCostLimit });

export const setUserAIAccess = (userId: number, aiEnabled: boolean) =>
  put(`/api/admin/users/${userId}/ai-access`, { aiEnabled });

// ── Agent 评测平台 ──
export interface AgentEvalDatasetFixture {
  instructions: string;
  knowledgeCount: number;
  knowledgeTitles: string[];
  guardMarker: string;
}

export interface AgentEvalDataset {
  id: number;
  slug: string;
  name: string;
  description: string;
  version: string;
  schemaVersion?: string;
  status?: string;
  language?: string;
  license?: string;
  task?: 'rag' | 'retrieval' | string;
  isBuiltin: boolean;
  caseCount: number;
  categories: Record<string, number>;
  corpusCount?: number;
  hasCorpus?: boolean;
  retrievalConfig?: { kValues: number[]; passK: number };
  fixture: AgentEvalDatasetFixture;
  createdAt: string;
  updatedAt: string;
}

export interface AgentEvalCase {
  id: number;
  caseKey: string;
  name: string;
  category: string;
  difficulty: string;
  question: string;
  history: Array<{ role: string; content: string }>;
  expectedAnswer: string;
  acceptedAnswers?: string[];
  checks: Array<Record<string, unknown>>;
  retrievalKeywords: string[][];
  judgeEnabled: boolean;
  weight?: number;
  split?: string;
  relevantDocIds?: string[];
  relevantDocScores?: Record<string, number>;
  referenceContextCount?: number;
  retrievedContextCount?: number | null;
  hasFixedContexts?: boolean;
  metadata?: Record<string, unknown>;
  orderIndex: number;
}

export interface AgentEvalTarget {
  id: number;
  name: string;
  avatar: string | null;
  description: string | null;
  status: string;
  ownerUserId: number;
  knowledgeCount: number;
}

export interface AgentEvalJudgeMetrics {
  correctness?: number | null;
  faithfulness?: number | null;
  relevance?: number | null;
  instruction_following?: number | null;
}

export interface AgentEvalCategoryMetrics {
  total: number;
  passed: number;
  pass_rate: number;
  avg_score: number;
}

export interface AgentEvalRetrievalMetrics {
  applicable?: boolean;
  count?: number;
  total_trials?: number;
  gold_count?: number;
  retrieved_count?: number;
  k_values?: number[];
  pass_k?: number | null;
  recall?: Record<string, number | null>;
  precision?: Record<string, number | null>;
  hit?: Record<string, number | boolean | null>;
  ndcg?: Record<string, number | null>;
  mrr?: number | null;
  context_precision?: number | null;
  context_recall?: number | null;
  keyword_hit_rate?: number | null;
}

export interface AgentEvalMetrics {
  total_cases?: number;
  total_trials?: number;
  pass_rate?: number;
  pass_rate_ci95?: { low: number; high: number } | null;
  pass_at_k?: number;
  pass_all_trials_rate?: number;
  overall_score?: number;
  deterministic_pass_rate?: number;
  rule_check_pass_rate?: number;
  retrieval_hit_rate?: number | null;
  retrieval?: AgentEvalRetrievalMetrics;
  safety_pass_rate?: number | null;
  abstention_pass_rate?: number | null;
  judge?: AgentEvalJudgeMetrics;
  avg_latency_ms?: number;
  p50_latency_ms?: number;
  p95_latency_ms?: number;
  avg_judge_latency_ms?: number;
  avg_total_latency_ms?: number;
  p95_total_latency_ms?: number;
  avg_prompt_tokens?: number;
  avg_completion_tokens?: number;
  avg_total_tokens?: number;
  total_tokens?: number;
  judge_tokens?: number;
  avg_judge_tokens?: number;
  eval_total_tokens?: number;
  avg_eval_total_tokens?: number;
  error_count?: number;
  error_rate?: number;
  retrieval_error_count?: number;
  valid_trial_rate?: number;
  judge_error_count?: number;
  judge_error_rate?: number;
  answer_model?: string;
  judge_model?: string;
  judge_independent?: boolean;
  judge_prompt_hash?: string;
  dataset_seed_hash?: string | null;
  dataset_schema_version?: string;
  dataset_task?: string;
  retrieval_config?: Record<string, unknown>;
  trials?: number;
  by_category?: Record<string, AgentEvalCategoryMetrics>;
}

export interface AgentEvalRun {
  id: number;
  datasetId: number | null;
  datasetName: string;
  datasetVersion: string;
  targetType: 'sandbox' | 'agent' | string;
  targetAgentId: number | null;
  targetAgentName: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | string;
  trials: number;
  totalCases: number;
  completedCases: number;
  progress: number;
  config: Record<string, unknown>;
  metrics: AgentEvalMetrics;
  errorMsg: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface AgentEvalContext {
  chunk_id?: number;
  chunk_index?: number;
  title?: string;
  content?: string;
  score?: number;
  source_type?: string;
  source_id?: number;
  kb_id?: number;
  kb_name?: string;
  doc_id?: string;
  context_id?: string;
  rank?: number;
}

export interface AgentEvalCheckResult {
  type: string;
  passed: boolean;
  detail: string;
}

export interface AgentEvalJudgeScores {
  enabled?: boolean;
  error?: boolean;
  reason?: string;
  correctness?: number;
  faithfulness?: number;
  relevance?: number;
  instruction_following?: number;
  model?: string;
  judge_latency_ms?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
}

export interface AgentEvalResult {
  id: number;
  caseId: number | null;
  caseKey: string;
  caseName: string;
  category: string;
  orderIndex: number;
  question: string;
  trialIndex: number;
  passed: boolean;
  score: number;
  answer: string;
  retrievedContexts: AgentEvalContext[];
  deterministicChecks: AgentEvalCheckResult[];
  judgeScores: AgentEvalJudgeScores;
  metrics: Record<string, unknown>;
  caseSnapshot?: Record<string, unknown> | null;
  errorMsg: string | null;
  createdAt: string;
}

export interface AgentEvalRunDetail {
  run: AgentEvalRun;
  results: AgentEvalResult[];
}

export const listAgentEvalDatasets = async (): Promise<AgentEvalDataset[]> => {
  const res = await get<AgentEvalDataset[]>('/api/admin/agent-evals/datasets');
  return Array.isArray(res.data) ? res.data : [];
};

export const listAgentEvalCases = async (datasetId: number): Promise<AgentEvalCase[]> => {
  const res = await get<AgentEvalCase[]>(`/api/admin/agent-evals/datasets/${datasetId}/cases`);
  return Array.isArray(res.data) ? res.data : [];
};

export const listAgentEvalTargets = async (): Promise<AgentEvalTarget[]> => {
  const res = await get<AgentEvalTarget[]>('/api/admin/agent-evals/agents');
  return Array.isArray(res.data) ? res.data : [];
};

export const listAgentEvalRuns = async (limit = 20): Promise<AgentEvalRun[]> => {
  const res = await get<AgentEvalRun[]>('/api/admin/agent-evals/runs', { params: { limit } });
  return Array.isArray(res.data) ? res.data : [];
};

export const createAgentEvalRun = (body: {
  datasetId: number;
  targetType: 'sandbox' | 'agent';
  targetAgentId?: number | null;
  trials?: number;
}) => post<AgentEvalRun>('/api/admin/agent-evals/runs', body);

export const getAgentEvalRunDetail = async (runId: number): Promise<AgentEvalRunDetail> => {
  const res = await get<AgentEvalRunDetail>(`/api/admin/agent-evals/runs/${runId}`);
  const data = res.data;
  return {
    run: data?.run as AgentEvalRun,
    results: Array.isArray(data?.results) ? data.results : [],
  };
};
