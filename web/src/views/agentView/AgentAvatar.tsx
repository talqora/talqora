import { buildServerUrl } from '@/utils/runtime';
import styles from './style.module.scss';

interface Props {
  avatar?: string | null;
  size?: 'sm' | 'lg';
}

const URL_PATTERN = /^(https?:\/\/|\/|data:)/i;

// Agent 头像:支持 emoji 文本或图片 URL/路径;空值回退机器人图标。
function AgentAvatar({ avatar, size = 'sm' }: Props) {
  const text = (avatar ?? '').trim();
  const cls = `${styles.avatar} ${size === 'lg' ? styles.avatarLg : styles.avatarSm}`;
  if (text && URL_PATTERN.test(text)) {
    const src = /^https?:\/\//i.test(text) ? text : buildServerUrl(text);
    return <img className={`${cls} ${styles.avatarImg}`} src={src} alt="" />;
  }
  if (text) {
    return <span className={cls}>{text}</span>;
  }
  return (
    <span className={cls}>
      <i className="iconfont icon-robot-fill" />
    </span>
  );
}

export default AgentAvatar;
