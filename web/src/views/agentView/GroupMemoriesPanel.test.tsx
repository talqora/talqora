// GroupMemoriesPanel 测试：便签卡 + 状态 Tab + 来源标识 + owner 保护 + 元数据展开 + 空/错态。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { renderWithProviders, screen, waitFor } from '@/test/render';

vi.mock('./agentAuth', () => ({
  ensureAgentToken: vi.fn().mockResolvedValue('TOKEN'),
}));

vi.mock('./api', () => ({
  getAgent: vi.fn(),
  getAgentMemoryOverview: vi.fn(),
  getAgentSummaryTrees: vi.fn(),
  getAgentConversationSummaries: vi.fn(),
  getAgentMemories: vi.fn(),
  getAgentFacts: vi.fn(),
  getAgentThreads: vi.fn(),
  getAgentThreadDetail: vi.fn(),
  getAgentMessageChunks: vi.fn(),
}));

import AgentMemoryPage from './AgentMemoryPage';
import { getAgent, getAgentMemories, getAgentMemoryOverview } from './api';
import { agentFixture, memoriesFixture, memoryOverviewFixture } from './__fixtures__/agentServer';

const mGetAgent = vi.mocked(getAgent);
const mOverview = vi.mocked(getAgentMemoryOverview);
const mMemories = vi.mocked(getAgentMemories);

function renderPage() {
  return renderWithProviders(
    <MemoryRouter initialEntries={['/agent/11/memory/group-memories']}>
      <Routes>
        <Route path="/agent/:agentId/memory/:feature" element={<AgentMemoryPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  mGetAgent.mockReset();
  mOverview.mockReset();
  mMemories.mockReset();
  mGetAgent.mockResolvedValue(agentFixture);
  mOverview.mockResolvedValue(memoryOverviewFixture);
  mMemories.mockResolvedValue(memoriesFixture);
});

describe('<GroupMemoriesPanel>', () => {
  it('渲染便签卡：来源标识、状态徽标、owner 保护标识与内容', async () => {
    renderPage();

    const card = await screen.findByTestId('agent-memory-card-41');
    expect(card).toHaveTextContent('每周五 18:00 前提交巡检台账');
    expect(card).toHaveTextContent('所有者');
    expect(screen.getByTestId('agent-memory-source-41')).toHaveTextContent('所有者');
    expect(screen.getByTestId('agent-memory-protected-41')).toBeInTheDocument();
    // LLM 来源卡片
    expect(screen.getByTestId('agent-memory-source-42')).toHaveTextContent('LLM 自动');
    // 不同状态有视觉区分
    expect(screen.getByTestId('agent-memory-card-41').getAttribute('data-status')).toBe('active');
    expect(screen.getByTestId('agent-memory-card-43').getAttribute('data-status')).toBe('superseded');
    expect(screen.getByTestId('agent-memory-card-44').getAttribute('data-status')).toBe('forgotten');
  });

  it('状态 Tab 筛选 → 以 status 请求并重置 offset', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId('agent-memory-card-41');

    await user.click(screen.getByTestId('memory-status-tab-superseded'));

    await waitFor(() =>
      expect(mMemories).toHaveBeenLastCalledWith(11, expect.objectContaining({ status: 'superseded' })),
    );
  });

  it('展开元数据展示 statusReason / supersededById / 停用信息', async () => {
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByTestId('agent-memory-meta-toggle-43'));
    const meta = screen.getByTestId('agent-memory-meta-43');
    expect(meta).toHaveTextContent('被新的事实替代');
    expect(meta).toHaveTextContent('被 #44 替代');
    expect(meta).toHaveTextContent('30002');
  });

  it('空数据 → 空态；失败 → 错误并可重试', async () => {
    mMemories.mockResolvedValueOnce([]);
    const { unmount } = renderPage();
    expect(await screen.findByTestId('agent-memories-empty')).toBeInTheDocument();
    unmount();

    mMemories.mockRejectedValueOnce(new Error('boom'));
    renderPage();
    expect(await screen.findByTestId('agent-memories-error')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('agent-memories-retry'));
    expect(await screen.findByTestId('agent-memory-card-41')).toBeInTheDocument();
  });

  it('客户端分页：超过 20 条时展示分页条并可翻页', async () => {
    const many = Array.from({ length: 25 }, (_, idx) => ({
      ...memoriesFixture[0],
      id: 500 + idx,
      content: `第 ${idx + 1} 条群记忆`,
    }));
    mMemories.mockResolvedValue(many);
    const user = userEvent.setup();
    renderPage();

    await screen.findByTestId('agent-memory-card-500');
    expect(screen.getByTestId('agent-memories-pager')).toBeInTheDocument();
    // 第 1 页只展示前 20 条，第 21 条不在 DOM
    expect(screen.queryByTestId('agent-memory-card-520')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('agent-memories-pager-next'));
    expect(await screen.findByTestId('agent-memory-card-520')).toBeInTheDocument();
  });
});
