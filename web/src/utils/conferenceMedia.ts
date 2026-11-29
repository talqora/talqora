// 多人会议媒体引擎:SFU(LiveKit)。
//
// 分工:
//   - 信令/房间/邀请/权限由 biz 控制面负责,并在 conf:joined 下发 livekitUrl + token;
//   - ICE/DTLS/SRTP、simulcast 分层、拥塞控制、订阅按需全部由 LiveKit 处理。
//
// 本文件只做"适配":把 LiveKit 的本地/远端 Track 转成 UI 需要的 MediaStream,
// 这样会议宫格组件与之前的实现完全解耦(引擎可替换,UI 不动)。
import {
  Room,
  RoomEvent,
  Track,
  VideoPresets,
  VideoQuality,
  type LocalTrackPublication,
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
} from 'livekit-client';
import type { ConfMediaType, ConfVideoQuality } from '@/globalType/conference';

export interface ConferenceEngineHandlers {
  /** 本地媒体流变化(首次发布 / 开关摄像头后重新聚合) */
  onLocalStream: (stream: MediaStream) => void;
  /** 某个远端参与者的媒体流变化 */
  onStream: (userId: number, stream: MediaStream) => void;
  /** 远端参与者的媒体流不可用(离开 / 全部取消订阅) */
  onStreamRemoved: (userId: number) => void;
  /** 当前正在说话的人(含本地;userId) */
  onActiveSpeakers: (userIds: number[]) => void;
  /** SFU 对该参与者链路质量的评估(poor/lost 时 UI 提示弱网) */
  onConnectionQuality?: (userId: number, quality: string) => void;
  onError: (error: Error) => void;
  /** 非主动断开的媒体连接丢失(网络等) */
  onDisconnected?: () => void;
}

// 会议画质档位(按入会时的视口选择,移动端降一档以控制发热/上行):
//   桌面:1080p30 采集,simulcast 360p/720p/1080p 三层;
//   移动:720p24 采集,simulcast 180p/360p/720p 三层。
// 订阅层由 ConferenceTile 按 tile 物理像素显式 setVideoQuality,
// dynacast 会暂停没人订阅的高层,所以 16 人宫格不会真的编码/传输 16 路 1080p。
const IS_MOBILE_VIEWPORT =
  typeof window !== 'undefined' && window.matchMedia('(max-width: 768px)').matches;
// Safari(尤其 iOS)对三层 simulcast/VP8 的支持差异较大:回退到 720p 两档,避免发布失败。
// 后续可按 RTCRtpSender 能力探测替代 UA 判断。
const IS_SAFARI =
  typeof navigator !== 'undefined' &&
  /Safari/.test(navigator.userAgent) &&
  !/Chrome|Chromium|Android/.test(navigator.userAgent);
const HIGH_RES = !IS_MOBILE_VIEWPORT && !IS_SAFARI;
const CAPTURE_PRESET = HIGH_RES ? VideoPresets.h1080 : VideoPresets.h720;
const CAPTURE_FRAME_RATE = HIGH_RES ? 30 : 24;
const CAPTURE_RESOLUTION = {
  ...CAPTURE_PRESET.resolution,
  frameRate: CAPTURE_FRAME_RATE,
};
const SIMULCAST_LAYERS = IS_SAFARI
  ? [VideoPresets.h360, VideoPresets.h720]
  : IS_MOBILE_VIEWPORT
    ? [VideoPresets.h180, VideoPresets.h360, VideoPresets.h720]
    : [VideoPresets.h360, VideoPresets.h720, VideoPresets.h1080];
const VIDEO_QUALITY: Record<ConfVideoQuality, VideoQuality> = {
  high: VideoQuality.HIGH,
  medium: VideoQuality.MEDIUM,
  low: VideoQuality.LOW,
};

export class ConferenceEngine {
  private room: Room | null = null;
  private local: MediaStream | null = null;
  private remoteStreams = new Map<number, MediaStream>();
  // 远端视频 publication:用于按 tile 尺寸显式选层(MediaStream 渲染下 adaptiveStream 无法感知元素尺寸)。
  private remoteVideoPubs = new Map<number, RemoteTrackPublication>();
  private qualityPrefs = new Map<number, ConfVideoQuality>();
  private videoSubscribedPrefs = new Map<number, boolean>();
  private handlers: ConferenceEngineHandlers;
  // 主动 disconnect 时 RoomEvent.Disconnected 也会触发,用它区分"正常退出"与"掉线"。
  private closing = false;

  constructor(handlers: ConferenceEngineHandlers) {
    this.handlers = handlers;
  }

  get localStream(): MediaStream | null {
    return this.local;
  }

  isAudioEnabled(): boolean {
    return this.room?.localParticipant.isMicrophoneEnabled ?? false;
  }

  isVideoEnabled(): boolean {
    return this.room?.localParticipant.isCameraEnabled ?? false;
  }

  /** 连接 SFU 并发布本地音视频;返回聚合后的本地 MediaStream(供自己画面预览)。 */
  async connect(url: string, token: string, mediaType: ConfMediaType): Promise<MediaStream> {
    if (this.room) await this.disconnect();
    this.closing = false;

    const room = new Room({
      // 画面用 MediaStream(srcObject)渲染,SDK 无法观测 <video> 尺寸,adaptiveStream 不会真正选层;
      // 因此关闭它,改由 ConferenceStage 按人数/端类型调 setRemoteVideoQuality。
      adaptiveStream: false,
      dynacast: true,
      videoCaptureDefaults: {
        resolution: CAPTURE_RESOLUTION,
      },
      publishDefaults: {
        simulcast: true,
        videoSimulcastLayers: SIMULCAST_LAYERS,
        // 不显式指定 codec:沿用 SDK 默认 VP8 + H.264 backup 策略,兼容 Safari。
      },
    });
    this.room = room;

    room
      .on(RoomEvent.TrackSubscribed, this.handleTrackSubscribed)
      .on(RoomEvent.TrackUnsubscribed, this.handleTrackUnsubscribed)
      .on(RoomEvent.ParticipantDisconnected, this.handleParticipantDisconnected)
      .on(RoomEvent.ActiveSpeakersChanged, this.handleActiveSpeakers)
      .on(RoomEvent.ConnectionQualityChanged, (quality, participant) => {
        const userId = Number(participant.identity);
        if (Number.isFinite(userId)) this.handlers.onConnectionQuality?.(userId, quality);
      })
      .on(RoomEvent.LocalTrackPublished, this.refreshLocalStream)
      .on(RoomEvent.LocalTrackUnpublished, this.refreshLocalStream)
      .on(RoomEvent.MediaDevicesError, (err) => this.handlers.onError(err))
      .on(RoomEvent.Disconnected, this.handleRoomDisconnected);

    await room.connect(url, token);

    await room.localParticipant.setMicrophoneEnabled(true);
    if (mediaType === 'video') {
      await room.localParticipant.setCameraEnabled(true, { resolution: CAPTURE_RESOLUTION });
    }
    // 浏览器自动播放策略:加入是用户手势,这里恢复远端音频播放。
    await room.startAudio().catch(() => undefined);

    this.refreshLocalStream();
    return this.local ?? new MediaStream();
  }

  async setAudioEnabled(enabled: boolean): Promise<void> {
    if (!this.room) return;
    await this.room.localParticipant.setMicrophoneEnabled(enabled);
    this.refreshLocalStream();
  }

  async setVideoEnabled(enabled: boolean): Promise<void> {
    if (!this.room) return;
    await this.room.localParticipant.setCameraEnabled(enabled, { resolution: CAPTURE_RESOLUTION });
    this.refreshLocalStream();
  }

  /** 按 tile 展示尺寸选择订阅层;publication 尚未订阅时先记下,订阅后自动应用。 */
  setRemoteVideoQuality(userId: number, quality: ConfVideoQuality): void {
    this.qualityPrefs.set(userId, quality);
    const publication = this.remoteVideoPubs.get(userId);
    if (!publication) return;
    publication.setVideoQuality(VIDEO_QUALITY[quality]);
  }

  /**
   * 聚焦模式:取消/恢复某人的视频订阅。
   * 取消后 SFU 停止转发其视频,dynacast 会暂停发布端对应层;音频订阅不受影响。
   */
  setRemoteVideoSubscribed(userId: number, subscribed: boolean): void {
    this.videoSubscribedPrefs.set(userId, subscribed);
    const publication = this.remoteVideoPubs.get(userId);
    if (!publication) return;
    publication.setSubscribed(subscribed);
  }

  async disconnect(): Promise<void> {
    const room = this.room;
    this.room = null;
    this.closing = true;
    this.remoteStreams.clear();
    this.remoteVideoPubs.clear();
    this.qualityPrefs.clear();
    this.videoSubscribedPrefs.clear();
    this.local = null;
    if (!room) return;
    try {
      await room.localParticipant.setMicrophoneEnabled(false);
      await room.localParticipant.setCameraEnabled(false);
    } catch {
      // 媒体设备可能已不可用:忽略,继续断连
    }
    await room.disconnect();
    room.removeAllListeners();
  }

  // ── LiveKit 事件 → UI 适配 ──

  private handleTrackSubscribed = (
    track: RemoteTrack,
    publication: RemoteTrackPublication,
    participant: RemoteParticipant,
  ): void => {
    const userId = Number(participant.identity);
    if (!Number.isFinite(userId)) return;
    if (publication.kind === Track.Kind.Video) {
      this.remoteVideoPubs.set(userId, publication);
      if (this.videoSubscribedPrefs.get(userId) === false) {
        // 聚焦时其他人只保留音频:即使 track 先到,也立刻退订。
        publication.setSubscribed(false);
        return;
      }
      const pref = this.qualityPrefs.get(userId);
      if (pref) publication.setVideoQuality(VIDEO_QUALITY[pref]);
    }
    // 每次轨道变化都生成新的 MediaStream 对象:
    // 聚焦退出后重新订阅视频时,srcObject 的引用会变,<video> 才能可靠地接上新轨道。
    const stream = this.remoteStreams.get(userId);
    const tracks = stream ? stream.getTracks() : [];
    if (!tracks.includes(track.mediaStreamTrack)) tracks.push(track.mediaStreamTrack);
    const next = new MediaStream(tracks);
    this.remoteStreams.set(userId, next);
    this.handlers.onStream(userId, next);
  };

  private handleTrackUnsubscribed = (
    track: RemoteTrack,
    _publication: RemoteTrackPublication,
    participant: RemoteParticipant,
  ): void => {
    const userId = Number(participant.identity);
    // 保留 publication 引用:聚焦退出后要靠它 setSubscribed(true) 重新订阅。
    const stream = this.remoteStreams.get(userId);
    if (!stream) return;
    const tracks = stream.getTracks().filter((t) => t !== track.mediaStreamTrack);
    if (tracks.length === 0) {
      this.remoteStreams.delete(userId);
      this.handlers.onStreamRemoved(userId);
    } else {
      const next = new MediaStream(tracks);
      this.remoteStreams.set(userId, next);
      this.handlers.onStream(userId, next);
    }
  };

  private handleParticipantDisconnected = (participant: RemoteParticipant): void => {
    const userId = Number(participant.identity);
    this.remoteVideoPubs.delete(userId);
    this.qualityPrefs.delete(userId);
    this.videoSubscribedPrefs.delete(userId);
    if (!this.remoteStreams.has(userId)) return;
    this.remoteStreams.delete(userId);
    this.handlers.onStreamRemoved(userId);
  };

  private handleActiveSpeakers = (speakers: Array<{ identity: string }>): void => {
    const ids = speakers
      .map((s) => Number(s.identity))
      .filter((id) => Number.isFinite(id));
    this.handlers.onActiveSpeakers(ids);
  };

  private handleRoomDisconnected = (): void => {
    if (this.closing) return;
    this.handlers.onDisconnected?.();
  };

  private refreshLocalStream = (): void => {
    const room = this.room;
    if (!room) return;
    const tracks: MediaStreamTrack[] = [];
    room.localParticipant.trackPublications.forEach((pub: LocalTrackPublication) => {
      const mediaTrack = pub.track?.mediaStreamTrack;
      if (mediaTrack) tracks.push(mediaTrack);
    });
    this.local = new MediaStream(tracks);
    this.handlers.onLocalStream(this.local);
  };
}
