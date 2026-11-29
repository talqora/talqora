// 互动 H5 小游戏面板(独立 gameView):一句话生成可玩小游戏 + 多轮对话修改。
//
// 布局:左作品列表(可拖拽缩放)| 中游戏运行效果(iframe,唯一输出区) | 右对话面板(唯一输入区)。
// **全页面只有一个输入框(右侧对话面板)**:首轮生成与多轮修改共用——
//   会话无产物时发送 = 首轮生成(绑定该会话);有产物时发送 = 多轮修改(规格演化)。
// 首次进入无会话 → 自动创建默认会话并选中。底部终端面板为服务端日志占位(P2 接入)。
import { useCallback, useEffect, useRef, useState } from 'react';
import ChatComposer from '@/globalComponents/chatComposer';
import MobileComposer from '@/globalComponents/mobileComposer';
import MessageBubble from '@/globalComponents/messageBubble';
import DropdownMenu from '@/globalComponents/dropdownMenu';
import { useToast } from '@/globalComponents/toast';
import { useIsMobile } from '@/hooks/useIsMobile';
import { useLang } from '@/i18n';
import {
  createGameSession,
  createGameShare,
  gamePlayUrl,
  gameSharePlayUrl,
  getGameSession,
  listGameSessions,
  streamGameRun,
  submitGameEdit,
  submitGameGenerate,
} from './gameApi';
import type { GameMessage, GameSessionDetail, GameSessionSummary, GameRunEventType } from './gameApi';
import styles from './style.module.scss';

interface TimelineItem { id: string; type: GameRunEventType; detail: string }

type ListState = 'loading' | 'ready' | 'error';

const TERMINAL_EVENTS: GameRunEventType[] = ['run_completed', 'run_failed'];

const MIN_SIDE_WIDTH = 140;
const MAX_LEFT_WIDTH = 360;
const MAX_RIGHT_WIDTH = 520;

function GamePanel() {
  const { t } = useLang();
  const toast = useToast();
  const [sessions, setSessions] = useState<GameSessionSummary[]>([]);
  const [listState, setListState] = useState<ListState>('loading');
  const [activeId, setActiveId] = useState<number | null>(null);
  const [detail, setDetail] = useState<GameSessionDetail | null>(null);
  const [refreshAt, setRefreshAt] = useState(0);
  const [busy, setBusy] = useState(false); // 首轮生成或多轮修改进行中(共用一个输入框)
  const [timeline, setTimeline] = useState<TimelineItem[]>([]);
  const [genDone, setGenDone] = useState(false);
  // 底部终端面板(服务端运行时日志;P2 接入,当前占位;支持拖拽调整高度)
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [terminalHeight, setTerminalHeight] = useState(180);
  // 左右栏宽度(可拖拽缩放)
  const [leftWidth, setLeftWidth] = useState(180);
  const [rightWidth, setRightWidth] = useState(280);
  const dragRef = useRef<'left' | 'right' | 'terminal' | null>(null);
  const closeRef = useRef<(() => void) | null>(null);
  const msgEndRef = useRef<HTMLDivElement | null>(null);
  // 当前激活会话的同步镜像:异步回调(setTimeout/loadDetail/事件流)里读它,
  // 防止切会话/刷新后过期回调把旧会话的状态写回面板。
  const activeIdRef = useRef<number | null>(null);
  // 移动端:三栏收进菜单,单视图切换。'game' 试玩 / 'sessions' 作品列表 / 'chat' 对话历史
  const isMobile = useIsMobile();
  const [mobileView, setMobileView] = useState<'game' | 'sessions' | 'chat'>('game');

  // 分享:生成/复用公开试玩链接并复制到剪贴板(链接不带 access_token,发给别人免登录可玩)
  const onShare = async () => {
    if (activeId == null) return;
    try {
      const { shareUrl } = await createGameShare(activeId);
      await navigator.clipboard.writeText(gameSharePlayUrl(shareUrl));
      toast.ok(t('game.shareCopied'));
    } catch (e) {
      toast.err(`${t('game.shareFail')}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const loadSessions = useCallback(async () => {
    try {
      const list = await listGameSessions();
      setSessions(list);
      setListState('ready');
      return list;
    } catch (e) {
      setListState('error');
      toast.err(`${t('game.loadFail')}: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }, [toast, t]);

  const loadDetail = useCallback(
    async (sessionId: number): Promise<GameSessionDetail | null> => {
      try {
        const d = await getGameSession(sessionId);
        // 已切到别的会话/别的作品:丢弃过期详情,不覆盖当前面板
        if (activeIdRef.current !== sessionId) return null;
        setDetail(d);
        return d;
      } catch (e) {
        toast.err(`${t('game.loadFail')}: ${e instanceof Error ? e.message : String(e)}`);
        return null;
      }
    },
    [toast, t],
  );

  useEffect(() => () => closeRef.current?.(), []);

  // 新消息来 → 对话面板滚到底
  useEffect(() => {
    msgEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [detail?.messages]);

  // ── 拖拽缩放(左栏/右栏调宽,终端调高) ─────────────────────────────
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (dragRef.current === 'left') {
        setLeftWidth(Math.min(MAX_LEFT_WIDTH, Math.max(MIN_SIDE_WIDTH, e.clientX - 48)));
      } else if (dragRef.current === 'right') {
        setRightWidth(
          Math.min(MAX_RIGHT_WIDTH, Math.max(MIN_SIDE_WIDTH, window.innerWidth - e.clientX - 48)),
        );
      } else if (dragRef.current === 'terminal') {
        // 终端在页面底部:向上拖 = 增高(上限为视口 60%)
        const height = window.innerHeight - e.clientY;
        setTerminalHeight(Math.min(Math.round(window.innerHeight * 0.6), Math.max(60, height)));
      }
    };
    const onUp = () => {
      dragRef.current = null;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    return () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    };
  }, []);

  const startDrag = (side: 'left' | 'right' | 'terminal') => () => {
    dragRef.current = side;
    document.body.style.cursor = side === 'terminal' ? 'row-resize' : 'col-resize';
    document.body.style.userSelect = 'none';
  };

  // 断开当前事件流并重置轮询状态(切会话/新建会话/卸载共用)
  const detachRunStream = useCallback(() => {
    closeRef.current?.();
    closeRef.current = null;
  }, []);

  // 选择作品 → 载入会话详情(消息历史)→ 中区切 iframe 试玩;
  // 若该作品的最新 run 仍在生成中 → 续播事件流(切走再切回不丢状态)
  const selectSession = (s: GameSessionSummary) => {
    detachRunStream();
    activeIdRef.current = s.sessionId; // 同步更新镜像,异步回调立即可见
    setActiveId(s.sessionId);
    setTimeline([]);
    setGenDone(false);
    setBusy(false);
    // 移动端:从作品列表页选中后回到试玩视图
    if (isMobile) setMobileView('game');
    void activateSession(s.sessionId);
  };

  // 新建空会话(手动入口:与"首次自动建默认会话"并存,随时另起一个作品)
  const handleNewSession = async () => {
    if (busy) return;
    try {
      const created = await createGameSession();
      setSessions((xs) => [created, ...xs]);
      setListState('ready');
      detachRunStream();
      activeIdRef.current = created.sessionId;
      setActiveId(created.sessionId);
      setTimeline([]);
      setGenDone(false);
      setDetail(null);
      // 移动端:新建后回到试玩视图
      if (isMobile) setMobileView('game');
      void activateSession(created.sessionId);
    } catch (e) {
      toast.err(`${t('game.loadFail')}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // ── 事件 → 可读时间线(中区展示)──────────────────────────────────
  const toDetail = useCallback(
    (evtType: GameRunEventType, payload: Record<string, unknown>): string => {
      switch (evtType) {
        case 'run_started': return t('game.evt.started');
        case 'code_generated': return t('game.evt.code');
        case 'playlist_generated': return t('game.evt.playlist', { n: String(payload.stepCount ?? '') });
        case 'sandbox_launched': return t('game.evt.sandbox');
        case 'verify_l1_passed': return t('game.evt.l1');
        case 'verify_l2_passed': return t('game.evt.l2');
        case 'verify_l3_passed': return t('game.evt.l3');
        case 'verify_failed': return t('game.evt.verifyFail', { level: String(payload.level ?? '') });
        case 'fix_applied': return t('game.evt.fix', { round: String(payload.round ?? '') });
        case 'fallback_baseline': return t('game.evt.fallback');
        case 'run_completed': return t('game.evt.done');
        case 'run_failed': return t('game.evt.failed');
        default: return evtType;
      }
    },
    [t],
  );

  // 生成/修改完成后:刷列表 + 刷详情 + 强制 iframe 刷新(RunEngine 事件先于状态落库,延迟 600ms)
  const afterRunDone = useCallback(
    async (sessionId: number) => {
      await loadSessions();
      await loadDetail(sessionId);
      // 只有仍是当前激活会话时才刷新 iframe(防过期回调串台)
      if (activeIdRef.current === sessionId) setRefreshAt(Date.now());
    },
    [loadSessions, loadDetail],
  );

  // 订阅 run 事件流(首轮/多轮/续播共用):全量重建时间线,busy 保持到终态事件。
  // SSE 从 seq 0 回放全部历史事件,断线后浏览器 EventSource 自动带 Last-Event-ID 续传。
  const attachRunStream = useCallback(
    (sessionId: number, runId: string) => {
      detachRunStream();
      setTimeline([]);
      setGenDone(false);
      closeRef.current = streamGameRun(runId, (evt) => {
        const payload = (evt.data?.payload ?? {}) as Record<string, unknown>;
        setTimeline((xs) => [
          ...xs,
          { id: `${evt.id}-${evt.type}`, type: evt.type, detail: toDetail(evt.type, payload) },
        ]);
        if (evt.type === 'run_completed') {
          setGenDone(true);
          setBusy(false);
          detachRunStream();
          // 事件先于状态落库:延迟刷新详情/列表,让 assistant 消息与产物出现
          setTimeout(() => {
            if (activeIdRef.current === sessionId) void afterRunDone(sessionId);
          }, 600);
        } else if (evt.type === 'run_failed') {
          setGenDone(true);
          setBusy(false);
          detachRunStream();
          if (activeIdRef.current === sessionId) {
            toast.err(t('game.evt.failed'));
            // 失败也有 assistant 说明消息落库(worker 侧),延迟刷详情展示
            setTimeout(() => {
              if (activeIdRef.current === sessionId) void loadDetail(sessionId);
            }, 600);
          }
        }
      });
    },
    [detachRunStream, toDetail, afterRunDone, loadDetail, toast, t],
  );

  // 激活会话:载入详情;若最新 run 仍在生成中(queued/running)→ 续播事件流。
  // 刷新页面、切走再切回,都走这里恢复生成中状态,不丢时间线与 busy 态。
  const activateSession = useCallback(
    async (sessionId: number) => {
      const d = await loadDetail(sessionId);
      if (d == null || activeIdRef.current !== sessionId) return; // 已切走或加载失败
      const run = d.latestRun;
      if (run != null && (run.status === 'queued' || run.status === 'running')) {
        setBusy(true);
        attachRunStream(sessionId, run.runId);
      }
    },
    [loadDetail, attachRunStream],
  );

  // 首次进入:无会话 → 自动创建默认会话并选中(用户需求:默认会话);
  // 选中后若该会话有生成中的 run(如刷新页面)→ 续播恢复状态
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      let list = await loadSessions();
      if (cancelled) return;
      if (list == null || list.length === 0) {
        try {
          const created = await createGameSession();
          if (cancelled) return;
          list = [created];
          setSessions([created]);
          setListState('ready');
        } catch (e) {
          if (!cancelled) {
            toast.err(`${t('game.loadFail')}: ${e instanceof Error ? e.message : String(e)}`);
          }
          return;
        }
      }
      if (!cancelled && list.length > 0) {
        activeIdRef.current = list[0].sessionId;
        setActiveId(list[0].sessionId);
        void activateSession(list[0].sessionId);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── 唯一输入入口(右侧对话面板):首轮生成与多轮修改共用 ───────────────
  const hasProduct = detail != null && detail.session.playUrl != null;

  const handleSend = async (text: string) => {
    if (busy) return;
    if (activeId == null || detail == null) {
      toast.info(t('game.chat.pickOne'));
      return;
    }
    const sessionId = activeId;
    setBusy(true); // 保持到 run_completed / run_failed 才解除(生成期间禁止连发)
    setTimeline([]);
    setGenDone(false);
    try {
      // 会话无产物 → 首轮生成(绑定会话);有产物 → 多轮修改(规格演化)
      const { runId } = hasProduct
        ? await submitGameEdit(sessionId, text)
        : await submitGameGenerate(text, sessionId);
      // 服务端在提交时已同步落库 user 消息:立即刷详情,让对话区马上显示刚发送的文本
      void loadDetail(sessionId);
      attachRunStream(sessionId, runId);
    } catch (e) {
      setBusy(false);
      toast.err(`${t('game.submitFail')}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // ── 共用渲染块:作品列表项 / 对话消息 / 试玩主区(桌面栏与移动全屏页复用) ──
  const sessionItems = (
    <>
      {listState === 'loading' && <div className={styles.empty}>…</div>}
      {listState === 'error' && (
        <div className={styles.listError}>
          {t('game.loadFail')}
          <button type="button" className={styles.retryBtn} onClick={() => void loadSessions()}>
            {t('game.retry')}
          </button>
        </div>
      )}
      {listState === 'ready' && sessions.length === 0 && (
        <div className={styles.empty}>{t('game.emptyList')}</div>
      )}
      {listState === 'ready' && sessions.map((s) => (
        <div
          key={s.sessionId}
          className={`${styles.gameItem} ${activeId === s.sessionId ? styles.gameItemActive : ''}`}
          onClick={() => selectSession(s)}
        >
          <div className={styles.gameTitle}>{s.title}</div>
          <div className={styles.gameMeta}>{new Date(s.updatedAt).toLocaleString()}</div>
        </div>
      ))}
    </>
  );

  const chatMessages = (
    <>
      {detail != null && detail.messages.length === 0 && (
        <div className={styles.chatEmpty}>{t('game.chat.firstSay')}</div>
      )}
      {detail != null && detail.messages.map((m: GameMessage) => (
        <div key={m.id} className={`${styles.msgRow} ${m.role === 'user' ? styles.msgRowSelf : ''}`}>
          <MessageBubble role={m.role === 'user' ? 'self' : 'other'} content={m.content} />
        </div>
      ))}
      {busy && (
        <div className={styles.msgRow}>
          <MessageBubble role="other" content={t('game.thinking')} />
        </div>
      )}
      <div ref={msgEndRef} />
    </>
  );

  const mainContent = hasProduct ? (
    <div className={styles.playerWrap}>
      <div className={styles.playerBar}>
        <span className={styles.playerTitle}>{detail?.session.title}</span>
        {/* 分享按钮:复制公开试玩链接(不带 access_token,免登录可玩);
            原"新窗口打开"携带 AT,存在 token 泄漏风险,已移除。 */}
        <button type="button" className={styles.openLink} onClick={() => void onShare()}>
          {t('game.share')}
        </button>
      </div>
      <iframe
        className={styles.player}
        title={detail?.session.title}
        src={gamePlayUrl(activeId!, refreshAt)}
      />
    </div>
  ) : (
    <div className={styles.genBody}>
      <div className={styles.hint}>{t('game.firstHint')}</div>
      {timeline.length > 0 && (
        <ol className={styles.timeline}>
          {timeline.map((it) => (
            <li
              key={it.id}
              className={styles.tlItem}
              data-state={TERMINAL_EVENTS.includes(it.type) ? (it.type === 'run_completed' ? 'ok' : 'err') : ''}
            >
              <span className={styles.tlText}>{it.detail}</span>
            </li>
          ))}
          {!genDone && busy && (
            <li className={styles.tlItem}><span className={styles.tlText}>{t('game.thinking')}</span></li>
          )}
        </ol>
      )}
    </div>
  );

  // 作品操作(生成新游戏 + 刷新):桌面放左栏头部,移动放独立顶栏
  const topActions = (
    <div className={styles.listActions}>
      <button
        type="button"
        className={styles.newGameBtn}
        disabled={busy}
        onClick={() => void handleNewSession()}
      >
        {t('game.newGame')}
      </button>
      <button type="button" className={styles.refreshBtn} onClick={() => void loadSessions()}>
        {t('game.refresh')}
      </button>
    </div>
  );

  return (
    <div className={styles.wrap}>
      {/* 移动端顶栏:作品操作 + 菜单入口(会话列表/对话历史收进菜单) */}
      {isMobile && (
        <div className={styles.mobileTopBar}>
          {topActions}
          <DropdownMenu
            items={[
              { key: 'sessions', label: t('game.menuList'), icon: 'icon-folder', onClick: () => setMobileView('sessions') },
              { key: 'chat', label: t('game.menuChat'), icon: 'icon-message', onClick: () => setMobileView('chat') },
            ]}
            trigger={<i className="iconfont icon-menu" />}
            triggerClassName={styles.menuBtn}
          />
        </div>
      )}

      <div className={styles.body}>
        {isMobile ? (
          <>
            {/* 试玩视图(默认):游戏区 + 底部常驻输入框(首轮生成/多轮修改) */}
            {mobileView === 'game' && (
              <section className={styles.main}>
                {mainContent}
                <MobileComposer
                  onSend={(text) => void handleSend(text)}
                  placeholder={t('game.chat.placeholder')}
                  sending={busy}
                  sendLabel={t('game.chat.send')}
                  showVoiceToggle={false}
                  showAudioInput={false}
                  showEmoji={false}
                />
              </section>
            )}
            {/* 作品列表全屏页 */}
            {mobileView === 'sessions' && (
              <section className={styles.mobilePage}>
                <div className={styles.mobilePageHead}>
                  <button
                    type="button"
                    className={styles.mobileBack}
                    aria-label="back"
                    onClick={() => setMobileView('game')}
                  />
                  <span>{t('game.menuList')}</span>
                </div>
                <div className={styles.listScroll}>{sessionItems}</div>
              </section>
            )}
            {/* 对话历史全屏页:只读展示历史消息,输入在主界面常驻输入框 */}
            {mobileView === 'chat' && (
              <section className={styles.mobilePage}>
                <div className={styles.mobilePageHead}>
                  <button
                    type="button"
                    className={styles.mobileBack}
                    aria-label="back"
                    onClick={() => setMobileView('game')}
                  />
                  <span>{t('game.menuChat')}</span>
                </div>
                <div className={styles.chatScroll}>{chatMessages}</div>
              </section>
            )}
          </>
        ) : (
          <>
            {/* 左:作品列表(可拖拽缩放) */}
            <aside className={styles.gameList} style={{ width: leftWidth }}>
              <div className={styles.listHead}>{topActions}</div>
              <div className={styles.listScroll}>{sessionItems}</div>
            </aside>
            <div
              className={styles.resizer}
              onMouseDown={startDrag('left')}
              role="separator"
              aria-orientation="vertical"
            />

            {/* 中:游戏运行效果(唯一输出区,无输入框) */}
            <section className={styles.main}>{mainContent}</section>

            <div
              className={styles.resizer}
              onMouseDown={startDrag('right')}
              role="separator"
              aria-orientation="vertical"
            />

            {/* 右:对话面板(全页面唯一输入区:首轮生成 + 多轮修改) */}
            <aside className={styles.chatPanel} style={{ width: rightWidth }}>
              <div className={styles.chatHead}>
                <span>{t('game.chat.title')}</span>
              </div>
              <div className={styles.chatScroll}>{chatMessages}</div>
              <ChatComposer
                onSend={(text) => void handleSend(text)}
                placeholder={t('game.chat.placeholder')}
                sending={busy}
                sendLabel={t('game.chat.send')}
              />
            </aside>
          </>
        )}
      </div>

      {/* 桌面:底部终端面板(服务端运行时日志;P2 接口,当前占位;顶部可拖拽调高) */}
      {!isMobile && (
        <div className={`${styles.terminal} ${terminalOpen ? styles.terminalOpen : ''}`}>
          <div
            className={styles.terminalResizer}
            onMouseDown={startDrag('terminal')}
            role="separator"
            aria-orientation="horizontal"
          />
          <button type="button" className={styles.terminalHead} onClick={() => setTerminalOpen((v) => !v)}>
            <span className={styles.terminalCaret}>{terminalOpen ? '▾' : '▸'}</span>
            <span>{t('game.terminal.title')}</span>
            <span className={styles.terminalBadge}>{t('game.terminal.soon')}</span>
          </button>
          {terminalOpen && (
            <div className={styles.terminalBody} style={{ height: terminalHeight }}>
              <div className={styles.terminalPlaceholder}>
                <div className={styles.terminalLine}>$ {t('game.terminal.placeholder')}</div>
                <div className={styles.terminalLineDim}>{t('game.terminal.plan')}</div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default GamePanel;
