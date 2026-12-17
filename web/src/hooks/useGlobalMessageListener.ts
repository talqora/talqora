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

// refreshConversations 只重拉会话相关基线(会话列表 + 最后消息)。
// 群相关实时事件(被拉进群 / 群改名 / 成员变化)复用它,避免连好友列表一起重拉。
export async function refreshConversations(
  userId: number,
  dispatch: Dispatch,
  refs: ChatBaselineRefs,
): Promise<void> {
  const res1 = await getUserConversationList(userId);
  const list = res1.data ?? [];
  await dispatch(initGlobalUserConversations(list));
  const [res2, res3] = await Promise.all([getConversationList(list), getLastMessage(list)]);
  refs.conversations = res2.data ?? {};
  dispatch(initGlobalConversations(refs.conversations));
  dispatch(initLastMessages(res3.data ?? {}));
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
      // 群会话不能按单聊 id 解析(group_91 的 "91" 是群 id,不是用户 id):
      // 会话项由 groupCreated 事件/首屏基线补全,这里只更新预览,避免误查用户。
      if (msg.conversationId.startsWith('group_')) {
        dispatch(addLastMessage({ conversationId: msg.conversationId, message: msg }));
        if (msg.type !== 'conference') audio?.play();
        return;
      }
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

export default function useGlobalMessageListener(ready = true) {
    const userId = useSelector((state: RootState) => state.user.id);
    // 会话基线引用:createMessageHandler 用它判断"会话是否已存在",
    // 曾是永远为空的常量 {},导致每条消息都走一次 searchUser 兜底。这里跟随 store 同步。
    const globalConversations = useSelector((state: RootState) => state.chat.globalConversations);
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
      if (!ready || userId <= 0) return;
      void refreshChatBaseline(userId, dispatch, baselineRefs());
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [ready, userId]);

    // store 里的会话表变化时同步到 ref(handler 闭包通过同一个 ref 对象读最新值)
    useEffect(() => {
      globalConversationsRef.current = globalConversations;
      refs.current.conversations = globalConversations;
    }, [globalConversations]);

    useEffect(() => {
       if (!ready || userId <= 0) return;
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
       // 群事件(被别人拉进群 / 群名变化 / 成员变化):重拉会话基线,会话列表即时出现。
       // 建群给全员推、加人给新老成员分别推,多帧在 300ms 内去抖成一次拉取。
       let refreshTimer: number | null = null;
       const handleGroupChanged = () => {
        if (refreshTimer != null) return;
        refreshTimer = window.setTimeout(() => {
          refreshTimer = null;
          void refreshConversations(userId, dispatch, refs.current).catch((err: Error) => {
            console.error('群事件后刷新会话列表失败:', err.message);
          });
        }, 300);
       };
       // 监听 gateway 下行帧,更新消息列表,消息派发逻辑由后端实现
        const offMsg = wsClient.on('receiveMessage', handleMessage);
        const offFriendReq = wsClient.on('receiveFriendReq', handleNewFriendReq);
        const offFriendChanged = wsClient.on('friendListChanged', handleFriendListChanged);
        const offGroupCreated = wsClient.on('groupCreated', handleGroupChanged);
        const offGroupRenamed = wsClient.on('groupRenamed', handleGroupChanged);
        const offGroupMembers = wsClient.on('groupMembersChanged', handleGroupChanged);
       return () => {
          console.log('退出登录时，移除事件监听');
          offMsg(); // 退出登录时，移除事件监听
          offFriendReq();
          offFriendChanged();
          offGroupCreated();
          offGroupRenamed();
          offGroupMembers();
          if (refreshTimer != null) window.clearTimeout(refreshTimer);
          wsClient.disconnect(); // 断开 ws 连接
       };

  }, [ready, userId, dispatch, baselineRefs]);
}
