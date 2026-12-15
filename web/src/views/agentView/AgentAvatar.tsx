import { useState } from 'react';
import { AGENT_AVATAR_FALLBACK, resolveAgentAvatar } from '@/utils/agentAvatar';
import styles from './style.module.scss';

interface Props {
  avatar?: string | null;
  size?: 'sm' | 'lg';
  className?: string;
}

// Agent 头像：统一使用图片头像；未配置或旧 emoji 数据回退到 COS 默认头像，加载失败回退本地打包图。
function AgentAvatar({ avatar, size = 'sm', className = '' }: Props) {
  const resolved = resolveAgentAvatar(avatar);
  const [failedSrc, setFailedSrc] = useState('');
  const src = failedSrc === resolved ? AGENT_AVATAR_FALLBACK : resolved;
  const cls = `${styles.avatar} ${size === 'lg' ? styles.avatarLg : styles.avatarSm} ${className}`.trim();
  return (
    <span className={cls}>
      <img
        className={`${styles.avatarImg} ${styles.avatarPhoto}`}
        src={src}
        alt=""
        onError={() => setFailedSrc(resolved)}
      />
    </span>
  );
}

export default AgentAvatar;
