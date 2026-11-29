// 全局实时监听器,监听 gateway 下行帧,并更新全局消息状态,在 app.tsx 中使用。
// 实时路径已切到 Go gateway(原生 WS /ws),消息 RTT 打点改在 chatView 的可靠上行 ack 处。
//
// 数据基线拉取抽成 refreshChatBaseline:首屏 mount 与回前台 resync(useAppResync)共用,
// 解决「后台期间实时帧丢失、回前台不恢复」的一半(另一半是消息增量 /user/sync 与呼叫面)。
import { useEffect, useRef, useCallback } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import type { Dispatch } from '@reduxjs/toolkit';
import { wsClient } from '@/ws/wsClient';
import { addGlobalMessage, initGlobalUserConversations, initGlobalConversations,
initGlobalFriendList, initGlobalFriendInfoList, initLastMessages, addLastMessage, addConversation, addGlobalFriend, addGlobalFriendInfo } from '@/store/chatStore';
import type { Message } from '@/globalType/message';
import { getUserConversationList, getConversationList, getLastMessage } from '@/globalApi/chatApi';
import { getFriendList, getFriendReqs, searchUser } from '@/globalApi/friendApi';
import type { Conversation } from '@/globalType/chat';
import type { FriendInfoList } from '@/globalType/friend';
import type { RootState } from '@/store/rootStore';
import { initFriendReqList, addFriendReq } from '@/store/friendStore';
import type { FriendReq } from '@/store/friendStore';
import { isDuplicateMessage, noteMessage } from '@/utils/messageDedup';
import messageSound from '@/assets/audios/message.wav';

// 数据基线拉取需要的「最新值」引用(避免闭包陷阱,resync 与 mount 共用)。
export interface ChatBaselineRefs {
  conversations: Record<string, Conversation>;
  friendInfos: FriendInfoList;
}

// refreshChatBaseline 拉取会话/最后消息/好友/好友请求基线(mount 与回前台 resync 共用)。
export async function refreshChatBaseline(
  userId: number,
  dispatch: Dispatch,
  refs: ChatBaselineRefs,
): Promise<void> {
  const res1 = await getUserConversationList(userId);
  await dispatch(initGlobalUserConversations(res1.data ?? []));
  getConversationList(res1.data ?? []).then((res2) => {
    refs.conversations = res2.data ?? {};
    dispatch(initGlobalConversations(res2.data ?? {}));
  });
  getLastMessage(res1.data ?? []).then((res3) => {
    dispatch(initLastMessages(res3.data ?? {}));
  });
  getFriendList(userId).then((res) => {
    if (!res.data) return;
    dispatch(initGlobalFriendList(res.data.friendId));
    dispatch(initGlobalFriendInfoList(res.data.friendInfo));
    refs.friendInfos = res.data.friendInfo ?? {};
  });
  getFriendReqs(userId).then((res) => {
    dispatch(initFriendReqList(res.data ?? {}));
  });
}

// 处理「新消息」的共用逻辑:seq 幂等 + redux 更新 + 会话兜底创建 + 提示音。
export function createMessageHandler(
  userId: number,
  dispatch: Dispatch,
  refs: ChatBaselineRefs,
  audio: HTMLAudioElement | null,
) {
  return async (msg: Message) => {
    // seq 幂等:resync 增量与实时帧可能重叠(兜底投递/重放/回前台补齐),按会话最大 seq 去重。
    if (isDuplicateMessage(msg.conversationId, msg.seq)) return;
    noteMessage(msg.conversationId, msg.seq);
    dispatch(addGlobalMessage(msg));
    // 如果会话不存在，创建会话
    if (!refs.conversations[msg.conversationId]) {
      const splited = msg.conversationId.split('_');
      const otherUserId = splited[1] === userId.toString() ? splited[2] : splited[1];
      const otherInfo = await searchUser({ keyword: Number(otherUserId), userId });
      const otherUser = otherInfo.data?.friendInfo;
      if (!otherUser) {
        return;
      }
      // 如果好友也不存在，把好友也添加下
      if (!refs.friendInfos[Number(otherUserId)]) {
        dispatch(addGlobalFriend({ friendId: Number(otherUserId), remark: null }));
        dispatch(addGlobalFriendInfo({ friendId: Number(otherUserId), friendInfo: otherUser }));
      }
      dispatch(addConversation({
        id: msg.conversationId,
        convType: 'single',
        title: otherUser.username,
        avatar: otherUser.avatar,
        nextSeq: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }));
    }
    dispatch(addLastMessage({ conversationId: msg.conversationId, message: msg }));
    // 消息提示音。会议记录(发起/结束)不是聊天,不响提示音。
    // 注：大多数现代浏览器禁止在用户与页面交互（点击/键盘）之前自动播放音频
    if (msg.type !== 'conference') audio?.play();
  };
}

export default function useGlobalMessageListener() {
    const userId = useSelector((state: RootState) => state.user.id);
    const dispatch = useDispatch();
    // 用于绑定从后端获取的最新值，避免闭包陷阱
    const globalConversationsRef = useRef<Record<string, Conversation>>({});
    const globalFriendInfoListRef = useRef<FriendInfoList>({});
    const refs = useRef<ChatBaselineRefs>({ conversations: {}, friendInfos: {} });
    // 提示音 Audio 实例放进 ref，全生命周期只 new 一次：
    // 若直接写在组件体里，每次 render 都会重建一个 Audio 对象（浪费且无意义）。
    const audioRef = useRef<HTMLAudioElement | null>(null);
    if (audioRef.current === null) {
        audioRef.current = new Audio(messageSound);
    }

    const baselineRefs = useCallback((): ChatBaselineRefs => {
      refs.current.conversations = globalConversationsRef.current;
      refs.current.friendInfos = globalFriendInfoListRef.current;
      return refs.current;
    }, []);

    // 首次启动应用先从后端获取会话列表和全局消息存到本地(与回前台 resync 共用同一函数)
    useEffect(() => {
      void refreshChatBaseline(userId, dispatch, baselineRefs());
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    useEffect(() => {
       // 连接 gateway(原生 WS /ws;网关无房间概念,身份由 JWT 派生,无需 join)
       wsClient.connect('/ws');
       // 新消息处理函数(seq 幂等 + redux 更新 + 提示音)
       const handleMessage = createMessageHandler(userId, dispatch, baselineRefs(), audioRef.current);
       // 新好友请求处理
       const handleNewFriendReq = (friendReq: FriendReq) => {
        dispatch(addFriendReq(friendReq));
        audioRef.current?.play();
       }
       // 好友列表变化(如好友请求被同意):服务端推 friendListChanged → 重拉好友列表,即时刷新。
       const handleFriendListChanged = () => {
        getFriendList(userId).then(res => {
          if (!res.data) return;
          dispatch(initGlobalFriendList(res.data.friendId));
          dispatch(initGlobalFriendInfoList(res.data.friendInfo));
          globalFriendInfoListRef.current = res.data.friendInfo ?? {};
        });
       }
       // 监听 gateway 下行帧,更新消息列表,消息派发逻辑由后端实现
        const offMsg = wsClient.on('receiveMessage', handleMessage);
        const offFriendReq = wsClient.on('receiveFriendReq', handleNewFriendReq);
        const offFriendChanged = wsClient.on('friendListChanged', handleFriendListChanged);
       return () => {
          console.log('退出登录时，移除事件监听');
          offMsg(); // 退出登录时，移除事件监听
          offFriendReq();
          offFriendChanged();
          wsClient.disconnect(); // 断开 ws 连接
       };

  }, [userId, dispatch, baselineRefs]);
}
