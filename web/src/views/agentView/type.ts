// agent 契约类型来自 agent-server 发布的类型包(权威是 agent-server 的 proto,本端只消费)。
// 不再从 our-chat 本地 gen 引入——agent 域已从本仓 proto 移除,统一由 agent-server 维护。
import type { Citation, RunEvent } from '@talqora/agent-contracts';

export type {
  AgentUser,
  AgentDocument,
  UploadDocResp,
  Citation,
  AgentMessage,
  AgentConversation,
  AgentRunDetail,
  RunEvent,
  RunEventRow,
  AgentRun,
  ChatDoneEvent,
  UnifiedChatReq,
  ChatRunCreatedEvent,
} from '@talqora/agent-contracts';

export type DocStatus =
  | 'uploaded'
  | 'parsing'
  | 'chunking'
  | 'embedding'
  | 'ready'
  | 'failed';

export type MessageRole = 'user' | 'assistant' | 'system';

export type RunStatus = 'queued' | 'running' | 'completed' | 'failed';

// 统一入口 /api/chat 的 SSE 事件(前端归一形状):
//   token        — fast path 逐字(直答)
//   done         — fast path 完成(messageId + 引用)
//   run_created  — agent path 首帧(告知 runId)
//   run_event    — agent path 的 run 事件(tool_called/tool_result/final_answer/
//                  run_completed/run_failed…),evt.data 是整条 run_event 行
//   error        — 出错收尾
export type UnifiedChatEvent =
  | { type: 'token'; value: string }
  | { type: 'done'; messageId: number; citations: Citation[] }
  | { type: 'run_created'; runId: string }
  | { type: 'run_event'; evt: RunEvent }
  | { type: 'error'; message: string };

// Run 事件类型(SSE event 名):run 生命周期 + agent 工具调用 + 摄取步骤
export type RunEventType =
  | 'run_started'
  | 'run_completed'
  | 'run_failed'
  | 'progress'
  | 'tool_called'
  | 'tool_result'
  | 'final_answer'
  | 'ingestion_parsed'
  | 'ingestion_chunked'
  | 'ingestion_embedded';

// ── 主动中心(proactive)─────────────────────────────────────────────
export interface ProactiveDraft {
  id: number;
  conversationId: string;
  contextMsgId?: string;
  content: string;
  status: string;
  createdAt: string;
}

export interface AutoReplyGroup {
  groupId: string;
  name?: string;
}

export interface ProactiveSettings {
  proactiveEnabled: boolean;
  dailyRemindLimit: number;
  autoReplyGroups: AutoReplyGroup[];
}

// ── 记忆管理(memory)────────────────────────────────────────────────
export type MemoryKind = 'facts' | 'episodic' | 'correction';

export interface MemoryItem {
  id: number;
  kind: MemoryKind;
  content: string;
  confidence: number;
  // 后端返回 JSON 对象(如 {kind:'feedback'} / {conversationId:N}),不是字符串
  sourceRef?: { conversationId?: number } & Record<string, unknown>;
  createdAt: string;
}

export interface AgentProfile {
  facts: string[];
  preferences: string[] | string[];
}
