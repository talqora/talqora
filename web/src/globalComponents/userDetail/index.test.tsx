import { beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import type { ReactElement } from 'react';
import { renderWithProviders, screen, waitFor } from '@/test/render';
import userReducer, { login } from '@/store/userStore';
import chatReducer, {
  initGlobalFriendInfoList,
  initGlobalFriendList,
} from '@/store/chatStore';
import friendReqReducer, { addFriendReq } from '@/store/friendStore';

const { initiateCallMock, openSingleChatMock } = vi.hoisted(() => ({
  initiateCallMock: vi.fn(),
  openSingleChatMock: vi.fn(),
}));

vi.mock('@/hooks/useCall', () => ({
  useCall: () => ({ initiateCall: initiateCallMock }),
}));
vi.mock('@/hooks/useOpenSingleChat', () => ({
  useOpenSingleChat: () => openSingleChatMock,
}));
vi.mock('@/globalApi/friendApi', () => ({
  searchUser: vi.fn(),
  addFriend: vi.fn(),
  replyFriendReq: vi.fn(),
  updateRemark: vi.fn(),
}));

import UserDetailPanel from './index';
import { addFriend, replyFriendReq, searchUser, updateRemark } from '@/globalApi/friendApi';

const mSearch = vi.mocked(searchUser);
const mAddFriend = vi.mocked(addFriend);
const mReply = vi.mocked(replyFriendReq);
const mRemark = vi.mocked(updateRemark);

const ME_ID = 1;

function makeStore() {
  const store = configureStore({
    reducer: { user: userReducer, chat: chatReducer, friendReq: friendReqReducer },
  });
  store.dispatch(
    login({
      id: ME_ID,
      username: 'me',
      nickname: '我自己',
      email: 'me@example.com',
      avatar: '',
      bio: '我的签名',
      phone: '',
      status: 'online',
      gender: 'male',
      createdAt: '',
      updatedAt: '',
      lastSeen: '',
    }),
  );
  return store;
}

function renderPanel(ui: ReactElement, store = makeStore()) {
  return renderWithProviders(<Provider store={store}>{ui}</Provider>);
}

beforeEach(() => {
  mSearch.mockReset();
  mAddFriend.mockReset();
  mReply.mockReset();
  mRemark.mockReset();
  initiateCallMock.mockReset();
  openSingleChatMock.mockReset();
  mSearch.mockResolvedValue({
    success: true,
    message: '',
    data: {
      exist: true,
      isFriend: false,
      friendInfo: {
        id: 2,
        username: 'stranger',
        nickname: '陌生人',
        avatar: '',
        bio: '这是我',
        gender: 'male',
      },
    },
  });
});

describe('<UserDetailPanel>', () => {
  it('陌生人：展示非好友提示/来源群聊，点击添加好友后切到等待验证', async () => {
    mAddFriend.mockResolvedValue({ success: true, message: '', data: undefined });
    const user = userEvent.setup();
    renderPanel(
      <UserDetailPanel
        userId={2}
        seed={{ userId: 2, username: 'stranger', fromGroupName: '测试群', groupNickname: '群昵称A' }}
      />,
    );

    expect(await screen.findByTestId('user-detail-relation')).toHaveTextContent('非好友');
    expect(screen.getByTestId('user-detail-hint')).toHaveTextContent('对方还不是你的好友');
    expect(screen.getByTestId('user-detail-from-group')).toHaveTextContent('测试群');
    expect(screen.getByTestId('user-detail-group-nickname')).toHaveTextContent('群昵称A');
    expect(screen.queryByTestId('user-detail-send-msg')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('user-detail-add-friend'));
    await waitFor(() => expect(mAddFriend).toHaveBeenCalledWith({ userId: ME_ID, friendId: 2 }));
    expect(await screen.findByTestId('user-detail-pending-out')).toHaveTextContent('等待对方验证');
  });

  it('好友：展示发消息/音视频与备注编辑，点击发消息调用统一单聊入口', async () => {
    mSearch.mockResolvedValue({
      success: false,
      message: '已经是好友',
      data: {
        exist: true,
        isFriend: true,
        friendInfo: { id: 2, username: 'bob', nickname: 'Bobby', avatar: '', bio: '', gender: 'female' },
      },
    });
    mRemark.mockResolvedValue({ success: true, message: '', data: undefined });
    const store = makeStore();
    store.dispatch(initGlobalFriendList({ 2: null }));
    store.dispatch(initGlobalFriendInfoList({ 2: { username: 'bob', avatar: '', gender: 'female' } }));
    const user = userEvent.setup();
    renderPanel(
      <UserDetailPanel userId={2} seed={{ userId: 2, username: 'bob', avatar: '' }} />,
      store,
    );

    expect(await screen.findByTestId('user-detail-relation')).toHaveTextContent('好友');
    expect(screen.getByTestId('user-detail-send-msg')).toBeInTheDocument();
    expect(screen.getByTestId('user-detail-voice-call')).toBeInTheDocument();
    expect(screen.getByTestId('user-detail-video-call')).toBeInTheDocument();

    // 备注：点击进入编辑，回车保存并更新 Redux 好友备注
    await user.click(screen.getByTestId('user-detail-remark'));
    const input = await screen.findByTestId('user-detail-remark-input');
    await user.clear(input);
    await user.type(input, '老B{Enter}');
    await waitFor(() =>
      expect(mRemark).toHaveBeenCalledWith({ userId: ME_ID, friendId: 2, remark: '老B' }),
    );
    expect(store.getState().chat.globalFriendList[2]).toBe('老B');

    // 发消息：交给统一 hook，带当前备注
    await user.click(screen.getByTestId('user-detail-send-msg'));
    expect(openSingleChatMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: 2, username: 'bob', remark: '老B' }),
    );
    // 语音通话
    await user.click(screen.getByTestId('user-detail-voice-call'));
    expect(initiateCallMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: 2, nickname: '老B' }),
      'voice',
    );
  });

  it('收到的好友申请：支持通过验证并立即切换为好友操作', async () => {
    mReply.mockResolvedValue({ success: true, message: '', data: undefined });
    const store = makeStore();
    store.dispatch(
      addFriendReq({
        id: 0,
        userId: ME_ID,
        friendId: 3,
        status: 'pending',
        remark: null,
        createdAt: '',
        updatedAt: '',
        username: 'charlie',
      }),
    );
    const user = userEvent.setup();
    renderPanel(
      <UserDetailPanel userId={3} seed={{ userId: 3, username: 'charlie', avatar: '' }} />,
      store,
    );

    expect(await screen.findByTestId('user-detail-relation')).toHaveTextContent('新朋友');
    expect(screen.getByTestId('user-detail-accept-friend')).toBeInTheDocument();
    expect(screen.getByTestId('user-detail-reject-friend')).toBeInTheDocument();
    await user.click(screen.getByTestId('user-detail-accept-friend'));
    await waitFor(() =>
      expect(mReply).toHaveBeenCalledWith({ userId: ME_ID, friendId: 3, status: 'accepted' }),
    );
    expect(await screen.findByTestId('user-detail-relation')).toHaveTextContent('好友');
    expect(screen.getByTestId('user-detail-send-msg')).toBeInTheDocument();
  });

  it('Agent：展示 Agent 徽标与说明，不提供加好友/私聊/通话', async () => {
    renderPanel(
      <UserDetailPanel
        userId={88}
        seed={{ userId: 88, username: 'bot', nickname: '群助手', avatar: '', type: 'bot', agentId: 12 }}
      />,
    );
    expect(await screen.findByTestId('user-detail-relation')).toHaveTextContent('Agent');
    expect(screen.getByTestId('user-detail-hint')).toHaveTextContent('只能在群内通过 @ 提问');
    expect(screen.queryByTestId('user-detail-add-friend')).not.toBeInTheDocument();
    expect(screen.queryByTestId('user-detail-send-msg')).not.toBeInTheDocument();
    expect(screen.getByTestId('user-detail-identity')).toHaveTextContent('群内 Agent');
    expect(mSearch).not.toHaveBeenCalled();
  });

  it('本人：展示自己资料与邮箱，不展示好友操作', async () => {
    renderPanel(<UserDetailPanel userId={ME_ID} seed={{ userId: ME_ID }} />);
    expect(await screen.findByTestId('user-detail-relation')).toHaveTextContent('我');
    expect(screen.getByTestId('user-detail-email')).toHaveTextContent('me@example.com');
    expect(screen.queryByTestId('user-detail-add-friend')).not.toBeInTheDocument();
    expect(screen.queryByTestId('user-detail-send-msg')).not.toBeInTheDocument();
    expect(mSearch).not.toHaveBeenCalled();
  });
});
