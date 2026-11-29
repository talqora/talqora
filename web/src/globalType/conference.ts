// 群聊多人会议的类型定义。
// 说明:会议信令目前是 raw JSON(与 call:* 一致的既有风格),未进 proto IDL;
// 这里手写 TS 类型作为单一消费端。后续做契约改造时,应把 conf:* 收敛进 proto
// (见 docs/技术方案/音视频模块/架构/06-目标架构 的 media.* 事件集)。

export type ConfMediaType = 'voice' | 'video';

export type ConfStatus = 'idle' | 'joining' | 'active' | 'ended';

// 订阅画质档位:high=1080p(桌面)/720p(移动),medium=720p(桌面)/360p(移动),low=360p(桌面)/180p(移动)。
export type ConfVideoQuality = 'high' | 'medium' | 'low';

// 参与者展示信息(与 CallUser 同构,单独命名避免与 1v1 语义耦合)。
export interface ConfUser {
  id: number;
  username: string;
  nickname: string;
  avatar: string;
}

export interface ConfParticipantState {
  user: ConfUser;
  joinedAt: number;
  audioMuted: boolean;
  videoOff: boolean;
}

// 服务端下发的房间快照 + SFU 接入信息。
export interface ConfRoomPayload {
  roomId: string;
  conversationId: string;
  hostId: number;
  mediaType: ConfMediaType;
  epoch: number;
  participants: ConfParticipantState[];
  selfId: number;
  // 媒体面走 SFU(LiveKit):客户端用 url + token 直连,不再经业务 WS 交换 SDP/ICE。
  livekitUrl?: string;
  token?: string;
}

// 群聊里进行中的会议摘要(conf:room-state)。
export interface ConfActiveSummary {
  roomId: string;
  mediaType: ConfMediaType;
  hostId: number;
  participantCount: number;
}
