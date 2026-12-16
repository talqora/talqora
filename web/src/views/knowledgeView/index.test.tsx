// 知识库二级面板测试：列表/选中/四子 tab/默认对话(全部知识库)与引用渲染。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { renderWithProviders, screen, waitFor } from '@/test/render';

vi.mock('./api', () => ({
  listKnowledgeBases: vi.fn(),
  createKnowledgeBase: vi.fn(),
  updateKnowledgeBase: vi.fn(),
  deleteKnowledgeBase: vi.fn(),
  getKnowledgeOverview: vi.fn(),
  getKnowledgeHistory: vi.fn(),
  getKnowledgeItem: vi.fn(),
  createKnowledgeItem: vi.fn(),
  updateKnowledgeItem: vi.fn(),
  deleteKnowledgeItem: vi.fn(),
  uploadKnowledgeDocument: vi.fn(),
  getKnowledgeDocument: vi.fn(),
  deleteKnowledgeDocument: vi.fn(),
  chatWithKnowledge: vi.fn(),
}));

vi.mock('@/views/agentView/agentAuth', () => ({
  ensureAgentToken: vi.fn(),
}));

vi.mock('@/views/agentView/api', () => ({
  listAgents: vi.fn(),
  requestData: vi.fn(),
}));

import KnowledgeView from './index';
import {
  chatWithKnowledge,
  getKnowledgeHistory,
  getKnowledgeOverview,
  listKnowledgeBases,
} from './api';
import { ensureAgentToken } from '@/views/agentView/agentAuth';
import { listAgents } from '@/views/agentView/api';

const kb = {
  id: 1,
  name: '研发规范',
  description: '团队研发知识',
  itemCount: 1,
  docCount: 0,
  chunkCount: 2,
  createdAt: '2026-12-15T08:00:00.000Z',
  updatedAt: '2026-12-15T08:00:00.000Z',
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(ensureAgentToken).mockResolvedValue('TOKEN');
  vi.mocked(listKnowledgeBases).mockResolvedValue([kb]);
  vi.mocked(getKnowledgeOverview).mockResolvedValue({ items: [], documents: [] });
  vi.mocked(getKnowledgeHistory).mockResolvedValue({
    items: [],
    hasMore: false,
    nextBeforeId: null,
  });
  vi.mocked(listAgents).mockResolvedValue([
    {
      id: 5,
      name: '小助手',
      instructions: '',
      status: 'active',
      knowledgeBaseCount: 1,
      createdAt: '2026-12-15T08:00:00.000Z',
      updatedAt: '2026-12-15T08:00:00.000Z',
    },
  ]);
  vi.mocked(chatWithKnowledge).mockResolvedValue({
    answer: '报销需在 3 天内提交',
    citations: [
      {
        kbId: 1,
        kbName: '研发规范',
        title: '报销制度',
        chunkId: 9,
        score: 0.9,
        excerpt: '报销需在 3 天内提交',
      },
    ],
  });
});

describe('<KnowledgeView>', () => {
  it('展示知识库列表与四个子 tab，点击对话默认 mode=all 并可发送/展示引用', async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <MemoryRouter>
        <KnowledgeView />
      </MemoryRouter>,
    );

    expect(await screen.findByTestId('knowledge-panel')).toBeInTheDocument();
    expect(await screen.findByTestId('kb-item-1')).toBeInTheDocument();
    expect(await screen.findByTestId('kb-detail-name')).toHaveTextContent('研发规范');
    expect(screen.getByTestId('knowledge-tab-text')).toBeInTheDocument();
    expect(screen.getByTestId('knowledge-tab-docs')).toBeInTheDocument();
    expect(screen.getByTestId('knowledge-tab-history')).toBeInTheDocument();
    expect(screen.getByTestId('knowledge-tab-chat')).toBeInTheDocument();

    await user.click(screen.getByTestId('knowledge-tab-chat'));
    expect(await screen.findByTestId('knowledge-chat-panel')).toBeInTheDocument();
    expect(screen.getByTestId('kb-chat-scope-hint')).toHaveTextContent(/全部自有知识库/);

    await user.type(screen.getByTestId('kb-chat-input'), '报销多久提交？');
    await user.click(screen.getByTestId('kb-chat-send'));

    await waitFor(() =>
      expect(chatWithKnowledge).toHaveBeenCalledWith({
        mode: 'all',
        kbId: undefined,
        agentId: undefined,
        messages: [{ role: 'user', content: '报销多久提交？' }],
      }),
    );
    expect((await screen.findAllByText('报销需在 3 天内提交')).length).toBeGreaterThan(0);
    expect(await screen.findByTestId('kb-chat-citations')).toHaveTextContent('研发规范');
  });
});
