import React, { useEffect, useRef } from 'react';
import { AudioMutedOutlined } from '@ant-design/icons';
import { defaultAvatar } from '@/assets/images';
import { buildServerUrl } from '@/utils/runtime';
import type { ConfMediaType, ConfParticipantState, ConfVideoQuality } from '@/globalType/conference';
import styles from './style.module.scss';

interface ConferenceTileProps {
  participant: ConfParticipantState;
  stream: MediaStream | null;
  isSelf: boolean;
  isHost: boolean;
  speaking: boolean;
  mediaType: ConfMediaType;
  lowQuality?: boolean;
  quality?: ConfVideoQuality;
  contain?: boolean;
  focused?: boolean;
  selectTitle?: string;
  onSelect?: () => void;
  labelSelf: string;
  labelHost: string;
  labelPoorConnection: string;
}

// 单个参会者画面:视频优先,无视频/关摄像头回退头像。
// 注意:<video> 始终渲染(音频轨也要靠它出声),无视频时用透明度隐藏而非卸载。
const ConferenceTile: React.FC<ConferenceTileProps> = ({
  participant,
  stream,
  isSelf,
  isHost,
  speaking,
  mediaType,
  lowQuality,
  quality,
  contain,
  focused,
  selectTitle,
  onSelect,
  labelSelf,
  labelHost,
  labelPoorConnection,
}) => {
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    if (el.srcObject !== stream) el.srcObject = stream;
    if (stream) void el.play().catch(() => undefined);
  }, [stream]);

  const user = participant.user;
  const name = user.nickname || user.username || `用户${user.id}`;
  const avatar = user.avatar ? buildServerUrl(user.avatar) : defaultAvatar;
  const hasVideoTrack = !!stream && stream.getVideoTracks().length > 0;
  const showVideo = mediaType === 'video' && hasVideoTrack && !participant.videoOff;

  return (
    <div
      className={`${styles.tile} ${speaking ? styles.speaking : ''} ${onSelect ? styles.tileClickable : ''}`}
      data-testid="conf-tile"
      data-user-id={user.id}
      data-quality={quality}
      data-focused={focused ? 'true' : 'false'}
      title={selectTitle}
      role={onSelect ? 'button' : undefined}
      tabIndex={onSelect ? 0 : undefined}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (!onSelect) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect();
        }
      }}
    >
      <video
        ref={videoRef}
        className={`${
          showVideo
            ? contain
              ? styles.tileVideoContain
              : styles.tileVideo
            : styles.tileVideoHidden
        } ${isSelf ? styles.tileVideoMirrored : ''}`}
        autoPlay
        playsInline
        muted={isSelf}
      />

      {!showVideo && (
        <div className={styles.tileFallback}>
          <img src={avatar} alt="" />
          {mediaType === 'video' && participant.videoOff && <span className={styles.camOffHint}>摄像头已关闭</span>}
        </div>
      )}

      <div className={styles.tileBottom}>
        <span className={styles.tileName}>
          {name}
          {isSelf ? ` (${labelSelf})` : ''}
        </span>
        {isHost && <span className={styles.hostTag}>{labelHost}</span>}
        {participant.audioMuted && (
          <span className={styles.micOff} data-testid="conf-mic-off">
            <AudioMutedOutlined />
          </span>
        )}
      </div>

      {lowQuality && <div className={styles.tileConn}>{labelPoorConnection}</div>}
    </div>
  );
};

export default ConferenceTile;
