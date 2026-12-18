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
  deleteAgent,
  disableAgent,
  enableAgent,
  getAgentConversationSummaries,
  getAgentFacts,
  getAgentKnowledgeBases,
  getAgentMemories,
  getAgentMemoryOverview,
  getAgentMessageChunks,
  getAgentSummaryTrees,
  getAgentThreadDetail,
  getAgentThreads,
  getToken,
  listAgents,
  setToken,
  updateAgent,
  updateAgentKnowledgeBases,
} from './api';
import {
  agentFixture,
  agentPendingFixture,
  authMeFixture,
  conversationSummariesFixture,
  factsFixture,
  memoriesFixture,
  memoryOverviewFixture,
  chunksFixture,
  summaryTreesFixture,
  threadDetailFixture,
  threadsFixture,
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

// ── Agent 知识库授权 ────────────────────────────────────────────────
describe('agent knowledge access API', () => {
  beforeEach(() => {
    setToken('TEST_TOKEN');
  });

  it('getAgentKnowledgeBases GET /agents/:id/knowledge-bases', async () => {
    const grants = [
      {
        kbId: 3,
        name: '研发规范',
        description: '团队规范',
        permission: 'query',
        updatedAt: '2026-12-15T08:00:00.000Z',
      },
    ];
    const mock = vi.fn().mockResolvedValue(okEnvelope(grants));
    vi.stubGlobal('fetch', mock);
    await expect(getAgentKnowledgeBases(11)).resolves.toEqual(grants);
    expect(mock.mock.calls[0][0]).toBe(`${BASE}/agents/11/knowledge-bases`);
  });

  it('updateAgentKnowledgeBases PUT /agents/:id/knowledge-bases items(permission=query)', async () => {
    const mock = vi.fn().mockResolvedValue(okEnvelope([]));
    vi.stubGlobal('fetch', mock);
    await updateAgentKnowledgeBases(11, [3, 5]);
    const [url, init] = mock.mock.calls[0];
    expect(url).toBe(`${BASE}/agents/11/knowledge-bases`);
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body as string)).toEqual({
      items: [
        { kbId: 3, permission: 'query' },
        { kbId: 5, permission: 'query' },
      ],
    });
  });
});

// agentPendingFixture 仅用于保证 fixture 形状可用;此处顺带校验 status 契约可读
it('getAgentSummaryTrees GET /agents/:id/summary-trees(列表/按群详情)', async () => {
  const mock = vi.fn().mockImplementation(async () => okEnvelope(summaryTreesFixture));
  vi.stubGlobal('fetch', mock);

  const trees = await getAgentSummaryTrees(agentFixture.id);
  const detail = await getAgentSummaryTrees(agentFixture.id, 251);

  expect(mock.mock.calls[0][0]).toBe(`${BASE}/agents/${agentFixture.id}/summary-trees`);
  expect(mock.mock.calls[0][1].method).toBeUndefined();
  expect(trees).toEqual(summaryTreesFixture);
  expect(mock.mock.calls[1][0]).toBe(`${BASE}/agents/${agentFixture.id}/summary-trees?groupId=251`);
  expect(detail).toEqual(summaryTreesFixture);
});

it('getAgentSummaryTrees 畸形响应(groups 非数组/缺计数)抛错，不再静默返回空 groups', async () => {
  const bad: unknown[] = [{}, { groups: 'nope', groupCount: 0, nodeCount: 0 }, { groups: [] }];
  for (const payload of bad) {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okEnvelope(payload)));
    await expect(getAgentSummaryTrees(agentFixture.id)).rejects.toThrow(
      /记忆接口响应格式异常: \/summary-trees/,
    );
  }
});

it('pending Agent fixture 形状', () => {
  expect(agentPendingFixture.status).toBe('pending');
});

// ── 持久化记忆 API ──────────────────────────────────────────────────
describe('agent memory API', () => {
  beforeEach(() => {
    setToken('TEST_TOKEN');
  });

  it('getAgentMemoryOverview GET /agents/:id/memory-overview，合法响应原样解析', async () => {
    const mock = vi.fn().mockResolvedValue(okEnvelope(memoryOverviewFixture));
    vi.stubGlobal('fetch', mock);

    await expect(getAgentMemoryOverview(11)).resolves.toEqual(memoryOverviewFixture);
    expect(mock.mock.calls[0][0]).toBe(`${BASE}/agents/11/memory-overview`);
  });

  it('getAgentMemoryOverview 畸形响应(空对象/缺 totals/缺计数/groups 元素无 groupId)直接抛错', async () => {
    const bad: unknown[] = [
      {},
      { ...memoryOverviewFixture, groups: 'nope' },
      { ...memoryOverviewFixture, groupCount: undefined },
      { ...memoryOverviewFixture, totals: undefined },
      { ...memoryOverviewFixture, totals: { ...memoryOverviewFixture.totals, threads: undefined } },
      { ...memoryOverviewFixture, groups: [{ conversationId: 'no_group_id' }] },
    ];
    for (const payload of bad) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okEnvelope(payload)));
      await expect(getAgentMemoryOverview(11)).rejects.toThrow(/记忆接口响应格式异常/);
    }
  });

  it('getAgentConversationSummaries GET /agents/:id/conversation-summaries 带 groupId/limit/offset', async () => {
    const mock = vi.fn().mockResolvedValue(okEnvelope(conversationSummariesFixture));
    vi.stubGlobal('fetch', mock);

    const res = await getAgentConversationSummaries(11, { groupId: 250, limit: 20, offset: 40 });
    expect(res).toEqual(conversationSummariesFixture);
    expect(mock.mock.calls[0][0]).toBe(
      `${BASE}/agents/11/conversation-summaries?groupId=250&limit=20&offset=40`,
    );
  });

  it('getAgentConversationSummaries 默认 limit=20 offset=0；畸形响应(缺 items/缺 total)抛错', async () => {
    const mock = vi.fn().mockResolvedValue(
      okEnvelope({ agentId: 11, total: 0, limit: 20, offset: 0, items: [] }),
    );
    vi.stubGlobal('fetch', mock);
    const res = await getAgentConversationSummaries(11);
    expect(mock.mock.calls[0][0]).toBe(`${BASE}/agents/11/conversation-summaries?limit=20&offset=0`);
    expect(res.items).toEqual([]);
    expect(res.total).toBe(0);

    // 缺 items / 非数组 / 缺 total / 缺 limit / 缺 offset 都不得伪装成空数据
    const bad: unknown[] = [
      {},
      { agentId: 11, total: 0, limit: 20, offset: 0 },
      { agentId: 11, items: 'nope', total: 0, limit: 20, offset: 0 },
      { agentId: 11, items: [], limit: 20, offset: 0 },
      { agentId: 11, items: [], total: 0, offset: 0 },
      { agentId: 11, items: [], total: 0, limit: 20 },
      { success: true },
      undefined,
    ];
    for (const payload of bad) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okEnvelope(payload)));
      await expect(getAgentConversationSummaries(11)).rejects.toThrow(/记忆接口响应格式异常/);
    }
  });

  it('分页接口(facts/threads/chunks)畸形响应同样抛错，不返回 0 条空数据', async () => {
    const cases: Array<[() => Promise<unknown>, RegExp]> = [
      [() => getAgentFacts(11), /记忆接口响应格式异常: \/facts/],
      [() => getAgentThreads(11), /记忆接口响应格式异常: \/threads/],
      [() => getAgentMessageChunks(11), /记忆接口响应格式异常: \/message-chunks/],
    ];
    for (const [call, pattern] of cases) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okEnvelope({})));
      await expect(call()).rejects.toThrow(pattern);
    }
  });

  it('getAgentFacts GET /agents/:id/facts 带 groupId/status/limit/offset', async () => {
    const mock = vi.fn().mockResolvedValue(okEnvelope(factsFixture));
    vi.stubGlobal('fetch', mock);

    const res = await getAgentFacts(11, { groupId: 250, status: 'active', limit: 10, offset: 5 });
    expect(res).toEqual(factsFixture);
    expect(mock.mock.calls[0][0]).toBe(
      `${BASE}/agents/11/facts?groupId=250&status=active&limit=10&offset=5`,
    );
  });

  it('getAgentThreads GET /agents/:id/threads 带 groupId/limit/offset', async () => {
    const mock = vi.fn().mockResolvedValue(okEnvelope(threadsFixture));
    vi.stubGlobal('fetch', mock);

    const res = await getAgentThreads(11, { groupId: 250, limit: 20, offset: 0 });
    expect(res).toEqual(threadsFixture);
    expect(mock.mock.calls[0][0]).toBe(`${BASE}/agents/11/threads?groupId=250&limit=20&offset=0`);
  });

  it('getAgentThreadDetail GET /agents/:id/threads/:threadId，合法响应解析；缺 thread/messages/groupId 抛错', async () => {
    const mock = vi.fn().mockResolvedValue(okEnvelope(threadDetailFixture));
    vi.stubGlobal('fetch', mock);

    await expect(getAgentThreadDetail(11, 't_group_250_1')).resolves.toEqual(threadDetailFixture);
    expect(mock.mock.calls[0][0]).toBe(`${BASE}/agents/11/threads/t_group_250_1`);

    const bad: unknown[] = [
      {},
      { agentId: 11, groupId: 250, thread: threadDetailFixture.thread },
      { agentId: 11, groupId: 250, thread: threadDetailFixture.thread, messages: 'nope' },
      { agentId: 11, thread: threadDetailFixture.thread, messages: [] },
      { agentId: 11, groupId: 250, thread: null, messages: [] },
    ];
    for (const payload of bad) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okEnvelope(payload)));
      await expect(getAgentThreadDetail(11, 't_group_250_1')).rejects.toThrow(
        /记忆接口响应格式异常: \/threads\/:threadId/,
      );
    }
  });

  it('getAgentMessageChunks GET /agents/:id/message-chunks 带 groupId/status/limit/offset', async () => {
    const mock = vi.fn().mockResolvedValue(okEnvelope(chunksFixture));
    vi.stubGlobal('fetch', mock);

    const res = await getAgentMessageChunks(11, { groupId: 250, status: 'stale', limit: 20, offset: 0 });
    expect(res).toEqual(chunksFixture);
    expect(mock.mock.calls[0][0]).toBe(
      `${BASE}/agents/11/message-chunks?groupId=250&status=stale&limit=20&offset=0`,
    );
  });

  it('getAgentMemories GET /agents/:id/memories?groupId=&status=，非数组响应抛错', async () => {
    const mock = vi.fn().mockResolvedValue(okEnvelope(memoriesFixture));
    vi.stubGlobal('fetch', mock);

    await expect(getAgentMemories(11, { groupId: 250, status: 'active' })).resolves.toEqual(memoriesFixture);
    expect(mock.mock.calls[0][0]).toBe(`${BASE}/agents/11/memories?groupId=250&status=active`);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okEnvelope({})));
    await expect(getAgentMemories(11)).rejects.toThrow(/记忆接口响应格式异常: \/memories/);
  });

  it('空 query 参数被省略（不传 groupId/status 时不留空值）', async () => {
    const mock = vi.fn().mockResolvedValue(okEnvelope(chunksFixture));
    vi.stubGlobal('fetch', mock);

    await getAgentMessageChunks(11, { limit: 20, offset: 0 });
    expect(mock.mock.calls[0][0]).toBe(`${BASE}/agents/11/message-chunks?limit=20&offset=0`);
  });
});
