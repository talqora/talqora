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
