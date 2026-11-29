import React from 'react';
import { useLang } from '@/i18n';
import type { ConferenceState } from '@/store/conferenceStore';
import styles from './style.module.scss';

interface JoiningPanelProps {
  state: ConferenceState;
  groupName: string;
  groupAvatar: string | null;
  onCancel: () => void;
}

// 发起中 / 加入中:独立紧凑面板,不渲染空宫格与会议控制条。
// 取消是"关闭"语义——直接退出,不进入"会议已结束"遮罩。
const JoiningPanel: React.FC<JoiningPanelProps> = ({
  state,
  groupName,
  groupAvatar,
  onCancel,
}) => {
  const { t } = useLang();
  const starting = state.isStarting;

  return (
    <div className={styles.joiningPanel} data-testid="conf-joining">
      <div className={styles.joiningAvatar}>
        {groupAvatar ? (
          <img src={groupAvatar} alt="" />
        ) : (
          <i className="iconfont icon-team" aria-hidden />
        )}
        <span className={styles.joiningPulse} />
      </div>

      <div className={styles.joiningTitle}>
        {starting ? t('conference.starting') : t('conference.joining')}
      </div>
      <div className={styles.joiningDesc}>
        {starting ? t('conference.startingHint') : t('conference.joiningHint')}
      </div>

      <div className={styles.joiningMeta}>
        <span className={styles.joiningMetaName}>{groupName}</span>
        <span className={styles.joiningMetaDot} />
        <span>{state.mediaType === 'video' ? t('conference.videoMeeting') : t('conference.voiceMeeting')}</span>
      </div>

      <div className={styles.joiningStatus}>
        <span className={styles.joiningSpinner} />
        <span>{t('conference.connectingMedia')}</span>
      </div>

      <button
        type="button"
        className={styles.joiningCancel}
        data-testid="conf-cancel"
        onClick={onCancel}
      >
        {starting ? t('conference.cancelStart') : t('conference.cancelJoin')}
      </button>
      <div className={styles.joiningTip}>{t('conference.cancelTip')}</div>
    </div>
  );
};

export default JoiningPanel;
