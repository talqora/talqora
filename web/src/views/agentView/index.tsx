// AgentView 主入口:「我的 Agent」面板。
// 左侧:我的 Agent 列表(名称 + 状态点)+ 新建 Agent;右侧:选中 Agent 的编辑器或空态引导。
//
// 一键鉴权(微信式):复用 our-chat 已登录会话,经 BFF POST /oauth/agent-token 铸一枚
// agent-server-scoped 的 RS256 token(ensureAgentToken),再调 /auth/me 验活。
// our-chat 会话失效时提示回 our-chat 重新登录。
import { useCallback, useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useLang } from '@/i18n';
import { agentMe, listAgents } from './api';
import { ensureAgentToken } from './agentAuth';
import type { Agent, AgentUser } from './type';
import AgentAvatar from './AgentAvatar';
import AgentEditor from './AgentEditor';
import styles from './style.module.scss';

function statusDotClass(status: string): string {
  switch (status) {
    case 'active': return styles.dotActive;
    case 'pending': return styles.dotPending;
    default: return styles.dotMuted;
  }
}

function AgentView() {
  const { t } = useLang();
  const navigate = useNavigate();
  const location = useLocation();
  const preferredAgentId = (() => {
    const raw = new URLSearchParams(location.search).get('agent');
    const id = raw ? Number(raw) : NaN;
    return Number.isInteger(id) && id > 0 ? id : undefined;
  })();
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [me, setMe] = useState<AgentUser | null>(null);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState(false);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [creating, setCreating] = useState(false);
  const [createdHint, setCreatedHint] = useState(false);

  // 进入页面即一键鉴权:铸 token → 验活。无需手动登录。
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        await ensureAgentToken();
        const u = await agentMe();
        if (!cancelled) {
          setMe(u);
          setStatus('ready');
        }
      } catch {
        if (!cancelled) setStatus('error');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const refreshList = useCallback(async (preferId?: number) => {
    setListLoading(true);
    setListError(false);
    try {
      const list = await listAgents();
      setAgents(list);
      setSelectedId((prev) => {
        if (preferId !== undefined && list.some((a) => a.id === preferId)) return preferId;
        if (prev !== null && list.some((a) => a.id === prev)) return prev;
        return list[0]?.id ?? null;
      });
    } catch {
      setListError(true);
    } finally {
      setListLoading(false);
    }
  }, []);

  useEffect(() => {
    if (status === 'ready') void refreshList(preferredAgentId);
    // 仅在鉴权就绪时按 URL 中的 ?agent=id 恢复选中（从知识管理子页面返回）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, refreshList]);

  const selectAgent = (id: number) => {
    setCreating(false);
    setCreatedHint(false);
    setSelectedId(id);
  };

  const startCreate = () => {
    setCreating(true);
    setCreatedHint(false);
    setSelectedId(null);
  };

  const handleSaved = (saved: Agent) => {
    setAgents((prev) => {
      const exists = prev.some((a) => a.id === saved.id);
      return exists ? prev.map((a) => (a.id === saved.id ? saved : a)) : [...prev, saved];
    });
    if (creating) {
      setCreating(false);
      setSelectedId(saved.id);
      setCreatedHint(true);
    }
  };

  const handleDeleted = (id: number) => {
    const next = agents.filter((a) => a.id !== id);
    setAgents(next);
    setSelectedId((cur) => (cur === id ? (next[0]?.id ?? null) : cur));
    setCreatedHint(false);
  };

  const selectedAgent = creating
    ? undefined
    : agents.find((a) => a.id === selectedId) ?? null;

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
      {/* 左侧 Agent 列表 */}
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

        <div className={styles.sidebarActions}>
          <button
            type="button"
            className={styles.newBtn}
            onClick={startCreate}
            disabled={creating}
            data-testid="agent-new-btn"
          >
            <i className="iconfont icon-add" />
            <span>{t('agent.newAgent')}</span>
          </button>
        </div>

        <div className={styles.agentList}>
          {listError && (
            <div className={styles.listHint}>
              <span>{t('agent.listLoadFail')}</span>
              <button type="button" className={styles.linkBtn} onClick={() => void refreshList()}>
                {t('agent.refresh')}
              </button>
            </div>
          )}
          {!listError && listLoading && agents.length === 0 && (
            <div className={styles.listHint}>{t('common.loading')}</div>
          )}
          {!listError && !listLoading && agents.length === 0 && (
            <div className={styles.listHint}>{t('agent.emptyList')}</div>
          )}
          {agents.map((a) => (
            <button
              key={a.id}
              type="button"
              className={`${styles.agentItem} ${!creating && a.id === selectedId ? styles.agentItemActive : ''}`}
              onClick={() => selectAgent(a.id)}
              data-testid="agent-item"
              data-agent-id={a.id}
            >
              <AgentAvatar avatar={a.avatar} />
              <span className={styles.agentMeta}>
                <span className={styles.agentName}>{a.name}</span>
                <span className={styles.agentStatusLine}>
                  <span className={`${styles.statusDot} ${statusDotClass(a.status)}`} />
                  <span>{t(`agent.status.${a.status}`, { defaultValue: a.status })}</span>
                </span>
              </span>
            </button>
          ))}
        </div>

        <div className={styles.sidebarFoot}>
          <button
            type="button"
            className={styles.linkBtn}
            onClick={() => void refreshList()}
            disabled={listLoading}
          >
            {t('agent.refresh')}
          </button>
        </div>
      </aside>

      {/* 右侧编辑器 / 空态 */}
      <section className={styles.main}>
        {createdHint && (
          <div className={styles.createdBanner} data-testid="agent-created-banner">
            <span>{t('agent.createdHint')}</span>
            <div className={styles.createdBannerActions}>
              <button
                type="button"
                className={styles.linkBtn}
                onClick={() => navigate('/chat')}
              >
                {t('agent.goChat')}
              </button>
              <button
                type="button"
                className={styles.linkBtn}
                onClick={() => setCreatedHint(false)}
              >
                {t('common.close')}
              </button>
            </div>
          </div>
        )}
        {creating ? (
          <AgentEditor
            key="new"
            onSaved={handleSaved}
            onRefresh={() => void refreshList()}
          />
        ) : selectedAgent ? (
          <AgentEditor
            key={selectedAgent.id}
            agent={selectedAgent}
            onSaved={handleSaved}
            onDeleted={handleDeleted}
            onRefresh={() => void refreshList()}
          />
        ) : (
          <div className={styles.emptyDetail}>
            <i className="iconfont icon-robot" />
            <div className={styles.emptyDetailText}>{t('agent.selectAgent')}</div>
            <button type="button" className={styles.primaryBtn} onClick={startCreate}>
              {t('agent.newAgent')}
            </button>
          </div>
        )}
      </section>
    </div>
  );
}

export default AgentView;
