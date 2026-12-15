// 知识管理子页面测试：概览/页签/新建抽屉/删除统一确认弹窗/历史时间线。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { renderWithProviders, screen, waitFor } from '@/test/render';

vi.mock('./agentAuth', () => ({ ensureAgentToken: vi.fn() }));
vi.mock('./api', () => ({
  getAgent: vi.fn(),
  getAgentKnowledge: vi.fn(),
  createKnowledgeItem: vi.fn(),
  updateKnowledgeItem: vi.fn(),
  deleteKnowledgeItem: vi.fn(),
  uploadAgentDocument: vi.fn(),
  getAgentDocument: vi.fn(),
  deleteAgentDocument: vi.fn(),
  getKnowledgeHistory: vi.fn(),
}));

import KnowledgePage from './KnowledgePage';
import {
  getAgent,
  getAgentKnowledge,
  getKnowledgeHistory,
  createKnowledgeItem,
  deleteKnowledgeItem,
} from './api';
import { ensureAgentToken } from './agentAuth';
import {
  agentFixture,
  documentReadyFixture,
  knowledgeEventCreatedFixture,
  knowledgeEventDocReadyFixture,
  knowledgeFixture,
  knowledgeItemReadyFixture,
  knowledgeHistoryFixture,
} from './__fixtures__/agentServer';

const mEnsure = vi.mocked(ensureAgentToken);
const mGetAgent = vi.mocked(getAgent);
const mKnowledge = vi.mocked(getAgentKnowledge);
const mHistory = vi.mocked(getKnowledgeHistory);
const mCreateItem = vi.mocked(createKnowledgeItem);
const mDeleteItem = vi.mocked(deleteKnowledgeItem);

function renderPage(initial = `/agent/${agentFixture.id}/knowledge`) {
  return renderWithProviders(
    <MemoryRouter initialEntries={[initial]}>
      <Routes>
        <Route path="/agent/:agentId/knowledge" element={<KnowledgePage />} />
        <Route path="/agent" element={<div>AGENT_HOME</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mEnsure.mockResolvedValue('TOKEN');
  mGetAgent.mockResolvedValue(agentFixture);
  mKnowledge.mockResolvedValue(knowledgeFixture);
  mHistory.mockResolvedValue(knowledgeHistoryFixture);
  mCreateItem.mockResolvedValue(knowledgeItemReadyFixture);
  mDeleteItem.mockResolvedValue(undefined);
});

describe('<KnowledgePage>', () => {
  it('渲染 Agent 标题、统计卡片、文本知识列表与页签', async () => {
    renderPage();

    expect(await screen.findByTestId('agent-knowledge-page')).toBeInTheDocument();
    expect(screen.getAllByText(/知识库管理/).length).toBeGreaterThan(0);
    expect(screen.getByTestId('knowledge-stat-items')).toHaveTextContent('1');
    expect(screen.getByTestId('knowledge-stat-docs')).toHaveTextContent('1');
    expect(screen.getByTestId('knowledge-stat-chunks')).toHaveTextContent('8');
    expect(await screen.findByTestId('knowledge-item-row')).toHaveTextContent('退换货政策');
    expect(screen.getByTestId('knowledge-tab-text')).toHaveTextContent('文本知识');
    expect(screen.getByTestId('knowledge-tab-docs')).toHaveTextContent('文档');
    expect(screen.getByTestId('knowledge-tab-history')).toHaveTextContent('变更历史');
  });

  it('新建文本知识：打开右侧抽屉 → 保存 → 调用 API 并刷新', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId('knowledge-item-row');

    await user.click(screen.getByTestId('knowledge-add-item-btn'));
    expect(await screen.findByTestId('knowledge-item-modal')).toBeInTheDocument();
    await user.type(screen.getByTestId('knowledge-item-title-input'), '新政策');
    await user.type(screen.getByTestId('knowledge-item-content-input'), '这是一条新知识');
    await user.click(screen.getByTestId('knowledge-item-save-btn'));

    await waitFor(() =>
      expect(mCreateItem).toHaveBeenCalledWith(agentFixture.id, {
        title: '新政策',
        content: '这是一条新知识',
      }),
    );
    await waitFor(() => expect(mKnowledge.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it('删除文本知识：使用统一确认弹窗，不调用浏览器原生 confirm', async () => {
    const nativeConfirm = vi.fn().mockReturnValue(true);
    vi.stubGlobal('confirm', nativeConfirm);
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId('knowledge-item-row');

    await user.click(screen.getByTestId('knowledge-item-delete-btn'));
    expect(await screen.findByTestId('delete-knowledge-confirm')).toBeInTheDocument();
    expect(nativeConfirm).not.toHaveBeenCalled();
    expect(mDeleteItem).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('confirm-dialog-confirm'));
    await waitFor(() => expect(mDeleteItem).toHaveBeenCalledWith(agentFixture.id, knowledgeItemReadyFixture.id));
  });

  it('切换到文档页签展示文档列表与上传区', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId('knowledge-item-row');

    await user.click(screen.getByTestId('knowledge-tab-docs'));
    expect(await screen.findByTestId('knowledge-docs-panel')).toBeInTheDocument();
    expect(screen.getByTestId('knowledge-upload-dropzone')).toBeInTheDocument();
    const docRow = screen.getByTestId('knowledge-doc-row');
    expect(docRow).toHaveAttribute('data-filename', documentReadyFixture.filename);
    expect(docRow).toHaveTextContent('8 片');
  });

  it('变更历史页签展示时间线并可展开快照', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId('knowledge-item-row');

    await user.click(screen.getByTestId('knowledge-tab-history'));
    expect(await screen.findByTestId('knowledge-history-panel')).toBeInTheDocument();
    const rows = await screen.findAllByTestId('knowledge-history-row');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveAttribute('data-action', knowledgeEventCreatedFixture.action);
    expect(rows[1]).toHaveAttribute('data-action', knowledgeEventDocReadyFixture.action);
    await user.click(screen.getAllByTestId('knowledge-history-toggle')[0]);
    const snapshots = await screen.findAllByTestId('knowledge-history-snapshot');
    expect(snapshots[0]).toHaveTextContent(knowledgeItemReadyFixture.content);
  });

  it('返回按钮带回 Agent 选中参数', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId('knowledge-item-row');
    await user.click(screen.getByTestId('knowledge-back-btn'));
    expect(await screen.findByText('AGENT_HOME')).toBeInTheDocument();
  });
});
