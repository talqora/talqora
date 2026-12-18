// ThreadsPanel 测试：线程卡 + 展开按需拉 detail + 消息轨道 + 结构化字段 + 分页 + 三态。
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
import { getAgent, getAgentMemoryOverview, getAgentThreadDetail, getAgentThreads } from './api';
import {
  agentFixture,
  memoryOverviewFixture,
  threadDetailFixture,
  threadsFixture,
} from './__fixtures__/agentServer';

const mGetAgent = vi.mocked(getAgent);
const mOverview = vi.mocked(getAgentMemoryOverview);
const mThreads = vi.mocked(getAgentThreads);
const mThreadDetail = vi.mocked(getAgentThreadDetail);

function renderPage() {
  return renderWithProviders(
    <MemoryRouter initialEntries={['/agent/11/memory/threads']}>
      <Routes>
        <Route path="/agent/:agentId/memory/:feature" element={<AgentMemoryPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  mGetAgent.mockReset();
  mOverview.mockReset();
  mThreads.mockReset();
  mThreadDetail.mockReset();
  mGetAgent.mockResolvedValue(agentFixture);
  mOverview.mockResolvedValue(memoryOverviewFixture);
  mThreads.mockResolvedValue(threadsFixture);
  mThreadDetail.mockResolvedValue(threadDetailFixture);
});

describe('<ThreadsPanel>', () => {
  it('渲染线程卡片：标题/状态/版本/消息数/seq/参与者/标签/摘要', async () => {
    renderPage();

    const card = await screen.findByTestId('agent-thread-card-t_group_250_1');
    expect(card).toHaveTextContent('巡检交接时间确认');
    expect(card).toHaveTextContent('v2');
    expect(card).toHaveTextContent('5 条消息');
    expect(card).toHaveTextContent('seq 10~40');
    expect(card).toHaveTextContent('20001');
    expect(card).toHaveTextContent('巡检');
    // 未展开时不拉详情
    expect(mThreadDetail).not.toHaveBeenCalled();
    // 第二个线程的卡片正常渲染
    expect(screen.getByTestId('agent-thread-card-t_group_251_1')).toHaveTextContent('群规讨论');
  });

  it('展开线程 → 触发 detail API 并展示成员消息轨道与结构化字段', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId('agent-thread-card-t_group_250_1');

    await user.click(screen.getByTestId('agent-thread-toggle-t_group_250_1'));

    await waitFor(() => expect(mThreadDetail).toHaveBeenCalledWith(11, 't_group_250_1'));
    const track = await screen.findByTestId('agent-thread-track-t_group_250_1');
    expect(track).toHaveTextContent('9001');
    expect(track).toHaveTextContent('reply_to_previous');
    expect(track).toHaveTextContent('0.87');

    const detail = screen.getByTestId('agent-thread-detail-t_group_250_1');
    // structured 字段通用渲染
    expect(detail).toHaveTextContent('open_questions');
    expect(detail).toHaveTextContent('交接联系人是谁');
    expect(detail).toHaveTextContent('decisions');
  });

  it('structured 为空时展开显示占位、消息为空显示空态', async () => {
    mThreads.mockResolvedValue({
      ...threadsFixture,
      items: [
        threadsFixture.items[0],
        { ...threadsFixture.items[1], structured: {} },
      ],
    });
    mThreadDetail.mockResolvedValue({
      ...threadDetailFixture,
      thread: { ...threadDetailFixture.thread, id: 't_group_251_1' },
      messages: [],
    });
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId('agent-thread-card-t_group_251_1');

    await user.click(screen.getByTestId('agent-thread-toggle-t_group_251_1'));
    const detail = await screen.findByTestId('agent-thread-detail-t_group_251_1');
    expect(detail).toHaveTextContent('无线程结构化字段');
    expect(screen.getByTestId('agent-thread-messages-empty-t_group_251_1')).toBeInTheDocument();
  });

  it('再次展开同一线程复用已加载详情，不重复请求', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId('agent-thread-card-t_group_250_1');

    await user.click(screen.getByTestId('agent-thread-toggle-t_group_250_1'));
    await screen.findByTestId('agent-thread-track-t_group_250_1');
    await user.click(screen.getByTestId('agent-thread-toggle-t_group_250_1'));
    expect(screen.queryByTestId('agent-thread-track-t_group_250_1')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('agent-thread-toggle-t_group_250_1'));

    await screen.findByTestId('agent-thread-track-t_group_250_1');
    expect(mThreadDetail).toHaveBeenCalledTimes(1);
  });

  it('详情加载失败 → 错误态并可重试', async () => {
    mThreadDetail.mockRejectedValueOnce(new Error('boom'));
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId('agent-thread-card-t_group_250_1');

    await user.click(screen.getByTestId('agent-thread-toggle-t_group_250_1'));
    expect(await screen.findByTestId('agent-thread-detail-error-t_group_250_1')).toBeInTheDocument();
    await user.click(screen.getByTestId('agent-thread-detail-retry-t_group_250_1'));
    expect(await screen.findByTestId('agent-thread-track-t_group_250_1')).toBeInTheDocument();
  });

  it('群筛选与分页触发正确参数', async () => {
    mThreads.mockResolvedValue({ ...threadsFixture, total: 45 });
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId('agent-thread-card-t_group_250_1');

    await user.click(screen.getByTestId('agent-threads-pager-next'));
    await waitFor(() =>
      expect(mThreads).toHaveBeenLastCalledWith(11, expect.objectContaining({ offset: 20, limit: 20 })),
    );

    await user.click(screen.getByTestId('agent-memory-group-select'));
    await user.click(screen.getByTestId('agent-memory-group-select-option-250'));
    await waitFor(() =>
      expect(mThreads).toHaveBeenLastCalledWith(
        11,
        expect.objectContaining({ groupId: 250, offset: 0 }),
      ),
    );
  });

  it('空数据 → 空态；失败 → 错误并重试', async () => {
    mThreads.mockResolvedValueOnce({ agentId: 11, total: 0, limit: 20, offset: 0, items: [] });
    const { unmount } = renderPage();
    expect(await screen.findByTestId('agent-threads-empty')).toBeInTheDocument();
    unmount();

    mThreads.mockRejectedValueOnce(new Error('boom'));
    renderPage();
    expect(await screen.findByTestId('agent-threads-error')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('agent-threads-retry'));
    expect(await screen.findByTestId('agent-thread-card-t_group_250_1')).toBeInTheDocument();
  });

  it('先成功返回空列表，再刷新失败 → 显示错误态并可重试（不显示成空态）', async () => {
    const user = userEvent.setup();
    mThreads.mockResolvedValueOnce({ agentId: 11, total: 0, limit: 20, offset: 0, items: [] });
    renderPage();
    expect(await screen.findByTestId('agent-threads-empty')).toBeInTheDocument();

    mThreads.mockRejectedValueOnce(new Error('boom'));
    await user.click(screen.getByTestId('agent-memory-refresh'));

    expect(await screen.findByTestId('agent-threads-error')).toBeInTheDocument();
    expect(screen.queryByTestId('agent-threads-empty')).not.toBeInTheDocument();
    mThreads.mockResolvedValue(threadsFixture);
    await user.click(screen.getByTestId('agent-threads-retry'));
    expect(await screen.findByTestId('agent-thread-card-t_group_250_1')).toBeInTheDocument();
  });

  it('刷新时在途详情响应被丢弃，不被当成新列表的详情复用', async () => {
    const user = userEvent.setup();
    let resolveDetail: ((value: typeof threadDetailFixture) => void) | undefined;
    mThreadDetail.mockImplementationOnce(
      () => new Promise((resolve) => { resolveDetail = resolve; }),
    );
    renderPage();
    await screen.findByTestId('agent-thread-card-t_group_250_1');

    // 展开线程 → 详情请求挂起
    await user.click(screen.getByTestId('agent-thread-toggle-t_group_250_1'));
    await waitFor(() => expect(mThreadDetail).toHaveBeenCalledTimes(1));

    // 期间点刷新：重置 detail 状态并推进 epoch
    mThreadDetail.mockResolvedValue(threadDetailFixture);
    await user.click(screen.getByTestId('agent-memory-refresh'));
    await screen.findByTestId('agent-thread-card-t_group_250_1');

    // 旧的在途响应回来，应被丢弃（不应写入 details）
    resolveDetail?.(threadDetailFixture);
    await waitFor(() => expect(mThreadDetail).toHaveBeenCalledTimes(1));

    // 重新展开同一线程 → 应重新发起详情请求（说明旧响应没有被缓存复用）
    await user.click(screen.getByTestId('agent-thread-toggle-t_group_250_1'));
    await waitFor(() => expect(mThreadDetail).toHaveBeenCalledTimes(2));
    expect(await screen.findByTestId('agent-thread-track-t_group_250_1')).toBeInTheDocument();
  });
});
