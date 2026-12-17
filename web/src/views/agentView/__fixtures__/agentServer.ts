// agent-server 真实响应样本(契约层 fixture)。
//
// 约定:
//   - 这里的常量形状对齐设计文档 §5.1 的 /agents 与 /knowledge 接口;
//   - 所有测试 mock 从本文件 import,TS 类型用 satisfies 校验,契约漂移编译期暴露;
//   - 服务端字段变化时只改这里一处。

import type { Agent, AgentUser } from '../type';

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
  knowledgeBaseCount: 2,
  createdAt: '2026-12-15T08:00:00.000Z',
  updatedAt: '2026-12-15T08:00:00.000Z',
} satisfies Agent;

export const agentPendingFixture = {
  ...agentFixture,
  id: 12,
  name: '开通中的 Agent',
  bizUserId: null,
  status: 'pending',
  knowledgeBaseCount: 0,
} satisfies Agent;
