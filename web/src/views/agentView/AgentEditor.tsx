// Agent 编辑器:基础信息(名称/头像/简介)+ 要求(instructions 多行 + 字数)
// + 状态展示(含 pending 刷新)+ 知识库面板 + 保存/删除。

import { useState } from 'react';
import { useLang } from '@/i18n';
import { useToast } from '@/globalComponents/toast';
import { createAgent, deleteAgent, disableAgent, enableAgent, updateAgent } from './api';
import type { Agent } from './type';
import AgentAvatar from './AgentAvatar';
import KnowledgeSummary from './KnowledgeSummary';
import ConfirmDialog from '@/globalComponents/confirmDialog';
import styles from './style.module.scss';

const MAX_NAME = 32;
const MAX_DESCRIPTION = 500;
const MAX_AVATAR = 255;
const MAX_INSTRUCTIONS = 4000;

interface Props {
  agent?: Agent;
  onSaved: (agent: Agent) => void;
  onDeleted?: (agentId: number) => void;
  onRefresh?: () => void;
}

function statusLabelKey(status: string): string {
  switch (status) {
    case 'active': return 'agent.status.active';
    case 'pending': return 'agent.status.pending';
    case 'disabled': return 'agent.status.disabled';
    case 'deleted': return 'agent.status.deleted';
    default: return status;
  }
}

function AgentEditor({ agent, onSaved, onDeleted, onRefresh }: Props) {
  const { t } = useLang();
  const toast = useToast();
  const isCreate = !agent;

  const [name, setName] = useState(agent?.name ?? '');
  const [avatar, setAvatar] = useState(agent?.avatar ?? '');
  const [description, setDescription] = useState(agent?.description ?? '');
  const [instructions, setInstructions] = useState(agent?.instructions ?? '');
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [confirmAction, setConfirmAction] = useState<'delete' | 'disable' | null>(null);

  const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

  const handleSave = async () => {
    if (saving) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      toast.err(t('agent.nameRequired'));
      return;
    }
    setSaving(true);
    try {
      const trimmedInstructions = instructions.trim();
      const payload = {
        name: trimmedName,
        avatar: avatar.trim(),
        description: description.trim(),
        instructions: trimmedInstructions,
      };
      const saved = isCreate
        ? await createAgent(payload)
        : await updateAgent(agent!.id, payload);
      setName(saved.name ?? trimmedName);
      setAvatar(saved.avatar ?? '');
      setDescription(saved.description ?? '');
      setInstructions(saved.instructions ?? trimmedInstructions);
      onSaved(saved);
      toast.ok(t('agent.saved'));
    } catch (e) {
      toast.err(`${t(isCreate ? 'agent.createFail' : 'agent.saveFail')}: ${errText(e)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!agent || deleting) return;
    setDeleting(true);
    try {
      await deleteAgent(agent.id);
      toast.ok(t('agent.deleted'));
      setConfirmAction(null);
      onDeleted?.(agent.id);
    } catch (e) {
      toast.err(`${t('agent.deleteFail')}: ${errText(e)}`);
    } finally {
      setDeleting(false);
    }
  };

  const handleToggle = async () => {
    if (!agent || toggling) return;
    const nextEnabled = agent.status === 'disabled';
    setToggling(true);
    try {
      const saved = nextEnabled ? await enableAgent(agent.id) : await disableAgent(agent.id);
      onSaved(saved);
      setConfirmAction(null);
      toast.ok(t(nextEnabled ? 'agent.enabled' : 'agent.disabled'));
    } catch (e) {
      toast.err(`${t('agent.toggleFail')}: ${errText(e)}`);
    } finally {
      setToggling(false);
    }
  };

  const requestToggle = () => {
    if (!agent || toggling) return;
    if (agent.status === 'disabled') {
      void handleToggle();
    } else {
      setConfirmAction('disable');
    }
  };

  const status = agent?.status ?? '';

  return (
    <div className={styles.editor} data-testid="agent-editor">
      <div className={styles.editorHeader}>
        <div className={styles.editorTitleRow}>
          <AgentAvatar avatar={avatar || agent?.avatar} size="lg" />
          <div className={styles.editorTitleWrap}>
            <div className={styles.editorTitle}>
              {isCreate ? t('agent.newAgent') : (agent?.name || t('agent.untitled'))}
            </div>
            {!isCreate && (
              <div className={styles.editorMeta}>
                <span className={`${styles.statusPill} ${styles[`status_${status}`] ?? ''}`}>
                  {t(statusLabelKey(status))}
                </span>
                {agent?.bizUserId ? (
                  <span className={styles.metaText}>
                    {t('agent.bizUserId')}: {agent.bizUserId}
                  </span>
                ) : null}
              </div>
            )}
          </div>
        </div>
        <div className={styles.editorActions}>
          {!isCreate && (status === 'active' || status === 'disabled') && (
            <button
              type="button"
              className={styles.ghostBtn}
              onClick={requestToggle}
              disabled={toggling || saving || deleting}
              data-testid="agent-toggle-btn"
            >
              {toggling
                ? t('common.submitting')
                : t(status === 'active' ? 'agent.disable' : 'agent.enable')}
            </button>
          )}
          {!isCreate && (
            <button
              type="button"
              className={`${styles.ghostBtn} ${styles.dangerBtn}`}
              onClick={() => setConfirmAction('delete')}
              disabled={deleting || saving || toggling}
              data-testid="agent-delete-btn"
            >
              {t('agent.delete')}
            </button>
          )}
          <button
            type="button"
            className={styles.primaryBtn}
            onClick={() => void handleSave()}
            disabled={saving || deleting || toggling}
            data-testid="agent-save-btn"
          >
            {saving ? t('common.submitting') : t(isCreate ? 'agent.create' : 'agent.save')}
          </button>
        </div>
      </div>

      {!isCreate && status === 'pending' && (
        <div className={styles.notice}>
          <span>{t('agent.pendingHint')}</span>
          {onRefresh && (
            <button
              type="button"
              className={styles.linkBtn}
              onClick={onRefresh}
              data-testid="agent-refresh-btn"
            >
              {t('agent.refresh')}
            </button>
          )}
        </div>
      )}

      {!isCreate && status === 'disabled' && (
        <div className={styles.notice}>{t('agent.disabledHint')}</div>
      )}

      <div className={styles.editorBody}>
        <div className={styles.formGrid}>
          <label className={styles.field}>
            <span className={styles.label}>
              {t('agent.name')} <em className={styles.required}>*</em>
            </span>
            <input
              className={styles.input}
              value={name}
              maxLength={MAX_NAME}
              placeholder={t('agent.namePlaceholder')}
              onChange={(e) => setName(e.target.value)}
              data-testid="agent-name-input"
            />
            <span className={styles.charCount}>{name.length}/{MAX_NAME}</span>
          </label>

          <label className={styles.field}>
            <span className={styles.label}>{t('agent.avatar')}</span>
            <input
              className={styles.input}
              value={avatar}
              maxLength={MAX_AVATAR}
              placeholder={t('agent.avatarPlaceholder')}
              onChange={(e) => setAvatar(e.target.value)}
              data-testid="agent-avatar-input"
            />
          </label>

          <label className={styles.field}>
            <span className={styles.label}>{t('agent.description')}</span>
            <input
              className={styles.input}
              value={description}
              maxLength={MAX_DESCRIPTION}
              placeholder={t('agent.descriptionPlaceholder')}
              onChange={(e) => setDescription(e.target.value)}
              data-testid="agent-description-input"
            />
          </label>

          <label className={styles.field}>
            <span className={styles.label}>{t('agent.instructions')}</span>
            <textarea
              className={styles.textarea}
              value={instructions}
              maxLength={MAX_INSTRUCTIONS}
              rows={6}
              placeholder={t('agent.instructionsPlaceholder')}
              onChange={(e) => setInstructions(e.target.value)}
              data-testid="agent-instructions-input"
            />
            <span className={styles.charCount}>
              {instructions.length}/{MAX_INSTRUCTIONS}
            </span>
          </label>
        </div>

        {isCreate ? (
          <div className={styles.mutedText}>{t('agent.knowledgeAfterCreate')}</div>
        ) : (
          <KnowledgeSummary agent={agent!} />
        )}
      </div>

      <ConfirmDialog
        open={confirmAction === 'delete'}
        title={t('agent.delete')}
        description={t('agent.deleteConfirm')}
        confirmText={t('agent.delete')}
        danger
        busy={deleting}
        onCancel={() => {
          if (!deleting) setConfirmAction(null);
        }}
        onConfirm={() => void handleDelete()}
        testId="delete-agent-confirm"
      />
      <ConfirmDialog
        open={confirmAction === 'disable'}
        title={t('agent.disable')}
        description={t('agent.disableConfirm')}
        confirmText={t('agent.disable')}
        busy={toggling}
        onCancel={() => {
          if (!toggling) setConfirmAction(null);
        }}
        onConfirm={() => void handleToggle()}
        testId="disable-agent-confirm"
      />
    </div>
  );
}

export default AgentEditor;
