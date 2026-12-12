// 统一智能体 tab(知识对话 + agent 任务合并后的唯一聊天入口)。
// 左:会话列表 + 新建;右:消息流 + 输入框。
//
// 一条流、两种执行路径(由后端意图路由决定,前端无感):
//   - fast:token 逐字直答 → done(messageId + 引用)
//   - agent:run_created(首帧,runId)→ 工具步骤(tool_called/tool_result)→ final_answer
//
// 渲染模型(ChatItem):
//   - kind 'msg':普通消息(user/assistant)。fast 轮 assistant 在流内即固化;
//     agent 轮的 user 提问先落库,答案由 worker 完成后回写(刷新可见)。
//   - kind 'run':agent 任务气泡(进行中)。实时事件逐帧追加;刷新后对会话里
//     未终态的 run 续播(streamRun),终态 run 的答案已在 messages 中,不重复渲染。
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import ChatComposer from '@/globalComponents/chatComposer';
import MobileComposer from '@/globalComponents/mobileComposer';
import MessageBubble from '@/globalComponents/messageBubble';
import { useToast } from '@/globalComponents/toast';
import { useIsMobile } from '@/hooks/useIsMobile';
import { useLang } from '@/i18n';
import {
  createConversation,
  deleteConversation,
  getConversation,
  listConversations,
  streamRun,
  streamUnifiedChat,
  submitFeedback,
} from '../../api';
import { isTerminalStatus, normalizeRunEvent, TERMINAL_EVENTS } from '../../runEvents';
import type { AgentConversation, Citation, RunEvent } from '../../type';
import { extractChatRefs, parseAnswerRefs, type ChatRef } from './chatRef';
import styles from './style.module.scss';

type ChatItem =
  | {
      kind: 'msg';
      id: number;
      role: 'user' | 'assistant';
      content: string;
      citations?: Citation[];
      pending?: boolean;
    }
  | { kind: 'run'; id: string; runId: string; events: RunEvent[]; done: boolean };

// 本地临时消息 id:负数且单调递减。
// 为什么不用 -Date.now():同一毫秒内两次调用可能相等(且跨毫秒边界时
// placeholderId 与 user id 可能撞车 → React key 冲突、token 追加串到用户消息上,
// 实测出现过"AI 文本覆盖我的消息")。单调递减计数器彻底杜绝撞车,也与服务端
// 自增正 id 天然不冲突。
let nextLocalId = -1;
function localId(): number {
  const id = nextLocalId;
  nextLocalId -= 1;
  return id;
}

function ChatTab() {
  const { t } = useLang();
  const toast = useToast();
  const isMobile = useIsMobile();
  const [convs, setConvs] = useState<AgentConversation[]>([]);
  const [activeId, setActiveId] = useState<number | null>(null);
  const [items, setItems] = useState<ChatItem[]>([]);
  const [sending, setSending] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const closersRef = useRef<Record<string, () => void>>({});
  const historyRef = useRef<HTMLDivElement | null>(null);

  // 历史面板:点面板外关闭
  useEffect(() => {
    if (!historyOpen) return;
    const onDown = (e: MouseEvent) => {
      if (historyRef.current && !historyRef.current.contains(e.target as Node)) {
        setHistoryOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [historyOpen]);

  const loadConvs = useCallback(async () => {
    try { setConvs(await listConversations()); }
    catch (e) { toast.err(`${t('agent.chat.loadFail')}: ${e instanceof Error ? e.message : String(e)}`); }
  }, [toast, t]);

  useEffect(() => { void loadConvs(); }, [loadConvs]);

  // 关闭并清空所有续播订阅(切会话 / 卸载都要)。
  const closeAll = useCallback(() => {
    Object.values(closersRef.current).forEach((close) => close());
    closersRef.current = {};
  }, []);

  const appendRunEvent = useCallback((runId: string, evt: RunEvent) => {
    setItems((xs) =>
      xs.map((it) =>
        it.kind === 'run' && it.runId === runId
          ? { ...it, events: [...it.events, evt], done: it.done || TERMINAL_EVENTS.includes(evt.type) }
          : it,
      ),
    );
  }, []);

  const markRunDone = useCallback((runId: string) => {
    setItems((xs) =>
      xs.map((it) => (it.kind === 'run' && it.runId === runId ? { ...it, done: true } : it)),
    );
    closersRef.current[runId]?.();
    delete closersRef.current[runId];
  }, []);

  // 切换会话 → 中止当前流 + 关续播订阅 + 拉历史(消息 + 未终态 run 的续播)
  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    closeAll();

    if (activeId == null) { setItems([]); return; }
    let cancelled = false;
    getConversation(activeId)
      .then((conv) => {
        if (cancelled) return;
        const msgs: ChatItem[] = (conv.messages ?? []).map((m) => ({
          kind: 'msg',
          id: m.id,
          role: m.role === 'assistant' ? 'assistant' : 'user',
          content: m.content,
          citations: m.citations ?? undefined,
        }));
        const runningRuns = (conv.runs ?? []).filter((r) => !isTerminalStatus(r.status));
        const runItems: ChatItem[] = runningRuns.map((r) => ({
          kind: 'run',
          id: `a-${r.runId}`,
          runId: r.runId,
          events: (r.events ?? []).map(normalizeRunEvent),
          done: false,
        }));
        setItems([...msgs, ...runItems]);

        // 续播:未终态 run 重新订阅,后续事件继续追加渲染
        for (const r of runningRuns) {
          const runId = r.runId;
          const close = streamRun(
            runId,
            (evt) => { if (!cancelled) appendRunEvent(runId, evt); },
            () => { if (!cancelled) markRunDone(runId); },
          );
          closersRef.current[runId] = close;
        }
      })
      .catch((e) => {
        if (!cancelled) toast.err(`${t('agent.chat.loadFail')}: ${e instanceof Error ? e.message : String(e)}`);
      });

    return () => { cancelled = true; };
  }, [activeId, toast, t, appendRunEvent, markRunDone, closeAll]);

  // 新内容来 → 滚到底
  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
  }, [items]);

  // 卸载时 abort 进行中的 SSE + 关闭续播
  useEffect(() => () => { abortRef.current?.abort(); closeAll(); }, [closeAll]);

  const onCreate = async () => {
    try {
      const c = await createConversation();
      setConvs((xs) => [c, ...xs]);
      setActiveId(c.id);
    } catch (e) {
      toast.err(`${t('agent.chat.createFail')}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const onDelete = async (id: number) => {
    if (!confirm(t('agent.chat.confirmDelete'))) return;
    // 删的是正在流式生成的会话:先中止流——否则服务端生成完会往已删会话写回答(外键报错)
    if (activeId === id) {
      abortRef.current?.abort();
      abortRef.current = null;
      closeAll();
    }
    try {
      await deleteConversation(id);
      setConvs((xs) => xs.filter((c) => c.id !== id));
      if (activeId === id) { setActiveId(null); setItems([]); }
    } catch (e) {
      toast.err(`${t('agent.chat.deleteFail')}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const send = async (text: string) => {
    const q = text.trim();
    if (activeId == null || !q || sending) return;
    setSending(true);

    // 占位:fast 轮是 assistant 消息占位;agent 轮收到 run_created 后切换为 run 气泡
    const placeholderId = localId();
    let runIdRef: string | null = null;
    const isPlaceholder = (it: ChatItem): boolean =>
      (it.kind === 'msg' && it.id === placeholderId) || (it.kind === 'run' && it.runId === runIdRef);

    setItems((xs) => [
      ...xs,
      { kind: 'msg', id: localId(), role: 'user', content: q },
      { kind: 'msg', id: placeholderId, role: 'assistant', content: '', pending: true },
    ]);

    const ctrl = new AbortController();
    abortRef.current = ctrl;

    try {
      for await (const evt of streamUnifiedChat(activeId, q, ctrl.signal)) {
        switch (evt.type) {
          case 'token':
            setItems((xs) =>
              xs.map((it) =>
                it.kind === 'msg' && it.id === placeholderId
                  ? { ...it, content: it.content + evt.value }
                  : it,
              ),
            );
            break;
          case 'done':
            setItems((xs) =>
              xs.map((it) =>
                it.kind === 'msg' && it.id === placeholderId
                  ? { ...it, id: evt.messageId, citations: evt.citations, pending: false }
                  : it,
              ),
            );
            // 服务端首轮问答会回填标题/刷新排序:拉一次列表让侧边栏同步
            void loadConvs();
            break;
          case 'run_created':
            runIdRef = evt.runId;
            setItems((xs) =>
              xs.map((it) =>
                it.kind === 'msg' && it.id === placeholderId
                  ? { kind: 'run', id: `a-${evt.runId}`, runId: evt.runId, events: [], done: false }
                  : it,
              ),
            );
            void loadConvs();
            break;
          case 'run_event': {
            const rid = runIdRef ?? (evt.evt.data?.runId as string | undefined);
            setItems((xs) =>
              xs.map((it) =>
                it.kind === 'run' && rid != null && it.runId === rid
                  ? {
                      ...it,
                      events: [...it.events, evt.evt],
                      done: it.done || TERMINAL_EVENTS.includes(evt.evt.type),
                    }
                  : it,
              ),
            );
            if (evt.evt.type === 'run_completed' || evt.evt.type === 'run_failed') {
              void loadConvs();
            }
            break;
          }
          case 'error':
            toast.err(evt.message);
            setItems((xs) => xs.filter((it) => !isPlaceholder(it)));
            break;
        }
      }
    } catch (e) {
      // 主动中止不是失败:切换对话/删除会话都会 abort 当前流,不应弹错误。
      // 注意:读被 abort 的 fetch body 时 Chrome 抛的是 TypeError("BodyStreamBuffer was aborted"),
      // 并非 DOMException(AbortError),所以以 signal.aborted 为准,消息匹配只作兜底。
      const aborted =
        ctrl.signal.aborted ||
        (e instanceof DOMException && e.name === 'AbortError') ||
        (e instanceof Error && /abort/i.test(e.message));
      const msg = e instanceof Error ? e.message : String(e);
      if (!aborted && msg !== 'unauthorized') toast.err(`${t('agent.chat.sendFail')}: ${msg}`);
      setItems((xs) => xs.filter((it) => !isPlaceholder(it)));
    } finally {
      setSending(false);
      abortRef.current = null;
    }
  };

  return (
    <div className={`${styles.wrap} ${activeId != null ? styles.has_active : ''}`}>
      {/* 移动端会话列表(仅移动端渲染;桌面端用顶部 chips 行) */}
      {isMobile && (
        <aside className={styles.convList}>
          <div className={styles.convHead}>
            <span>{t('agent.chat.list')}</span>
            <button type="button" className={styles.newBtn} onClick={() => void onCreate()}>
              + {t('agent.chat.new')}
            </button>
          </div>
          <div className={styles.convScroll}>
            {convs.length === 0 && <div className={styles.empty}>{t('agent.chat.empty')}</div>}
            {convs.map((c) => (
              <div
                key={c.id}
                className={`${styles.convItem} ${activeId === c.id ? styles.convItemActive : ''}`}
                onClick={() => setActiveId(c.id)}
              >
                <div className={styles.convTitle}>{c.title || `#${c.id}`}</div>
                <button
                  type="button"
                  className={styles.delBtn}
                  onClick={(e) => { e.stopPropagation(); void onDelete(c.id); }}
                  aria-label="delete"
                >
                  <i className="iconfont icon-close" />
                </button>
              </div>
            ))}
          </div>
        </aside>
      )}

      {/* 右侧消息区 */}
      <section className={styles.chat}>
        {/* 桌面端顶部行:最近会话 chips + 新建/历史 */}
        {!isMobile && (
          <div className={styles.topBar}>
            <div className={styles.chips}>
              {convs.slice(0, 5).map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={`${styles.chip} ${activeId === c.id ? styles.chipActive : ''}`}
                  onClick={() => setActiveId(c.id)}
                  title={c.title || `#${c.id}`}
                >
                  {c.title || `#${c.id}`}
                </button>
              ))}
            </div>
            <div className={styles.topActions} ref={historyRef}>
              <button
                type="button"
                className={styles.iconBtn}
                title={t('agent.chat.new')}
                onClick={() => void onCreate()}
              >
                <i className="iconfont icon-plus" />
              </button>
              <button
                type="button"
                className={styles.iconBtn}
                title={t('agent.chat.history')}
                onClick={() => setHistoryOpen((v) => !v)}
              >
                <i className="iconfont icon-time-circle" />
              </button>
              {historyOpen && (
                <div className={styles.historyPanel}>
                  {convs.length === 0 && (
                    <div className={styles.historyEmpty}>{t('agent.chat.empty')}</div>
                  )}
                  {convs.map((c) => (
                    <div
                      key={c.id}
                      className={`${styles.historyItem} ${activeId === c.id ? styles.historyItemActive : ''}`}
                      onClick={() => { setActiveId(c.id); setHistoryOpen(false); }}
                    >
                      <div className={styles.historyTitle}>{c.title || `#${c.id}`}</div>
                      <button
                        type="button"
                        className={styles.delBtn}
                        onClick={(e) => { e.stopPropagation(); void onDelete(c.id); }}
                        aria-label="delete"
                      >
                        <i className="iconfont icon-close" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {activeId == null
          ? <div className={styles.placeholder}>{t('agent.chat.pickOne')}</div>
          : (
            <>
              {/* 移动端返回:回到会话列表(桌面端 CSS 隐藏;微信式 "<" 角标) */}
              <button type="button" className={styles.backBtn} onClick={() => setActiveId(null)} aria-label="back" />
              <div className={styles.body} ref={bodyRef}>
                {items.length === 0 && (
                  <div className={styles.placeholder}>{t('agent.chat.firstMsgHint')}</div>
                )}
                {items.map((it, idx) =>
                  it.kind === 'msg' ? (
                    <MsgBubble key={`m-${it.id}`} msg={it} task={taskOf(items, idx)} />
                  ) : (
                    <RunBubble key={it.id} item={it} task={taskOf(items, idx)} />
                  ),
                )}
              </div>
              {isMobile ? (
                <MobileComposer
                  onSend={(txt) => void send(txt)}
                  placeholder={t('agent.chat.placeholder')}
                  sending={sending}
                  showVoiceToggle={false}
                  showEmoji={false}
                />
              ) : (
                <ChatComposer
                  onSend={(txt) => void send(txt)}
                  placeholder={t('agent.chat.placeholder')}
                  sending={sending}
                />
              )}
            </>
          )
        }
      </section>
    </div>
  );
}

// 找某条 assistant/run 消息对应的用户提问(其前面最近的 user 消息),作 feedback 的 task。
function taskOf(items: ChatItem[], idx: number): string {
  for (let i = idx - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === 'msg' && it.role === 'user') return it.content;
  }
  return '';
}

function MsgBubble({ msg, task }: { msg: Extract<ChatItem, { kind: 'msg' }>; task: string }) {
  const isUser = msg.role === 'user';
  const [content, setContent] = useState(msg.content);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(msg.content);
  const { t } = useLang();
  const toast = useToast();

  const onSaveEdit = async () => {
    const next = draft.trim();
    if (!next) return;
    try {
      await submitFeedback({ task, answer: next, edited: true });
      toast.ok(t('agent.feedback.editOk'));
      setEditing(false);
      setContent(next);
    } catch (e) {
      toast.err(`${t('agent.feedback.editFail')}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return (
    <div className={`${styles.msgRow} ${isUser ? styles.msgRowSelf : ''}`}>
      <div className={styles.msgCol}>
        <MessageBubble
          role={isUser ? 'self' : 'other'}
          content={
            <>
              {content || (msg.pending ? '…' : '')}
              {msg.citations && msg.citations.length > 0 && <Citations cs={msg.citations} />}
            </>
          }
        />
        {!isUser && !msg.pending && (
          <FeedbackBar
            task={task}
            answer={content}
            editing={editing}
            draft={draft}
            onDraftChange={setDraft}
            onStartEdit={() => { setDraft(content); setEditing(true); }}
            onCancelEdit={() => setEditing(false)}
            onSaveEdit={() => void onSaveEdit()}
          />
        )}
      </div>
    </div>
  );
}

function RunBubble({ item, task }: { item: Extract<ChatItem, { kind: 'run' }>; task: string }) {
  const { t } = useLang();
  const navigate = useNavigate();
  const toast = useToast();
  const steps = item.events.filter((e) => e.type === 'tool_called' || e.type === 'tool_result');
  const finalEvt = item.events.find((e) => e.type === 'final_answer');
  const failed = item.events.some((e) => e.type === 'run_failed');
  // SSE / persisted 的 data 都是整条 run_event 行,真正的字段在 data.payload 下
  const finalPayload = (finalEvt?.data?.payload ?? {}) as Record<string, unknown>;
  const answer = typeof finalPayload.content === 'string' ? finalPayload.content : '';
  const toolCount = item.events.filter((e) => e.type === 'tool_called').length;
  // 聊天引用映射(chat_search 的 tool_result 片段文本里提取 [cN] → 会话)
  const chatRefs = extractChatRefs(item.events);

  // 编辑态:本地覆盖 final_answer 的 content
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(answer);
  const [localAnswer, setLocalAnswer] = useState<string | null>(null);

  const shownAnswer = localAnswer ?? answer;

  const onSaveEdit = async () => {
    const next = draft.trim();
    if (!next) return;
    try {
      await submitFeedback({ task, answer, edited: true });
      toast.ok(t('agent.feedback.editOk'));
      setEditing(false);
      setLocalAnswer(next);
    } catch (e) {
      toast.err(`${t('agent.feedback.editFail')}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return (
    <div className={styles.msgRow}>
      <div className={styles.msgCol}>
        <div className={styles.runBubble}>
          {steps.length > 0 && (
            <details className={styles.think} open={!item.done}>
              <summary className={styles.thinkSummary}>
                {t('agent.chat.thinkProcess')} · {t('agent.chat.steps', { count: toolCount })}
              </summary>
              <div className={styles.trace}>
                {steps.map((e, i) => <StepRow key={`${e.id}-${i}`} evt={e} />)}
              </div>
            </details>
          )}
          {shownAnswer ? (
            <div className={styles.answer}>
              <AnswerWithRefs
                text={shownAnswer}
                refs={chatRefs}
                onOpen={(convId) => navigate(`/chat/${convId}`)}
              />
            </div>
          ) : failed ? (
            <div className={styles.err}>{t('agent.chat.failed')}</div>
          ) : !item.done ? (
            <div className={styles.thinking}>{t('agent.chat.thinking')}</div>
          ) : null}
        </div>
        {item.done && shownAnswer && (
          <FeedbackBar
            task={task}
            answer={shownAnswer}
            editing={editing}
            draft={draft}
            onDraftChange={setDraft}
            onStartEdit={() => { setDraft(shownAnswer); setEditing(true); }}
            onCancelEdit={() => setEditing(false)}
            onSaveEdit={() => void onSaveEdit()}
          />
        )}
      </div>
    </div>
  );
}

// 反馈栏:赞 / 踩 / 编辑。渲染在 assistant 气泡下方。
function FeedbackBar({
  task,
  answer,
  editing,
  draft,
  onDraftChange,
  onStartEdit,
  onCancelEdit,
  onSaveEdit,
}: {
  task: string;
  answer: string;
  editing: boolean;
  draft: string;
  onDraftChange: (v: string) => void;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onSaveEdit: () => void;
}) {
  const { t } = useLang();
  const toast = useToast();

  const rate = async (rating: 'up' | 'down') => {
    try {
      await submitFeedback({ task, answer, rating });
      if (rating === 'down') toast.ok(t('agent.feedback.downOk'));
      else toast.ok(t('agent.feedback.up'));
    } catch (e) {
      toast.err(`${t('agent.feedback.editFail')}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  if (editing) {
    return (
      <div className={styles.feedbackBar}>
        <textarea
          className={styles.fbTextarea}
          value={draft}
          onChange={(e) => onDraftChange(e.target.value)}
          autoFocus
        />
        <div className={styles.fbActions}>
          <button type="button" className={styles.fbSave} onClick={onSaveEdit}>
            {t('agent.feedback.save')}
          </button>
          <button type="button" className={styles.fbCancel} onClick={onCancelEdit}>
            {t('agent.feedback.cancel')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.feedbackBar}>
      <button
        type="button"
        className={`${styles.fbBtn} fb_btn_up`}
        title={t('agent.feedback.up')}
        onClick={() => void rate('up')}
      >
        <i className="iconfont icon-like" />
      </button>
      <button
        type="button"
        className={`${styles.fbBtn} ${styles.fbDown} fb_btn_down`}
        title={t('agent.feedback.down')}
        onClick={() => void rate('down')}
      >
        <i className="iconfont icon-like" />
      </button>
      <button
        type="button"
        className={`${styles.fbBtn} fb_edit`}
        title={t('agent.feedback.edit')}
        onClick={onStartEdit}
      >
        <i className="iconfont icon-edit" />
      </button>
    </div>
  );
}

// 把 final_answer 文本里的 [cN] 替换成可点击引用 chip;映射缺失时 chip 仍渲染但点击无跳转。
function AnswerWithRefs({
  text,
  refs,
  onOpen,
}: {
  text: string;
  refs: Map<number, ChatRef>;
  onOpen: (convId: string) => void;
}) {
  const { t } = useLang();
  const segs = parseAnswerRefs(text);
  return (
    <>
      {segs.map((seg, i) => {
        if (seg.kind === 'text') return <span key={i}>{seg.text}</span>;
        const ref = refs.get(seg.n);
        const label = ref
          ? t('agent.chatRef.chip', {
              n: seg.n,
              scope: ref.scope === '群聊' ? t('agent.chatRef.scopeGroup') : t('agent.chatRef.scopePrivate'),
            })
          : t('agent.chatRef.chipNoRef', { n: seg.n });
        return (
          <button
            key={i}
            type="button"
            className={styles.chat_ref_chip}
            title={ref ? `${ref.scope} ${ref.conversationId} · ${ref.time}` : undefined}
            onClick={ref ? () => onOpen(ref.conversationId) : undefined}
            disabled={!ref}
          >
            {label}
          </button>
        );
      })}
    </>
  );
}

function StepRow({ evt }: { evt: RunEvent }) {
  // SSE / persisted 的 data 是整条 run_event 行,真正的字段在 data.payload 下
  const payload = (evt.data?.payload ?? {}) as Record<string, unknown>;
  if (evt.type === 'tool_called') {
    const name = String(payload.name ?? '');
    const argsObj = (payload.args ?? {}) as Record<string, unknown>;
    const args = Object.keys(argsObj).length > 0 ? JSON.stringify(argsObj) : '';
    return (
      <div className={styles.step}>
        <span className={styles.stepTool}>🔧 {name}</span>
        {args && <span className={styles.stepArgs}>{args}</span>}
      </div>
    );
  }
  const result = String(payload.result ?? '');
  return (
    <div className={styles.step}>
      <span className={styles.stepResultLabel}>↳</span>
      <pre className={styles.stepResult}>{result}</pre>
    </div>
  );
}

function Citations({ cs }: { cs: Citation[] }) {
  return (
    <div className={styles.cites}>
      {cs.map((c, i) => (
        <span key={`${c.chunkId}-${i}`} className={styles.cite} title={`doc ${c.documentId}`}>
          [{i + 1}] {c.filename || `chunk#${c.chunkId}`} · {c.score.toFixed(2)}
        </span>
      ))}
    </div>
  );
}

export default ChatTab;
