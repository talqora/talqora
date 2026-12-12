// AgentView 主入口:左侧 tab 切换(文档库 / 智能助手),右侧 tab 内容。
// 统一智能体后,"知识对话"与"agent 任务"已收敛为同一个聊天入口(ChatTab),
// 由后端意图路由决定简单直答还是工具编排,前端无感。
//
// 一键鉴权(微信式):复用 our-chat 已登录会话,经 BFF POST /oauth/agent-token 铸一枚
// agent-server-scoped 的 RS256 token(ensureAgentToken),再调 /auth/me 验活——agent-server
// 用 JWKS 验签并按 (iss,sub) zero-touch 建/取本地账号。用户无需在本面板单独登录;
// our-chat 会话失效时提示回 our-chat 重新登录。
import { useEffect, useState } from 'react';
import { useLang } from '@/i18n';
import { wsClient } from '@/ws/wsClient';
import { agentMe } from './api';
import { ensureAgentToken } from './agentAuth';
import ChatTab from './tabs/chatTab';
import DocumentsTab from './tabs/documentsTab';
import ProactiveTab from './tabs/proactiveTab';
import MemoryTab from './tabs/memoryTab';
import ChatIndexSwitch from './chatIndexSwitch';
import styles from './style.module.scss';

type TabKey = 'documents' | 'chat' | 'proactive' | 'memory';

function AgentView() {
  const { t } = useLang();
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [me, setMe] = useState<{ username: string; displayName: string } | null>(null);
  const [tab, setTab] = useState<TabKey>('documents');

  // 进入页面即一键鉴权:铸 token → 验活(zero-touch 建号)。无需手动登录。
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        await ensureAgentToken();
        const u = await agentMe();
        if (!cancelled) {
          setMe({ username: u.username, displayName: u.displayName });
          setStatus('ready');
        }
      } catch {
        // 铸造/验活失败通常意味着 our-chat 会话失效 → 引导回 our-chat 登录
        if (!cancelled) setStatus('error');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // 主动中心草稿「发送」以本人身份经 wsClient 上行,必须先建立连接
  // (chatView 的 hook 不在此挂载,agentView 需自行 connect;幂等,离开不主动断开,
  // 交由路由切换时统一管理,避免频繁重连)。
  useEffect(() => {
    wsClient.connect('/ws');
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

  const tabs: { key: TabKey; label: string; icon: string }[] = [
    { key: 'documents', label: t('agent.tabs.documents'), icon: 'icon-folder' },
    { key: 'chat', label: t('agent.tabs.chat'), icon: 'icon-robot' },
    { key: 'proactive', label: t('agent.tabs.proactive'), icon: 'icon-message-fill' },
    { key: 'memory', label: t('agent.tabs.memory'), icon: 'icon-star' },
  ];

  return (
    <div className={styles.container}>
      {/* 左侧 tab 栏 */}
      <aside className={styles.sidebar}>
        <div className={styles.sidebarHead}>
          <div className={styles.brand}>
            <i className={`iconfont icon-robot-fill ${styles.brandIcon}`} />
            <span className={styles.brandText}>{t('agent.brand')}</span>
          </div>
          <div className={styles.userRow}>
            <span className={styles.userName}>{me?.displayName}</span>
          </div>
        </div>

        <nav className={styles.tabList}>
          {tabs.map((it) => (
            <button
              key={it.key}
              type="button"
              className={`${styles.tabBtn} ${tab === it.key ? styles.tabBtnActive : ''}`}
              onClick={() => setTab(it.key)}
            >
              <i className={`iconfont ${it.icon} ${styles.tabIcon}`} />
              <span>{it.label}</span>
            </button>
          ))}
        </nav>

        {/* 侧栏底部:「参考我的聊天记录」开关(S3) */}
        <div className={styles.sidebarFoot}>
          <ChatIndexSwitch />
        </div>
      </aside>

      {/* 右侧 tab 内容:两个 tab 常驻挂载,切换只切显隐,保留各自的会话/选中态(不卸载即不丢) */}
      <section className={styles.main}>
        <div className={tab === 'documents' ? styles.pane : styles.paneHidden}>
          <DocumentsTab />
        </div>
        <div className={tab === 'chat' ? styles.pane : styles.paneHidden}>
          <ChatTab />
        </div>
        <div className={tab === 'proactive' ? styles.pane : styles.paneHidden}>
          <ProactiveTab />
        </div>
        <div className={tab === 'memory' ? styles.pane : styles.paneHidden}>
          <MemoryTab />
        </div>
      </section>
    </div>
  );
}

export default AgentView;
