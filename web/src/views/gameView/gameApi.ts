// game-server 客户端(互动 H5 小游戏生成 + 多轮对话修改)。与智能体页的 api.ts(rag)并行:
//   - 同一枚 agent-server-scoped token(localStorage 'agentServer.token'),鉴权零改动;
//   - Base URL 走 env 注入 + CORS 直连(dev 默认 http://localhost:3102/api);
//   - SSE 用 EventSource(不能带 header),token 走 query ?access_token=;
//   - 试玩产物是 HTML 页,iframe 加载,同样 token 走 query。
import { getToken, setToken } from '@/views/agentView/api';

export const GAME_BASE: string =
  (import.meta.env.VITE_GAME_API_BASE as string | undefined) ?? 'http://localhost:3102/api';

// ── 契约类型(game-server 尚无 proto,形状以服务端 JSON 为准)──────────
export type GameRunEventType =
  | 'run_started'
  | 'run_completed'
  | 'run_failed'
  | 'code_generated'
  | 'playlist_generated'
  | 'sandbox_launched'
  | 'verify_l1_passed'
  | 'verify_l2_passed'
  | 'verify_l3_passed'
  | 'verify_failed'
  | 'fix_applied'
  | 'fallback_baseline';

// SSE 帧的 data 是整条 run_event 行(sequenceNo/eventType/payload/createdAt)
export interface GameRunEvent {
  id: string;
  type: GameRunEventType;
  data: Record<string, unknown>;
}

export interface GameSessionSummary {
  sessionId: number;
  title: string;
  playUrl: string | null;
  updatedAt: string;
  createdAt: string;
}

export interface GameMessage {
  id: number;
  role: 'user' | 'assistant';
  content: string;
  runId: string | null;
  createdAt: string;
}

export interface GameSessionDetail {
  session: GameSessionSummary;
  messages: GameMessage[];
  latestRun: { runId: string; status: string; task: string; createdAt: string } | null;
}

// ── fetch 包装:与 api.ts 同款 ────────────────────────────────────────
// 401 处理:先静默重铸一次(复用 our-chat 会话)并重放原请求——页面停留超过
// token TTL 时无感续期;重铸也失败才清 token(retried 防无限循环)。
async function request<T>(
  path: string,
  init: RequestInit = {},
  retried = false,
): Promise<T> {
  const token = getToken();
  const headers = new Headers(init.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');

  const res = await fetch(`${GAME_BASE}${path}`, { ...init, headers });
  if (res.status === 401) {
    if (!retried) {
      try {
        const { refreshAgentToken } = await import('@/views/agentView/agentAuth');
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
  return res.json() as Promise<T>;
}

// ── 生成 / 多轮修改 ─────────────────────────────────────────────────
// 创建空会话(首次进入无会话时建默认会话并选中)
export async function createGameSession(): Promise<GameSessionSummary> {
  return request('/game/sessions', { method: 'POST' });
}

// 首轮:绑定已有会话生成(sessionId 提供)或新建会话 → {sessionId, runId}
export async function submitGameGenerate(
  prompt: string,
  sessionId?: number,
): Promise<{ sessionId: number; runId: string }> {
  return request('/game/generate', {
    method: 'POST',
    body: JSON.stringify(sessionId != null ? { prompt, sessionId } : { prompt }),
  });
}

// 多轮:追加修改指令 → {runId}(该轮执行由事件流跟踪)
export async function submitGameEdit(
  sessionId: number,
  content: string,
): Promise<{ runId: string }> {
  return request(`/game/sessions/${sessionId}/messages`, {
    method: 'POST',
    body: JSON.stringify({ content }),
  });
}

export async function listGameSessions(): Promise<GameSessionSummary[]> {
  const resp = await request<{ sessions: GameSessionSummary[] }>('/game/sessions');
  return resp.sessions ?? [];
}

export async function getGameSession(sessionId: number): Promise<GameSessionDetail> {
  return request(`/game/sessions/${sessionId}`);
}

export async function getGameRun(runId: string): Promise<Record<string, unknown>> {
  return request(`/game/runs/${runId}`);
}

// 试玩 URL(iframe 用):产物鉴权依赖 CurrentUserId,iframe 不能带 header,
// token 走 query。?t= 时间戳用于修改完成后强制刷新 iframe。
// 注意:此 URL 携带 access_token,**仅限本人页面内 iframe 使用**,严禁直接分享;
// 对外分享走 createGameShare 的公开链接(不带任何凭据)。
export function gamePlayUrl(sessionId: number, refreshAt = 0): string {
  const token = getToken();
  const qs = new URLSearchParams();
  if (token) qs.set('access_token', token);
  if (refreshAt > 0) qs.set('t', String(refreshAt));
  return `${GAME_BASE}/game/sessions/${sessionId}/play${qs.toString() ? `?${qs}` : ''}`;
}

// ── 分享(公开试玩链接,不带 access_token)────────────────────────────
// 开启/复用分享:服务端生成高熵令牌,返回公开试玩路径(免登录,按 IP 限流)。
export async function createGameShare(sessionId: number): Promise<{ shareUrl: string }> {
  return request(`/game/sessions/${sessionId}/share`, { method: 'POST' });
}

// 撤销分享:旧链接立即失效。
export async function revokeGameShare(sessionId: number): Promise<void> {
  await request(`/game/sessions/${sessionId}/share`, { method: 'DELETE' });
}

// 分享链接拼完整地址(发给别人,对方无需登录即可试玩)。
export function gameSharePlayUrl(sharePath: string): string {
  return `${GAME_BASE}${sharePath}`;
}

// ── 终端面板(服务端运行时日志;P2 接口,当前占位)─────────────────────
export interface TerminalLine {
  ts: string;
  level: 'info' | 'warn' | 'error';
  text: string;
}

// 预留:服务端运行态日志流(P2 产物服务端托管后接入)。当前返回空数组。
export async function terminalLines(sessionId: number): Promise<TerminalLine[]> {
  void sessionId;
  return [];
}

// ── run 事件流(与后端 kinds.py 同步;新增事件后两边都要加)────────────
const GAME_RUN_EVENT_TYPES: readonly GameRunEventType[] = [
  'run_started',
  'run_completed',
  'run_failed',
  'code_generated',
  'playlist_generated',
  'sandbox_launched',
  'verify_l1_passed',
  'verify_l2_passed',
  'verify_l3_passed',
  'verify_failed',
  'fix_applied',
  'fallback_baseline',
];

export function streamGameRun(
  runId: string,
  onEvent: (e: GameRunEvent) => void,
  onError?: (err: Event) => void,
): () => void {
  const token = getToken();
  const qs = new URLSearchParams();
  if (token) qs.set('access_token', token);
  const url = `${GAME_BASE}/game/runs/${runId}/stream${qs.toString() ? `?${qs}` : ''}`;
  const es = new EventSource(url, { withCredentials: false });

  const dispatch = (evtType: GameRunEventType) => (e: MessageEvent) => {
    try {
      const data = JSON.parse(e.data) as Record<string, unknown>;
      onEvent({ id: e.lastEventId || '', type: evtType, data });
    } catch { /* skip malformed */ }
  };

  for (const t of GAME_RUN_EVENT_TYPES) es.addEventListener(t, dispatch(t));
  if (onError) es.onerror = onError;
  return () => es.close();
}
