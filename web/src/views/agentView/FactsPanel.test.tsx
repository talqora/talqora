// FactsPanel 测试：subject 泳道 + 置信度 + 有效期 + 血缘 + 状态筛选 + 元数据展开 + 分页 + 三态。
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
import { getAgent, getAgentFacts, getAgentMemoryOverview } from './api';
import { agentFixture, factsFixture, memoryOverviewFixture } from './__fixtures__/agentServer';

const mGetAgent = vi.mocked(getAgent);
const mOverview = vi.mocked(getAgentMemoryOverview);
const mFacts = vi.mocked(getAgentFacts);

function renderPage() {
  return renderWithProviders(
    <MemoryRouter initialEntries={['/agent/11/memory/facts']}>
      <Routes>
        <Route path="/agent/:agentId/memory/:feature" element={<AgentMemoryPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  mGetAgent.mockReset();
  mOverview.mockReset();
  mFacts.mockReset();
  mGetAgent.mockResolvedValue(agentFixture);
  mOverview.mockResolvedValue(memoryOverviewFixture);
  mFacts.mockResolvedValue(factsFixture);
});

describe('<FactsPanel>', () => {
  it('按 subject 分泳道，展示 canonicalText/predicate→object/置信度/血缘/ownerProtected', async () => {
    renderPage();

    expect(await screen.findByTestId('agent-fact-lane-值班室')).toBeInTheDocument();
    expect(screen.getByTestId('agent-fact-lane-__uncategorized__')).toBeInTheDocument();

    const fact = screen.getByTestId('agent-fact-51');
    expect(fact).toHaveTextContent('值班室交接时间为每周五 18 点。');
    expect(fact).toHaveTextContent('交接时间 → 每周五 18 点');
    expect(fact).toHaveTextContent('92%');
    expect(fact).toHaveTextContent('所有者保护');
    expect(fact).toHaveTextContent('生效 2026-12-01 00:00:00');

    // superseded 事实展示血缘
    const superseded = screen.getByTestId('agent-fact-53');
    expect(superseded).toHaveTextContent('替代 #50');
    expect(superseded).toHaveTextContent('被 #51 替代');
  });

  it('状态筛选 → 以 status 请求并重置 offset', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId('agent-fact-51');

    await user.click(screen.getByTestId('memory-status-tab-disputed'));

    await waitFor(() =>
      expect(mFacts).toHaveBeenLastCalledWith(11, expect.objectContaining({ status: 'disputed', offset: 0 })),
    );
  });

  it('点击展开完整元数据（agentId / model / promptVersion / meta JSON）', async () => {
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByTestId('agent-fact-toggle-51'));
    const detail = screen.getByTestId('agent-fact-detail-51');
    expect(detail).toHaveTextContent('deepseek-chat');
    expect(detail).toHaveTextContent('v1');
    expect(detail).toHaveTextContent('来自巡检台账');
  });

  it('分页：下一页以 offset=20 请求', async () => {
    mFacts.mockResolvedValue({ ...factsFixture, total: 50 });
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId('agent-fact-51');

    await user.click(screen.getByTestId('agent-facts-pager-next'));
    await waitFor(() =>
      expect(mFacts).toHaveBeenLastCalledWith(11, expect.objectContaining({ offset: 20, limit: 20 })),
    );
  });

  it('空数据 → 空态；失败 → 错误并重试', async () => {
    mFacts.mockResolvedValueOnce({ agentId: 11, total: 0, limit: 20, offset: 0, items: [] });
    const { unmount } = renderPage();
    expect(await screen.findByTestId('agent-facts-empty')).toBeInTheDocument();
    unmount();

    mFacts.mockRejectedValueOnce(new Error('boom'));
    renderPage();
    expect(await screen.findByTestId('agent-facts-error')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('agent-facts-retry'));
    expect(await screen.findByTestId('agent-fact-51')).toBeInTheDocument();
  });
});
