import React, { useEffect, useState } from 'react';
import { Modal } from 'antd';
import { useConference } from '@/hooks/useConference';
import { useIsMobile } from '@/hooks/useIsMobile';
import ConferenceStage from './conferenceStage';
import styles from './style.module.scss';

// 多人会议弹窗容器(常驻 Layout):
//   - joining:紧凑的发起/加入面板;
//   - active / ended:会议舞台;
//   - 不再有"邀请振铃":群内有人开会时其他人只看到胶囊,主动点击才入会。
// 与 1v1 的 CallModal 并列,互不复用状态机。
const ConferenceModal: React.FC = () => {
  const {
    state,
    cancelJoining,
    leaveConference,
    toggleMute,
    toggleCamera,
    setRemoteVideoQuality,
    setRemoteVideoSubscribed,
  } = useConference();
  const isMobile = useIsMobile();
  const [fullscreen, setFullscreen] = useState(false);

  const open =
    state.status === 'joining' ||
    state.status === 'active' ||
    state.status === 'ended';

  // 关闭会议后下次打开不要继承全屏态。
  useEffect(() => {
    if (!open) setFullscreen(false);
  }, [open]);

  // 发起中不展示空宫格:收窄成对话框,避免"大窗口里一个取消按钮"的错位观感。
  // 移动端留出左右/上下边距,不再 100vw × 100dvh 铺满。
  const width = fullscreen
    ? '100vw'
    : isMobile
      ? 'calc(100vw - 20px)'
      : state.status === 'joining'
        ? 420
        : 1040;

  return (
    <Modal
      open={open}
      footer={null}
      closable={false}
      centered={!fullscreen}
      keyboard={false}
      maskClosable={false}
      width={width}
      style={
        fullscreen
          ? { top: 0, left: 0, margin: 0, padding: 0, maxWidth: '100vw' }
          : undefined
      }
      className={`${styles.confModal} ${fullscreen ? styles.confModalFullscreen : ''}`}
      styles={{ body: { padding: 0 } }}
    >
      <ConferenceStage
        state={state}
        isFullscreen={fullscreen}
        onToggleFullscreen={() => setFullscreen((v) => !v)}
        onToggleMute={toggleMute}
        onToggleCamera={toggleCamera}
        onLeave={leaveConference}
        onCancelJoining={cancelJoining}
        onVideoQualityChange={setRemoteVideoQuality}
        onVideoSubscribed={setRemoteVideoSubscribed}
      />
    </Modal>
  );
};

export default ConferenceModal;
