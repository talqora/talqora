// agent-server 客户端(「我的 Agent」面板)。
//
// Base URL 通过 env 注入,跨源由 agent-server 自己 CORS 白名单管理,前端不再走
// vite proxy 折中(理由见 docs/agent-server接入选型复盘.md)。
//   - dev: 在 .env.development 配 VITE_AGENT_API_BASE=http://localhost:3101/api
//   - prod: 在 .env.production 配 VITE_AGENT_API_BASE=https://agent.your-domain.com/api
//   - 没配时回退 http://localhost:3101/api(本地约定默认值)
//
// 鉴权(微信式一键登录):token 不在本文件铸造,由 agentAuth.ensureAgentToken()
// 复用 our-chat 已登录会话,经 BFF 铸一枚 agent-server-scoped 的 RS256 token,
// 存 localStorage 'agentServer.token'。本文件只负责读写该 token(getToken/setToken)
// 并在每个请求带上 Authorization,401 自动重铸一次并重放;重铸失败才清 token,
// 由上层引导回 our-chat 重登。
//
// 新 Agent/知识接口统一返回 { success, data }(部分接口 204 无 body),
// requestData 做一层解包并对裸 payload 兼容。

import type {
  Agent,
  AgentConversationSummaries,
  AgentFacts,
  AgentKnowledgeBaseGrant,
  AgentMemoryItem,
  AgentMemoryOverview,
  AgentMessageChunks,
  AgentSummaryTrees,
  AgentThreadDetail,
  AgentThreads,
  AgentUser,
  CreateAgentInput,
  UpdateAgentInput,
} from './type';

export const BASE: string =
  (import.meta.env.VITE_AGENT_API_BASE as string | undefined) ?? 'http://localhost:3101/api';

const TOKEN_KEY = 'agentServer.token';

// ── token 读写 ─────────────────────────────────────────────────────
export function getToken(): string | null {
  try { return localStorage.getItem(TOKEN_KEY); } catch { return null; }
}
export function setToken(t: string | null) {
  try {
    if (t) localStorage.setItem(TOKEN_KEY, t);
    else   localStorage.removeItem(TOKEN_KEY);
  } catch { /* ignore */ }
}

// ── fetch 包装:统一加 Authorization ─────────────────────────────────
// 401 处理:先静默重铸一次(复用 our-chat 会话,refreshAgentToken)并重放原请求;
// 重铸也失败(our-chat 会话失效)才清 token。retried 防止重放后再 401 时无限循环。
async function request<T>(
  path: string,
  init: RequestInit = {},
  retried = false,
): Promise<T> {
  const token = getToken();
  const headers = new Headers(init.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (!headers.has('Content-Type') && !(init.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(`${BASE}${path}`, { ...init, headers });
  if (res.status === 401) {
    if (!retried) {
      try {
        const { refreshAgentToken } = await import('./agentAuth');
        await refreshAgentToken();
        return request<T>(path, init, true);
      } catch { /* 重铸失败:落入清 token 逻辑 */ }
    }
    setToken(null);
    throw new Error('unauthorized');
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}: ${text || res.statusText}`);
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

// 解包 { success, data } 信封;裸 payload(如 204/旧 /auth/me)原样返回。
export async function requestData<T>(path: string, init: RequestInit = {}): Promise<T> {
  const body = await request<unknown>(path, init);
  if (body && typeof body === 'object' && 'success' in body) {
    const env = body as { success: boolean; data?: T; message?: string };
    if (!env.success) throw new Error(env.message || 'request failed');
    return env.data as T;
  }
  return body as T;
}

// ── 鉴权 ───────────────────────────────────────────────────────────
// token 铸造在 agentAuth.ensureAgentToken();这里只验活(拿当前 token 取用户)。
export async function agentMe(): Promise<AgentUser> {
  return requestData<AgentUser>('/auth/me');
}

// ── Agent CRUD ─────────────────────────────────────────────────────
export async function listAgents(): Promise<Agent[]> {
  const data = await requestData<Agent[]>('/agents');
  return Array.isArray(data) ? data : [];
}

export async function createAgent(body: CreateAgentInput): Promise<Agent> {
  return requestData<Agent>('/agents', { method: 'POST', body: JSON.stringify(body) });
}

export async function getAgent(id: number): Promise<Agent> {
  return requestData<Agent>(`/agents/${id}`);
}

export async function updateAgent(id: number, body: UpdateAgentInput): Promise<Agent> {
  return requestData<Agent>(`/agents/${id}`, { method: 'PUT', body: JSON.stringify(body) });
}

export async function deleteAgent(id: number): Promise<void> {
  await requestData<void>(`/agents/${id}`, { method: 'DELETE' });
}

export async function enableAgent(id: number): Promise<Agent> {
  return requestData<Agent>(`/agents/${id}/enable`, { method: 'POST' });
}

export async function disableAgent(id: number): Promise<Agent> {
  return requestData<Agent>(`/agents/${id}/disable`, { method: 'POST' });
}

// ── Agent 知识库授权 ────────────────────────────────────────────────
// Agent 不再直接拥有知识;仅可通过用户授权选择哪些知识库可被检索(query 只读)。
export async function getAgentKnowledgeBases(
  agentId: number,
): Promise<AgentKnowledgeBaseGrant[]> {
  const data = await requestData<AgentKnowledgeBaseGrant[]>(
    `/agents/${agentId}/knowledge-bases`,
  );
  return Array.isArray(data) ? data : [];
}

export async function updateAgentKnowledgeBases(
  agentId: number,
  kbIds: number[],
): Promise<AgentKnowledgeBaseGrant[]> {
  const data = await requestData<AgentKnowledgeBaseGrant[]>(
    `/agents/${agentId}/knowledge-bases`,
    {
      method: 'PUT',
      body: JSON.stringify({
        items: kbIds.map((kbId) => ({ kbId, permission: 'query' })),
      }),
    },
  );
  return Array.isArray(data) ? data : [];
}

// ── 响应形状校验（仅记忆相关新接口） ────────────────────────────────
// 审查要求：畸形响应不能被静默兜底成「空数据」，否则用户会误以为确实没有数据。
// 形状不符直接抛错，由面板进入可重试的错误态。
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function shapeError(endpoint: string): Error {
  return new Error(`记忆接口响应格式异常: ${endpoint}`);
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

const OVERVIEW_TOTAL_KEYS = [
  'summaryNodes',
  'summaries',
  'memoryActiveCount',
  'memoryTotalCount',
  'factActiveCount',
  'factTotalCount',
  'threads',
  'chunkActiveCount',
  'chunkStaleCount',
  'chunkTotalCount',
] as const;

// ── 持久化记忆:分层摘要树(只读展示) ────────────────────────────────
// 不传 groupId 返回群摘要元数据列表;传 groupId 返回该群按 childIds 组装好的嵌套树。
export async function getAgentSummaryTrees(
  agentId: number,
  groupId?: number,
): Promise<AgentSummaryTrees> {
  const query = groupId != null ? `?groupId=${encodeURIComponent(String(groupId))}` : '';
  const data = await requestData<AgentSummaryTrees>(`/agents/${agentId}/summary-trees${query}`);
  if (!isPlainObject(data) || !Array.isArray(data.groups)) {
    throw shapeError('/summary-trees');
  }
  if (!isNumber(data.groupCount) || !isNumber(data.nodeCount)) {
    throw shapeError('/summary-trees');
  }
  return data as unknown as AgentSummaryTrees;
}

// ── 查询串拼装 ─────────────────────────────────────────────────────
type QueryValue = string | number | undefined | null;

function buildQuery(params: Record<string, QueryValue>): string {
  const usp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    usp.set(key, String(value));
  }
  const query = usp.toString();
  return query ? `?${query}` : '';
}

// 分页信封校验:必须是合法对象 + items 为数组 + total/limit/offset 为数字,
// 否则抛错(不把畸形响应伪装成空列表/0 条)。原样回显服务端字段。
function parsePaged<T>(data: unknown, endpoint: string): {
  agentId: number;
  total: number;
  limit: number;
  offset: number;
  items: T[];
} {
  if (!isPlainObject(data)) throw shapeError(endpoint);
  if (!Array.isArray(data.items)) throw shapeError(endpoint);
  if (!isNumber(data.total) || !isNumber(data.limit) || !isNumber(data.offset)) {
    throw shapeError(endpoint);
  }
  return data as unknown as { agentId: number; total: number; limit: number; offset: number; items: T[] };
}

// ── 持久化记忆总览 ─────────────────────────────────────────────────
export async function getAgentMemoryOverview(agentId: number): Promise<AgentMemoryOverview> {
  const data = await requestData<AgentMemoryOverview>(`/agents/${agentId}/memory-overview`);
  if (!isPlainObject(data)) throw shapeError('/memory-overview');
  if (!Array.isArray(data.groups)) throw shapeError('/memory-overview');
  if (!isNumber(data.groupCount)) throw shapeError('/memory-overview');
  if (!isPlainObject(data.totals)) throw shapeError('/memory-overview');
  for (const key of OVERVIEW_TOTAL_KEYS) {
    if (!isNumber(data.totals[key])) throw shapeError('/memory-overview');
  }
  for (const group of data.groups) {
    if (!isPlainObject(group) || !isNumber(group.groupId)) throw shapeError('/memory-overview');
  }
  return data as unknown as AgentMemoryOverview;
}

// ── 会话滚动摘要 ───────────────────────────────────────────────────
export async function getAgentConversationSummaries(
  agentId: number,
  opts: { groupId?: number; limit?: number; offset?: number } = {},
): Promise<AgentConversationSummaries> {
  const limit = opts.limit ?? 20;
  const offset = opts.offset ?? 0;
  const query = buildQuery({ groupId: opts.groupId, limit, offset });
  const data = await requestData<AgentConversationSummaries>(
    `/agents/${agentId}/conversation-summaries${query}`,
  );
  return parsePaged(data, '/conversation-summaries');
}

// ── 时序事实 ───────────────────────────────────────────────────────
export async function getAgentFacts(
  agentId: number,
  opts: { groupId?: number; status?: string; limit?: number; offset?: number } = {},
): Promise<AgentFacts> {
  const limit = opts.limit ?? 20;
  const offset = opts.offset ?? 0;
  const query = buildQuery({
    groupId: opts.groupId,
    status: opts.status,
    limit,
    offset,
  });
  const data = await requestData<AgentFacts>(`/agents/${agentId}/facts${query}`);
  return parsePaged(data, '/facts');
}

// ── 话题线程 ───────────────────────────────────────────────────────
export async function getAgentThreads(
  agentId: number,
  opts: { groupId?: number; limit?: number; offset?: number } = {},
): Promise<AgentThreads> {
  const limit = opts.limit ?? 20;
  const offset = opts.offset ?? 0;
  const query = buildQuery({ groupId: opts.groupId, limit, offset });
  const data = await requestData<AgentThreads>(`/agents/${agentId}/threads${query}`);
  return parsePaged(data, '/threads');
}

export async function getAgentThreadDetail(
  agentId: number,
  threadId: string,
): Promise<AgentThreadDetail> {
  const data = await requestData<AgentThreadDetail>(
    `/agents/${agentId}/threads/${encodeURIComponent(threadId)}`,
  );
  if (!isPlainObject(data)) throw shapeError('/threads/:threadId');
  if (!isPlainObject(data.thread)) throw shapeError('/threads/:threadId');
  if (!Array.isArray(data.messages)) throw shapeError('/threads/:threadId');
  if (!isNumber(data.groupId)) throw shapeError('/threads/:threadId');
  return { ...(data as unknown as AgentThreadDetail), agentId };
}

// ── 原文分块 ───────────────────────────────────────────────────────
export async function getAgentMessageChunks(
  agentId: number,
  opts: { groupId?: number; status?: string; limit?: number; offset?: number } = {},
): Promise<AgentMessageChunks> {
  const limit = opts.limit ?? 20;
  const offset = opts.offset ?? 0;
  const query = buildQuery({
    groupId: opts.groupId,
    status: opts.status,
    limit,
    offset,
  });
  const data = await requestData<AgentMessageChunks>(
    `/agents/${agentId}/message-chunks${query}`,
  );
  return parsePaged(data, '/message-chunks');
}

// ── 群级长期记忆 ───────────────────────────────────────────────────
// 后端返回数组(无分页信封);分页在前端按当前筛选结果切片。
export async function getAgentMemories(
  agentId: number,
  opts: { groupId?: number; status?: string } = {},
): Promise<AgentMemoryItem[]> {
  const query = buildQuery({ groupId: opts.groupId, status: opts.status });
  const data = await requestData<AgentMemoryItem[]>(`/agents/${agentId}/memories${query}`);
  if (!Array.isArray(data)) throw shapeError('/memories');
  return data;
}
