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

// 【AVC-32】创建全局唯一的 SFU 媒体引擎并把 LiveKit 事件转换成 Redux 状态与断连兜底。
//
// 【执行流程】useConference 会在 Layout、ChatView 多处调用,故引擎与回调放在模块级只建一次。
// 引擎回调按事件分发:本地流变化写 localStream,远端某人轨道变化写/删 remoteStreams(按 userId),
// 活跃说话人写 activeSpeakers,链路质量写 lowQualityUsers(poor/lost),错误只 warn。
// onDisconnected 仅在非主动断开时触发:若当前仍是 active,提示"会议媒体连接已断开"、dispatch(confError)
// 把状态置 ended,并调 finish()(见 AVC-51)停计时、断开引擎、3.2s 后重置;主动 disconnect 由 closing 标志屏蔽。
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

// 【AVC-51】结束/离开时收尾:断开 SFU、停止计时,3.2s 后清空会话态(保留各群会议角标缓存)。
//
// 【执行流程】先把 sessionSeq 自增,让正在进行的异步 enterRoom/connect 在恢复后发现自己已过期(见 AVC-37);
// 停每秒计时,engine.disconnect() 断开 LiveKit(不 await,避免阻塞界面),清掉上一次的 reset 定时器,
// 再设一个 3200ms 定时器 dispatch(confReset()) 把会议状态归位 idle(保留 activeByConversation 角标)。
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

// 【AVC-54】取消"发起中/加入中"时关闭会议界面并断开媒体(不进入结束态)。
//
// 【执行流程】sessionSeq 自增使进行中的异步进入流程失效,停计时、engine.disconnect() 断开媒体;
// 清掉可能存在的 reset 定时器(新一轮开始前取消上一场结束后的自动重置),立即 dispatch(confReset()) 关弹窗。
// 若服务端房间/席位已生成,取消动作由 cancelJoining 发 conf:end/conf:leave 或设置 cancel*Pending 标记,
// 等迟到的 conf:started/conf:joined 回声到达时补发清理(见 AVC-35/AVC-36),避免留下幽灵房间或参会者。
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

// 【AVC-37】根据服务端房间快照真正进入会议:记录房间元信息、直连 LiveKit 媒体并置为 active。
//
// 【执行流程】若当前已 active 且 roomId 相同(同一房间的重复快照),只 dispatch(confPeerJoined) 刷新参与者,
// 不重连媒体。否则 sessionSeq 自增标记本次连接代际,先 dispatch(confRoomAck) 落 roomId/参与者等元信息
// (让媒体连接期间取消也能发 conf:leave);缺 livekitUrl/token 则报错并 finish。
// 然后 await engine.connect(url, token, mediaType)(见 AVC-38)拿本地流;每个 await 之后校验 seq 是否仍等于
// sessionSeq(被取消/新会话则断开引擎直接返回)。连接失败则发 conf:leave、报错并 finish;
// 成功后 dispatch(confJoined) 置 active 并启动每秒时长计时。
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

// 【AVC-34】发送 conf:join 加入已有会议(joinConference 为参数兜底的对外封装)。
//
// 【执行流程】先取消防重置定时器并清掉 cancelStartPending/cancelJoinPending 标记;currentUserAsConfUser()
// 从 Redux 取当前用户,未登录则弹错返回。dispatch(confJoining) 把状态置 joining(清掉上一场残留的计时/媒体/参与者),
// 再 wsClient.send('conf:join', { roomId, user }) 发给服务端;WS 未连接时 send 返回 false,
// 直接 dispatch(confError) 并 finish。服务端确认后回 conf:joined(见 AVC-36)进入房间。
// joinConference 只是从调用方或当前 conference state 补全 mediaType/groupName 后转调本函数。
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

// 【AVC-35】订阅发起会议的回执:conf:started 进入房间,conf:exists 自动转为加入。
//
// 【执行流程】产品约定会议不主动振铃/弹窗。conf:started:若当前状态已不是 joining(用户在回执前已取消),
// 且 cancelStartPending 为真,补发 conf:end({roomId}) 清理可能刚创建的房间,然后返回;否则清 pendingStartConv
// 并调 enterRoom(房间快照)。conf:exists(该群已有会议):仍在 joining 时用 pendingStartConv 判断是否为发起方,
// 发起方带上当前 mediaType/groupName 调 joinRoom 自动转为加入(用服务端已有 roomId),否则也 joinRoom。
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

  // 【AVC-36】订阅 conf:joined:非取消状态则进入 enterRoom,取消过则补发 conf:leave。
  //
  // 【执行流程】服务端确认加入并下发房间快照(含 livekitUrl/token/参与者)。若状态已不是 joining
  // 说明用户在回执前取消了:若 cancelJoinPending 为真就补发 conf:leave({roomId}) 释放刚加入的席位
  // (避免服务端留下幽灵参会者),然后返回;状态正常则调 enterRoom(data) 连接媒体。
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

  // 【AVC-40】订阅会议运行期间的其余控制面事件并同步到 Redux。
  //
  // 【执行流程】所有事件都先比对 roomId 与本地当前房间,不匹配的旧房间事件直接忽略。
  // conf:peer-joined/conf:peer-left 用服务端下发的完整 participants 列表覆盖(离开时还删掉其 remoteStreams);
  // conf:peer-state 更新某人 audioMuted/videoOff;conf:ended 在 active/joining 时提示主持人结束或会议已结束
  // 并 dispatch(confEnded)+finish;conf:room-state 更新各群 activeByConversation 摘要(群头部角标/入口);
  // conf:error 弹错,若正在 joining 还置错误并 finish。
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

  // 【AVC-55】挂载全局 conf:* WS 监听(整个页面只绑定一次)。
  //
  // 【执行流程】options.listen 默认 true,只有常驻的 ConferenceModal 需要绑定(页面内组件调用传 false 避免重复);
  // 用模块标志 bound 防多次挂载重复订阅,首次挂载时调用 subscribe()(见 AVC-35/36/40)注册所有 conf:* 事件处理,
  // 并且本函数同时把 Antd message.error 赋给模块级 toastRef 供 toastError 使用。
  // 底部的 queryActive(发 conf:query 查群内是否在开会)与 dismissEnded(dispatch confReset) 是对外小封装。
  useEffect(() => {
    if (!listen || bound) return;
    bound = true;
    subscribe();
  }, [listen]);

  // 【AVC-33】发起会议:发 conf:start 进入 joining,等服务端回 conf:started 或 conf:exists。
  //
  // 【执行流程】先 cancelPendingReset 清掉上一场结束后的自动重置;取当前用户(未登录弹错返回),
  // WS 未连接也直接弹错返回(否则 send 会静默丢帧)。记下 pendingStartConv=conversationId 供 conf:exists
  // 判断是"发起转加入"还是直接加入,清两个 Cancel 标记,dispatch(confJoining({ ..., starting: true }))
  // 把状态置 joining;最后 wsClient.send('conf:start', { conversationId, mediaType, user }) 交给 biz 鉴权建房。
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

  // 【AVC-53】取消"发起中/加入中":立即关闭弹窗,不进入 ended 态,并尽量清理服务端房间/席位。
  //
  // 【执行流程】仅 joining 状态可取消。若已拿到 roomId(conf:started/joined 已到),按 isStarting 发
  // conf:end 或 conf:leave 直接清理;若还没有 roomId(回执未到),设置 cancelStartPending 或 cancelJoinPending
  // 标记,等迟到的 conf:started/conf:joined 到达时补发清理(见 AVC-35/AVC-36)。最后清 pendingStartConv,
  // 调 closeConference()(见 AVC-54)立即重置界面。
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

  // 【AVC-52】离开会议:主持人离开等同结束会议(服务端通知所有人),普通参与者仅退出自己的席位。
//
// 【执行流程】若有 roomId:active 且 hostId 等于 selfId(主持人)发 conf:end,否则发 conf:leave。
// 然后 dispatch(confEnded) 结算时长并清空本地流/远端流,调 finish()(见 AVC-51)断开 SFU 并延迟重置。
// 自己离开时会议可能仍在进行:700ms 后发 conf:query({ conversationId }),让服务端回 conf:room-state 刷新
// 群头部的"会议中"入口,便于再次加入。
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

  // 【AVC-42】切换本地麦克风/摄像头,并把新状态广播给房间内其他人。
  //
  // 【执行流程】toggleMute:取反 isMuted,调 engine.setAudioEnabled(!nextMuted) 开关 LiveKit 麦克风发布,
  // dispatch(setConfMuted) 更新界面按钮,再发 conf:media-state({ roomId, audioMuted, videoOff }) 让服务端广播给其他人。
  // toggleCamera:仅视频会议有效,取反 isCameraOff,engine.setVideoEnabled(!nextOff) 开关摄像头,dispatch(setConfCameraOff),
  // 同样发 conf:media-state(带当前 audioMuted) 同步状态。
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

  // 【AVC-44】转发给引擎的远端画质与订阅控制(按 tile 尺寸选层、聚焦模式退订)。
  //
  // 【执行流程】setRemoteVideoQuality 把 high/medium/low 画质意图透传给 engine(见 AVC-43),
  // 由 ConferenceStage/ConferenceTile 按房间人数/端类型(桌面 1080p/720p/360p 或移动 720p/360p/180p)调用;
  // setRemoteVideoSubscribed(userId, subscribed) 在聚焦模式取消/恢复某人的视频订阅(音频保持不变),
  // 取消后 SFU 停止转发其视频,dynacast 会暂停发布端对应层。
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
