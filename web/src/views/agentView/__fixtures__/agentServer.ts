// agent-server 真实响应样本(契约层 fixture)。
//
// 约定:
//   - 这里的常量形状对齐设计文档 §5.1 的 /agents 与 /knowledge 接口;
//   - 所有测试 mock 从本文件 import,TS 类型用 satisfies 校验,契约漂移编译期暴露;
//   - 服务端字段变化时只改这里一处。

import type {
  Agent,
  AgentDocument,
  AgentKnowledge,
  AgentKnowledgeEvent,
  AgentKnowledgeHistory,
  AgentKnowledgeItem,
  AgentUser,
} from '../type';

// ── GET /auth/me 响应(裸 payload,无信封)───────────────────────────
export const authMeFixture = {
  id: 1,
  username: 'alice',
  displayName: 'Alice',
  roleCode: 'user',
} satisfies AgentUser;

// ── Agent ──────────────────────────────────────────────────────────
export const agentFixture = {
  id: 11,
  name: '客服小助手',
  avatar: '🤖',
  description: '回答群内常见问题',
  instructions: '你是群里的客服助手，只依据参考资料简短回答。',
  bizUserId: 20001,
  status: 'active',
  knowledgeCount: 2,
  createdAt: '2026-12-15T08:00:00.000Z',
  updatedAt: '2026-12-15T08:00:00.000Z',
} satisfies Agent;

export const agentPendingFixture = {
  ...agentFixture,
  id: 12,
  name: '开通中的 Agent',
  bizUserId: null,
  status: 'pending',
  knowledgeCount: 0,
} satisfies Agent;

// ── 文本知识条目 ────────────────────────────────────────────────────
export const knowledgeItemReadyFixture = {
  id: 101,
  title: '退换货政策',
  content: '签收后 7 天内可无理由退换货。',
  status: 'ready',
  errorMsg: null,
  createdAt: '2026-12-15T08:10:00.000Z',
  updatedAt: '2026-12-15T08:10:00.000Z',
} satisfies AgentKnowledgeItem;

export const knowledgeItemFailedFixture = {
  ...knowledgeItemReadyFixture,
  id: 102,
  title: '向量化失败的条目',
  status: 'failed',
  errorMsg: 'embedding service unavailable',
} satisfies AgentKnowledgeItem;

// ── 知识文档 ────────────────────────────────────────────────────────
export const documentReadyFixture = {
  id: 7,
  filename: 'spec.pdf',
  mimeType: 'application/pdf',
  sizeBytes: 12_345,
  status: 'ready',
  errorMsg: null,
  chunkCount: 8,
  createdAt: '2026-12-15T08:20:00.000Z',
  updatedAt: '2026-12-15T08:20:00.000Z',
} satisfies AgentDocument;

export const documentProcessingFixture = {
  ...documentReadyFixture,
  id: 8,
  filename: 'in-progress.md',
  status: 'processing',
  chunkCount: 0,
} satisfies AgentDocument;

export const documentFailedFixture = {
  ...documentReadyFixture,
  id: 9,
  filename: 'busted.docx',
  status: 'failed',
  errorMsg: '解析器抛了 UnsupportedEncodingException',
  chunkCount: 0,
} satisfies AgentDocument;

export const knowledgeFixture = {
  items: [knowledgeItemReadyFixture],
  documents: [documentReadyFixture],
} satisfies AgentKnowledge;

// ── 知识变更历史 ────────────────────────────────────────────────────
export const knowledgeEventCreatedFixture = {
  id: 501,
  agentId: agentFixture.id,
  action: 'item_created',
  targetType: 'text',
  targetId: knowledgeItemReadyFixture.id,
  title: knowledgeItemReadyFixture.title,
  detail: null,
  data: {
    title: knowledgeItemReadyFixture.title,
    content: knowledgeItemReadyFixture.content,
    status: 'ready',
    errorMsg: null,
    charCount: knowledgeItemReadyFixture.content.length,
  },
  createdAt: '2026-12-15T08:10:00.000Z',
} satisfies AgentKnowledgeEvent;

export const knowledgeEventDocReadyFixture = {
  id: 500,
  agentId: agentFixture.id,
  action: 'document_ready',
  targetType: 'document',
  targetId: documentReadyFixture.id,
  title: documentReadyFixture.filename,
  detail: null,
  data: {
    filename: documentReadyFixture.filename,
    mimeType: documentReadyFixture.mimeType,
    sizeBytes: documentReadyFixture.sizeBytes,
    status: 'ready',
    chunkCount: documentReadyFixture.chunkCount,
  },
  createdAt: '2026-12-15T08:20:10.000Z',
} satisfies AgentKnowledgeEvent;

export const knowledgeHistoryFixture = {
  items: [knowledgeEventCreatedFixture, knowledgeEventDocReadyFixture],
  hasMore: false,
  nextBeforeId: null,
} satisfies AgentKnowledgeHistory;
