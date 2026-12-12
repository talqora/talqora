// 「主动中心」tab(S5):草稿列表(发送/丢弃)+ 主动设置。
//
// 三级授权(D4):草稿由后端生成但绝不自动发出。用户点「发送」时:
//   1. POST /proactive/drafts/{id}/send 标记 sent(后端返回草稿);
//   2. 前端拿 content,以「本人身份」经 wsClient.sendMessage 发到 conversationId。
// 「丢弃」只调 /proactive/drafts/{id}/discard。
import { useCallback, useEffect, useState } from 'react';
import { useToast } from '@/globalComponents/toast';
import { useLang } from '@/i18n';
import { wsClient } from '@/ws/wsClient';
import {
  discardProactiveDraft,
  getProactiveSettings,
  listProactiveDrafts,
  sendProactiveDraft,
  updateProactiveSettings,
} from '../../api';
import type { ProactiveDraft, ProactiveSettings } from '../../type';
import styles from './style.module.scss';

function ProactiveTab() {
  const { t } = useLang();
  const toast = useToast();

  // 草稿列表
  const [drafts, setDrafts] = useState<ProactiveDraft[]>([]);
  const [loading, setLoading] = useState(false);

  // 设置
  const [enabled, setEnabled] = useState(true);
  const [limit, setLimit] = useState('3');
  const [groups, setGroups] = useState('');
  const [saving, setSaving] = useState(false);

  const loadDrafts = useCallback(async () => {
    setLoading(true);
    try {
      const res = await listProactiveDrafts();
      setDrafts(res.data ?? []);
    } catch (e) {
      toast.err(`${t('agent.proactive.loadFail')}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setLoading(false);
    }
  }, [toast, t]);

  const loadSettings = useCallback(async () => {
    try {
      const res = await getProactiveSettings();
      const s = res.data;
      if (s) {
        setEnabled(!!s.proactiveEnabled);
        setLimit(String(s.dailyRemindLimit ?? 3));
        setGroups((s.autoReplyGroups ?? []).map((g) => g.groupId).join(','));
      }
    } catch {
      // 设置拉取失败静默:保留默认值,用户仍可保存覆盖
    }
  }, []);

  useEffect(() => {
    void loadDrafts();
    void loadSettings();
  }, [loadDrafts, loadSettings]);

  // 发送:先标记 sent,再以本人身份经 wsClient 发到 conversationId。
  const onSend = async (d: ProactiveDraft) => {
    try {
      const res = await sendProactiveDraft(d.id);
      const content = res.data?.content ?? d.content;
      // 以本人身份发消息(可靠上行,幂等 clientMsgId)。
      await wsClient.sendMessage({
        clientMsgId: crypto.randomUUID(),
        conversationId: d.conversationId,
        content,
        type: 'text',
      });
      toast.ok(t('agent.proactive.sendOk'));
      setDrafts((xs) => xs.filter((x) => x.id !== d.id));
    } catch (e) {
      toast.err(`${t('agent.proactive.sendFail')}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const onDiscard = async (d: ProactiveDraft) => {
    try {
      await discardProactiveDraft(d.id);
      toast.ok(t('agent.proactive.discardOk'));
      setDrafts((xs) => xs.filter((x) => x.id !== d.id));
    } catch (e) {
      toast.err(`${t('agent.proactive.discardFail')}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const onSaveSettings = async () => {
    setSaving(true);
    try {
      const n = Number(limit);
      const body: Partial<ProactiveSettings> = {
        proactiveEnabled: enabled,
        dailyRemindLimit: Number.isFinite(n) ? Math.max(0, Math.min(50, n)) : 3,
        autoReplyGroups: groups
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .map((groupId) => ({ groupId })),
      };
      await updateProactiveSettings(body);
      toast.ok(t('agent.proactive.saveOk'));
    } catch (e) {
      toast.err(`${t('agent.proactive.saveFail')}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className={`${styles.wrap} proactive_tab`}>
      {/* 草稿列表 */}
      <section className={styles.section}>
        <h3 className={styles.sectionTitle}>{t('agent.proactive.drafts')}</h3>
        {drafts.length === 0 && !loading && (
          <div className={styles.empty}>{t('agent.proactive.empty')}</div>
        )}
        {drafts.map((d) => (
          <div key={d.id} className={`${styles.draft} draft_card`}>
            <div className={styles.draftContent}>{d.content}</div>
            <div className={styles.draftMeta}>
              <span className={styles.draftConv}>#{d.conversationId}</span>
              <span className={styles.metaSep}>·</span>
              <span>{new Date(d.createdAt).toLocaleString()}</span>
            </div>
            <div className={styles.draftActions}>
              <button
                type="button"
                className={`${styles.sendBtn} draft_send_btn`}
                onClick={() => void onSend(d)}
              >
                {t('agent.proactive.send')}
              </button>
              <button
                type="button"
                className={`${styles.discardBtn} draft_discard_btn`}
                onClick={() => void onDiscard(d)}
              >
                {t('agent.proactive.discard')}
              </button>
            </div>
          </div>
        ))}
      </section>

      {/* 主动设置 */}
      <section className={styles.section}>
        <h3 className={styles.sectionTitle}>{t('agent.proactive.settings')}</h3>
        <label className={styles.settingRow}>
          <span className={styles.settingLabel}>{t('agent.proactive.enabled')}</span>
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            className={`${styles.switch} proactive_switch ${enabled ? styles.switchOn : ''}`}
            onClick={() => setEnabled((v) => !v)}
          >
            <span className={styles.switchDot} />
          </button>
        </label>
        <div className={styles.settingDesc}>{t('agent.proactive.enabledDesc')}</div>

        <label className={styles.settingRow}>
          <span className={styles.settingLabel}>{t('agent.proactive.limit')}</span>
          <input
            type="number"
            min={0}
            max={50}
            className={styles.numInput}
            value={limit}
            onChange={(e) => setLimit(e.target.value)}
          />
        </label>
        <div className={styles.settingDesc}>{t('agent.proactive.limitHint')}</div>

        <label className={styles.settingRow}>
          <span className={styles.settingLabel}>{t('agent.proactive.autoGroups')}</span>
        </label>
        <input
          type="text"
          className={styles.textInput}
          value={groups}
          placeholder="1,2,3"
          onChange={(e) => setGroups(e.target.value)}
        />

        <button
          type="button"
          className={styles.saveBtn}
          onClick={() => void onSaveSettings()}
          disabled={saving}
        >
          {t('agent.proactive.save')}
        </button>
      </section>
    </div>
  );
}

export default ProactiveTab;
