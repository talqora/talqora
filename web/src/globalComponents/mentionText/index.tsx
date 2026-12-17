// 结构化 @ 提及文本渲染：只高亮消息 extra.mentionRanges 指向的正文区间。
// 手动输入的「@某成员」不产生范围记录，按普通文本展示；不使用正则匹配昵称。
import { Fragment, useMemo } from 'react';
import { buildMentionSegments } from '@/utils/mention';
import styles from './style.module.scss';

interface Props {
  content: string;
  extra?: Record<string, unknown> | null;
}

function MentionText({ content, extra }: Props) {
  const segments = useMemo(() => buildMentionSegments(content, extra), [content, extra]);
  const hasMention = segments.some((s) => s.type === 'mention');
  if (!hasMention) return <>{content}</>;
  return (
    <>
      {segments.map((segment, index) => {
        if (segment.type === 'mention') {
          return (
            <span
              key={`m-${segment.start ?? index}-${index}`}
              className={styles.mention}
              data-testid="mention-highlight"
              data-user-id={segment.userId}
            >
              {segment.text}
            </span>
          );
        }
        return <Fragment key={`t-${index}`}>{segment.text}</Fragment>;
      })}
    </>
  );
}

export default MentionText;
