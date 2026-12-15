// 知识库面板 API(走 agent-server /api/knowledge-bases*，用户 JWT)。
import { requestData } from '@/views/agentView/api';
import type {
  KnowledgeBase,
  KnowledgeBaseCreateInput,
  KnowledgeBaseUpdateInput,
  KnowledgeChatInput,
  KnowledgeChatResponse,
  KnowledgeDocument,
  KnowledgeEvent,
  KnowledgeHistory,
  KnowledgeItem,
  KnowledgeOverview,
} from './type';

function normalizeOverview(data: Partial<KnowledgeOverview> | null | undefined): KnowledgeOverview {
  return {
    items: Array.isArray(data?.items) ? data.items : [],
    documents: Array.isArray(data?.documents) ? data.documents : [],
  };
}

export async function listKnowledgeBases(): Promise<KnowledgeBase[]> {
  const data = await requestData<KnowledgeBase[]>('/knowledge-bases');
  return Array.isArray(data) ? data : [];
}

export async function createKnowledgeBase(body: KnowledgeBaseCreateInput): Promise<KnowledgeBase> {
  return requestData<KnowledgeBase>('/knowledge-bases', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function updateKnowledgeBase(
  kbId: number,
  body: KnowledgeBaseUpdateInput,
): Promise<KnowledgeBase> {
  return requestData<KnowledgeBase>(`/knowledge-bases/${kbId}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  });
}

export async function deleteKnowledgeBase(kbId: number): Promise<void> {
  await requestData<void>(`/knowledge-bases/${kbId}`, { method: 'DELETE' });
}

export async function getKnowledgeOverview(kbId: number): Promise<KnowledgeOverview> {
  return normalizeOverview(await requestData<Partial<KnowledgeOverview>>(`/knowledge-bases/${kbId}/knowledge`));
}

export async function createKnowledgeItem(
  kbId: number,
  body: { title?: string; content: string },
): Promise<KnowledgeItem> {
  return requestData<KnowledgeItem>(`/knowledge-bases/${kbId}/knowledge/items`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function updateKnowledgeItem(
  kbId: number,
  itemId: number,
  body: { title?: string; content?: string },
): Promise<KnowledgeItem> {
  return requestData<KnowledgeItem>(`/knowledge-bases/${kbId}/knowledge/items/${itemId}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  });
}

export async function deleteKnowledgeItem(kbId: number, itemId: number): Promise<void> {
  await requestData<void>(`/knowledge-bases/${kbId}/knowledge/items/${itemId}`, {
    method: 'DELETE',
  });
}

export async function uploadKnowledgeDocument(kbId: number, file: File): Promise<number> {
  const fd = new FormData();
  fd.append('file', file);
  const data = await requestData<{ documentId?: number; document_id?: number; status?: string }>(
    `/knowledge-bases/${kbId}/knowledge/documents`,
    { method: 'POST', body: fd },
  );
  const documentId = Number(data?.documentId ?? data?.document_id ?? 0);
  if (!documentId) throw new Error('upload response missing documentId');
  return documentId;
}

export async function getKnowledgeDocument(
  kbId: number,
  documentId: number,
): Promise<KnowledgeDocument> {
  return requestData<KnowledgeDocument>(
    `/knowledge-bases/${kbId}/knowledge/documents/${documentId}`,
  );
}

export async function deleteKnowledgeDocument(kbId: number, documentId: number): Promise<void> {
  await requestData<void>(`/knowledge-bases/${kbId}/knowledge/documents/${documentId}`, {
    method: 'DELETE',
  });
}

export async function getKnowledgeHistory(
  kbId: number,
  options: { limit?: number; beforeId?: number } = {},
): Promise<KnowledgeHistory> {
  const params = new URLSearchParams();
  if (options.limit != null) params.set('limit', String(options.limit));
  if (options.beforeId != null) params.set('beforeId', String(options.beforeId));
  const query = params.toString();
  const data = await requestData<Partial<KnowledgeHistory>>(
    `/knowledge-bases/${kbId}/knowledge/history${query ? `?${query}` : ''}`,
  );
  return {
    items: Array.isArray(data?.items) ? (data.items as KnowledgeEvent[]) : [],
    hasMore: Boolean(data?.hasMore),
    nextBeforeId: data?.nextBeforeId ?? null,
  };
}

export async function chatWithKnowledge(body: KnowledgeChatInput): Promise<KnowledgeChatResponse> {
  return requestData<KnowledgeChatResponse>('/knowledge-bases/chat', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}
