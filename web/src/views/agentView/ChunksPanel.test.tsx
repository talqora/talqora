// ChunksPanel 测试：seq 轨道 + 阅读流卡 + 全文展开 + 状态筛选 + 分页 + 三态。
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
import { getAgent, getAgentMemoryOverview, getAgentMessageChunks } from './api';
import { agentFixture, chunksFixture, memoryOverviewFixture } from './__fixtures__/agentServer';

const mGetAgent = vi.mocked(getAgent);
const mOverview = vi.mocked(getAgentMemoryOverview);
const mChunks = vi.mocked(getAgentMessageChunks);

function renderPage() {
  return renderWithProviders(
    <MemoryRouter initialEntries={['/agent/11/memory/chunks']}>
      <Routes>
        <Route path="/agent/:agentId/memory/:feature" element={<AgentMemoryPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  mGetAgent.mockReset();
  mOverview.mockReset();
  mChunks.mockReset();
  mGetAgent.mockResolvedValue(agentFixture);
  mOverview.mockResolvedValue(memoryOverviewFixture);
  mChunks.mockResolvedValue(chunksFixture);
});

describe('<ChunksPanel>', () => {
  it('渲染 seq 轨道 + 阅读流卡：chunkId/seq/partIndex/tokenCount/threadId/importance/senderIds', async () => {
    renderPage();

    const row = await screen.findByTestId('agent-chunk-row-81');
    expect(row).toHaveTextContent('1~20');
    expect(row).toHaveTextContent('chunk_250_1_20_0');
    expect(row).toHaveTextContent('第 0 片');
    expect(row).toHaveTextContent('86 tokens');
    expect(row).toHaveTextContent('线程 t_group_250_1');
    expect(row).toHaveTextContent('重要度 0.7');
    expect(row).toHaveTextContent('20001');
    // stale 分块有视觉区分
    expect(screen.getByTestId('agent-chunk-card-82').getAttribute('data-status')).toBe('stale');
    // 默认折叠
    expect(screen.getByTestId('agent-chunk-content-81').className).toMatch(/Clamped/);
  });

  it('展开全文 → 展示 contentHash/timeFrom/timeTo/msgTypes/chunkerVersion', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId('agent-chunk-card-81');

    await user.click(screen.getByTestId('agent-chunk-toggle-81'));
    expect(screen.getByTestId('agent-chunk-content-81').className).not.toMatch(/Clamped/);
    const detail = screen.getByTestId('agent-chunk-detail-81');
    expect(detail).toHaveTextContent('hash_abc123');
    expect(detail).toHaveTextContent('2026-12-17 12:00:00');
    expect(detail).toHaveTextContent('text, text');
    expect(detail).toHaveTextContent('2');
  });

  it('状态筛选 → 以 status 请求并重置 offset', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId('agent-chunk-card-81');

    await user.click(screen.getByTestId('memory-status-tab-stale'));
    await waitFor(() =>
      expect(mChunks).toHaveBeenLastCalledWith(11, expect.objectContaining({ status: 'stale', offset: 0 })),
    );
  });

  it('群筛选 + 分页触发正确参数', async () => {
    mChunks.mockResolvedValue({ ...chunksFixture, total: 45 });
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId('agent-chunk-card-81');

    await user.click(screen.getByTestId('agent-chunks-pager-next'));
    await waitFor(() =>
      expect(mChunks).toHaveBeenLastCalledWith(11, expect.objectContaining({ offset: 20, limit: 20 })),
    );

    await user.click(screen.getByTestId('agent-memory-group-select'));
    await user.click(screen.getByTestId('agent-memory-group-select-option-251'));
    await waitFor(() =>
      expect(mChunks).toHaveBeenLastCalledWith(11, expect.objectContaining({ groupId: 251, offset: 0 })),
    );
  });

  it('空数据 → 空态；失败 → 错误并重试', async () => {
    mChunks.mockResolvedValueOnce({ agentId: 11, total: 0, limit: 20, offset: 0, items: [] });
    const { unmount } = renderPage();
    expect(await screen.findByTestId('agent-chunks-empty')).toBeInTheDocument();
    unmount();

    mChunks.mockRejectedValueOnce(new Error('boom'));
    renderPage();
    expect(await screen.findByTestId('agent-chunks-error')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('agent-chunks-retry'));
    expect(await screen.findByTestId('agent-chunk-card-81')).toBeInTheDocument();
  });

  it('筛选后为空结果仍显示 StatusTabs，可切回「全部」', async () => {
    const user = userEvent.setup();
    mChunks.mockImplementation(async (_agentId: number, opts?: { status?: string }) => {
      if (opts?.status === 'stale') {
        return { agentId: 11, total: 0, limit: 20, offset: 0, items: [] };
      }
      return chunksFixture;
    });
    renderPage();
    await screen.findByTestId('agent-chunk-card-81');

    await user.click(screen.getByTestId('memory-status-tab-stale'));
    // 空态下应仍可见筛选 Tab（否则用户无法切回）
    expect(await screen.findByTestId('agent-chunks-empty')).toBeInTheDocument();
    expect(screen.getByTestId('agent-chunks-status-tabs')).toBeInTheDocument();

    await user.click(screen.getByTestId('memory-status-tab-all'));
    expect(await screen.findByTestId('agent-chunk-card-81')).toBeInTheDocument();
  });

  it('先成功返回空列表，再刷新失败 → 显示错误态并可重试（不显示成空态）', async () => {
    const user = userEvent.setup();
    mChunks.mockResolvedValueOnce({ agentId: 11, total: 0, limit: 20, offset: 0, items: [] });
    renderPage();
    expect(await screen.findByTestId('agent-chunks-empty')).toBeInTheDocument();

    mChunks.mockRejectedValueOnce(new Error('boom'));
    await user.click(screen.getByTestId('agent-memory-refresh'));

    expect(await screen.findByTestId('agent-chunks-error')).toBeInTheDocument();
    expect(screen.queryByTestId('agent-chunks-empty')).not.toBeInTheDocument();
    // 重试成功后恢复列表
    mChunks.mockResolvedValue(chunksFixture);
    await user.click(screen.getByTestId('agent-chunks-retry'));
    expect(await screen.findByTestId('agent-chunk-card-81')).toBeInTheDocument();
  });

  it('分页失败不推进页码（仍停留在第一页）', async () => {
    const user = userEvent.setup();
    mChunks.mockResolvedValueOnce({ ...chunksFixture, total: 45 });
    renderPage();
    await screen.findByTestId('agent-chunk-card-81');

    mChunks.mockRejectedValueOnce(new Error('boom'));
    await user.click(screen.getByTestId('agent-chunks-pager-next'));
    await waitFor(() => expect(mChunks).toHaveBeenLastCalledWith(11, expect.objectContaining({ offset: 20 })));

    // 失败后仍展示旧页数据，且页码不变（第 1 / 3 页）
    expect(screen.getByTestId('agent-chunks-pager')).toHaveTextContent('第 1 / 3 页');
    expect(screen.getByTestId('agent-chunk-card-81')).toBeInTheDocument();
  });
});
