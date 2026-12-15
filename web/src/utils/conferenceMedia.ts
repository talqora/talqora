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

// 【AVC-31】按桌面/移动/Safari 选择采集分辨率与 simulcast 画质层。
//
// 【执行流程】先用 matchMedia(max-width: 768px) 判断移动视口、用 UA 判断 Safari(排除 Chrome/Android);
// 桌面采集 1080p30,移动与 Safari 降到 720p24(控制发热/上行)。simulcast(同一路视频同时编码多档分辨率)
// 在 Safari 用 360p+720p 两档(三层/VP8 兼容性差),移动用 180p/360p/720p,桌面用 360p/720p/1080p;
// dynacast 会暂停没人订阅的高层,所以 16 人宫格也不会真的编码/传输 16 路 1080p。
// 订阅层由 ConferenceTile 按 tile 物理像素显式调 setVideoQuality,high/medium/low 映射到 LiveKit VideoQuality。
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
  // 【AVC-38】连接 LiveKit SFU 并发布本地音视频,返回聚合后的本地 MediaStream 供自己画面预览。
  //
  // 【执行流程】若已有旧 room 先 disconnect;new Room 配置:关 adaptiveStream(UI 用 MediaStream 渲染,SDK 测不到
  // <video> 尺寸,由上层显式选层)、开 dynacast(无人订阅的 simulcast 高层暂停编码)、采集用 AVC-31 分辨率、开三层 simulcast。
  // 注册 TrackSubscribed/TrackUnsubscribed、ParticipantDisconnected、ActiveSpeakersChanged、ConnectionQualityChanged、
  // LocalTrackPublished(Unpublished)、MediaDevicesError、Disconnected 事件后,await room.connect(url, token)
  // 完成 SFU 握手与 ICE/DTLS/SRTP;开麦克风,视频会议再开摄像头(同分辨率),startAudio 恢复远端音频自动播放,
  // 最后 refreshLocalStream() 聚合并返回本地流。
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

  // 【AVC-41】开关本地麦克风与摄像头,并刷新本地预览流。
  //
  // 【执行流程】setAudioEnabled:没连上 room 直接返回;调用 localParticipant.setMicrophoneEnabled(enabled)
  // 让 LiveKit 发布/停止发布麦克风轨;setVideoEnabled 同理调 setCameraEnabled(enabled, { resolution }),
  // 重新开摄像头时沿用 AVC-31 的采集分辨率。两者完成后都调用 refreshLocalStream() 重新聚合轨道通知 UI。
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
  // 【AVC-43】按 tile 展示尺寸选择远端订阅层,以及聚焦模式下退订/恢复某个人的视频。
  //
  // 【执行流程】setRemoteVideoQuality:先把画质偏好记进 qualityPrefs(即使对方 publication 还没到),
  // 若 remoteVideoPubs 已有其视频 publication 就 publication.setVideoQuality(HIGH/MEDIUM/LOW) 选 simulcast 层;
  // 尚未订阅时的偏好在 handleTrackSubscribed 里补应用。setRemoteVideoSubscribed 同理记 videoSubscribedPrefs,
  // 有 publication 就 setSubscribed(true/false):退订后 SFU 停止转发视频,dynacast 暂停发布端对应层,音频不受影响。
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

  // 【AVC-50】主动断开 LiveKit 连接并清空引擎缓存(标记为正常关闭以屏蔽掉线回调)。
  //
  // 【执行流程】先把 this.room 置空、closing 置 true(之后触发的 RoomEvent.Disconnected 会被 AVC-49 当作主动退出),
  // 清空 remoteStreams/remoteVideoPubs/qualityPrefs/videoSubscribedPrefs/local。没有旧 room 直接返回;
  // 否则先 try/catch 关闭本地麦克风与摄像头(设备可能已不可用,忽略异常),await room.disconnect() 离开 SFU,
  // 再用 room.removeAllListeners() 解绑全部监听,防止后续事件打到已废弃实例。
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

  // 【AVC-45】远端轨道订阅成功后聚合该成员的 MediaStream 并应用画质/订阅偏好。
  //
  // 【执行流程】从 participant.identity 解析数字 userId。若是视频轨:记录 publication 到 remoteVideoPubs,
  // 若之前聚焦模式已标记不订阅则立刻 setSubscribed(false) 并返回(只保留音频);否则有画质偏好就设层。
  // 然后取该成员已有流,把新轨道加入(去重)后 new MediaStream(tracks) 生成新对象并回调 onStream ——
  // 必须换新对象,聚焦退出重新订阅时 <video> 的 srcObject 引用变化才能可靠接上新轨道。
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

  // 【AVC-46】远端轨道取消订阅后从该成员的聚合流中移除;流空了就通知删除。
  //
  // 【执行流程】从 remoteStreams 取该 userId 的当前流,过滤掉这条 mediaStreamTrack;若过滤后没有轨道,
  // 删除该成员流并回调 onStreamRemoved(UI 移除其画面/音频);否则生成新的 MediaStream 回调 onStream。
  // 注意这里保留 remoteVideoPubs 里的 publication 引用,聚焦退出后要靠它 setSubscribed(true) 重新订阅。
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

  // 【AVC-47】成员断开连接时清理其视频 publication、画质/订阅偏好与远端流。
  //
  // 【执行流程】从 participant.identity 取 userId,删除 remoteVideoPubs/qualityPrefs/videoSubscribedPrefs
  // 中该成员的记录;若 remoteStreams 里还有他的流也删掉并回调 onStreamRemoved 让 UI 移除占位。
  private handleParticipantDisconnected = (participant: RemoteParticipant): void => {
    const userId = Number(participant.identity);
    this.remoteVideoPubs.delete(userId);
    this.qualityPrefs.delete(userId);
    this.videoSubscribedPrefs.delete(userId);
    if (!this.remoteStreams.has(userId)) return;
    this.remoteStreams.delete(userId);
    this.handlers.onStreamRemoved(userId);
  };

  // 【AVC-48】把 LiveKit 的活跃说话人列表转成数字 userId 通知 UI 高亮。
  //
  // 【执行流程】speakers 每项用 identity(即入会时的用户 id)转 Number,过滤掉非有限数值后回调 onActiveSpeakers,
  // useConference 再 dispatch(setConfActiveSpeakers) 驱动宫格说话人边框动效。
  private handleActiveSpeakers = (speakers: Array<{ identity: string }>): void => {
    const ids = speakers
      .map((s) => Number(s.identity))
      .filter((id) => Number.isFinite(id));
    this.handlers.onActiveSpeakers(ids);
  };

  // 【AVC-49】LiveKit 断连时区分主动退出与意外掉线。
  //
  // 【执行流程】主动调 disconnect() 时 closing 已置 true,这里直接返回不打扰;否则说明网络/服务端导致掉线,
  // 回调 onDisconnected,useConference 的引擎回调(见 AVC-32)会提示并结束会议。
  private handleRoomDisconnected = (): void => {
    if (this.closing) return;
    this.handlers.onDisconnected?.();
  };

  // 【AVC-39】把当前本地参与者已发布的所有轨道聚合成一个新的 MediaStream。
  //
  // 【执行流程】遍历 room.localParticipant.trackPublications(每个 publication 代表一条已发布的音/视频轨),
  // 取出 pub.track.mediaStreamTrack 收集成数组,new MediaStream(tracks) 存到 this.local 并回调 onLocalStream;
  // 首次发布、开关摄像头/麦克风(SDK 重新发布或取消发布)后都会触发刷新,让本地预览始终是当前有效轨道。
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
