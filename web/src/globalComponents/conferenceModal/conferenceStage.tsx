import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeftOutlined,
  AudioMutedOutlined,
  AudioOutlined,
  CloseOutlined,
  FullscreenOutlined,
  LeftOutlined,
  PhoneOutlined,
  RightOutlined,
  TeamOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons';
import { defaultAvatar } from '@/assets/images';
import { buildServerUrl } from '@/utils/runtime';
import { getGroupInfo, type GroupInfo } from '@/globalApi/groupApi';
import { useLang } from '@/i18n';
import { useIsMobile } from '@/hooks/useIsMobile';
import type { ConferenceState } from '@/store/conferenceStore';
import type { ConfParticipantState, ConfVideoQuality } from '@/globalType/conference';
import ConferenceTile from './conferenceTile';
import JoiningPanel from './joiningPanel';
import styles from './style.module.scss';

interface ConferenceStageProps {
  state: ConferenceState;
  isFullscreen: boolean;
  onToggleFullscreen: () => void;
  onToggleMute: () => void;
  onToggleCamera: () => void;
  onLeave: () => void;
  onCancelJoining: () => void;
  onVideoQualityChange: (userId: number, quality: ConfVideoQuality) => void;
  onVideoSubscribed: (userId: number, subscribed: boolean) => void;
}

// 聚焦模式下,其他人的视频不再渲染;音频仍要播放,用独立 audio 元素承载。
const RemoteAudioSink: React.FC<{ stream: MediaStream | null }> = ({ stream }) => {
  const ref = useRef<HTMLAudioElement>(null);
  const audioStream = useMemo(() => {
    if (!stream) return null;
    const tracks = stream.getAudioTracks();
    return tracks.length > 0 ? new MediaStream(tracks) : null;
  }, [stream]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (el.srcObject !== audioStream) el.srcObject = audioStream;
    if (audioStream) void el.play().catch(() => undefined);
  }, [audioStream]);

  return (
    <audio
      ref={ref}
      autoPlay
      className={styles.audioSink}
      data-testid="conf-audio-sink"
      aria-hidden
    />
  );
};

const formatDuration = (ms: number): string => {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
};

// 多人会议舞台:宫格 + 悬浮控制条 + 成员/邀请侧栏。
// 只做展示与交互,媒体/信令全部由 useConference 的引擎处理。
const ConferenceStage: React.FC<ConferenceStageProps> = ({
  state,
  isFullscreen,
  onToggleFullscreen,
  onToggleMute,
  onToggleCamera,
  onLeave,
  onCancelJoining,
  onVideoQualityChange,
  onVideoSubscribed,
}) => {
  const { t } = useLang();
  const isMobile = useIsMobile();
  const [panel, setPanel] = useState<'none' | 'members'>('none');
  const [groupInfo, setGroupInfo] = useState<GroupInfo | null>(null);
  const [focusedId, setFocusedId] = useState<number | null>(null);
  const [mobilePage, setMobilePage] = useState(0);

  const conversationId = state.conversationId;
  const isGroupConv = !!conversationId?.startsWith('group_');

  // 群名/群成员:会议头部与邀请面板共用
  useEffect(() => {
    if (!conversationId || !isGroupConv) return;
    const groupId = Number(conversationId.split('_')[1]);
    if (!groupId) return;
    getGroupInfo(groupId)
      .then((res) => setGroupInfo(res.data ?? null))
      .catch(() => setGroupInfo(null));
  }, [conversationId, isGroupConv]);

  const ordered = useMemo(() => {
    const list = [...state.participants];
    list.sort((a, b) => {
      if (a.user.id === state.selfId) return -1;
      if (b.user.id === state.selfId) return 1;
      return a.joinedAt - b.joinedAt;
    });
    return list;
  }, [state.participants, state.selfId]);

  const cols = ordered.length <= 1 ? 1 : ordered.length === 2 ? 2 : ordered.length <= 4 ? 2 : 3;
  const groupName = state.groupName || groupInfo?.name || t('conference.title');
  const groupAvatar = groupInfo?.avatar ? buildServerUrl(groupInfo.avatar) : null;
  const isHost = state.selfId != null && state.hostId === state.selfId;
  const focused = focusedId == null ? null : ordered.find((p) => p.user.id === focusedId) ?? null;

  // 移动端正方形宫格:1 人 1 列,2 人以上 2 列、每页最多 4 人。
  const mobilePageSize = ordered.length <= 1 ? 1 : 4;
  const totalPages = isMobile ? Math.max(1, Math.ceil(ordered.length / mobilePageSize)) : 1;
  const safePage = Math.min(mobilePage, totalPages - 1);
  const pageStart = safePage * mobilePageSize;
  const pageParticipants = isMobile
    ? ordered.slice(pageStart, pageStart + mobilePageSize)
    : ordered;
  // 最后一页只剩 1 人时铺满一行(仍为正方形),不要缩在左上角。
  const mobileCols = pageParticipants.length <= 1 ? 1 : 2;
  const gridParticipants = focused ? [focused] : pageParticipants;
  const hasPager = isMobile && !focused && totalPages > 1;

  // 参会者减少导致页数变少时,自动回到最后一页。
  useEffect(() => {
    if (mobilePage !== safePage) setMobilePage(safePage);
  }, [mobilePage, safePage]);

  // 新会议从第一页开始。
  useEffect(() => {
    setMobilePage(0);
  }, [state.roomId]);

  // 聚焦对象离开后自动回到宫格。
  useEffect(() => {
    if (focusedId != null && !ordered.some((p) => p.user.id === focusedId)) {
      setFocusedId(null);
    }
  }, [ordered, focusedId]);

  // 小会优先画质,大会优先带宽:
  //   桌面 ≤4 人 1080p、5–6 人 720p、≥7 人 360p;
  //   移动 ≤4 人 720p、5–8 人 360p、≥9 人 180p(小会不降级)。
  // 发布端始终按三档 simulcast 编码,未订阅的层由 dynacast 暂停。
  const videoQuality: ConfVideoQuality = isMobile
    ? ordered.length <= 4
      ? 'high'
      : ordered.length <= 8
        ? 'medium'
        : 'low'
    : ordered.length <= 4
      ? 'high'
      : ordered.length <= 6
        ? 'medium'
        : 'low';

  const focusUserId = focused?.user.id ?? null;
  useEffect(() => {
    for (const p of ordered) {
      if (p.user.id === state.selfId) continue;
      if (focusUserId != null) {
        if (p.user.id === focusUserId) {
          // 聚焦:只保留这一路视频,并强制最高档。
          onVideoSubscribed(p.user.id, true);
          onVideoQualityChange(p.user.id, 'high');
        } else {
          // 其他人的视频退订:SFU 停止转发,dynacast 暂停发布端对应层;音频不受影响。
          onVideoSubscribed(p.user.id, false);
        }
        continue;
      }
      const onMobilePage =
        !isMobile ||
        ordered
          .slice(pageStart, pageStart + mobilePageSize)
          .some((x) => x.user.id === p.user.id);
      if (onMobilePage) {
        // 当前页/宫格:订阅视频,并按房间规模选层。
        onVideoSubscribed(p.user.id, true);
        onVideoQualityChange(p.user.id, videoQuality);
      } else {
        // 移动端未翻到的页:不渲染也不转发视频,只保留音频。
        onVideoSubscribed(p.user.id, false);
      }
    }
  }, [
    ordered,
    state.selfId,
    videoQuality,
    focusUserId,
    isMobile,
    pageStart,
    mobilePageSize,
    onVideoQualityChange,
    onVideoSubscribed,
  ]);

  if (state.status === 'joining') {
    return (
      <JoiningPanel
        state={state}
        groupName={groupName}
        groupAvatar={groupAvatar}
        onCancel={onCancelJoining}
      />
    );
  }

  const renderTile = (p: ConfParticipantState, focusedTile = false) => (
    <ConferenceTile
      key={p.user.id}
      participant={p}
      stream={p.user.id === state.selfId ? state.localStream : state.remoteStreams[p.user.id] ?? null}
      isSelf={p.user.id === state.selfId}
      isHost={p.user.id === state.hostId}
      speaking={state.activeSpeakers.includes(p.user.id)}
      mediaType={state.mediaType}
      lowQuality={state.lowQualityUsers.includes(p.user.id)}
      labelSelf={t('conference.me')}
      labelHost={t('conference.host')}
      labelPoorConnection={t('conference.poorConnection')}
      quality={focusedTile ? 'high' : videoQuality}
      contain={focusedTile}
      focused={focusedTile}
      selectTitle={focusedTile ? t('conference.exitFocus') : t('conference.focus')}
      onSelect={() => setFocusedId(focusedTile ? null : p.user.id)}
    />
  );

  return (
    <div
      className={styles.stage}
      data-testid="conf-stage"
      data-fullscreen={isFullscreen ? 'true' : 'false'}
      data-mobile-page={isMobile ? safePage + 1 : undefined}
      data-mobile-pages={isMobile ? totalPages : undefined}
    >
      <header className={styles.stageHeader}>
        {isFullscreen && (
          <button
            type="button"
            className={styles.fsBack}
            data-testid="conf-fs-exit"
            title={t('conference.exitFullscreen')}
            onClick={onToggleFullscreen}
          >
            <ArrowLeftOutlined />
          </button>
        )}
        <div className={styles.titleBlock}>
          <span className={styles.groupName}>{groupName}</span>
          <div className={styles.metaRow}>
            <span>{state.mediaType === 'video' ? t('conference.videoMeeting') : t('conference.voiceMeeting')}</span>
            <span className={styles.metaDot} />
            <span>
              {state.participants.length} {t('conference.peopleIn')}
            </span>
          </div>
        </div>
        <div className={styles.headerRight}>
          {state.status === 'active' && (
            <>
              <span className={styles.liveDot} />
              <span className={styles.timer}>{formatDuration(state.duration)}</span>
            </>
          )}
          {!isFullscreen && (
            <button
              type="button"
              className={styles.headerIconBtn}
              data-testid="conf-fullscreen"
              title={t('conference.fullscreen')}
              onClick={onToggleFullscreen}
            >
              <FullscreenOutlined />
            </button>
          )}
          <span className={styles.capacity}>{t('conference.capacity')}</span>
        </div>
      </header>

      <div
        className={`${styles.grid} ${isMobile ? styles.gridMobile : ''} ${focused ? styles.gridFocused : ''} ${hasPager ? styles.gridMobilePaged : ''}`}
        data-focused={focused ? 'true' : 'false'}
        style={
          focused
            ? { gridTemplateColumns: '1fr', gridTemplateRows: '1fr' }
            : isMobile
              ? { gridTemplateColumns: `repeat(${mobileCols}, minmax(0, 1fr))` }
              : { gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }
        }
      >
        {focused ? renderTile(focused, true) : gridParticipants.map((p) => renderTile(p))}
      </div>

      {hasPager && (
        <div className={styles.pager} data-testid="conf-pager">
          <button
            type="button"
            className={styles.pagerBtn}
            data-testid="conf-page-prev"
            disabled={safePage === 0}
            title={t('conference.previousPage')}
            onClick={() => setMobilePage(Math.max(0, safePage - 1))}
          >
            <LeftOutlined />
          </button>
          <span className={styles.pagerText}>{safePage + 1} / {totalPages}</span>
          <button
            type="button"
            className={styles.pagerBtn}
            data-testid="conf-page-next"
            disabled={safePage >= totalPages - 1}
            title={t('conference.nextPage')}
            onClick={() => setMobilePage(Math.min(totalPages - 1, safePage + 1))}
          >
            <RightOutlined />
          </button>
        </div>
      )}

      {focused && (
        <button
          type="button"
          className={styles.focusExit}
          data-testid="conf-focus-exit"
          onClick={() => setFocusedId(null)}
        >
          <CloseOutlined />
          <span>{t('conference.exitFocus')}</span>
        </button>
      )}

      {/* 聚焦/移动端翻页时,未渲染的 tile 卸载,但音频必须继续:用隐藏 audio 元素承载。 */}
      {ordered.map((p) => {
        if (p.user.id === state.selfId) return null;
        if (gridParticipants.some((x) => x.user.id === p.user.id)) return null;
        return (
          <RemoteAudioSink
            key={`conf-audio-${p.user.id}`}
            stream={state.remoteStreams[p.user.id] ?? null}
          />
        );
      })}

      <footer className={styles.controls}>
        <button
          className={`${styles.ctrlBtn} ${state.isMuted ? styles.danger : ''}`}
          data-testid="conf-mute"
          title={state.isMuted ? t('conference.unmute') : t('conference.mute')}
          onClick={onToggleMute}
        >
          {state.isMuted ? <AudioMutedOutlined /> : <AudioOutlined />}
        </button>

        {state.mediaType === 'video' && (
          <button
            className={`${styles.ctrlBtn} ${state.isCameraOff ? styles.danger : ''}`}
            title={state.isCameraOff ? t('conference.cameraOn') : t('conference.cameraOff')}
            onClick={onToggleCamera}
          >
            <VideoCameraOutlined />
          </button>
        )}

        <button
          className={`${styles.ctrlBtn} ${panel === 'members' ? styles.on : ''}`}
          title={t('conference.participants')}
          onClick={() => setPanel((v) => (v === 'members' ? 'none' : 'members'))}
        >
          <TeamOutlined />
          <span className={styles.ctrlBadge}>{state.participants.length}</span>
        </button>

        <button className={styles.leaveBtn} data-testid="conf-leave" onClick={onLeave}>
          <PhoneOutlined />
          <span>{isHost ? t('conference.end') : t('conference.leave')}</span>
        </button>
      </footer>

      {panel !== 'none' && (
        <aside className={styles.sidePanel}>
          <div className={styles.sideHeader}>
            <span>{t('conference.participants')}</span>
            <button className={styles.sideClose} onClick={() => setPanel('none')}>
              <CloseOutlined />
            </button>
          </div>
          <div className={styles.sideList}>
            {ordered.map((p) => (
              <div className={styles.sideRow} key={p.user.id}>
                <img
                  src={p.user.avatar ? buildServerUrl(p.user.avatar) : defaultAvatar}
                  alt=""
                />
                <span className={styles.sideName}>
                  {p.user.nickname || p.user.username || `用户${p.user.id}`}
                  {p.user.id === state.selfId ? ` (${t('conference.me')})` : ''}
                </span>
                {p.user.id === state.hostId && <span className={styles.hostTag}>{t('conference.host')}</span>}
                {p.audioMuted && (
                  <span className={styles.sideMuted}>
                    <AudioMutedOutlined />
                  </span>
                )}
              </div>
            ))}
          </div>
        </aside>
      )}

      {state.status === 'ended' && (
        <div className={styles.overlay} data-testid="conf-ended">
          <div className={styles.overlayTitle}>{state.error && state.error !== '会议已结束' ? state.error : t('conference.ended')}</div>
          <div className={styles.overlayText}>
            {t('conference.duration')} {formatDuration(state.duration)}
          </div>
        </div>
      )}
    </div>
  );
};

export default ConferenceStage;
