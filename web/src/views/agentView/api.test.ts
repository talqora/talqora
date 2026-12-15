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
  getAgentKnowledgeBases,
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
it('pending Agent fixture 形状', () => {
  expect(agentPendingFixture.status).toBe('pending');
});
