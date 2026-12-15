// AgentView shell 测试。核心是一键鉴权(ensureAgentToken → agentMe)→「我的 Agent」列表/编辑器。

import { beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { renderWithProviders, screen, waitFor } from '@/test/render';

vi.mock('./agentAuth', () => ({
  ensureAgentToken: vi.fn(),
}));

vi.mock('./api', () => ({
  agentMe: vi.fn(),
  listAgents: vi.fn(),
  createAgent: vi.fn(),
  updateAgent: vi.fn(),
  deleteAgent: vi.fn(),
  enableAgent: vi.fn(),
  disableAgent: vi.fn(),
  getAgentKnowledge: vi.fn(),
  createKnowledgeItem: vi.fn(),
  updateKnowledgeItem: vi.fn(),
  deleteKnowledgeItem: vi.fn(),
  uploadAgentDocument: vi.fn(),
  getAgentDocument: vi.fn(),
  deleteAgentDocument: vi.fn(),
}));

import AgentView from './index';
import {
  agentMe,
  createAgent,
  deleteAgent,
  disableAgent,
  enableAgent,
  getAgentKnowledge,
  listAgents,
} from './api';
import { ensureAgentToken } from './agentAuth';
import {
  agentFixture,
  agentPendingFixture,
  authMeFixture,
  knowledgeFixture,
} from './__fixtures__/agentServer';

const mEnsure = vi.mocked(ensureAgentToken);
const mMe = vi.mocked(agentMe);
const mList = vi.mocked(listAgents);
const mCreate = vi.mocked(createAgent);
const mDelete = vi.mocked(deleteAgent);
const mDisable = vi.mocked(disableAgent);
const mEnable = vi.mocked(enableAgent);
const mKnowledge = vi.mocked(getAgentKnowledge);

beforeEach(() => {
  mEnsure.mockReset();
  mMe.mockReset();
  mList.mockReset();
  mCreate.mockReset();
  mDelete.mockReset();
  mDisable.mockReset();
  mEnable.mockReset();
  mKnowledge.mockReset();

  mEnsure.mockResolvedValue('TOKEN');
  mMe.mockResolvedValue(authMeFixture);
  mList.mockResolvedValue([agentFixture]);
  mKnowledge.mockResolvedValue(knowledgeFixture);
});

describe('<AgentView>', () => {
  it('一键鉴权成功 → 渲染我的 Agent 列表 + 选中首个 Agent 的编辑器', async () => {
    renderWithProviders(<MemoryRouter><AgentView /></MemoryRouter>);

    await waitFor(() => expect(mMe).toHaveBeenCalled());
    expect(await screen.findByText(authMeFixture.displayName)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /新建 Agent/ })).toBeInTheDocument();
    // 列表中与编辑器标题各出现一次
    expect((await screen.findAllByText(agentFixture.name)).length).toBeGreaterThan(0);
    // 知识库概览卡片（统计信息展示，点击进入独立子页面）
    await waitFor(() => expect(mKnowledge).toHaveBeenCalledWith(agentFixture.id));
    expect(await screen.findByTestId('knowledge-summary')).toBeInTheDocument();
    expect(screen.getByTestId('open-knowledge-page-btn')).toHaveTextContent(/管理知识库/);
    expect(await screen.findByTestId('summary-text-count')).toHaveTextContent('1');
    expect(await screen.findByTestId('summary-doc-count')).toHaveTextContent('1');
    expect(await screen.findByTestId('summary-chunk-count')).toHaveTextContent('8');
  });

  it('点击知识库卡片「管理知识库」→ 跳转独立知识管理子页面', async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <MemoryRouter initialEntries={['/agent']}>
        <Routes>
          <Route path="/agent" element={<AgentView />} />
          <Route path="/agent/:agentId/knowledge" element={<div>KNOWLEDGE_SUBPAGE</div>} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByText(authMeFixture.displayName);
    await user.click(await screen.findByTestId('open-knowledge-page-btn'));
    expect(await screen.findByText('KNOWLEDGE_SUBPAGE')).toBeInTheDocument();
  });

  it('铸 token 失败(our-chat 会话失效)→ 显示 authError,不调 agentMe', async () => {
    mEnsure.mockRejectedValue(new Error('mint failed'));

    renderWithProviders(<MemoryRouter><AgentView /></MemoryRouter>);

    expect(await screen.findByText(/需要先登录 our-chat 才能使用 Agent/)).toBeInTheDocument();
    expect(mMe).not.toHaveBeenCalled();
  });

  it('铸 token 成功但验活 401 → 显示 authError', async () => {
    mEnsure.mockResolvedValue('STALE');
    mMe.mockRejectedValue(new Error('unauthorized'));

    renderWithProviders(<MemoryRouter><AgentView /></MemoryRouter>);

    expect(await screen.findByText(/需要先登录 our-chat 才能使用 Agent/)).toBeInTheDocument();
  });

  it('列表为空 → 显示空态引导与「新建 Agent」', async () => {
    mList.mockResolvedValue([]);

    renderWithProviders(<MemoryRouter><AgentView /></MemoryRouter>);

    expect(await screen.findByText(/还没有 Agent/)).toBeInTheDocument();
    expect(screen.getByText(/选择左侧 Agent 开始编辑/)).toBeInTheDocument();
  });

  it('新建 Agent:填名称保存 → 调 createAgent 并展示创建引导', async () => {
    const created = { ...agentFixture, id: 99, name: '群规助手', bizUserId: 30001 };
    mCreate.mockResolvedValue(created);
    const user = userEvent.setup();

    renderWithProviders(<MemoryRouter><AgentView /></MemoryRouter>);
    await screen.findByText(authMeFixture.displayName);

    // 顶栏「新建 Agent」按钮 + 左侧新建按钮均触发新建;取第一个
    const newButtons = screen.getAllByRole('button', { name: /新建 Agent/ });
    await user.click(newButtons[0]);

    const nameInput = await screen.findByPlaceholderText('给 Agent 起个名字');
    await user.type(nameInput, '群规助手');
    await user.click(screen.getByRole('button', { name: '创建' }));

    await waitFor(() =>
      expect(mCreate).toHaveBeenCalledWith(expect.objectContaining({ name: '群规助手' })),
    );
    expect(await screen.findByText(/Agent 已创建/)).toBeInTheDocument();
  });

  it('pending Agent 显示开通中提示与刷新按钮', async () => {
    mList.mockResolvedValue([agentPendingFixture]);

    renderWithProviders(<MemoryRouter><AgentView /></MemoryRouter>);

    expect(await screen.findByText(/Agent 身份开通中/)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: '刷新' }).length).toBeGreaterThan(0);
  });

  it('删除 Agent:先弹统一确认弹窗，点击确认后调 deleteAgent', async () => {
    mDelete.mockResolvedValue(undefined);
    const user = userEvent.setup();

    renderWithProviders(<MemoryRouter><AgentView /></MemoryRouter>);
    await screen.findByText(authMeFixture.displayName);

    await user.click(await screen.findByRole('button', { name: '删除 Agent' }));
    expect(await screen.findByTestId('delete-agent-confirm')).toBeInTheDocument();
    expect(mDelete).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('confirm-dialog-confirm'));
    await waitFor(() => expect(mDelete).toHaveBeenCalledWith(agentFixture.id));
  });

  it('停用 Agent:统一确认弹窗确认后调 disableAgent,更新为已停用并显示提示', async () => {
    mDisable.mockResolvedValue({ ...agentFixture, status: 'disabled' });
    const user = userEvent.setup();

    renderWithProviders(<MemoryRouter><AgentView /></MemoryRouter>);
    await screen.findByText(authMeFixture.displayName);

    await user.click(await screen.findByRole('button', { name: '停用 Agent' }));
    expect(await screen.findByTestId('disable-agent-confirm')).toBeInTheDocument();
    await user.click(screen.getByTestId('confirm-dialog-confirm'));
    await waitFor(() => expect(mDisable).toHaveBeenCalledWith(agentFixture.id));
    expect(await screen.findByText(/Agent 已停用，暂不会在群内应答/)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: '启用 Agent' })).toBeInTheDocument();
  });

  it('启用 Agent:调 enableAgent 并恢复运行中', async () => {
    mList.mockResolvedValue([{ ...agentFixture, status: 'disabled' }]);
    mEnable.mockResolvedValue({ ...agentFixture, status: 'active' });
    const user = userEvent.setup();

    renderWithProviders(<MemoryRouter><AgentView /></MemoryRouter>);
    await screen.findByText(authMeFixture.displayName);

    await user.click(await screen.findByRole('button', { name: '启用 Agent' }));
    await waitFor(() => expect(mEnable).toHaveBeenCalledWith(agentFixture.id));
    expect(await screen.findByRole('button', { name: '停用 Agent' })).toBeInTheDocument();
  });

  it('确认弹窗取消时不调 deleteAgent', async () => {
    const user = userEvent.setup();

    renderWithProviders(<MemoryRouter><AgentView /></MemoryRouter>);
    await screen.findByText(authMeFixture.displayName);

    await user.click(await screen.findByRole('button', { name: '删除 Agent' }));
    expect(await screen.findByTestId('delete-agent-confirm')).toBeInTheDocument();
    await user.click(screen.getByTestId('confirm-dialog-cancel'));
    expect(mDelete).not.toHaveBeenCalled();
  });
});
