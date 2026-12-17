// 移动端通用聊天输入栏(微信式,全局组件,所有移动端输入区复用)。
//
// 布局:文本区与按钮同行并列,按钮始终底对齐(align-items: flex-end);
// 文本区初始仅容纳一行,内容变多按 scrollHeight 自动增高,最多 5 行封顶。
//
// 聊天页的按钮(语音切换 / 语音输入 / 表情 / ＋ 面板)通过 props 选择性打开:
//   - 好友聊天:全开(默认,向后兼容)
//   - rag 智能助手 / game 面板:全关 —— 只剩「文本 + 发送」
import { useRef, useState } from 'react';
import { useLang } from '@/i18n';
import styles from './style.module.scss';

export interface PanelAction {
  label: string;
  icon: string; // iconfont class
  method: string;
}

interface MobileComposerProps {
  onSend: (text: string) => void;
  placeholder?: string;
  /** 发送中(请求/生成进行中):禁用发送 */
  sending?: boolean;
  sendLabel?: string;
  // ── 聊天页专属按钮,选择性打开(agent / game 场景关闭) ──
  showVoiceToggle?: boolean; // 语音 / 文本切换(最左侧)
  showEmoji?: boolean;       // 表情
  showMore?: boolean;        // ＋ 面板
  panelActions?: PanelAction[];
  onActionClick?: (method: string) => void;
}

// 自动增高上限:5 行(行高 1.4 × 1rem ≈ 22.4px,取 22 计算)
const MAX_ROWS = 5;
const ROW_HEIGHT = 22;
const PAD_Y = 14; // padding 7px × 2

function MobileComposer({
  onSend,
  sending = false,
  sendLabel,
  showVoiceToggle = true,
  showEmoji = true,
  showMore = false,
  panelActions = [],
  onActionClick,
}: MobileComposerProps) {
  const { t } = useLang();
  const [text, setText] = useState('');
  const [voiceMode, setVoiceMode] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const taRef = useRef<HTMLTextAreaElement>(null);

  const hasText = text.trim().length > 0;
  const canSend = !sending && hasText;

  // 自动增高:先归零取真实 scrollHeight,再按「1 行起步、5 行封顶」设高
  const autogrow = () => {
    const el = taRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const maxH = ROW_HEIGHT * MAX_ROWS + PAD_Y;
    el.style.height = `${Math.min(el.scrollHeight, maxH)}px`;
  };

  const send = () => {
    if (!canSend) return;
    onSend(text);
    setText('');
    const el = taRef.current;
    if (el) el.style.height = 'auto'; // 发送后回到单行
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // 输入法合成期间(中文按 Enter 确认候选词)不发送,与 ChatComposer 同规则
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  };

  const clickAction = (method: string) => {
    setPanelOpen(false);
    onActionClick?.(method);
  };

  const sendBtn = (
    <button type="button" className={styles.sendBtn} disabled={!canSend} onClick={send}>
      {sendLabel ?? t('chat.send')}
    </button>
  );

  const plusBtn = showMore ? (
    <button
      type="button"
      className={`${styles.plusBtn} ${panelOpen ? styles.plusBtnOpen : ''}`}
      aria-label="more"
      onClick={() => setPanelOpen((v) => !v)}
    />
  ) : null;

  return (
    <div className={styles.wrap}>
      <div className={styles.bar}>
        {/* 语音 / 文本 切换 */}
        {showVoiceToggle && (
          <i
            className={`iconfont icon-sound ${styles.leftIcon} ${voiceMode ? styles.leftIconOn : ''}`}
            onClick={() => setVoiceMode((v) => !v)}
          />
        )}

        {/* 输入区(自动增高)/ 按住说话 */}
        {voiceMode ? (
          <button type="button" className={styles.holdBtn}>{t('chat.holdToTalk')}</button>
        ) : (
          <textarea
            ref={taRef}
            className={styles.input}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              autogrow();
            }}
            onKeyDown={onKeyDown}
            onFocus={() => setPanelOpen(false)}
            rows={1}
          />
        )}

        {/* 表情(常驻右侧) */}
        {!voiceMode && showEmoji && (
          <i className={`iconfont icon-meh ${styles.rightIcon}`} onClick={() => clickAction('emoji')} />
        )}

        {/* 有文字 → 发送;无文字 → 有 ＋ 面板显示 ＋,否则发送置灰 */}
        {voiceMode
          ? plusBtn
          : hasText
            ? sendBtn
            : (showMore ? plusBtn : sendBtn)}
      </div>

      {/* ＋ 面板:2×4 功能宫格(仅聊天页开启) */}
      {showMore && panelOpen && (
        <div className={styles.panel}>
          {panelActions.map((a) => (
            <button type="button" key={a.method} className={styles.cell} onClick={() => clickAction(a.method)}>
              <span className={styles.cellIcon}>
                <i className={`iconfont ${a.icon}`} />
              </span>
              <span className={styles.cellLabel}>{a.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export default MobileComposer;
