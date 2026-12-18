// 知识库「对话」子 tab：独立对话工作区。
// 默认范围=当前用户全部自有知识库；可切当前知识库或指定 Agent（后端强制按授权隔离）。
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLang } from '@/i18n';
import { useToast } from '@/globalComponents/toast';
import Select from '@/globalComponents/select';
import { listAgents } from '@/views/agentView/api';
import type { Agent } from '@/views/agentView/type';
import { chatWithKnowledge } from './api';
import type {
  KnowledgeChatCitation,
  KnowledgeChatMessage,
  KnowledgeChatMode,
} from './type';
import styles from './knowledgePage.module.scss';

interface Props {
  kbId: number;
  kbName: string;
}

const MAX_HISTORY_MESSAGES = 20;
const MAX_INPUT_CHARS = 2000;

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function KnowledgeChatPanel({ kbId, kbName }: Props) {
  const { t } = useLang();
  const toast = useToast();
  const [mode, setMode] = useState<KnowledgeChatMode>('all');
  const [agents, setAgents] = useState<Agent[]>([]);
  const [agentId, setAgentId] = useState<number | null>(null);
  const [messages, setMessages] = useState<KnowledgeChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    void listAgents()
      .then((rows) => {
        if (!alive) return;
        const usable = rows.filter((a) => a.status !== 'deleted');
        setAgents(usable);
        setAgentId((prev) => {
          if (prev != null && usable.some((a) => a.id === prev)) return prev;
          return usable[0]?.id ?? null;
        });
      })
      .catch(() => {
        if (alive) setAgents([]);
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    setMessages([]);
    setInput('');
  }, [kbId]);

  useEffect(() => {
    if (messages.length === 0 && !sending) return;
    listRef.current?.scrollTo?.({ top: listRef.current.scrollHeight, behavior: 'smooth' });
  }, [messages, sending]);

  const currentAgent = useMemo(
    () => agents.find((a) => a.id === agentId) ?? null,
    [agents, agentId],
  );

  const canSend = !sending && input.trim().length > 0 && (mode !== 'agent' || agentId != null);

  const copyAnswer = async (idx: number, content: string) => {
    try {
      await navigator.clipboard.writeText(content);
      setCopiedIdx(idx);
      toast.ok(t('knowledge.chat.copied'));
      window.setTimeout(() => setCopiedIdx((v) => (v === idx ? null : v)), 1500);
    } catch {
      toast.err(t('knowledge.chat.copyFail'));
    }
  };

  const send = async (textOverride?: string) => {
    const question = (textOverride ?? input).trim();
    if (!question || sending) return;
    if (mode === 'agent' && agentId == null) {
      toast.err(t('knowledge.chat.noAgent'));
      return;
    }
    const userMsg: KnowledgeChatMessage = { role: 'user', content: question };
    const nextMessages = [...messages, userMsg];
    setMessages(nextMessages);
    setInput('');
    setSending(true);
    try {
      const res = await chatWithKnowledge({
        mode,
        kbId: mode === 'kb' ? kbId : undefined,
        agentId: mode === 'agent' ? (agentId ?? undefined) : undefined,
        messages: nextMessages
          .slice(-MAX_HISTORY_MESSAGES)
          .map((m) => ({ role: m.role, content: m.content })),
      });
      setMessages((prev) => [
        ...prev,
        { role: 'assistant', content: res.answer, citations: res.citations ?? [] },
      ]);
    } catch (e) {
      toast.err(`${t('knowledge.chat.sendFail')}: ${errorText(e)}`);
    } finally {
      setSending(false);
    }
  };

  const modeHint =
    mode === 'all'
      ? t('knowledge.chat.hintAll')
      : mode === 'kb'
        ? t('knowledge.chat.hintKb', { name: kbName })
        : currentAgent
          ? t('knowledge.chat.hintAgent', { name: currentAgent.name })
          : t('knowledge.chat.hintAgentEmpty');

  const samples = [
    { icon: 'icon-bulb-fill', text: t('knowledge.chat.sample1') },
    { icon: 'icon-file-text', text: t('knowledge.chat.sample2') },
  ];

  return (
    <section className={styles.chatWorkspace} data-testid="knowledge-chat-panel">
      <header className={styles.chatHeader}>
        <div className={styles.chatHeaderTitleWrap}>
          <span className={styles.chatHeaderIcon}>
            <i className="iconfont icon-robot-fill" />
          </span>
          <div className={styles.chatHeaderText}>
            <div className={styles.chatHeaderTitle}>{t('knowledge.chat.title')}</div>
            <div className={styles.chatHeaderSub} data-testid="kb-chat-scope-hint">
              {modeHint}
            </div>
          </div>
        </div>
        <div className={styles.chatHeaderTools}>
          <div className={styles.chatScopeModes} role="tablist" aria-label={t('knowledge.chat.scope')}>
            <button
              type="button"
              className={`${styles.chatScopeBtn} ${mode === 'all' ? styles.chatScopeBtnActive : ''}`}
              onClick={() => setMode('all')}
              data-testid="kb-chat-mode-all"
            >
              <i className="iconfont icon-book-fill" />
              {t('knowledge.chat.modeAll')}
            </button>
            <button
              type="button"
              className={`${styles.chatScopeBtn} ${mode === 'kb' ? styles.chatScopeBtnActive : ''}`}
              onClick={() => setMode('kb')}
              data-testid="kb-chat-mode-kb"
            >
              <i className="iconfont icon-folder-fill" />
              {t('knowledge.chat.modeKb')}
            </button>
            <button
              type="button"
              className={`${styles.chatScopeBtn} ${mode === 'agent' ? styles.chatScopeBtnActive : ''}`}
              onClick={() => setMode('agent')}
              data-testid="kb-chat-mode-agent"
              disabled={agents.length === 0}
            >
              <i className="iconfont icon-robot-fill" />
              {t('knowledge.chat.modeAgent')}
            </button>
          </div>
          {mode === 'agent' && (
            <Select<string>
              className={styles.chatAgentSelect}
              size="sm"
              value={agentId == null ? '' : String(agentId)}
              options={agents.map((agent) => ({
                value: String(agent.id),
                label:
                  agent.name +
                  (typeof agent.knowledgeBaseCount === 'number'
                    ? ` · ${t('knowledge.chat.agentKbCount', { count: agent.knowledgeBaseCount })}`
                    : ''),
              }))}
              onChange={(raw) => setAgentId(Number(raw) || null)}
              placeholder={t('knowledge.chat.noAgent')}
              emptyText={t('knowledge.chat.noAgent')}
              disabled={agents.length === 0}
              testId="kb-chat-agent-select"
            />
          )}
          <button
            type="button"
            className={styles.chatClearBtn}
            onClick={() => setMessages([])}
            disabled={messages.length === 0 || sending}
            data-testid="kb-chat-clear"
            title={t('knowledge.chat.clear')}
          >
            <i className="iconfont icon-clear" />
            <span>{t('knowledge.chat.clear')}</span>
          </button>
        </div>
      </header>

      <div className={styles.chatMessages} ref={listRef} data-testid="kb-chat-messages">
        {messages.length === 0 ? (
          <div className={styles.chatEmpty}>
            <div className={styles.chatHero}>
              <div className={styles.chatHeroIcon}>
                <i className="iconfont icon-book-fill" />
              </div>
              <h2 className={styles.chatEmptyTitle}>{t('knowledge.chat.emptyTitle')}</h2>
              <p className={styles.chatEmptyDesc}>{t('knowledge.chat.emptyDesc')}</p>
            </div>
            <div className={styles.chatSuggestions} aria-label={t('knowledge.chat.suggestionHint')}>
              {samples.map((item) => (
                <button
                  key={item.text}
                  type="button"
                  className={styles.chatSuggestionCard}
                  onClick={() => void send(item.text)}
                  disabled={sending}
                >
                  <span className={styles.chatSuggestionIcon}>
                    <i className={`iconfont ${item.icon}`} />
                  </span>
                  <span className={styles.chatSuggestionText}>{item.text}</span>
                  <i className={`iconfont icon-right ${styles.chatSuggestionArrow}`} />
                </button>
              ))}
            </div>
            <div className={styles.chatEmptyTips}>
              <span><i className="iconfont icon-filesearch" /> {t('knowledge.chat.tipRetrieve')}</span>
              <span><i className="iconfont icon-file-text" /> {t('knowledge.chat.tipCite')}</span>
              <span><i className="iconfont icon-robot" /> {t('knowledge.chat.tipAgent')}</span>
            </div>
          </div>
        ) : (
          messages.map((msg, idx) => (
            <div
              key={`${msg.role}-${idx}`}
              className={`${styles.chatRow} ${msg.role === 'user' ? styles.chatRowUser : ''}`}
              data-testid={`kb-chat-message-${msg.role}`}
            >
              {msg.role === 'assistant' && (
                <span className={`${styles.chatAvatar} ${styles.chatAvatarAssistant}`}>
                  <i className="iconfont icon-robot-fill" />
                </span>
              )}
              <div className={styles.chatMessageCol}>
                <div
                  className={`${styles.chatBubble} ${
                    msg.role === 'user' ? styles.chatBubbleUser : styles.chatBubbleAssistant
                  }`}
                >
                  <div className={styles.chatBubbleText}>{msg.content}</div>
                  {msg.role === 'assistant' && (msg.citations?.length ?? 0) > 0 && (
                    <div className={styles.chatSources} data-testid="kb-chat-citations">
                      <div className={styles.chatSourcesTitle}>
                        <i className="iconfont icon-file-text" />
                        {t('knowledge.chat.sources', { count: msg.citations!.length })}
                      </div>
                      <div className={styles.chatSourcesGrid}>
                        {msg.citations!.map((c: KnowledgeChatCitation, ci: number) => (
                          <div
                            key={`${c.kbId}-${c.chunkId}`}
                            className={styles.chatSourceCard}
                            title={c.excerpt}
                          >
                            <span className={styles.chatSourceIndex}>{ci + 1}</span>
                            <span className={styles.chatSourceBody}>
                              <span className={styles.chatSourceTitle}>
                                {c.title || t('agent.knowledge.untitled')}
                              </span>
                              <span className={styles.chatSourceKb}>
                                {c.kbName || t('knowledge.chat.currentKb')}
                              </span>
                              {c.excerpt && (
                                <span className={styles.chatSourceExcerpt}>{c.excerpt}</span>
                              )}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
                {msg.role === 'assistant' && (
                  <div className={styles.chatMessageActions}>
                    <button
                      type="button"
                      className={styles.chatActionBtn}
                      onClick={() => void copyAnswer(idx, msg.content)}
                      data-testid={`kb-chat-copy-${idx}`}
                    >
                      <i className={`iconfont ${copiedIdx === idx ? 'icon-filedone' : 'icon-file-copy'}`} />
                      {copiedIdx === idx ? t('knowledge.chat.copied') : t('knowledge.chat.copy')}
                    </button>
                  </div>
                )}
              </div>
              {msg.role === 'user' && (
                <span className={`${styles.chatAvatar} ${styles.chatAvatarUser}`}>
                  <i className="iconfont icon-user" />
                </span>
              )}
            </div>
          ))
        )}
        {sending && (
          <div className={styles.chatRow} data-testid="kb-chat-thinking">
            <span className={`${styles.chatAvatar} ${styles.chatAvatarAssistant}`}>
              <i className="iconfont icon-robot-fill" />
            </span>
            <div className={`${styles.chatBubble} ${styles.chatBubbleAssistant}`}>
              <span className={styles.chatThinking}>
                <span className={styles.chatTypingDots}>
                  <i />
                  <i />
                  <i />
                </span>
                {t('knowledge.chat.thinking')}
              </span>
            </div>
          </div>
        )}
      </div>

      <footer className={styles.chatComposerWrap}>
        <form
          className={styles.chatComposer}
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <textarea
            className={styles.chatInput}
            value={input}
            rows={1}
            maxLength={MAX_INPUT_CHARS}
            placeholder={t('knowledge.chat.placeholder')}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
            }}
            data-testid="kb-chat-input"
          />
          <button
            type="submit"
            className={styles.chatSendBtn}
            disabled={!canSend}
            aria-label={t('knowledge.chat.send')}
            data-testid="kb-chat-send"
          >
            <i className="iconfont icon-send" />
            <span>{sending ? t('common.submitting') : t('knowledge.chat.send')}</span>
          </button>
        </form>
        <div className={styles.chatComposerFoot}>
          <span>{t('knowledge.chat.composerHint')}</span>
          <span
            className={
              input.length > MAX_INPUT_CHARS * 0.9 ? styles.chatCharDanger : styles.chatCharCount
            }
          >
            {input.length}/{MAX_INPUT_CHARS}
          </span>
        </div>
      </footer>
    </section>
  );
}

export default KnowledgeChatPanel;
