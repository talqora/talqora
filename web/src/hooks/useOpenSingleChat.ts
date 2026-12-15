// 打开单聊会话：好友详情页/资料面板共用。
// 保证单聊会话存在并进入 /chat/:conversationId，由 ChatView 负责后续消息同步。
import { useCallback } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { useNavigate } from 'react-router-dom';
import {
  getConversationMessages,
  updateConversationTime,
} from '@/globalApi/chatApi';
import {
  addConversation,
  addUserConversation,
  initActiveConversation,
  initGlobalMessages,
} from '@/store/chatStore';
import type { RootState } from '@/store/rootStore';

export interface OpenSingleChatTarget {
  id: number;
  username?: string;
  nickname?: string | null;
  avatar?: string | null;
  remark?: string | null;
}

export function singleConversationId(a: number, b: number): string {
  return `single_${Math.min(a, b)}_${Math.max(a, b)}`;
}

export function useOpenSingleChat() {
  const navigate = useNavigate();
  const dispatch = useDispatch();
  const userId = useSelector((state: RootState) => state.user.id);
  const globalConversations = useSelector((state: RootState) => state.chat.globalConversations);

  return useCallback(
    async (target: OpenSingleChatTarget) => {
      if (!userId || !target.id || target.id === userId) return;
      const conversationId = singleConversationId(userId, target.id);
      const now = new Date().toISOString();
      // 优先刷新会话活跃时间；即使接口失败也继续本地补会话并跳转，避免好友无法进聊天。
      try {
        await updateConversationTime({ conversationId, userId });
      } catch (err) {
        console.warn('更新会话时间失败，继续进入会话:', (err as Error).message);
      }
      if (!globalConversations[conversationId]) {
        dispatch(
          addConversation({
            id: conversationId,
            convType: 'single',
            title: target.remark || target.nickname || target.username || String(target.id),
            avatar: target.avatar ?? '',
            nextSeq: 0,
            createdAt: now,
            updatedAt: now,
          }),
        );
        dispatch(
          addUserConversation({
            id: 0,
            userId,
            conversationId,
            lastReadMessageId: '',
            lastSyncedSeq: 0,
            lastReadSeq: 0,
            mentionSeq: 0,
            unreadCount: 0,
            isMuted: false,
            isPinned: false,
            isArchived: false,
            joinedAt: now,
            lastActivity: now,
          }),
        );
      }
      try {
        const res = await getConversationMessages(conversationId);
        dispatch(initGlobalMessages(res.data ?? []));
      } catch {
        // ChatView 进入路由后会再拉一次，这里失败不阻断导航。
      }
      dispatch(initActiveConversation(conversationId));
      navigate(`/chat/${conversationId}`);
    },
    [dispatch, globalConversations, navigate, userId],
  );
}
