// 知识库面板 API 单测：路径/方法/信封解包/chat 请求体。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BASE, setToken } from '@/views/agentView/api';
import {
  chatWithKnowledge,
  createKnowledgeBase,
  deleteKnowledgeDocument,
  deleteKnowledgeBase,
  getKnowledgeHistory,
  getKnowledgeOverview,
  listKnowledgeBases,
  updateKnowledgeBase,
  uploadKnowledgeDocument,
} from './api';

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
const okEnvelope = <T,>(data: T) => jsonResponse({ success: true, data });

beforeEach(() => {
  setToken('TEST_TOKEN');
});

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('knowledge base API', () => {
  it('list/create/update/delete paths and methods', async () => {
    const mock = vi
      .fn()
      .mockResolvedValueOnce(okEnvelope([]))
      .mockResolvedValueOnce(okEnvelope({ id: 1, name: 'A' }))
      .mockResolvedValueOnce(okEnvelope({ id: 1, name: 'B' }))
      .mockResolvedValueOnce(jsonResponse({ success: true }));
    vi.stubGlobal('fetch', mock);

    await expect(listKnowledgeBases()).resolves.toEqual([]);
    await createKnowledgeBase({ name: 'A', description: 'd' });
    await updateKnowledgeBase(1, { name: 'B' });
    await deleteKnowledgeBase(1);

    expect(mock.mock.calls[0][0]).toBe(`${BASE}/knowledge-bases`);
    expect(mock.mock.calls[1][1].method).toBe('POST');
    expect(mock.mock.calls[2][0]).toBe(`${BASE}/knowledge-bases/1`);
    expect(mock.mock.calls[2][1].method).toBe('PUT');
    expect(mock.mock.calls[3][0]).toBe(`${BASE}/knowledge-bases/1`);
    expect(mock.mock.calls[3][1].method).toBe('DELETE');
  });

  it('getKnowledgeOverview normalizes missing arrays and history builds query', async () => {
    const mock = vi
      .fn()
      .mockResolvedValueOnce(okEnvelope({}))
      .mockResolvedValueOnce(okEnvelope({ items: [], hasMore: true, nextBeforeId: 9 }));
    vi.stubGlobal('fetch', mock);

    await expect(getKnowledgeOverview(2)).resolves.toEqual({ items: [], documents: [] });
    await expect(getKnowledgeHistory(2, { limit: 50, beforeId: 10 })).resolves.toEqual({
      items: [],
      hasMore: true,
      nextBeforeId: 9,
    });
    expect(mock.mock.calls[0][0]).toBe(`${BASE}/knowledge-bases/2/knowledge`);
    expect(mock.mock.calls[1][0]).toBe(
      `${BASE}/knowledge-bases/2/knowledge/history?limit=50&beforeId=10`,
    );
  });

  it('uploadKnowledgeDocument uses multipart and returns documentId; delete doc path', async () => {
    const mock = vi
      .fn()
      .mockResolvedValueOnce(okEnvelope({ documentId: 7, status: 'queued' }))
      .mockResolvedValueOnce(jsonResponse({ success: true }));
    vi.stubGlobal('fetch', mock);
    const file = new File(['x'], 'a.txt', { type: 'text/plain' });
    await expect(uploadKnowledgeDocument(3, file)).resolves.toBe(7);
    const [uploadUrl, uploadInit] = mock.mock.calls[0];
    expect(uploadUrl).toBe(`${BASE}/knowledge-bases/3/knowledge/documents`);
    expect(uploadInit.method).toBe('POST');
    expect(uploadInit.body).toBeInstanceOf(FormData);
    await deleteKnowledgeDocument(3, 7);
    expect(mock.mock.calls[1][0]).toBe(`${BASE}/knowledge-bases/3/knowledge/documents/7`);
  });

  it('chatWithKnowledge posts mode/kbId/agentId/messages', async () => {
    const mock = vi.fn().mockResolvedValue(okEnvelope({ answer: 'ok', citations: [] }));
    vi.stubGlobal('fetch', mock);
    await chatWithKnowledge({
      mode: 'all',
      messages: [{ role: 'user', content: '问题' }],
    });
    const [url, init] = mock.mock.calls[0];
    expect(url).toBe(`${BASE}/knowledge-bases/chat`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({
      mode: 'all',
      messages: [{ role: 'user', content: '问题' }],
    });
  });
});
