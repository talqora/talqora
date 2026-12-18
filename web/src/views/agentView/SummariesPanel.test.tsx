// SummariesPanel 测试：时间线卡片 + 覆盖进度 + 全文展开 + 分页 + 群筛选 + 三态。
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
import { getAgent, getAgentConversationSummaries, getAgentMemoryOverview } from './api';
import {
  agentFixture,
  conversationSummariesFixture,
  memoryOverviewFixture,
} from './__fixtures__/agentServer';

const mGetAgent = vi.mocked(getAgent);
const mOverview = vi.mocked(getAgentMemoryOverview);
const mSummaries = vi.mocked(getAgentConversationSummaries);

function renderPage() {
  return renderWithProviders(
    <MemoryRouter initialEntries={['/agent/11/memory/summaries']}>
      <Routes>
        <Route path="/agent/:agentId/memory/:feature" element={<AgentMemoryPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  mGetAgent.mockReset();
  mOverview.mockReset();
  mSummaries.mockReset();
  mGetAgent.mockResolvedValue(agentFixture);
  mOverview.mockResolvedValue(memoryOverviewFixture);
  mSummaries.mockResolvedValue(conversationSummariesFixture);
});

describe('<SummariesPanel>', () => {
  it('渲染时间线卡片：真实覆盖区间、消息数、promptVersion、时间，并默认折叠摘要正文', async () => {
    renderPage();

    const card = await screen.findByTestId('agent-summary-card-31');
    expect(card).toHaveTextContent('group_250');
    // 只展示真实起止 seq，不出现伪造百分比
    expect(card).toHaveTextContent('起始 seq：1');
    expect(card).toHaveTextContent('已覆盖至 seq：120');
    expect(card).not.toHaveTextContent('%');
    expect(card).toHaveTextContent('46 条消息');
    expect(card).toHaveTextContent('Prompt v1');
    // 默认折叠（clamp 类）
    expect(screen.getByTestId('agent-summary-text-31').className).toMatch(/Clamped/);
  });

  it('无覆盖水位（through=0）→ 显示「暂无覆盖区间」而不是 100%', async () => {
    renderPage();

    const card = await screen.findByTestId('agent-summary-card-33');
    expect(card).toHaveTextContent('暂无覆盖区间');
    expect(card).not.toHaveTextContent('%');
  });

  it('展开全文切换 clamp 类并可收起', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId('agent-summary-text-31');

    await user.click(screen.getByTestId('agent-summary-toggle-31'));
    expect(screen.getByTestId('agent-summary-text-31').className).not.toMatch(/Clamped/);
    await user.click(screen.getByTestId('agent-summary-toggle-31'));
    expect(screen.getByTestId('agent-summary-text-31').className).toMatch(/Clamped/);
  });

  it('群筛选变化 → 重置 offset=0 并以 groupId 请求', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId('agent-summary-card-31');

    await user.click(screen.getByTestId('agent-memory-group-select'));
    await user.click(screen.getByTestId('agent-memory-group-select-option-251'));

    await waitFor(() =>
      expect(mSummaries).toHaveBeenLastCalledWith(11, expect.objectContaining({ groupId: 251, offset: 0 })),
    );
  });

  it('分页：下一页以 offset=20 请求', async () => {
    mSummaries.mockResolvedValue({ ...conversationSummariesFixture, total: 45 });
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId('agent-summary-card-31');

    await user.click(screen.getByTestId('agent-summaries-pager-next'));
    await waitFor(() =>
      expect(mSummaries).toHaveBeenLastCalledWith(11, expect.objectContaining({ offset: 20, limit: 20 })),
    );
  });

  it('空数据 → 空态而非错误态', async () => {
    mSummaries.mockResolvedValue({ agentId: 11, total: 0, limit: 20, offset: 0, items: [] });
    renderPage();

    expect(await screen.findByTestId('agent-summaries-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('agent-summaries-error')).not.toBeInTheDocument();
  });

  it('失败 → 错误态并重试成功', async () => {
    mSummaries.mockRejectedValueOnce(new Error('boom'));
    renderPage();

    expect(await screen.findByTestId('agent-summaries-error')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('agent-summaries-retry'));
    expect(await screen.findByTestId('agent-summary-card-31')).toBeInTheDocument();
  });

  it('先成功返回空列表，再刷新失败 → 显示错误态并可重试（不显示成空态）', async () => {
    const user = userEvent.setup();
    mSummaries.mockResolvedValueOnce({ agentId: 11, total: 0, limit: 20, offset: 0, items: [] });
    renderPage();
    expect(await screen.findByTestId('agent-summaries-empty')).toBeInTheDocument();

    mSummaries.mockRejectedValueOnce(new Error('boom'));
    await user.click(screen.getByTestId('agent-memory-refresh'));

    expect(await screen.findByTestId('agent-summaries-error')).toBeInTheDocument();
    expect(screen.queryByTestId('agent-summaries-empty')).not.toBeInTheDocument();
    mSummaries.mockResolvedValue(conversationSummariesFixture);
    await user.click(screen.getByTestId('agent-summaries-retry'));
    expect(await screen.findByTestId('agent-summary-card-31')).toBeInTheDocument();
  });

  it('分页失败不推进页码', async () => {
    const user = userEvent.setup();
    mSummaries.mockResolvedValueOnce({ ...conversationSummariesFixture, total: 45 });
    renderPage();
    await screen.findByTestId('agent-summary-card-31');

    mSummaries.mockRejectedValueOnce(new Error('boom'));
    await user.click(screen.getByTestId('agent-summaries-pager-next'));
    await waitFor(() =>
      expect(mSummaries).toHaveBeenLastCalledWith(11, expect.objectContaining({ offset: 20 })),
    );
    expect(screen.getByTestId('agent-summaries-pager')).toHaveTextContent('第 1 / 3 页');
  });
});
