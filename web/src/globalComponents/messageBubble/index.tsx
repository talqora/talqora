// 全局共享的文本消息气泡(微信式)。
//
// 三处消息流统一复用,避免各处自写一套样式导致 UIUX 漂移:
//   - chatView 好友聊天(外层带头像/时间分隔/群昵称)
//   - agentView 智能助手 chatTab
//   - gameView 游戏对话面板
//
// 只负责气泡本体:圆角 4、内边距 8×12、绿(自己)/白(对方)配色、指向头像的
// 小尾巴、以及选区高亮(自己消息是绿底,选中用半透明白覆盖;对方沿用全局绿)。
// 行布局/头像/时间等由调用方负责。
import type { ReactNode } from 'react';
import styles from './style.module.scss';

export interface MessageBubbleProps {
  /** 自己发的消息(右侧、绿底)还是对方(左侧、白底) */
  role: 'self' | 'other';
  /** 气泡内容(文本或任意节点,如引用列表) */
  content?: ReactNode;
  /** 附加到气泡上的自定义类名 */
  className?: string;
}

function MessageBubble({ role, content, className }: MessageBubbleProps) {
  return (
    <div
      className={[
        styles.bubble,
        role === 'self' ? styles.bubbleSelf : styles.bubbleOther,
        className ?? '',
      ].filter(Boolean).join(' ')}
    >
      {content}
    </div>
  );
}

export default MessageBubble;
