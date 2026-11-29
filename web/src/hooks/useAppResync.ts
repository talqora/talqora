// 回前台重同步:浏览器后台挂起期间,实时帧(消息/来电)可能丢失;回前台一律执行:
//   ① WS 健康探测(heartbeat 等 ack,1.5s 未回 → 立即重连;onopen 自动 Resume 重放邮箱缺口帧)
//   ② REST 基线刷新(会话/最后消息/好友,与首屏共用 refreshChatBaseline)
//   ③ 当前打开会话增量消息(/user/sync,since=本端最大 seq)
//   ④ 活跃通话探测(GET /call/active → 恢复振铃/通话界面)
//   ⑤ 未接来电(GET /call/missed → toast + 回拨)
// 触发源:visibilitychange(hidden→visible)/ online / pageshow(bfcache 恢复);
// 另有前台兜底定时器:页面可见且连接已断时主动重连(防 onclose 事件丢失)。
import { useCallback, useEffect, useRef } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { wsClient } from '@/ws/wsClient';
import { refreshChatBaseline } from './useGlobalMessageListener';
import { getActiveCall, getMissedCalls, type ActiveCallInfo, type MissedCall } from '@/globalApi/callApi';
import { syncMessages } from '@/globalApi/chatApi';
import { restoreCall } from '@/store/callStore';
import { addGlobalMessage } from '@/store/chatStore';
import { searchUser } from '@/globalApi/friendApi';
import { isDuplicateMessage, noteMessage } from '@/utils/messageDedup';
import { getDeviceId } from '@/utils/device';
import type { RootState } from '@/store/rootStore';

const FRONT_DESK_CHECK_MS = 30_000;
const SYNC_MAX_PAGES = 3;

export default function useAppResync() {
  const dispatch = useDispatch();
  const userId = useSelector((state: RootState) => state.user.id);
  const currentUser = useSelector((state: RootState) => state.user);
  const callState = useSelector((state: RootState) => state.call);
  const activeConversation = useSelector((state: RootState) => state.chat.activeConversation);
  const globalMessages = useSelector((state: RootState) => state.chat.globalMessages);
  const inFlight = useRef(false);
  const baselineRefs = useRef({ conversations: {}, friendInfos: {} });

  // 当前打开会话的增量补齐:后台期间 receiveMessage 丢帧的兜底(消息权威在 DB,永远可拉)。
  const syncActiveConversationMessages = useCallback(async () => {
    if (!activeConversation) return;
    const maxSeq = globalMessages.reduce((m, msg) => Math.max(m, msg.seq ?? 0), 0);
    let since = maxSeq;
    for (let page = 0; page < SYNC_MAX_PAGES; page++) {
      const { messages, hasMore } = await syncMessages(activeConversation, since, getDeviceId());
      for (const m of messages) {
        if (isDuplicateMessage(m.conversationId, m.seq)) continue;
        noteMessage(m.conversationId, m.seq);
        dispatch(addGlobalMessage(m));
      }
      if (!hasMore || messages.length === 0) break;
      since = messages[messages.length - 1].seq ?? since;
    }
  }, [activeConversation, globalMessages, dispatch]);

  // 活跃通话恢复:按 status/myRole 恢复界面;本端未丢失的通话不打扰(避免打断存活媒体)。
  const handleActiveCall = useCallback(async (call: ActiveCallInfo) => {
    // 本端 UI 已持有该通话且活跃(如通话中短暂后台、媒体仍通)→ 不恢复;
    // 仅当本端已进入 reconnecting(信令曾断)时补一个 rejoin 触发器。
    if (callState.isActive && callState.callId === call.callId && callState.status !== 'idle' && callState.status !== 'ended') {
      if (callState.status === 'reconnecting' && call.status !== 'ringing') {
        window.dispatchEvent(new CustomEvent('oc:call-rejoin', { detail: call }));
      }
      return;
    }
    // peer 信息补齐(restoreCall 的 remoteUser 渲染需要 username/nickname/avatar)
    let peer = { id: call.peerId, username: '', nickname: '', avatar: '' };
    try {
      const otherInfo = await searchUser({ keyword: call.peerId, userId });
      const u = otherInfo.data?.friendInfo as
        | { id: number; username: string; avatar?: string | null; nickname?: string | null }
        | undefined;
      if (u) peer = { id: call.peerId, username: u.username, nickname: u.nickname ?? '', avatar: u.avatar ?? '' };
    } catch {
      // 保底:id 即可,渲染端再兜底
    }
    const localUser = {
      id: currentUser.id,
      username: currentUser.username,
      nickname: currentUser.nickname ?? '',
      avatar: currentUser.avatar ?? '',
    };
    if (call.status === 'ringing' && call.myRole === 'callee') {
      // 恢复振铃:restoreCall 置 pendingOffer=null,接听时走「被叫发新 offer」的 rejoin 路径。
      dispatch(restoreCall({
        callId: call.callId, localUser, remoteUser: peer, callType: call.callType,
        status: 'ringing', startTime: call.startTime, isMuted: false,
      }));
    } else if (call.status === 'connected' || call.status === 'reconnecting') {
      dispatch(restoreCall({
        callId: call.callId, localUser, remoteUser: peer, callType: call.callType,
        status: 'reconnecting', startTime: call.startTime, isMuted: false,
      }));
      window.dispatchEvent(new CustomEvent('oc:call-rejoin', { detail: call }));
    } else if (call.status === 'ringing' && call.myRole === 'caller') {
      dispatch(restoreCall({
        callId: call.callId, localUser, remoteUser: peer, callType: call.callType,
        status: 'calling', startTime: call.startTime, isMuted: false,
      }));
    }
  }, [callState.isActive, callState.callId, callState.status, currentUser, dispatch, userId]);

  // 未接来电 → 交给 useCall 统一提示(带回拨按钮)。
  const handleMissed = useCallback((missed: MissedCall[]) => {
    if (!missed.length) return;
    window.dispatchEvent(new CustomEvent('oc:missed-calls', { detail: missed }));
  }, []);

  // 回前台三连 + 快照补齐(并发防护:同轮只执行一次)。
  const resync = useCallback(async () => {
    if (inFlight.current || !userId) return;
    inFlight.current = true;
    try {
      // ① WS 健康:半开连接 readyState 仍是 OPEN,必须应用层探测(heartbeat.ack)。
      if (!wsClient.isConnected()) {
        wsClient.reconnectNow();
      } else {
        const alive = await wsClient.ping();
        if (!alive) wsClient.reconnectNow();
      }
      // ②~⑤ 权威快照(与重放帧幂等收敛,见 messageDedup 与 callStore 幂等)。
      await refreshChatBaseline(userId, dispatch, baselineRefs.current);
      await syncActiveConversationMessages();
      const call = await getActiveCall();
      if (call) await handleActiveCall(call);
      handleMissed(await getMissedCalls());
    } catch (err) {
      console.warn('resync 失败', err);
    } finally {
      inFlight.current = false;
    }
  }, [userId, dispatch, handleActiveCall, handleMissed, syncActiveConversationMessages]);

  useEffect(() => {
    const onVisible = () => {
      if (document.hidden) return;
      void resync();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onVisible);
    window.addEventListener('pageshow', onVisible);
    // 前台兜底:onclose 可能因后台冻结丢失,页面可见且连接已断时主动重连。
    const timer = setInterval(() => {
      if (!document.hidden && !wsClient.isConnected()) wsClient.reconnectNow();
    }, FRONT_DESK_CHECK_MS);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onVisible);
      window.removeEventListener('pageshow', onVisible);
      clearInterval(timer);
    };
  }, [resync]);
}
