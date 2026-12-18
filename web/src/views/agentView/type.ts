// Agent 面板契约类型(与 agent-server /api/agents 接口对齐)。
//
// 旧的单助手契约(文档库/对话/主动中心/记忆/聊天索引)已随旧面板整体删除;
// 现在面板只管理「我的 Agent」:基础信息 + 要求(instructions) + 知识(文本条目/文档)。

export interface AgentUser {
  id: number;
  username: string;
  displayName: string;
  roleCode?: string;
}

export type AgentStatus = 'active' | 'pending' | 'disabled' | 'deleted';

export interface Agent {
  id: number;
  name: string;
  avatar?: string | null;
  description?: string | null;
  instructions: string;
  bizUserId?: number | null;
  status: AgentStatus;
  knowledgeBaseCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface AgentKnowledgeBaseGrant {
  kbId: number;
  name: string;
  description: string;
  permission: 'query' | string;
  updatedAt: string;
}

export interface CreateAgentInput {
  name: string;
  avatar?: string;
  description?: string;
  instructions?: string;
}

export interface UpdateAgentInput {
  name?: string;
  avatar?: string;
  description?: string;
  instructions?: string;
}

export interface AgentSummaryTreeNode {
  id: number;
  level: number;
  seqFrom: number;
  seqTo: number;
  timeFrom?: string | null;
  timeTo?: string | null;
  title: string;
  content: string;
  structured: Record<string, unknown>;
  childIds: number[];
  sourceMsgIds: number[];
  version: number;
  promptVersion: string;
  model: string;
  tokenCount: number;
  createdAt?: string | null;
  updatedAt?: string | null;
  children: AgentSummaryTreeNode[];
}

export interface AgentSummaryTreeGroup {
  groupId: number;
  conversationId: string;
  scopeId: string;
  status: string;
  nodeCount: number;
  rootCount?: number;
  maxLevel: number;
  summaryThroughSeq: number;
  summaryStatus: string;
  summaryError?: string | null;
  latestUpdatedAt?: string | null;
  tree?: AgentSummaryTreeNode[];
}

export interface AgentSummaryTrees {
  agentId: number;
  groupCount: number;
  nodeCount: number;
  groups: AgentSummaryTreeGroup[];
}

// ── 持久化记忆总览 ─────────────────────────────────────────────────────
export interface AgentMemoryGroupOverview {
  groupId: number;
  conversationId: string;
  scopeId: string;
  status: string;
  summaryNodeCount: number;
  maxLevel: number;
  summaryThroughSeq: number;
  summaryStatus: string;
  summaryCount: number;
  memoryActiveCount: number;
  memoryTotalCount: number;
  factActiveCount: number;
  factTotalCount: number;
  threadCount: number;
  chunkActiveCount: number;
  chunkStaleCount: number;
  chunkTotalCount: number;
}

export interface AgentMemoryTotals {
  summaryNodes: number;
  summaries: number;
  memoryActiveCount: number;
  memoryTotalCount: number;
  factActiveCount: number;
  factTotalCount: number;
  threads: number;
  chunkActiveCount: number;
  chunkStaleCount: number;
  chunkTotalCount: number;
}

export interface AgentMemoryOverview {
  agentId: number;
  groupCount: number;
  groups: AgentMemoryGroupOverview[];
  totals: AgentMemoryTotals;
}

// ── 会话滚动摘要 ───────────────────────────────────────────────────────
export interface AgentConversationSummary {
  id: number;
  groupId: number;
  conversationId: string;
  summary: string;
  summarizedFromSeq: number;
  summarizedThroughSeq: number;
  messageCount: number;
  promptVersion: string;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface AgentConversationSummaries {
  agentId: number;
  total: number;
  limit: number;
  offset: number;
  items: AgentConversationSummary[];
}

// ── 群级长期记忆 ───────────────────────────────────────────────────────
export type AgentMemoryStatus = 'active' | 'superseded' | 'forgotten' | string;

export interface AgentMemoryItem {
  id: number;
  groupId: number;
  content: string;
  status: AgentMemoryStatus;
  statusReason?: string | null;
  sourceKind: 'owner' | 'llm' | string;
  sourceServerMsgId?: string | null;
  sourceSeq?: number | null;
  createdByBizUserId?: number | null;
  deactivatedByBizUserId?: number | null;
  deactivatedAt?: string | null;
  supersededById?: number | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  lastConfirmedAt?: string | null;
}

// ── 时序事实 ───────────────────────────────────────────────────────────
export type AgentFactStatus = 'active' | 'disputed' | 'superseded' | string;

export interface AgentFactItem {
  id: number;
  groupId: number;
  conversationId: string;
  agentId: number | null;
  factType: string;
  canonicalText: string;
  subject?: string | null;
  predicate?: string | null;
  object?: string | null;
  validFrom?: string | null;
  validTo?: string | null;
  recordedAt?: string | null;
  sourceSeqFrom?: number | null;
  sourceSeqTo?: number | null;
  sourceMsgIds: number[];
  confidence?: number | null;
  status: AgentFactStatus;
  ownerProtected: boolean;
  createdByKind?: string | null;
  supersedesId?: number | null;
  supersededById?: number | null;
  promptVersion?: string | null;
  model?: string | null;
  lastConfirmedAt?: string | null;
  meta?: Record<string, unknown> | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface AgentFacts {
  agentId: number;
  total: number;
  limit: number;
  offset: number;
  items: AgentFactItem[];
}

// ── 话题线程 ───────────────────────────────────────────────────────────
// 线程 id 是字符串主键（如 "t_group_110_7"）；participants 是用户 id 数字数组。
export interface AgentThreadItem {
  id: string;
  groupId: number;
  conversationId: string;
  scopeId: string;
  title: string;
  topicTags: string[];
  participants: number[];
  seqFrom: number;
  seqTo: number;
  timeFrom?: string | null;
  timeTo?: string | null;
  status: string;
  summary: string;
  structured: Record<string, unknown>;
  version: number;
  messageCount: number;
  updatedAt?: string | null;
}

export interface AgentThreads {
  agentId: number;
  total: number;
  limit: number;
  offset: number;
  items: AgentThreadItem[];
}

export interface AgentThreadMessage {
  id: number;
  threadId: string;
  msgId: number;
  seq: number;
  weight: number;
  relationReason: string | null;
  confidence: number | null;
  createdAt?: string | null;
}

export interface AgentThreadDetail {
  agentId: number;
  groupId: number;
  thread: AgentThreadItem;
  messages: AgentThreadMessage[];
}

// ── 原文分块 ───────────────────────────────────────────────────────────
export type AgentChunkStatus = 'active' | 'stale' | string;

export interface AgentMessageChunk {
  id: number;
  chunkId: string;
  groupId: number;
  conversationId: string;
  seqFrom: number;
  seqTo: number;
  msgIds: number[];
  partIndex: number;
  parentMsgId?: number | null;
  content: string;
  contentHash: string;
  tokenCount: number;
  timeFrom?: string | null;
  timeTo?: string | null;
  senderIds: number[];
  msgTypes: string[];
  threadId?: string | null;
  importance?: number | null;
  chunkerVersion: number;
  status: AgentChunkStatus;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface AgentMessageChunks {
  agentId: number;
  total: number;
  limit: number;
  offset: number;
  items: AgentMessageChunk[];
}
