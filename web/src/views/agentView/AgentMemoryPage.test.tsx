// 持久化记忆总览页测试：路由壳(鉴权 / Agent / overview) + 6 个功能卡片 + 三态 + 导航。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { renderWithProviders, screen, waitFor } from '@/test/render';

vi.mock('./agentAuth', () => ({
  ensureAgentToken: vi.fn(),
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
import { ensureAgentToken } from './agentAuth';
import {
  getAgent,
  getAgentFacts,
  getAgentMemories,
  getAgentMessageChunks,
  getAgentMemoryOverview,
  getAgentSummaryTrees,
  getAgentThreads,
  getAgentConversationSummaries,
} from './api';
import {
  agentFixture,
  conversationSummariesFixture,
  memoryOverviewFixture,
} from './__fixtures__/agentServer';

const mEnsure = vi.mocked(ensureAgentToken);
const mGetAgent = vi.mocked(getAgent);
const mOverview = vi.mocked(getAgentMemoryOverview);
const mTrees = vi.mocked(getAgentSummaryTrees);
const mSummaries = vi.mocked(getAgentConversationSummaries);
const mMemories = vi.mocked(getAgentMemories);
const mFacts = vi.mocked(getAgentFacts);
const mThreads = vi.mocked(getAgentThreads);
const mChunks = vi.mocked(getAgentMessageChunks);

function renderMemoryPage(initialPath: string) {
  return renderWithProviders(
    <MemoryRouter initialEntries={[initialPath]}>
      <Routes>
        <Route path="/agent" element={<div data-testid="agent-list-page">agent list</div>} />
        <Route path="/agent/:agentId/memory" element={<AgentMemoryPage />} />
        <Route path="/agent/:agentId/memory/:feature" element={<AgentMemoryPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  mEnsure.mockReset();
  mGetAgent.mockReset();
  mOverview.mockReset();
  mTrees.mockReset();
  mSummaries.mockReset();
  mMemories.mockReset();
  mFacts.mockReset();
  mThreads.mockReset();
  mChunks.mockReset();

  mEnsure.mockResolvedValue('TOKEN');
  mGetAgent.mockResolvedValue(agentFixture);
  mOverview.mockResolvedValue(memoryOverviewFixture);
  mTrees.mockResolvedValue({
    agentId: 11,
    groupCount: 0,
    nodeCount: 0,
    groups: [],
  });
  mSummaries.mockResolvedValue(conversationSummariesFixture);
  mMemories.mockResolvedValue([]);
  mFacts.mockResolvedValue({ agentId: 11, total: 0, limit: 20, offset: 0, items: [] });
  mThreads.mockResolvedValue({ agentId: 11, total: 0, limit: 20, offset: 0, items: [] });
  mChunks.mockResolvedValue({ agentId: 11, total: 0, limit: 20, offset: 0, items: [] });
});

describe('<AgentMemoryPage> 总览', () => {
  it('先 ensureAgentToken 再 getAgent，展示 6 个功能卡片与真实计数', async () => {
    renderMemoryPage('/agent/11/memory');

    await waitFor(() => expect(mEnsure).toHaveBeenCalled());
    await waitFor(() => expect(mGetAgent).toHaveBeenCalledWith(11));
    expect(await screen.findByTestId('agent-memory-stats')).toBeInTheDocument();

    // 6 张功能卡
    const keys = ['summary-tree', 'summaries', 'group-memories', 'facts', 'threads', 'chunks'];
    for (const key of keys) {
      expect(screen.getByTestId(`agent-memory-feature-${key}`)).toBeInTheDocument();
    }
    // 计数来自 overview（summaryNodes=4 / summaries=5 / memories 3/5 / facts 4/6 / threads 3 / chunks 9/10）
    expect(screen.getByTestId('agent-memory-feature-summary-tree')).toHaveTextContent('4');
    expect(screen.getByTestId('agent-memory-feature-group-memories')).toHaveTextContent('3');
    expect(screen.getByTestId('agent-memory-feature-group-memories')).toHaveTextContent('5');
    expect(screen.getByTestId('agent-memory-feature-facts')).toHaveTextContent('4');
    expect(screen.getByTestId('agent-memory-feature-chunks')).toHaveTextContent('9');
    // 所有者可见说明 + 返回按钮
    expect(screen.getByText(/仅 Agent 所有者可见/)).toBeInTheDocument();
    expect(screen.getByTestId('agent-memory-back-agent')).toBeInTheDocument();
  });

  it('点击功能卡片进入对应子页路由', async () => {
    const user = userEvent.setup();
    renderMemoryPage('/agent/11/memory');
    await screen.findByTestId('agent-memory-feature-grid');

    await user.click(screen.getByTestId('agent-memory-feature-facts'));

    // 进入 facts 子页 → 触发真实 facts 接口
    await waitFor(() => expect(mFacts).toHaveBeenCalled());
    expect(mFacts).toHaveBeenCalledWith(11, expect.objectContaining({ limit: 20, offset: 0 }));
  });

  it('子页在 overview 刷新失败（保留旧数据）时 → 展示失败提示与重试入口', async () => {
    const user = userEvent.setup();
    renderMemoryPage('/agent/11/memory');
    await screen.findByTestId('agent-memory-feature-grid');

    // 进入 facts 子页，此时 overview 已有旧数据
    await user.click(screen.getByTestId('agent-memory-feature-facts'));
    await screen.findByTestId('agent-facts-empty');

    // 刷新时 overview 失败 → 子页也应展示失败提示
    mOverview.mockRejectedValue(new Error('boom'));
    await user.click(screen.getByTestId('agent-memory-refresh'));

    expect(await screen.findByTestId('agent-memory-feature-refresh-failed')).toBeInTheDocument();
    // 失败提示带重试入口，重试成功后提示消失
    mOverview.mockResolvedValue(memoryOverviewFixture);
    await user.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() =>
      expect(screen.queryByTestId('agent-memory-feature-refresh-failed')).not.toBeInTheDocument(),
    );
  });

  it('overview 失败 → 显示错误重试；重试成功后展示卡片', async () => {
    mOverview.mockRejectedValueOnce(new Error('boom'));
    renderMemoryPage('/agent/11/memory');

    expect(await screen.findByTestId('agent-memory-overview-error')).toBeInTheDocument();
    mOverview.mockResolvedValue(memoryOverviewFixture);
    await userEvent.click(screen.getByTestId('agent-memory-overview-retry'));

    expect(await screen.findByTestId('agent-memory-feature-grid')).toBeInTheDocument();
  });

  it('无群数据 → 展示空提示（不是错误态），且仍展示统计行与 6 张功能卡片', async () => {
    mOverview.mockResolvedValue({
      agentId: 11,
      groupCount: 0,
      groups: [],
      totals: {
        summaryNodes: 0,
        summaries: 0,
        memoryActiveCount: 0,
        memoryTotalCount: 0,
        factActiveCount: 0,
        factTotalCount: 0,
        threads: 0,
        chunkActiveCount: 0,
        chunkStaleCount: 0,
        chunkTotalCount: 0,
      },
    });
    renderMemoryPage('/agent/11/memory');

    expect(await screen.findByTestId('agent-memory-overview-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('agent-memory-overview-error')).not.toBeInTheDocument();

    // 空数据时功能入口不被隐藏：统计行(0) + 6 张可点击卡片
    expect(screen.getByTestId('agent-memory-stats')).toHaveTextContent('0');
    const keys = ['summary-tree', 'summaries', 'group-memories', 'facts', 'threads', 'chunks'];
    for (const key of keys) {
      const card = screen.getByTestId(`agent-memory-feature-${key}`);
      expect(card).toBeInTheDocument();
      expect(card).toHaveTextContent('0');
    }
  });

  it('无群数据时点击功能卡片仍可进入对应子页', async () => {
    mOverview.mockResolvedValue({
      agentId: 11,
      groupCount: 0,
      groups: [],
      totals: {
        summaryNodes: 0,
        summaries: 0,
        memoryActiveCount: 0,
        memoryTotalCount: 0,
        factActiveCount: 0,
        factTotalCount: 0,
        threads: 0,
        chunkActiveCount: 0,
        chunkStaleCount: 0,
        chunkTotalCount: 0,
      },
    });
    const user = userEvent.setup();
    renderMemoryPage('/agent/11/memory');

    await screen.findByTestId('agent-memory-overview-empty');
    await user.click(screen.getByTestId('agent-memory-feature-chunks'));

    await waitFor(() => expect(mChunks).toHaveBeenCalled());
    expect(mChunks).toHaveBeenCalledWith(11, expect.objectContaining({ limit: 20, offset: 0 }));
  });

  it('非法 agentId → 友好提示并可返回 /agent', async () => {
    renderMemoryPage('/agent/abc/memory');

    expect(await screen.findByTestId('agent-memory-invalid-agent')).toBeInTheDocument();
    const back = screen.getAllByTestId('agent-memory-back-list')[0];
    await userEvent.click(back);
    expect(await screen.findByTestId('agent-list-page')).toBeInTheDocument();
  });

  it('未知 feature → 友好提示并可返回记忆总览', async () => {
    renderMemoryPage('/agent/11/memory/not-a-feature');

    expect(await screen.findByTestId('agent-memory-unknown-feature')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /返回记忆总览/ }));
    expect(await screen.findByTestId('agent-memory-feature-grid')).toBeInTheDocument();
  });

  it('鉴权/Agent 失败 → 显示错误并可返回 Agent 列表', async () => {
    mGetAgent.mockRejectedValueOnce(new Error('HTTP 404: not found'));
    renderMemoryPage('/agent/11/memory');

    const errorBlock = await screen.findByTestId('agent-memory-agent-error');
    // 404 映射为友好文案，不直接展示原始 HTTP/JSON
    expect(errorBlock).toHaveTextContent('Agent 不存在或无权访问');
    expect(errorBlock).not.toHaveTextContent('HTTP 404');
    await userEvent.click(screen.getByTestId('agent-memory-back-list'));
    expect(await screen.findByTestId('agent-list-page')).toBeInTheDocument();
  });

  it('进入功能子页时 overview 未返回前不调用子面板业务 API，解析完成后只发一次请求', async () => {
    let resolveOverview: ((v: typeof memoryOverviewFixture) => void) | undefined;
    mOverview.mockImplementation(
      () => new Promise((resolve) => { resolveOverview = resolve; }),
    );
    renderMemoryPage('/agent/11/memory/chunks');

    // overview 仍在 loading → 子面板整体处于门控加载态，业务接口一次都没发
    expect(await screen.findByTestId('agent-memory-feature-loading')).toBeInTheDocument();
    expect(mChunks).not.toHaveBeenCalled();

    resolveOverview?.(memoryOverviewFixture);
    await waitFor(() => expect(mChunks).toHaveBeenCalled());
    // overview 解析完成后只发一次请求（不会先以 groupId=null 多发一次）
    expect(mChunks).toHaveBeenCalledTimes(1);
    // chunks 默认查看全部群，groupId=undefined 是合法的「全部群」口径；关键是没有在 overview 前提前请求
    const [, opts] = mChunks.mock.calls[0];
    expect(opts).toMatchObject({ limit: 20, offset: 0 });
    expect(opts?.groupId).toBeUndefined();
  });

  it('连续刷新：旧请求失败不覆盖新请求成功', async () => {
    const user = userEvent.setup();
    const resolvers: Array<{ resolve: (v: typeof memoryOverviewFixture) => void; reject: (e: Error) => void }> = [];
    // 首次加载成功，之后每次刷新挂起由测试手动控制
    mOverview.mockResolvedValueOnce(memoryOverviewFixture);
    mOverview.mockImplementation(
      () => new Promise((resolve, reject) => { resolvers.push({ resolve, reject }); }),
    );
    renderMemoryPage('/agent/11/memory');
    await screen.findByTestId('agent-memory-stats');

    // 第一次刷新（挂起）
    await user.click(screen.getByTestId('agent-memory-refresh'));
    await waitFor(() => expect(resolvers.length).toBe(1));
    // 第二次刷新（挂起）
    await user.click(screen.getByTestId('agent-memory-refresh'));
    await waitFor(() => expect(resolvers.length).toBe(2));

    // 新请求先成功
    const newer = { ...memoryOverviewFixture, groupCount: 7 };
    resolvers[1].resolve(newer);
    await waitFor(() =>
      expect(screen.getByTestId('agent-memory-feature-summary-tree')).toBeInTheDocument(),
    );
    // 旧请求后失败：不应覆盖新成功（不应出现失败提示）
    resolvers[0].reject(new Error('stale failure'));
    await waitFor(() => expect(screen.queryByTestId('agent-memory-overview-refresh-failed')).not.toBeInTheDocument());
    expect(screen.queryByTestId('agent-memory-overview-error')).not.toBeInTheDocument();
  });

  it('agentId 变化 → 重置 overview 并重新加载（不残留上一个 Agent 的计数）', async () => {
    mGetAgent.mockImplementation(async (id: number) => ({
      ...agentFixture,
      id,
      name: id === 11 ? '客服小助手' : '新 Agent',
    }));
    mOverview.mockImplementation(async (id: number) => ({
      ...memoryOverviewFixture,
      groupCount: id === 11 ? 2 : 9,
    }));

    const user = userEvent.setup();
    renderWithProviders(
      <MemoryRouter initialEntries={['/agent/11/memory']}>
        <Link to="/agent/22/memory" data-testid="switch-to-22">switch</Link>
        <Routes>
          <Route path="/agent/:agentId/memory" element={<AgentMemoryPage />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByTestId('agent-memory-stats');
    expect(screen.getByTestId('agent-memory-page')).toHaveTextContent('客服小助手');

    // 通过路由跳转切换到另一个 Agent 的记忆页（真实切换路径）
    await user.click(screen.getByTestId('switch-to-22'));

    await waitFor(() => expect(mGetAgent).toHaveBeenCalledWith(22));
    await waitFor(() => expect(mOverview).toHaveBeenCalledWith(22));
    expect((await screen.findAllByText(/新 Agent/)).length).toBeGreaterThan(0);
    // overview 重新加载后应展示新 Agent 的计数（群 9），不残留旧的 2
    await waitFor(() => expect(screen.getByTestId('agent-memory-stats')).toHaveTextContent('9'));
  });

  it('agentId 切换时旧 Agent 的 overview 响应不会回写（防竞态）', async () => {
    let resolveOldOverview: ((v: typeof memoryOverviewFixture) => void) | undefined;
    mGetAgent.mockImplementation(async (id: number) => ({
      ...agentFixture,
      id,
      name: id === 11 ? '客服小助手' : '新 Agent',
    }));
    // agent 11 的 overview 挂起，agent 22 立即返回（groupCount=9）
    mOverview.mockImplementation((id: number) => {
      if (id === 11) return new Promise((resolve) => { resolveOldOverview = resolve; });
      return Promise.resolve({ ...memoryOverviewFixture, groupCount: 9 });
    });

    const user = userEvent.setup();
    renderWithProviders(
      <MemoryRouter initialEntries={['/agent/11/memory']}>
        <Link to="/agent/22/memory" data-testid="switch-to-22">switch</Link>
        <Routes>
          <Route path="/agent/:agentId/memory" element={<AgentMemoryPage />} />
        </Routes>
      </MemoryRouter>,
    );
    // 初始 overview 未返回 → 显示 loading
    expect(await screen.findByTestId('agent-memory-overview-loading')).toBeInTheDocument();

    // 切到 agent 22，其 overview 立即成功
    await user.click(screen.getByTestId('switch-to-22'));
    await waitFor(() => expect(screen.getByTestId('agent-memory-stats')).toHaveTextContent('9'));

    // 旧的 agent 11 响应迟到：不应覆盖新 Agent 的计数
    resolveOldOverview?.({ ...memoryOverviewFixture, groupCount: 2 });
    await waitFor(() =>
      expect(screen.getByTestId('agent-memory-stats')).toHaveTextContent('9'),
    );
  });

  it('返回 Agent 按钮回到 /agent?agent=<id>', async () => {
    const user = userEvent.setup();
    renderMemoryPage('/agent/11/memory');
    await screen.findByTestId('agent-memory-feature-grid');

    await user.click(screen.getByTestId('agent-memory-back-agent'));
    expect(await screen.findByTestId('agent-list-page')).toBeInTheDocument();
  });
});
