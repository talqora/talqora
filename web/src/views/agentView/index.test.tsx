// AgentView shell 测试。核心是一键鉴权(ensureAgentToken → agentMe)→「我的 Agent」列表/编辑器。

import { beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { fireEvent } from '@testing-library/react';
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
  getAgentKnowledgeBases: vi.fn(),
  updateAgentKnowledgeBases: vi.fn(),
  getAgentSummaryTrees: vi.fn(),
}));

vi.mock('@/views/knowledgeView/api', () => ({
  listKnowledgeBases: vi.fn(),
  getKnowledgeOverview: vi.fn(),
  createKnowledgeItem: vi.fn(),
  updateKnowledgeItem: vi.fn(),
  deleteKnowledgeItem: vi.fn(),
  uploadKnowledgeDocument: vi.fn(),
  getKnowledgeDocument: vi.fn(),
  deleteKnowledgeDocument: vi.fn(),
  getKnowledgeHistory: vi.fn(),
  createKnowledgeBase: vi.fn(),
  updateKnowledgeBase: vi.fn(),
  deleteKnowledgeBase: vi.fn(),
  chatWithKnowledge: vi.fn(),
}));

vi.mock('@/globalApi/uploadApi', () => ({
  uploadImg: vi.fn(),
}));

vi.mock('@/globalComponents/cropperModal/cropperModal', () => ({
  default: ({ open, onCancel, onOk }: { open: boolean; image: string; onCancel: () => void; onOk: (blob: Blob) => void }) =>
    open ? (
      <div data-testid="mock-cropper">
        <button type="button" onClick={() => onOk(new Blob(['cropped'], { type: 'image/jpeg' }))}>
          mock-crop-ok
        </button>
        <button type="button" onClick={onCancel}>mock-crop-cancel</button>
      </div>
    ) : null,
}));

import AgentView from './index';
import {
  agentMe,
  createAgent,
  deleteAgent,
  disableAgent,
  enableAgent,
  getAgentKnowledgeBases,
  getAgentSummaryTrees,
  listAgents,
  updateAgent,
  updateAgentKnowledgeBases,
} from './api';
import { listKnowledgeBases } from '@/views/knowledgeView/api';
import { ensureAgentToken } from './agentAuth';
import { uploadImg } from '@/globalApi/uploadApi';
import { DEFAULT_AGENT_AVATAR_URL } from '@/utils/agentAvatar';
import {
  agentFixture,
  agentPendingFixture,
  authMeFixture,
  summaryTreesFixture,
} from './__fixtures__/agentServer';

const mEnsure = vi.mocked(ensureAgentToken);
const mMe = vi.mocked(agentMe);
const mList = vi.mocked(listAgents);
const mCreate = vi.mocked(createAgent);
const mUpdate = vi.mocked(updateAgent);
const mDelete = vi.mocked(deleteAgent);
const mDisable = vi.mocked(disableAgent);
const mEnable = vi.mocked(enableAgent);
const mGrants = vi.mocked(getAgentKnowledgeBases);
const mSummaryTrees = vi.mocked(getAgentSummaryTrees);
const mListKb = vi.mocked(listKnowledgeBases);
const mUpdateGrants = vi.mocked(updateAgentKnowledgeBases);
const mUploadImg = vi.mocked(uploadImg);

beforeEach(() => {
  mEnsure.mockReset();
  mMe.mockReset();
  mList.mockReset();
  mCreate.mockReset();
  mUpdate.mockReset();
  mDelete.mockReset();
  mDisable.mockReset();
  mEnable.mockReset();
  mGrants.mockReset();
  mSummaryTrees.mockReset();
  mListKb.mockReset();
  mUpdateGrants.mockReset();
  mUploadImg.mockReset();

  mEnsure.mockResolvedValue('TOKEN');
  mMe.mockResolvedValue(authMeFixture);
  mList.mockResolvedValue([agentFixture]);
  mGrants.mockResolvedValue([]);
  mSummaryTrees.mockResolvedValue(summaryTreesFixture);
  mListKb.mockResolvedValue([
    {
      id: 3,
      name: '研发规范',
      description: '团队规范',
      itemCount: 1,
      docCount: 0,
      chunkCount: 2,
      createdAt: '2026-12-15T08:00:00.000Z',
      updatedAt: '2026-12-15T08:00:00.000Z',
    },
  ]);
  mUpdateGrants.mockResolvedValue([]);
  mUploadImg.mockResolvedValue({
    success: true,
    message: '',
    data: { url: 'https://cos.example.com/uploads/202612/custom-avatar.jpg' },
  });
});

describe('<AgentView>', () => {
  it('一键鉴权成功 → 渲染我的 Agent 列表 + 选中首个 Agent 的编辑器', async () => {
    renderWithProviders(<MemoryRouter><AgentView /></MemoryRouter>);

    await waitFor(() => expect(mMe).toHaveBeenCalled());
    expect(await screen.findByText(authMeFixture.displayName)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /新建 Agent/ })).toBeInTheDocument();
    // 列表中与编辑器标题各出现一次
    expect((await screen.findAllByText(agentFixture.name)).length).toBeGreaterThan(0);
    // Agent 面板只展示知识库授权卡片，不再提供文件上传入口
    await waitFor(() => expect(mGrants).toHaveBeenCalledWith(agentFixture.id));
    expect(await screen.findByTestId('agent-knowledge-auth-card')).toBeInTheDocument();
    // 持久化记忆改为入口卡片，内嵌完整摘要树已移除
    expect(await screen.findByTestId('agent-memory-entry')).toBeInTheDocument();
    expect(screen.getByTestId('agent-memory-entry-btn')).toBeInTheDocument();
    expect(mSummaryTrees).not.toHaveBeenCalled();
    expect(screen.queryByTestId('agent-memory-tree-card')).not.toBeInTheDocument();
    expect(screen.queryByTestId('knowledge-doc-input')).not.toBeInTheDocument();
    expect(screen.queryByTestId('knowledge-upload-btn')).not.toBeInTheDocument();
  });

  it('持久化记忆入口卡片：点击「查看记忆」跳转到 /agent/:id/memory', async () => {
    const user = userEvent.setup();

    renderWithProviders(
      <MemoryRouter initialEntries={['/agent']}>
        <Routes>
          <Route path="/agent" element={<AgentView />} />
          <Route
            path="/agent/:agentId/memory"
            element={<div data-testid="memory-page-stub">memory</div>}
          />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByText(authMeFixture.displayName);

    const entry = await screen.findByTestId('agent-memory-entry');
    expect(entry).toBeInTheDocument();
    // 6 个功能标签都在入口卡片上展示
    expect(entry).toHaveTextContent('分层摘要树');
    expect(entry).toHaveTextContent('原文分块');
    await user.click(screen.getByTestId('agent-memory-entry-btn'));

    expect(await screen.findByTestId('memory-page-stub')).toBeInTheDocument();
  });

  it('新建态不显示持久化记忆入口卡片', async () => {
    const user = userEvent.setup();

    renderWithProviders(<MemoryRouter><AgentView /></MemoryRouter>);
    await screen.findByText(authMeFixture.displayName);

    await user.click(screen.getAllByRole('button', { name: /新建 Agent/ })[0]);
    expect(await screen.findByPlaceholderText('给 Agent 起个名字')).toBeInTheDocument();
    expect(screen.queryByTestId('agent-memory-entry')).not.toBeInTheDocument();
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

  it('卡片式布局展示基础资料/行为要求/知识库，旧 emoji 头像回退默认头像', async () => {
    renderWithProviders(<MemoryRouter><AgentView /></MemoryRouter>);
    await screen.findByText(authMeFixture.displayName);

    expect(await screen.findByTestId('agent-basic-card')).toBeInTheDocument();
    expect(screen.getByTestId('agent-behavior-card')).toBeInTheDocument();
    expect(screen.getByTestId('agent-knowledge-auth-card')).toBeInTheDocument();
    const previewImg = screen.getByTestId('agent-avatar-preview').querySelector('img');
    expect(previewImg?.getAttribute('src')).toBe(DEFAULT_AGENT_AVATAR_URL);
    expect(screen.getByTestId('agent-avatar-change-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('agent-avatar-input')).not.toBeInTheDocument();
  });

  it('更换头像：选图→裁剪→上传 COS→保存提交新头像 URL 并支持恢复默认', async () => {
    const customUrl = 'https://cos.example.com/uploads/202612/custom-avatar.jpg';
    mUpdate.mockResolvedValue({ ...agentFixture, avatar: customUrl });
    const user = userEvent.setup();

    renderWithProviders(<MemoryRouter><AgentView /></MemoryRouter>);
    await screen.findByText(authMeFixture.displayName);

    const input = await screen.findByTestId('agent-avatar-file-input');
    fireEvent.change(input, {
      target: { files: [new File(['fake-png'], 'avatar.png', { type: 'image/png' })] },
    });
    expect(await screen.findByTestId('mock-cropper')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'mock-crop-ok' }));
    await waitFor(() => expect(mUploadImg).toHaveBeenCalledTimes(1));
    expect(mUploadImg.mock.calls[0][0].get('file')).toBeInstanceOf(Blob);

    await waitFor(() => {
      expect(screen.getByTestId('agent-avatar-preview').querySelector('img')?.getAttribute('src')).toBe(customUrl);
    });
    expect(screen.getByTestId('agent-avatar-reset-btn')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => {
      expect(mUpdate).toHaveBeenCalledWith(
        agentFixture.id,
        expect.objectContaining({ avatar: customUrl }),
      );
    });

    await user.click(screen.getByTestId('agent-avatar-reset-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('agent-avatar-preview').querySelector('img')?.getAttribute('src')).toBe(
        DEFAULT_AGENT_AVATAR_URL,
      );
    });
    expect(screen.queryByTestId('agent-avatar-reset-btn')).not.toBeInTheDocument();
  });
});
