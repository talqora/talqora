// 聊天头像统一组件：私聊/群聊消息列表、详情页共用。
// 统一处理：真人/Agent 头像来源、加载失败兜底、点击进入用户详情、键盘可达。
import { useState } from 'react';
import { defaultAvatar } from '@/assets/images';
import { buildServerUrl } from '@/utils/runtime';
import { AGENT_AVATAR_FALLBACK, resolveAgentAvatar } from '@/utils/agentAvatar';
import styles from './style.module.scss';

export interface ChatAvatarUser {
  userId: number;
  username?: string;
  nickname?: string | null;
  avatar?: string | null;
  type?: 'user' | 'bot';
  agentId?: number | null;
}

interface Props {
  user: ChatAvatarUser;
  size?: 'sm' | 'md' | 'lg';
  isSelf?: boolean;
  onClick?: (user: ChatAvatarUser) => void;
  className?: string;
  title?: string;
}

function avatarName(user: ChatAvatarUser): string {
  return (user.nickname || user.username || String(user.userId)).trim();
}

function ChatAvatar({ user, size = 'md', isSelf = false, onClick, className = '', title }: Props) {
  const isAgent = user.type === 'bot';
  const resolved = isAgent
    ? resolveAgentAvatar(user.avatar)
    : (user.avatar ? buildServerUrl(user.avatar) : defaultAvatar);
  const fallback = isAgent ? AGENT_AVATAR_FALLBACK : defaultAvatar;
  const [failedSrc, setFailedSrc] = useState('');
  const src = failedSrc === resolved ? fallback : resolved;
  const name = avatarName(user);
  const cls = `${styles.avatar} ${styles[size]} ${className}`.trim();
  const img = (
    <img
      className={styles.img}
      src={src}
      alt={name}
      onError={() => setFailedSrc(resolved)}
      draggable={false}
    />
  );
  if (!onClick) {
    return (
      <span className={cls} data-testid="chat-avatar" data-user-id={user.userId} data-self={isSelf ? 'true' : 'false'}>
        {img}
      </span>
    );
  }
  return (
    <button
      type="button"
      className={`${cls} ${styles.clickable}`}
      onClick={(e) => {
        e.stopPropagation();
        onClick(user);
      }}
      title={title ?? name}
      aria-label={title ?? name}
      data-testid="chat-avatar"
      data-user-id={user.userId}
      data-self={isSelf ? 'true' : 'false'}
      data-avatar-type={isAgent ? 'agent' : 'user'}
    >
      {img}
    </button>
  );
}

export default ChatAvatar;
