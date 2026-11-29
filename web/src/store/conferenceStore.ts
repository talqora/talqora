// 群聊多人会议状态。
// 与 callStore(1v1)刻意分开:会议是"N 人"模型,参与者列表/多路远端流/主持人概念
// 都无法塞进双人状态机;两者只在"是否占用媒体设备"这一层互相约束(暂未做硬互斥)。
import { createSlice, type PayloadAction } from '@reduxjs/toolkit';
import type {
  ConfActiveSummary,
  ConfMediaType,
  ConfParticipantState,
  ConfRoomPayload,
  ConfStatus,
  ConfUser,
} from '../globalType/conference';

export interface ConferenceState {
  status: ConfStatus;
  roomId: string | null;
  conversationId: string | null;
  mediaType: ConfMediaType;
  hostId: number | null;
  selfId: number | null;
  self: ConfUser | null;
  groupName: string | null;
  participants: ConfParticipantState[];

  localStream: MediaStream | null;
  // userId → 远端 MediaStream(含音频;视频轨可能缺失)
  remoteStreams: Record<number, MediaStream>;
  // 弱网参与者(SFU 连接质量为 poor/lost)
  lowQualityUsers: number[];
  // 正在说话的人(userId,含本地),由 SFU 的 active speaker 事件驱动。
  activeSpeakers: number[];

  // 群会话 → 进行中的会议摘要(群头部"会议中"入口与人数角标)
  activeByConversation: Record<string, ConfActiveSummary>;

  isMuted: boolean;
  isCameraOff: boolean;
  // 本次 joining 是"发起"还是"加入":仅用于发起中弹窗的文案与取消语义。
  isStarting: boolean;
  startTime: number | null;
  duration: number;
  error: string | null;
}

const initialState: ConferenceState = {
  status: 'idle',
  roomId: null,
  conversationId: null,
  mediaType: 'video',
  hostId: null,
  selfId: null,
  self: null,
  groupName: null,
  participants: [],
  localStream: null,
  remoteStreams: {},
  lowQualityUsers: [],
  activeSpeakers: [],
  activeByConversation: {},
  isMuted: false,
  isCameraOff: false,
  isStarting: false,
  startTime: null,
  duration: 0,
  error: null,
};

const conferenceSlice = createSlice({
  name: 'conference',
  initialState,
  reducers: {
    // 已发出 start/join,等待服务端快照
    confJoining: (
      state,
      action: PayloadAction<{
        conversationId: string;
        mediaType: ConfMediaType;
        groupName?: string | null;
        self?: ConfUser | null;
        starting?: boolean;
      }>,
    ) => {
      state.status = 'joining';
      state.conversationId = action.payload.conversationId;
      state.mediaType = action.payload.mediaType;
      state.groupName = action.payload.groupName ?? state.groupName;
      state.self = action.payload.self ?? state.self;
      state.selfId = action.payload.self?.id ?? state.selfId;
      state.isStarting = action.payload.starting ?? false;
      state.error = null;
      // 新一轮会议:清掉上一场残留的计时/媒体/参与者,避免时长串场。
      state.roomId = null;
      state.hostId = null;
      state.participants = [];
      state.remoteStreams = {};
      state.lowQualityUsers = [];
      state.activeSpeakers = [];
      state.startTime = null;
      state.duration = 0;
      state.isMuted = false;
      state.isCameraOff = false;
      state.localStream = null;
    },

    // 服务端已确认房间(媒体尚未就绪):先记录 roomId 等元信息,
    // 让"加入中取消"也能向服务端发 conf:leave,不留幽灵参会者。
    confRoomAck: (state, action: PayloadAction<ConfRoomPayload>) => {
      const room = action.payload;
      state.roomId = room.roomId;
      state.conversationId = room.conversationId;
      state.mediaType = room.mediaType;
      state.hostId = room.hostId;
      state.selfId = room.selfId;
      state.self = room.participants.find((p) => p.user.id === room.selfId)?.user ?? state.self;
      state.participants = room.participants;
      state.activeByConversation[room.conversationId] = {
        roomId: room.roomId,
        mediaType: room.mediaType,
        hostId: room.hostId,
        participantCount: room.participants.length,
      };
    },

    // 服务端房间快照(started/joined):进入会议
    confJoined: (
      state,
      action: PayloadAction<{ room: ConfRoomPayload; localStream: MediaStream | null }>,
    ) => {
      const { room, localStream } = action.payload;
      state.status = 'active';
      state.roomId = room.roomId;
      state.conversationId = room.conversationId;
      state.mediaType = room.mediaType;
      state.hostId = room.hostId;
      state.selfId = room.selfId;
      state.self = room.participants.find((p) => p.user.id === room.selfId)?.user ?? state.self;
      state.participants = room.participants;
      state.localStream = localStream;
      state.startTime = state.startTime ?? Date.now();
      state.error = null;
      // 群头部入口同步为"会议中"。
      state.activeByConversation[room.conversationId] = {
        roomId: room.roomId,
        mediaType: room.mediaType,
        hostId: room.hostId,
        participantCount: room.participants.length,
      };
    },

    // 有人加入 / 离开 / 状态变化(服务端广播)
    confPeerJoined: (state, action: PayloadAction<ConfParticipantState[]>) => {
      state.participants = action.payload;
      if (state.conversationId && state.activeByConversation[state.conversationId]) {
        state.activeByConversation[state.conversationId].participantCount = action.payload.length;
      }
    },
    confPeerLeft: (state, action: PayloadAction<{ participants: ConfParticipantState[]; userId: number }>) => {
      state.participants = action.payload.participants;
      delete state.remoteStreams[action.payload.userId];
      if (state.conversationId && state.activeByConversation[state.conversationId]) {
        state.activeByConversation[state.conversationId].participantCount = action.payload.participants.length;
      }
    },
    confPeerState: (
      state,
      action: PayloadAction<{ userId: number; audioMuted: boolean; videoOff: boolean }>,
    ) => {
      const p = state.participants.find((x) => x.user.id === action.payload.userId);
      if (p) {
        p.audioMuted = action.payload.audioMuted;
        p.videoOff = action.payload.videoOff;
      }
    },
    // SFU 链路质量:仅保留需要提示的弱网用户
    setConfConnectionQuality: (
      state,
      action: PayloadAction<{ userId: number; quality: string }>,
    ) => {
      const { userId, quality } = action.payload;
      const weak = quality === 'poor' || quality === 'lost';
      const exists = state.lowQualityUsers.includes(userId);
      if (weak && !exists) state.lowQualityUsers.push(userId);
      if (!weak && exists) state.lowQualityUsers = state.lowQualityUsers.filter((id) => id !== userId);
    },

    setConfLocalStream: (state, action: PayloadAction<MediaStream | null>) => {
      state.localStream = action.payload;
    },
    setConfRemoteStream: (state, action: PayloadAction<{ userId: number; stream: MediaStream }>) => {
      state.remoteStreams[action.payload.userId] = action.payload.stream;
    },
    removeConfRemoteStream: (state, action: PayloadAction<number>) => {
      delete state.remoteStreams[action.payload];
      state.lowQualityUsers = state.lowQualityUsers.filter((id) => id !== action.payload);
    },
    setConfActiveSpeakers: (state, action: PayloadAction<number[]>) => {
      state.activeSpeakers = action.payload;
    },

    // 进行中会议摘要(群头部角标)
    confRoomState: (
      state,
      action: PayloadAction<{ conversationId: string; active: boolean; summary?: ConfActiveSummary }>,
    ) => {
      const { conversationId, active, summary } = action.payload;
      if (active && summary) state.activeByConversation[conversationId] = summary;
      else delete state.activeByConversation[conversationId];
    },

    setConfMuted: (state, action: PayloadAction<boolean>) => {
      state.isMuted = action.payload;
    },
    setConfCameraOff: (state, action: PayloadAction<boolean>) => {
      state.isCameraOff = action.payload;
    },

    confEnded: (state, action: PayloadAction<{ reason?: string } | undefined>) => {
      state.status = 'ended';
      state.duration = state.startTime ? Date.now() - state.startTime : state.duration;
      state.localStream = null;
      state.remoteStreams = {};
      state.lowQualityUsers = [];
      state.activeSpeakers = [];
      state.error = action.payload?.reason ?? null;
      if (state.conversationId) delete state.activeByConversation[state.conversationId];
    },

    confError: (state, action: PayloadAction<string>) => {
      state.status = 'ended';
      state.error = action.payload;
      state.localStream = null;
      state.remoteStreams = {};
      state.activeSpeakers = [];
    },

    updateConfDuration: (state) => {
      if (state.startTime) state.duration = Date.now() - state.startTime;
    },

    // 重置会话态,但保留"各群进行中会议"的缓存:
    // 它属于跨会话的目录数据(群头部角标),清掉会让离会后 3.2s 内的重入入口消失。
    confReset: (state) => ({
      ...initialState,
      activeByConversation: state.activeByConversation,
    }),
  },
});

export const {
  confJoining,
  confRoomAck,
  confJoined,
  confPeerJoined,
  confPeerLeft,
  confPeerState,
  setConfConnectionQuality,
  setConfLocalStream,
  setConfRemoteStream,
  removeConfRemoteStream,
  setConfActiveSpeakers,
  confRoomState,
  setConfMuted,
  setConfCameraOff,
  confEnded,
  confError,
  updateConfDuration,
  confReset,
} = conferenceSlice.actions;

export default conferenceSlice.reducer;
