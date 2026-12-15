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
  AgentDocument,
  AgentKnowledge,
  AgentKnowledgeEvent,
  AgentKnowledgeHistory,
  AgentKnowledgeItem,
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
async function requestData<T>(path: string, init: RequestInit = {}): Promise<T> {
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

// ── Agent 知识库 ────────────────────────────────────────────────────
export async function getAgentKnowledge(agentId: number): Promise<AgentKnowledge> {
  const data = await requestData<Partial<AgentKnowledge>>(`/agents/${agentId}/knowledge`);
  return {
    items: Array.isArray(data?.items) ? data.items : [],
    documents: Array.isArray(data?.documents) ? data.documents : [],
  };
}

export async function createKnowledgeItem(
  agentId: number,
  body: { title?: string; content: string },
): Promise<AgentKnowledgeItem> {
  return requestData<AgentKnowledgeItem>(`/agents/${agentId}/knowledge/items`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function updateKnowledgeItem(
  agentId: number,
  itemId: number,
  body: { title?: string; content?: string },
): Promise<AgentKnowledgeItem> {
  return requestData<AgentKnowledgeItem>(`/agents/${agentId}/knowledge/items/${itemId}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  });
}

export async function deleteKnowledgeItem(agentId: number, itemId: number): Promise<void> {
  await requestData<void>(`/agents/${agentId}/knowledge/items/${itemId}`, { method: 'DELETE' });
}

// 文档上传走 multipart file;兼容后端返回 {documentId} 或 {id}。
export async function uploadAgentDocument(agentId: number, file: File): Promise<number> {
  const form = new FormData();
  form.append('file', file);
  const data = await requestData<{ documentId?: number; id?: number }>(
    `/agents/${agentId}/knowledge/documents`,
    { method: 'POST', body: form },
  );
  const docId = data?.documentId ?? data?.id;
  if (typeof docId !== 'number') throw new Error('upload response missing documentId');
  return docId;
}

export async function getAgentDocument(agentId: number, documentId: number): Promise<AgentDocument> {
  return requestData<AgentDocument>(
    `/agents/${agentId}/knowledge/documents/${documentId}`,
  );
}

export async function deleteAgentDocument(agentId: number, documentId: number): Promise<void> {
  await requestData<void>(`/agents/${agentId}/knowledge/documents/${documentId}`, {
    method: 'DELETE',
  });
}

export async function getKnowledgeHistory(
  agentId: number,
  options: { limit?: number; beforeId?: number } = {},
): Promise<AgentKnowledgeHistory> {
  const params = new URLSearchParams();
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  if (options.beforeId !== undefined) params.set('beforeId', String(options.beforeId));
  const query = params.toString();
  const data = await requestData<Partial<AgentKnowledgeHistory>>(
    `/agents/${agentId}/knowledge/history${query ? `?${query}` : ''}`,
  );
  return {
    items: Array.isArray(data?.items)
      ? (data.items as AgentKnowledgeEvent[])
      : [],
    hasMore: Boolean(data?.hasMore),
    nextBeforeId:
      typeof data?.nextBeforeId === 'number' ? data.nextBeforeId : null,
  };
}
