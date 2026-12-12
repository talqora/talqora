// 「参考我的聊天记录」开关(S3/P3):侧栏底部。
//
// 三态:
//   - loading:挂载时 GET /api/chat-index/status 初始化,未知前不响应点击;
//   - on     :索引已开启;
//   - off    :索引未开启。
//
// 切换链路:
//   开启:ensureAgentToken() 铸一枚 biz agent-token(复用 our-chat 会话)→
//         POST /chat-index/enable { agentToken };失败 toast 并回滚为 off。
//   关闭:POST /chat-index/disable;失败 toast 并回滚为 on。
//
// loading 防重入:切换进行中(busy)忽略后续点击;按钮 class 用 chat_index_switch
// 便于 e2e 定位。
import { useEffect, useState } from 'react';
import { useLang } from '@/i18n';
import { useToast } from '@/globalComponents/toast';
import { chatIndexStatus, disableChatIndex, enableChatIndex } from './api';
import { ensureAgentToken } from './agentAuth';
import styles from './chatIndexSwitch.module.scss';

type SwitchState = 'loading' | 'on' | 'off';

function ChatIndexSwitch() {
  const { t } = useLang();
  const toast = useToast();
  const [state, setState] = useState<SwitchState>('loading');
  const [busy, setBusy] = useState(false);

  // 挂载时初始化:GET status 拿当前开关状态。
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await chatIndexStatus();
        if (!cancelled) setState(res.data?.enabled ? 'on' : 'off');
      } catch {
        // 拉取失败:退回 off(开关仍可操作,下次切换会重新触达后端)。
        if (!cancelled) setState('off');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const toggle = async () => {
    if (busy || state === 'loading') return;
    setBusy(true);
    try {
      if (state === 'off') {
        // 开启:先铸 agent-token(复用 our-chat 会话),再 enable。
        const agentToken = await ensureAgentToken();
        await enableChatIndex(agentToken);
        setState('on');
      } else {
        await disableChatIndex();
        setState('off');
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      toast.err(`${t('agent.chatIndex.toggleFail')}: ${msg}`);
      // 失败不改变当前态(状态自然回滚,无需额外 setState)。
    } finally {
      setBusy(false);
    }
  };

  const checked = state === 'on';
  const disabled = busy || state === 'loading';

  return (
    <div className={styles.wrap}>
      <div className={styles.row}>
        <span className={styles.title}>{t('agent.chatIndex.title')}</span>
        <button
          type="button"
          role="switch"
          aria-checked={checked}
          aria-label={t('agent.chatIndex.title')}
          className={`${styles.chat_index_switch} ${checked ? styles.chat_index_switch_on : ''}`}
          disabled={disabled}
          onClick={() => void toggle()}
        >
          <span className={styles.chat_index_switch_dot} />
        </button>
      </div>
      <div className={styles.desc}>{t('agent.chatIndex.desc')}</div>
    </div>
  );
}

export default ChatIndexSwitch;
