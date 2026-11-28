// GameView 主入口:互动 H5 小游戏生成/试玩(独立于 rag agent 的智能体页)。
//
// 鉴权同智能体页(微信式一键登录):复用 our-chat 已登录会话,经 BFF 铸一枚
// agent-server-scoped 的 RS256 token(与智能体页共用 localStorage 'agentServer.token',
// 两个 agent 服务用同一枚 token 鉴权,只是各自只验自己域内的 API)。
// 页面主体只有一个面板:作品列表 + 生成事件流 + iframe 试玩(见 panel.tsx)。
import { useEffect, useState } from 'react';
import { useLang } from '@/i18n';
import { ensureAgentToken } from '@/views/agentView/agentAuth';
import GamePanel from './panel';
import styles from './style.module.scss';

function GameView() {
  const { t } = useLang();
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');

  // 进入页面即一键鉴权:铸 token(共用智能体页的 token 槽,已有则直接复用)。
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        await ensureAgentToken();
        if (!cancelled) setStatus('ready');
      } catch {
        // 铸造失败通常意味着 our-chat 会话失效 → 引导回 our-chat 登录
        if (!cancelled) setStatus('error');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (status === 'loading') {
    return (
      <div className={styles.container}>
        <div className={styles.empty}>{t('common.loading')}</div>
      </div>
    );
  }

  if (status === 'error') {
    return (
      <div className={styles.container}>
        <div className={styles.empty}>{t('agent.authError')}</div>
      </div>
    );
  }

  return (
    <div className={styles.container}>
      <GamePanel />
    </div>
  );
}

export default GameView;
