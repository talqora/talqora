// api.ts 单元测试(「我的 Agent」面板 API 客户端)。覆盖:
//   1. token 管理 — setToken/getToken 持久化
//   2. request 包装 — Authorization/Content-Type/401 重铸后清 token/非 2xx/204
//   3. { success, data } 信封解包与裸 payload 兼容
//   4. Agent CRUD 路径与方法
//   5. Agent 知识:列表 / 文本条目增改删 / 文档上传(multipart)/ 查询 / 删除
//
// 设计原则:vi.stubGlobal('fetch', mock) 隔离网络,localStorage 走 happy-dom 真实实现;
// mock 数据从 __fixtures__/agentServer.ts 派生,契约漂移由 TS 类型层捕获。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BASE,
  agentMe,
  createAgent,
  createKnowledgeItem,
  deleteAgent,
  deleteAgentDocument,
  deleteKnowledgeItem,
  disableAgent,
  enableAgent,
  getAgentDocument,
  getAgentKnowledge,
  getKnowledgeHistory,
  getToken,
  listAgents,
  setToken,
  updateAgent,
  updateKnowledgeItem,
  uploadAgentDocument,
} from './api';
import {
  agentFixture,
  agentPendingFixture,
  authMeFixture,
  documentReadyFixture,
  knowledgeFixture,
  knowledgeHistoryFixture,
  knowledgeItemReadyFixture,
} from './__fixtures__/agentServer';

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const okEnvelope = <T,>(data: T) => jsonResponse({ success: true, data });

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

// ── token 管理 ───────────────────────────────────────────────────────
describe('token storage', () => {
  it('setToken 写入,getToken 读回', () => {
    expect(getToken()).toBeNull();
    setToken('abc123');
    expect(getToken()).toBe('abc123');
  });

  it('setToken(null) 清除', () => {
    setToken('x');
    setToken(null);
    expect(getToken()).toBeNull();
  });
});

// ── request 包装 ────────────────────────────────────────────────────
describe('request()', () => {
  beforeEach(() => {
    setToken('TEST_TOKEN');
  });

  it('GET 自动加 Authorization Bearer,并解包 { success, data }', async () => {
    const mock = vi.fn().mockResolvedValue(okEnvelope([agentFixture]));
    vi.stubGlobal('fetch', mock);

    const agents = await listAgents();

    expect(agents).toEqual([agentFixture]);
    expect(mock).toHaveBeenCalledTimes(1);
    const [url, init] = mock.mock.calls[0];
    expect(url).toBe(`${BASE}/agents`);
    expect((init.headers as Headers).get('Authorization')).toBe('Bearer TEST_TOKEN');
  });

  it('兼容裸数组 payload(无信封)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse([agentFixture])));
    await expect(listAgents()).resolves.toEqual([agentFixture]);
  });

  it('agentMe 读取裸 AgentUser payload', async () => {
    const mock = vi.fn().mockResolvedValue(jsonResponse(authMeFixture));
    vi.stubGlobal('fetch', mock);

    await expect(agentMe()).resolves.toEqual(authMeFixture);
    expect(mock.mock.calls[0][0]).toBe(`${BASE}/auth/me`);
  });

  it('POST JSON 自动加 Content-Type + Bearer', async () => {
    const mock = vi.fn().mockResolvedValue(okEnvelope(agentFixture));
    vi.stubGlobal('fetch', mock);

    await createAgent({ name: agentFixture.name, instructions: agentFixture.instructions });

    const [url, init] = mock.mock.calls[0];
    expect(url).toBe(`${BASE}/agents`);
    expect((init.headers as Headers).get('Content-Type')).toBe('application/json');
    expect((init.headers as Headers).get('Authorization')).toBe('Bearer TEST_TOKEN');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      name: agentFixture.name,
      instructions: agentFixture.instructions,
    });
  });

  it('信封 success=false 抛出服务端 message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse({ success: false, message: '名称已存在' }, 200)),
    );
    await expect(listAgents()).rejects.toThrow('名称已存在');
  });

  it('401 清 token 并抛 unauthorized', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 401 })));
    await expect(listAgents()).rejects.toThrow('unauthorized');
    expect(getToken()).toBeNull();
  });

  it('非 2xx 非 401 抛带状态码的错', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('boom', { status: 500 })));
    await expect(listAgents()).rejects.toThrow(/HTTP 500.*boom/);
    expect(getToken()).toBe('TEST_TOKEN');
  });

  it('204 返回 undefined,不解析 body', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })));
    await expect(deleteAgent(agentFixture.id)).resolves.toBeUndefined();
  });
});

// ── Agent CRUD ──────────────────────────────────────────────────────
describe('agents API', () => {
  beforeEach(() => {
    setToken('T');
  });

  it('updateAgent PUT /agents/:id', async () => {
    const mock = vi.fn().mockResolvedValue(okEnvelope(agentFixture));
    vi.stubGlobal('fetch', mock);

    await updateAgent(agentFixture.id, { name: '新名字' });

    const [url, init] = mock.mock.calls[0];
    expect(url).toBe(`${BASE}/agents/${agentFixture.id}`);
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({ name: '新名字' });
  });

  it('enableAgent POST /agents/:id/enable', async () => {
    const mock = vi.fn().mockResolvedValue(okEnvelope({ ...agentFixture, status: 'active' }));
    vi.stubGlobal('fetch', mock);

    await enableAgent(agentFixture.id);

    const [url, init] = mock.mock.calls[0];
    expect(url).toBe(`${BASE}/agents/${agentFixture.id}/enable`);
    expect(init.method).toBe('POST');
  });

  it('disableAgent POST /agents/:id/disable', async () => {
    const mock = vi.fn().mockResolvedValue(okEnvelope({ ...agentFixture, status: 'disabled' }));
    vi.stubGlobal('fetch', mock);

    const res = await disableAgent(agentFixture.id);

    expect(res.status).toBe('disabled');
    const [url, init] = mock.mock.calls[0];
    expect(url).toBe(`${BASE}/agents/${agentFixture.id}/disable`);
    expect(init.method).toBe('POST');
  });

  it('deleteAgent DELETE /agents/:id', async () => {
    const mock = vi.fn().mockResolvedValue(jsonResponse({ success: true }));
    vi.stubGlobal('fetch', mock);

    await deleteAgent(agentFixture.id);

    const [url, init] = mock.mock.calls[0];
    expect(url).toBe(`${BASE}/agents/${agentFixture.id}`);
    expect(init.method).toBe('DELETE');
  });
});

// ── Agent 知识库 ────────────────────────────────────────────────────
describe('knowledge API', () => {
  beforeEach(() => {
    setToken('T');
  });

  it('getAgentKnowledge GET /agents/:id/knowledge 解包 items/documents', async () => {
    const mock = vi.fn().mockResolvedValue(okEnvelope(knowledgeFixture));
    vi.stubGlobal('fetch', mock);

    const res = await getAgentKnowledge(agentFixture.id);

    expect(res).toEqual(knowledgeFixture);
    expect(mock.mock.calls[0][0]).toBe(`${BASE}/agents/${agentFixture.id}/knowledge`);
  });

  it('getAgentKnowledge 字段缺失时归一为空数组', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okEnvelope({})));
    await expect(getAgentKnowledge(agentFixture.id)).resolves.toEqual({ items: [], documents: [] });
  });

  it('createKnowledgeItem POST /agents/:id/knowledge/items', async () => {
    const mock = vi.fn().mockResolvedValue(okEnvelope(knowledgeItemReadyFixture));
    vi.stubGlobal('fetch', mock);

    const item = await createKnowledgeItem(agentFixture.id, {
      title: knowledgeItemReadyFixture.title,
      content: knowledgeItemReadyFixture.content,
    });

    expect(item).toEqual(knowledgeItemReadyFixture);
    const [url, init] = mock.mock.calls[0];
    expect(url).toBe(`${BASE}/agents/${agentFixture.id}/knowledge/items`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      title: knowledgeItemReadyFixture.title,
      content: knowledgeItemReadyFixture.content,
    });
  });

  it('updateKnowledgeItem PUT /agents/:id/knowledge/items/:itemId', async () => {
    const mock = vi.fn().mockResolvedValue(okEnvelope(knowledgeItemReadyFixture));
    vi.stubGlobal('fetch', mock);

    await updateKnowledgeItem(agentFixture.id, 101, { content: '新内容' });

    const [url, init] = mock.mock.calls[0];
    expect(url).toBe(`${BASE}/agents/${agentFixture.id}/knowledge/items/101`);
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({ content: '新内容' });
  });

  it('deleteKnowledgeItem DELETE /agents/:id/knowledge/items/:itemId', async () => {
    const mock = vi.fn().mockResolvedValue(jsonResponse({ success: true }));
    vi.stubGlobal('fetch', mock);

    await deleteKnowledgeItem(agentFixture.id, 101);

    const [url, init] = mock.mock.calls[0];
    expect(url).toBe(`${BASE}/agents/${agentFixture.id}/knowledge/items/101`);
    expect(init.method).toBe('DELETE');
  });

  it('uploadAgentDocument 用 multipart FormData 上传并返回 documentId', async () => {
    const mock = vi.fn().mockResolvedValue(okEnvelope({ documentId: 7 }));
    vi.stubGlobal('fetch', mock);

    const file = new File(['hello'], 'spec.pdf', { type: 'application/pdf' });
    const docId = await uploadAgentDocument(agentFixture.id, file);

    expect(docId).toBe(7);
    const [url, init] = mock.mock.calls[0];
    expect(url).toBe(`${BASE}/agents/${agentFixture.id}/knowledge/documents`);
    expect(init.method).toBe('POST');
    expect(init.body).toBeInstanceOf(FormData);
    // FormData 请求不强制注入 Content-Type(由浏览器带 boundary)
    expect((init.headers as Headers).has('Content-Type')).toBe(false);
  });

  it('uploadAgentDocument 兼容 { id } 响应', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okEnvelope({ id: 9 })));
    const file = new File(['x'], 'a.md', { type: 'text/markdown' });
    await expect(uploadAgentDocument(agentFixture.id, file)).resolves.toBe(9);
  });

  it('uploadAgentDocument 响应缺 id 时抛错', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okEnvelope({})));
    const file = new File(['x'], 'a.md', { type: 'text/markdown' });
    await expect(uploadAgentDocument(agentFixture.id, file)).rejects.toThrow(/documentId/);
  });

  it('getAgentDocument GET /agents/:id/knowledge/documents/:docId', async () => {
    const mock = vi.fn().mockResolvedValue(okEnvelope(documentReadyFixture));
    vi.stubGlobal('fetch', mock);

    await expect(getAgentDocument(agentFixture.id, 7)).resolves.toEqual(documentReadyFixture);
    expect(mock.mock.calls[0][0]).toBe(
      `${BASE}/agents/${agentFixture.id}/knowledge/documents/7`,
    );
  });

  it('deleteAgentDocument DELETE /agents/:id/knowledge/documents/:docId', async () => {
    const mock = vi.fn().mockResolvedValue(jsonResponse({ success: true }));
    vi.stubGlobal('fetch', mock);

    await deleteAgentDocument(agentFixture.id, 7);

    const [url, init] = mock.mock.calls[0];
    expect(url).toBe(`${BASE}/agents/${agentFixture.id}/knowledge/documents/7`);
    expect(init.method).toBe('DELETE');
  });

  it('getKnowledgeHistory GET /agents/:id/knowledge/history 支持分页参数', async () => {
    const mock = vi.fn().mockResolvedValue(okEnvelope(knowledgeHistoryFixture));
    vi.stubGlobal('fetch', mock);

    const res = await getKnowledgeHistory(agentFixture.id, { limit: 50, beforeId: 500 });

    expect(res).toEqual(knowledgeHistoryFixture);
    expect(mock.mock.calls[0][0]).toBe(
      `${BASE}/agents/${agentFixture.id}/knowledge/history?limit=50&beforeId=500`,
    );
  });

  it('getKnowledgeHistory 字段缺失时归一为空历史', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okEnvelope({})));
    await expect(getKnowledgeHistory(agentFixture.id)).resolves.toEqual({
      items: [],
      hasMore: false,
      nextBeforeId: null,
    });
  });
});

// agentPendingFixture 仅用于保证 fixture 形状可用;此处顺带校验 status 契约可读
it('pending Agent fixture 形状', () => {
  expect(agentPendingFixture.status).toBe('pending');
});
