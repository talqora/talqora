// 知识库「对话」子 tab：默认问答范围=当前用户全部自有知识库(所有者全权限)；
// 也可切换当前知识库或指定 Agent(仅使用该 Agent 被授权的知识库,后端强制隔离)。
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLang } from '@/i18n';
import { useToast } from '@/globalComponents/toast';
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
    listRef.current?.scrollTo?.({ top: listRef.current.scrollHeight, behavior: 'smooth' });
  }, [messages, sending]);

  const currentAgent = useMemo(
    () => agents.find((a) => a.id === agentId) ?? null,
    [agents, agentId],
  );

  const canSend = !sending && input.trim().length > 0 && (mode !== 'agent' || agentId != null);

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

  return (
    <section className={styles.panel} data-testid="knowledge-chat-panel">
      <div className={styles.chatScopeBar}>
        <div className={styles.chatScopeModes} role="tablist" aria-label={t('knowledge.chat.scope')}>
          <button
            type="button"
            className={`${styles.chatScopeBtn} ${mode === 'all' ? styles.chatScopeBtnActive : ''}`}
            onClick={() => setMode('all')}
            data-testid="kb-chat-mode-all"
          >
            {t('knowledge.chat.modeAll')}
          </button>
          <button
            type="button"
            className={`${styles.chatScopeBtn} ${mode === 'kb' ? styles.chatScopeBtnActive : ''}`}
            onClick={() => setMode('kb')}
            data-testid="kb-chat-mode-kb"
          >
            {t('knowledge.chat.modeKb')}
          </button>
          <button
            type="button"
            className={`${styles.chatScopeBtn} ${mode === 'agent' ? styles.chatScopeBtnActive : ''}`}
            onClick={() => setMode('agent')}
            data-testid="kb-chat-mode-agent"
            disabled={agents.length === 0}
          >
            {t('knowledge.chat.modeAgent')}
          </button>
        </div>
        {mode === 'agent' && (
          <select
            className={styles.chatAgentSelect}
            value={agentId ?? ''}
            onChange={(e) => setAgentId(Number(e.target.value) || null)}
            data-testid="kb-chat-agent-select"
          >
            {agents.length === 0 ? (
              <option value="">{t('knowledge.chat.noAgent')}</option>
            ) : (
              agents.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name}
                  {typeof agent.knowledgeBaseCount === 'number'
                    ? ` · ${t('knowledge.chat.agentKbCount', { count: agent.knowledgeBaseCount })}`
                    : ''}
                </option>
              ))
            )}
          </select>
        )}
        <button
          type="button"
          className={styles.chatClearBtn}
          onClick={() => setMessages([])}
          disabled={messages.length === 0 || sending}
          data-testid="kb-chat-clear"
        >
          {t('knowledge.chat.clear')}
        </button>
      </div>
      <div className={styles.chatHint} data-testid="kb-chat-scope-hint">
        {modeHint}
      </div>

      <div className={styles.chatMessages} ref={listRef} data-testid="kb-chat-messages">
        {messages.length === 0 ? (
          <div className={styles.chatEmpty}>
            <div className={styles.chatEmptyIcon}>
              <i className="iconfont icon-book-fill" />
            </div>
            <div className={styles.chatEmptyTitle}>{t('knowledge.chat.emptyTitle')}</div>
            <div className={styles.chatEmptyDesc}>{t('knowledge.chat.emptyDesc')}</div>
            <div className={styles.chatExamples}>
              {[t('knowledge.chat.sample1'), t('knowledge.chat.sample2')].map((q) => (
                <button
                  key={q}
                  type="button"
                  className={styles.chatExampleBtn}
                  onClick={() => void send(q)}
                  disabled={sending}
                >
                  {q}
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((msg, idx) => (
            <div
              key={`${msg.role}-${idx}`}
              className={`${styles.chatRow} ${msg.role === 'user' ? styles.chatRowUser : ''}`}
              data-testid={`kb-chat-message-${msg.role}`}
            >
              <div
                className={`${styles.chatBubble} ${
                  msg.role === 'user' ? styles.chatBubbleUser : styles.chatBubbleAssistant
                }`}
              >
                <div className={styles.chatBubbleText}>{msg.content}</div>
                {msg.role === 'assistant' && (msg.citations?.length ?? 0) > 0 && (
                  <div className={styles.chatCitations} data-testid="kb-chat-citations">
                    {msg.citations!.map((c: KnowledgeChatCitation) => (
                      <div
                        key={`${c.kbId}-${c.chunkId}`}
                        className={styles.chatCitation}
                        title={c.excerpt}
                      >
                        <i className="iconfont icon-file-text" />
                        <span>
                          {c.kbName || t('knowledge.chat.currentKb')} · {c.title || t('agent.knowledge.untitled')}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ))
        )}
        {sending && (
          <div className={styles.chatRow} data-testid="kb-chat-thinking">
            <div className={`${styles.chatBubble} ${styles.chatBubbleAssistant}`}>
              <span className={styles.chatThinking}>{t('knowledge.chat.thinking')}</span>
            </div>
          </div>
        )}
      </div>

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
          rows={2}
          maxLength={2000}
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
          className={styles.primaryBtn}
          disabled={!canSend}
          data-testid="kb-chat-send"
        >
          {sending ? t('common.submitting') : t('knowledge.chat.send')}
        </button>
      </form>
    </section>
  );
}

export default KnowledgeChatPanel;
