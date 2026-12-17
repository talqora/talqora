// 知识库域类型(知识库/内容/历史/对话)。Agent 相关类型在 views/agentView/type.ts。

export interface KnowledgeBase {
  id: number;
  name: string;
  description: string;
  itemCount: number;
  docCount: number;
  chunkCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeBaseCreateInput {
  name: string;
  description?: string;
}

export interface KnowledgeBaseUpdateInput {
  name?: string;
  description?: string;
}

export type KnowledgeItemStatus = 'pending' | 'ready' | 'failed';

export interface KnowledgeItem {
  id: number;
  kbId: number;
  title: string;
  content: string;
  status: KnowledgeItemStatus;
  errorMsg?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type KnowledgeDocumentStatus = 'queued' | 'processing' | 'ready' | 'failed';

export interface KnowledgeDocument {
  id: number;
  kbId: number;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  status: KnowledgeDocumentStatus;
  errorMsg?: string | null;
  chunkCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeOverview {
  items: KnowledgeItem[];
  documents: KnowledgeDocument[];
}

export interface KnowledgeEvent {
  id: number;
  kbId: number;
  action: string;
  targetType: 'text' | 'document' | string;
  targetId?: number | null;
  title: string;
  detail?: string | null;
  data: Record<string, unknown>;
  createdAt: string;
}

export interface KnowledgeHistory {
  items: KnowledgeEvent[];
  hasMore: boolean;
  nextBeforeId?: number | null;
}

export interface KnowledgeChatCitation {
  kbId: number;
  kbName: string;
  title: string;
  chunkId: number;
  score: number;
  excerpt: string;
}

export type KnowledgeChatMode = 'all' | 'kb' | 'agent';

export interface KnowledgeChatMessage {
  role: 'user' | 'assistant';
  content: string;
  citations?: KnowledgeChatCitation[];
}

export interface KnowledgeChatInput {
  mode: KnowledgeChatMode;
  kbId?: number;
  agentId?: number;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
}

export interface KnowledgeChatResponse {
  answer: string;
  citations: KnowledgeChatCitation[];
}
