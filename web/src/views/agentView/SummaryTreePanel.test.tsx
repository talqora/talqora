// SummaryTreePanel 测试：树状架构图渲染 + 默认展开一层 + 点击节点展开详情 + 群切换 + 三态。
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
import SummaryTreePanel from './SummaryTreePanel';
import { getAgent, getAgentMemoryOverview, getAgentSummaryTrees } from './api';
import { useState } from 'react';
import {
  agentFixture,
  memoryOverviewFixture,
  summaryTreeListFixture,
  summaryTreesFixture,
} from './__fixtures__/agentServer';

const mGetAgent = vi.mocked(getAgent);
const mOverview = vi.mocked(getAgentMemoryOverview);
const mTrees = vi.mocked(getAgentSummaryTrees);

// 受控壳：模拟父级把 groupId 作为 prop 传入并受控更新。
function SummaryTreePanelHarness() {
  const [groupId, setGroupId] = useState<number | null>(250);
  return (
    <>
      <button
        type="button"
        onClick={() => setGroupId(251)}
        data-testid="harness-switch-to-251"
      >
        switch
      </button>
      <SummaryTreePanel
        agentId={11}
        groups={memoryOverviewFixture.groups}
        groupId={groupId}
        onGroupChange={setGroupId}
        refreshKey={0}
      />
    </>
  );
}

function mockTreeApi() {
  mTrees.mockImplementation(async (_agentId: number, groupId?: number) => {
    if (groupId == null) return summaryTreeListFixture;
    const group = summaryTreesFixture.groups.find((item) => item.groupId === groupId);
    return group
      ? { ...summaryTreesFixture, groupCount: 1, nodeCount: group.nodeCount, groups: [group] }
      : { agentId: 11, groupCount: 0, nodeCount: 0, groups: [] };
  });
}

function renderTreePage() {
  return renderWithProviders(
    <MemoryRouter initialEntries={['/agent/11/memory/summary-tree']}>
      <Routes>
        <Route path="/agent/:agentId/memory/:feature" element={<AgentMemoryPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  mGetAgent.mockReset();
  mOverview.mockReset();
  mTrees.mockReset();
  mGetAgent.mockResolvedValue(agentFixture);
  mOverview.mockResolvedValue(memoryOverviewFixture);
});

describe('<SummaryTreePanel>', () => {
  it('默认选中第一个群，默认展开一层：根节点与它的子节点都可见，子节点详情未展开', async () => {
    mockTreeApi();
    renderTreePage();

    expect(await screen.findByText('父级摘要：巡检交接')).toBeInTheDocument();
    // 群级元数据来自 detail.group
    const meta = screen.getByTestId('agent-summary-tree-meta');
    expect(meta).toHaveTextContent('group_250');
    expect(meta).toHaveTextContent('覆盖到 seq 120');
    // 最高层级徽标在工具栏
    expect(screen.getByTestId('agent-summary-tree-group-select')).toBeInTheDocument();
    // 根节点（L1）默认展开，子节点（L0）横排展示
    expect(screen.getByText('L1')).toBeInTheDocument();
    expect(screen.getByText('seq 1..40')).toBeInTheDocument();
    expect(screen.getByText('叶子摘要：台账确认')).toBeInTheDocument();
    expect(screen.getByText('叶子摘要：值班室交接')).toBeInTheDocument();
    // 默认展开一层：根节点被选中，详情在树图下方展示（卡片本身只展示 title/层级/seq）
    expect(screen.getByTestId('agent-memory-detail-100')).toHaveTextContent(/父级摘要正文/);
    expect(screen.queryByTestId('agent-memory-detail-101')).not.toBeInTheDocument();
  });

  it('点击根节点展开查看 content/structured/sourceMsgIds 与元数据，再点收起', async () => {
    mockTreeApi();
    const user = userEvent.setup();
    renderTreePage();
    await screen.findByText('父级摘要：巡检交接');

    // 默认展开一层时根节点已展开且有选中态：详情面板展示根节点 content/structured
    expect(await screen.findByText(/父级摘要正文/)).toBeInTheDocument();
    expect(screen.getByText('关键事实')).toBeInTheDocument();
    expect(screen.getByText(/交接时间 18 点/)).toBeInTheDocument();
    expect(screen.getByTestId('agent-memory-detail-100')).toHaveTextContent('deepseek-chat');

    // 点击收起根节点 → 详情与子节点隐藏
    await user.click(screen.getByTestId('agent-memory-toggle-100'));
    expect(screen.queryByText(/父级摘要正文/)).not.toBeInTheDocument();
    expect(screen.queryByText('叶子摘要：台账确认')).not.toBeInTheDocument();

    // 再点击展开 → 恢复
    await user.click(screen.getByTestId('agent-memory-toggle-100'));
    expect(await screen.findByText(/父级摘要正文/)).toBeInTheDocument();
    expect(screen.getByText('叶子摘要：台账确认')).toBeInTheDocument();
  });

  it('点击子节点展示其 content/sourceMsgIds/structured 详情', async () => {
    mockTreeApi();
    const user = userEvent.setup();
    renderTreePage();
    await screen.findByText('父级摘要：巡检交接');

    await user.click(screen.getByTestId('agent-memory-toggle-101'));
    expect(await screen.findByText(/叶子摘要正文：确认台账按月份分页/)).toBeInTheDocument();
    const leafDetail = screen.getByTestId('agent-memory-detail-101');
    expect(leafDetail).toHaveTextContent('11, 12');
    expect(leafDetail).toHaveTextContent('台账按月份分页');

    // 再点一次收起详情，回到根节点详情
    await user.click(screen.getByTestId('agent-memory-toggle-101'));
    expect(screen.queryByText(/叶子摘要正文：确认台账按月份分页/)).not.toBeInTheDocument();
  });

  it('节点按层级设置 data-level，子节点横排在父节点下方（树状结构）', async () => {
    mockTreeApi();
    renderTreePage();
    await screen.findByText('父级摘要：巡检交接');

    const rootNode = screen.getByTestId('agent-memory-node-100');
    const leafNode = screen.getByTestId('agent-memory-node-101');
    expect(rootNode).toHaveAttribute('data-level', '1');
    expect(leafNode).toHaveAttribute('data-level', '0');
    // 子节点是根节点分支容器内的子孙（父子层级关系由嵌套 DOM 体现）
    expect(rootNode.contains(leafNode)).toBe(true);
  });

  it('切换群 → 重新请求该群树并渲染对应节点，节点数同步为当前群', async () => {
    mockTreeApi();
    const user = userEvent.setup();
    renderTreePage();
    const trigger = await screen.findByTestId('agent-summary-tree-group-select');
    expect(trigger).toHaveTextContent('群 250');

    // 首屏节点数来自 detail.nodeCount = 3，而非全群总计 4
    expect(screen.getByTestId('agent-summary-tree-node-count')).toHaveTextContent('3 个节点');

    await user.click(trigger);
    await user.click(screen.getByTestId('agent-summary-tree-group-select-option-251'));
    expect(await screen.findByText('第二个群的叶子')).toBeInTheDocument();
    expect(screen.queryByText('父级摘要：巡检交接')).not.toBeInTheDocument();
    expect(screen.getByTestId('agent-summary-tree-meta')).toHaveTextContent('暂无摘要水位');
    expect(mTrees).toHaveBeenLastCalledWith(11, 251);
    expect(screen.getByTestId('agent-summary-tree-node-count')).toHaveTextContent('1 个节点');
  });

  it('树上无节点 → 空态，不是错误态', async () => {
    mTrees.mockImplementation(async (_agentId: number, groupId?: number) => {
      if (groupId == null) return summaryTreeListFixture;
      return {
        agentId: 11,
        groupCount: 1,
        nodeCount: 0,
        groups: [{ ...summaryTreesFixture.groups[0], tree: [], nodeCount: 0 }],
      };
    });
    renderTreePage();

    expect(await screen.findByTestId('agent-summary-tree-detail-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('agent-summary-tree-error')).not.toBeInTheDocument();
  });

  it('接口失败 → 错误态并可重试', async () => {
    mTrees.mockRejectedValueOnce(new Error('boom'));
    renderTreePage();

    expect(await screen.findByTestId('agent-summary-tree-error')).toBeInTheDocument();
    mockTreeApi();
    await userEvent.click(screen.getByTestId('agent-summary-tree-retry'));
    expect(await screen.findByText('父级摘要：巡检交接')).toBeInTheDocument();
  });

  it('无群元数据 → 空态提示', async () => {
    mOverview.mockResolvedValue({
      ...memoryOverviewFixture,
      groupCount: 0,
      groups: [],
    });
    mTrees.mockResolvedValue({ agentId: 11, groupCount: 0, nodeCount: 0, groups: [] });
    renderTreePage();

    expect(await screen.findByTestId('agent-summary-tree-empty')).toBeInTheDocument();
  });

  it('点击刷新(refreshKey 变化) → 重新请求列表与当前群树', async () => {
    const user = userEvent.setup();
    mockTreeApi();
    renderTreePage();
    await screen.findByText('父级摘要：巡检交接');
    const listCalls = mTrees.mock.calls.filter(([, gid]) => gid == null).length;
    const detailCalls = mTrees.mock.calls.filter(([, gid]) => gid === 250).length;

    await user.click(screen.getByTestId('agent-memory-refresh'));

    await waitFor(() =>
      expect(mTrees.mock.calls.filter(([, gid]) => gid == null).length).toBeGreaterThan(listCalls),
    );
    await waitFor(() =>
      expect(mTrees.mock.calls.filter(([, gid]) => gid === 250).length).toBeGreaterThan(detailCalls),
    );
    // 仍展示当前群的树
    expect(await screen.findByText('父级摘要：巡检交接')).toBeInTheDocument();
  });

  it('groupId prop 变化（父级切换群）→ 请求新群并展示新群树', async () => {
    // 用受控壳模拟父级 groupId 变化（旧实现只依赖 agentId，不会重载）。
    mockTreeApi();
    renderWithProviders(
      <MemoryRouter>
        <SummaryTreePanelHarness />
      </MemoryRouter>,
    );
    await screen.findByText('父级摘要：巡检交接');

    await userEvent.click(screen.getByTestId('harness-switch-to-251'));

    expect(await screen.findByText('第二个群的叶子')).toBeInTheDocument();
    expect(screen.queryByText('父级摘要：巡检交接')).not.toBeInTheDocument();
    expect(mTrees).toHaveBeenLastCalledWith(11, 251);
  });

  it('多个根节点并排展示（森林）', async () => {
    mTrees.mockImplementation(async (_agentId: number, groupId?: number) => {
      if (groupId == null) return summaryTreeListFixture;
      const [first] = summaryTreesFixture.groups;
      const secondRoot = {
        ...first.tree[0],
        id: 900,
        level: 1,
        seqFrom: 41,
        seqTo: 80,
        title: '第二棵树根节点',
        children: [],
        childIds: [],
      };
      return {
        agentId: 11,
        groupCount: 1,
        nodeCount: 2,
        groups: [{ ...first, nodeCount: 2, tree: [first.tree[0], secondRoot] }],
      };
    });
    renderTreePage();

    expect(await screen.findByText('父级摘要：巡检交接')).toBeInTheDocument();
    expect(screen.getByText('第二棵树根节点')).toBeInTheDocument();
  });

  it('详情请求失败 → 详情错误态有失败标题（不是「暂无数据」）', async () => {
    mTrees.mockImplementation(async (_agentId: number, groupId?: number) => {
      if (groupId == null) return summaryTreeListFixture;
      throw new Error('boom');
    });
    renderTreePage();

    const errorBlock = await screen.findByTestId('agent-summary-tree-detail-error');
    expect(errorBlock.getAttribute('data-state')).toBe('error');
    expect(errorBlock).toHaveTextContent('加载该群分层摘要树失败');
    expect(errorBlock).not.toHaveTextContent('暂无数据');
    expect(screen.getByTestId('agent-summary-tree-detail-retry')).toBeInTheDocument();
  });
});
