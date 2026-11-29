// 群聊多人会议的业务 hook:WS 控制面信令 + SFU(LiveKit)媒体编排 + Redux 状态。
//
// 分层:
//   - 控制面:conf:* 事件(建房、邀请、加入、离开、结束、邀请查询)走业务 WS,由 biz 鉴权与扇出;
//   - 媒体面:conf:joined 下发 livekitUrl + token,客户端直连 LiveKit 发布/订阅,
//     SDP/ICE/分层/拥塞控制全部由 SFU 处理(不再经业务 WS 中继);
//   - 状态:服务端房间快照是参与者权威;LiveKit 事件补充媒体流与活跃说话者。
//
// 单例:引擎/监听器模块级(useConference 会在 Layout、ChatView 多处调用),WS 监听只绑定一次。
import { App as AntdApp } from 'antd';
import { useCallback, useEffect } from 'react';
import { useSelector } from 'react-redux';
import type { RootState } from '../store/rootStore';
import { rootStore } from '../store/rootStore';
import { wsClient } from '../ws/wsClient';
import { ConferenceEngine } from '../utils/conferenceMedia';
import type { ConfMediaType, ConfRoomPayload, ConfUser, ConfVideoQuality } from '../globalType/conference';
import {
  confEnded,
  confError,
  confJoined,
  confJoining,
  confPeerJoined,
  confPeerLeft,
  confPeerState,
  confReset,
  confRoomAck,
  confRoomState,
  removeConfRemoteStream,
  setConfActiveSpeakers,
  setConfCameraOff,
  setConfConnectionQuality,
  setConfLocalStream,
  setConfMuted,
  setConfRemoteStream,
  updateConfDuration,
} from '../store/conferenceStore';

const dispatch = rootStore.dispatch;

let toastRef: (msg: string) => void = () => undefined;
const toastError = (msg: string) => toastRef(msg);

// 单例媒体引擎:所有 hook 实例共享。
const engine = new ConferenceEngine({
  onLocalStream: (stream) => {
    dispatch(setConfLocalStream(stream));
  },
  onStream: (userId, stream) => {
    dispatch(setConfRemoteStream({ userId, stream }));
  },
  onStreamRemoved: (userId) => {
    dispatch(removeConfRemoteStream(userId));
  },
  onActiveSpeakers: (userIds) => {
    dispatch(setConfActiveSpeakers(userIds));
  },
  onConnectionQuality: (userId, quality) => {
    dispatch(setConfConnectionQuality({ userId, quality }));
  },
  onError: (err) => {
    console.warn('[conference] 媒体异常:', err.message);
  },
  onDisconnected: () => {
    const s = rootStore.getState().conference;
    if (s.status !== 'active') return;
    // LiveKit 非主动断开(网络/服务端踢):会议整体结束,提示后可重新加入。
    toastError('会议媒体连接已断开');
    dispatch(confError('会议媒体连接已断开'));
    finish();
  },
});

let durationTimer: ReturnType<typeof setInterval> | null = null;
let bound = false;
let pendingStartConv: string | null = null;
let resetTimer: ReturnType<typeof setTimeout> | null = null;
// 发起/加入在"服务端回执前"被取消:回声到达时补发 end/leave,避免幽灵房间/参会者。
let cancelStartPending = false;
let cancelJoinPending = false;
// 会话代际:媒体连接是异步的,期间用户可能取消/结束;每个 await 后校验。
let sessionSeq = 0;

function currentUserAsConfUser(): ConfUser | null {
  const u = rootStore.getState().user as
    | { id?: number; username?: string; nickname?: string | null; avatar?: string | null }
    | undefined;
  if (!u?.id) return null;
  return {
    id: u.id,
    username: u.username ?? '',
    nickname: u.nickname ?? '',
    avatar: u.avatar ?? '',
  };
}

function startDurationTimer(): void {
  if (durationTimer) return;
  durationTimer = setInterval(() => dispatch(updateConfDuration()), 1000);
}

function stopDurationTimer(): void {
  if (durationTimer) {
    clearInterval(durationTimer);
    durationTimer = null;
  }
}

// 结束/离开:断开 SFU、停止计时;3.2s 后清空会话态(保留各群会议角标缓存)。
function finish(): void {
  sessionSeq++;
  stopDurationTimer();
  void engine.disconnect();
  if (resetTimer) clearTimeout(resetTimer);
  resetTimer = setTimeout(() => {
    resetTimer = null;
    dispatch(confReset());
  }, 3200);
}

// 新一轮会议开始前取消上一场的"结束态自动重置"。
// 取消发起/加入:立即关闭弹窗,不进入"已结束"态;服务端回执到达时再做清理。
function closeConference(): void {
  sessionSeq++;
  stopDurationTimer();
  void engine.disconnect();
  if (resetTimer) {
    clearTimeout(resetTimer);
    resetTimer = null;
  }
  dispatch(confReset());
}

function cancelPendingReset(): void {
  if (resetTimer) {
    clearTimeout(resetTimer);
    resetTimer = null;
  }
}

async function enterRoom(room: ConfRoomPayload): Promise<void> {
  const s = rootStore.getState().conference;
  if (s.status === 'active' && s.roomId === room.roomId) {
    // 同一房间的重复快照:只刷新参与者,不重连媒体。
    dispatch(confPeerJoined(room.participants));
    return;
  }

  const seq = ++sessionSeq;
  // 先记录 roomId:媒体连接期间"取消"也能向服务端发 conf:leave。
  dispatch(confRoomAck(room));

  if (!room.livekitUrl || !room.token) {
    dispatch(confError('会议媒体服务未配置'));
    finish();
    return;
  }

  let stream: MediaStream;
  try {
    stream = await engine.connect(room.livekitUrl, room.token, room.mediaType);
  } catch (err) {
    if (seq !== sessionSeq) {
      void engine.disconnect();
      return;
    }
    console.error('[conference] 连接媒体服务失败:', err);
    wsClient.send('conf:leave', { roomId: room.roomId });
    dispatch(confError('无法加入会议媒体服务,请稍后重试'));
    finish();
    return;
  }
  if (seq !== sessionSeq) {
    void engine.disconnect();
    return;
  }

  dispatch(confJoined({ room, localStream: stream }));
  startDurationTimer();
}

function joinRoom(roomId: string, mediaType: ConfMediaType = 'video', groupName?: string | null): void {
  cancelPendingReset();
  cancelStartPending = false;
  cancelJoinPending = false;
  const self = currentUserAsConfUser();
  if (!self) {
    toastError('用户未登录');
    return;
  }
  dispatch(confJoining({ conversationId: '', mediaType, groupName, self, starting: false }));
  const ok = wsClient.send('conf:join', { roomId, user: self });
  if (!ok) {
    dispatch(confError('连接未就绪,请稍后重试'));
    finish();
  }
}

function subscribe(): void {
  // 产品约定:会议不主动振铃/弹窗。其他人只通过 conf:room-state 看到群内胶囊,自行点击加入。

  wsClient.on('conf:started', (data) => {
    if (rootStore.getState().conference.status !== 'joining') {
      // 用户在发起回执前已取消:房间可能刚创建,补发 end 清理。
      if (cancelStartPending) {
        cancelStartPending = false;
        wsClient.send('conf:end', { roomId: (data as ConfRoomPayload).roomId });
      }
      return;
    }
    pendingStartConv = null;
    void enterRoom(data as ConfRoomPayload);
  });

  // 该群已有会议:发起方自动转为加入。
  wsClient.on('conf:exists', (data) => {
    if (rootStore.getState().conference.status !== 'joining') return;
    const d = data as { roomId: string; conversationId: string };
    if (pendingStartConv) {
      joinRoom(d.roomId, rootStore.getState().conference.mediaType, rootStore.getState().conference.groupName);
      pendingStartConv = null;
      return;
    }
    joinRoom(d.roomId);
  });

  wsClient.on('conf:joined', (data) => {
    if (rootStore.getState().conference.status !== 'joining') {
      // 用户在加入回执前已取消:补发 leave,避免服务端留下幽灵参会者。
      if (cancelJoinPending) {
        cancelJoinPending = false;
        wsClient.send('conf:leave', { roomId: (data as ConfRoomPayload).roomId });
      }
      return;
    }
    void enterRoom(data as ConfRoomPayload);
  });

  wsClient.on('conf:peer-joined', (data) => {
    const d = data as {
      roomId: string;
      participants: ConfRoomPayload['participants'];
    };
    const s = rootStore.getState().conference;
    if (s.roomId !== d.roomId) return;
    dispatch(confPeerJoined(d.participants ?? []));
  });

  wsClient.on('conf:peer-left', (data) => {
    const d = data as { roomId: string; userId: number; participants: ConfRoomPayload['participants'] };
    const s = rootStore.getState().conference;
    if (s.roomId !== d.roomId) return;
    dispatch(confPeerLeft({ participants: d.participants ?? [], userId: d.userId }));
  });

  wsClient.on('conf:peer-state', (data) => {
    const d = data as { roomId: string; userId: number; audioMuted: boolean; videoOff: boolean };
    const s = rootStore.getState().conference;
    if (s.roomId !== d.roomId) return;
    dispatch(confPeerState(d));
  });

  wsClient.on('conf:ended', (data) => {
    const d = data as { roomId: string; reason?: string };
    const s = rootStore.getState().conference;
    if (s.roomId !== d.roomId) return;
    // 本端已主动结束:服务端回执不再重复提示。
    if (s.status !== 'active' && s.status !== 'joining') return;
    toastError(d.reason === 'host-ended' ? '主持人已结束会议' : '会议已结束');
    dispatch(confEnded({ reason: '会议已结束' }));
    finish();
  });

  wsClient.on('conf:room-state', (data) => {
    const d = data as {
      conversationId: string;
      active: boolean;
      roomId?: string;
      mediaType?: ConfMediaType;
      hostId?: number;
      participantCount?: number;
    };
    if (!d?.conversationId) return;
    dispatch(
      confRoomState({
        conversationId: d.conversationId,
        active: !!d.active,
        summary: d.active
          ? {
              roomId: d.roomId ?? '',
              mediaType: d.mediaType === 'voice' ? 'voice' : 'video',
              hostId: d.hostId ?? 0,
              participantCount: d.participantCount ?? 1,
            }
          : undefined,
      }),
    );
  });

  wsClient.on('conf:error', (data) => {
    const d = data as { message?: string };
    const msg = d?.message ?? '会议操作失败';
    toastError(msg);
    const s = rootStore.getState().conference;
    if (s.status === 'joining') {
      dispatch(confError(msg));
      finish();
    }
  });
}

export interface UseConferenceOptions {
  /** 是否绑定全局 WS 监听。只有常驻的 ConferenceModal 需要 true;页面内调用传 false。 */
  listen?: boolean;
}

export const useConference = (options: UseConferenceOptions = {}) => {
  const { listen = true } = options;
  const { message } = AntdApp.useApp();
  toastRef = (msg: string) => message.error(msg);
  const state = useSelector((s: RootState) => s.conference);

  useEffect(() => {
    if (!listen || bound) return;
    bound = true;
    subscribe();
  }, [listen]);

  // 发起会议:start → started / exists(自动转 join)
  const startConference = useCallback(
    (conversationId: string, mediaType: ConfMediaType, groupName?: string | null) => {
      cancelPendingReset();
      const self = currentUserAsConfUser();
      if (!self) {
        toastError('用户未登录');
        return;
      }
      if (!wsClient.isConnected()) {
        toastError('连接未就绪,请稍后重试');
        return;
      }
      pendingStartConv = conversationId;
      cancelStartPending = false;
      cancelJoinPending = false;
      dispatch(confJoining({ conversationId, mediaType, groupName, self, starting: true }));
      wsClient.send('conf:start', { conversationId, mediaType, user: self });
    },
    [],
  );

  // 加入会议(群聊左下角胶囊 / 群头部"会议中"入口)
  const joinConference = useCallback((roomId: string, mediaType?: ConfMediaType, groupName?: string | null) => {
    const s = rootStore.getState().conference;
    joinRoom(roomId, mediaType ?? s.mediaType, groupName ?? s.groupName);
  }, []);

  // 取消"发起中/加入中":立即关闭弹窗,不进入 ended 态;并尽量清理已创建的房间/已加入的席位。
  const cancelJoining = useCallback(() => {
    const s = rootStore.getState().conference;
    if (s.status !== 'joining') return;
    if (s.roomId) {
      wsClient.send(s.isStarting ? 'conf:end' : 'conf:leave', { roomId: s.roomId });
    } else if (s.isStarting) {
      cancelStartPending = true;
    } else {
      cancelJoinPending = true;
    }
    pendingStartConv = null;
    closeConference();
  }, []);

  // 离开:主持人离开 = 结束会议(服务端通知所有人)
  const leaveConference = useCallback(() => {
    const s = rootStore.getState().conference;
    const conv = s.conversationId;
    if (s.roomId) {
      if (s.status === 'active' && s.hostId === s.selfId) {
        wsClient.send('conf:end', { roomId: s.roomId });
      } else {
        wsClient.send('conf:leave', { roomId: s.roomId });
      }
    }
    dispatch(confEnded({ reason: '会议已结束' }));
    finish();
    // 自己离开但会议可能仍在进行:稍后刷新群头部入口,便于再次加入。
    if (conv) {
      setTimeout(() => wsClient.send('conf:query', { conversationId: conv }), 700);
    }
  }, []);

  const toggleMute = useCallback(() => {
    const s = rootStore.getState().conference;
    const nextMuted = !s.isMuted;
    void engine.setAudioEnabled(!nextMuted);
    dispatch(setConfMuted(nextMuted));
    if (s.roomId) {
      wsClient.send('conf:media-state', {
        roomId: s.roomId,
        audioMuted: nextMuted,
        videoOff: s.isCameraOff,
      });
    }
  }, []);

  const toggleCamera = useCallback(() => {
    const s = rootStore.getState().conference;
    if (s.mediaType !== 'video') return;
    const nextOff = !s.isCameraOff;
    void engine.setVideoEnabled(!nextOff);
    dispatch(setConfCameraOff(nextOff));
    if (s.roomId) {
      wsClient.send('conf:media-state', {
        roomId: s.roomId,
        audioMuted: s.isMuted,
        videoOff: nextOff,
      });
    }
  }, []);

  // 按房间人数/端类型选择远端订阅层(1080p/720p/360p 或移动端 720p/360p/180p)。
  const setRemoteVideoQuality = useCallback((userId: number, quality: ConfVideoQuality) => {
    engine.setRemoteVideoQuality(userId, quality);
  }, []);

  // 聚焦模式:取消其他人的视频订阅,让 SFU 停止转发(音频订阅保持不变)。
  const setRemoteVideoSubscribed = useCallback((userId: number, subscribed: boolean) => {
    engine.setRemoteVideoSubscribed(userId, subscribed);
  }, []);

  // 查询群内是否有进行中的会议(群头部入口)
  const queryActive = useCallback((conversationId: string) => {
    if (!conversationId) return;
    wsClient.send('conf:query', { conversationId });
  }, []);

  const dismissEnded = useCallback(() => {
    dispatch(confReset());
  }, []);

  return {
    state,
    startConference,
    joinConference,
    cancelJoining,
    leaveConference,
    toggleMute,
    toggleCamera,
    setRemoteVideoQuality,
    setRemoteVideoSubscribed,
    queryActive,
    dismissEnded,
  };
};
