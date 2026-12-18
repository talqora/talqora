// Agent 编辑器：基础资料（头像上传/裁剪、名称、简介）+ 行为要求 + 知识库概览 + 保存/启停/删除。
// 头像配置复用设置中心链路：选择本地图片 → CropperModal 1:1 裁剪 → /user/uploads/uploadImg 上传 COS。

import { useRef, useState, type ChangeEvent } from 'react';
import { Image as AntdImage } from 'antd';
import { useNavigate } from 'react-router-dom';
import { useLang } from '@/i18n';
import { useToast } from '@/globalComponents/toast';
import CropperModal from '@/globalComponents/cropperModal/cropperModal';
import ConfirmDialog from '@/globalComponents/confirmDialog';
import { uploadImg } from '@/globalApi/uploadApi';
import { AGENT_AVATAR_FALLBACK, DEFAULT_AGENT_AVATAR_URL, resolveAgentAvatar } from '@/utils/agentAvatar';
import { createAgent, deleteAgent, disableAgent, enableAgent, updateAgent } from './api';
import type { Agent } from './type';
import AgentKnowledgeCard from './AgentKnowledgeCard';
import styles from './style.module.scss';

const MAX_NAME = 32;
const MAX_DESCRIPTION = 500;
const MAX_INSTRUCTIONS = 4000;
const MAX_AVATAR_BYTES = 10 * 1024 * 1024;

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
  const navigate = useNavigate();
  const isCreate = !agent;

  const [name, setName] = useState(agent?.name ?? '');
  const [avatar, setAvatar] = useState(() => resolveAgentAvatar(agent?.avatar));
  const [description, setDescription] = useState(agent?.description ?? '');
  const [instructions, setInstructions] = useState(agent?.instructions ?? '');
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [confirmAction, setConfirmAction] = useState<'delete' | 'disable' | null>(null);
  const [avatarUploading, setAvatarUploading] = useState(false);
  const [cropOpen, setCropOpen] = useState(false);
  const [rawImage, setRawImage] = useState('');
  const avatarInputRef = useRef<HTMLInputElement>(null);

  const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

  const openAvatarPicker = () => {
    if (avatarUploading || saving || deleting) return;
    avatarInputRef.current?.click();
  };

  const handleAvatarFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    // 允许连续选择同一个文件（重置 input 值）
    e.target.value = '';
    if (!file) return;
    if (!/^image\/(png|jpeg|jpg)$/i.test(file.type)) {
      toast.err(t('agent.basicInfo.avatarTypeInvalid'));
      return;
    }
    if (file.size > MAX_AVATAR_BYTES) {
      toast.err(t('agent.basicInfo.avatarSizeExceeded'));
      return;
    }
    const reader = new FileReader();
    reader.onload = (ev) => {
      setRawImage(String(ev.target?.result ?? ''));
      setCropOpen(true);
    };
    reader.onerror = () => toast.err(t('agent.basicInfo.avatarReadFail'));
    reader.readAsDataURL(file);
  };

  const handleAvatarCropOk = async (croppedBlob: Blob) => {
    setCropOpen(false);
    setAvatarUploading(true);
    try {
      const formData = new FormData();
      formData.append('file', croppedBlob, 'agent-avatar.jpg');
      const res = await uploadImg(formData);
      const url = res.data?.url?.trim();
      if (!url) {
        toast.err(t('agent.basicInfo.avatarUploadMissingUrl'));
        return;
      }
      setAvatar(url);
      toast.ok(t('agent.basicInfo.avatarUploaded'));
    } catch (e) {
      toast.err(`${t('agent.basicInfo.avatarUploadFail')}: ${errText(e)}`);
    } finally {
      setAvatarUploading(false);
    }
  };

  const handleResetAvatar = () => {
    if (avatarUploading) return;
    setAvatar(DEFAULT_AGENT_AVATAR_URL);
  };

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
        avatar: resolveAgentAvatar(avatar),
        description: description.trim(),
        instructions: trimmedInstructions,
      };
      const saved = isCreate
        ? await createAgent(payload)
        : await updateAgent(agent!.id, payload);
      setName(saved.name ?? trimmedName);
      setAvatar(resolveAgentAvatar(saved.avatar));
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
  const title = isCreate
    ? (name.trim() || t('agent.newAgent'))
    : (name.trim() || agent?.name || t('agent.untitled'));
  const isDefaultAvatar = avatar === DEFAULT_AGENT_AVATAR_URL;

  return (
    <div className={styles.editor} data-testid="agent-editor">
      <header className={styles.editorHeader}>
        <div className={styles.editorHeaderMain}>
          <div className={styles.editorTitleRow}>
            <span className={styles.editorTitle}>{title}</span>
            {!isCreate && (
              <span className={`${styles.statusPill} ${styles[`status_${status}`] ?? ''}`}>
                {t(statusLabelKey(status))}
              </span>
            )}
          </div>
          <div className={styles.editorMeta}>
            {!isCreate && agent?.bizUserId ? (
              <span className={styles.metaText}>
                {t('agent.bizUserId')}: {agent.bizUserId}
              </span>
            ) : (
              <span className={styles.metaText}>
                {t(isCreate ? 'agent.createSubtitle' : 'agent.editorSubtitle')}
              </span>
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
            disabled={saving || deleting || toggling || avatarUploading}
            data-testid="agent-save-btn"
          >
            {saving ? t('common.submitting') : t(isCreate ? 'agent.create' : 'agent.save')}
          </button>
        </div>
      </header>

      <div className={styles.editorBody}>
        <div className={styles.editorContent}>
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

          <section className={styles.editorCard} data-testid="agent-basic-card">
            <div className={styles.cardHead}>
              <div className={styles.sectionTitle}>{t('agent.basicInfo.title')}</div>
              <div className={styles.sectionDesc}>{t('agent.basicInfo.desc')}</div>
            </div>
            <div className={styles.profileBody}>
              <div className={styles.avatarEditor}>
                <div
                  className={`${styles.avatarPreviewWrap} ${avatarUploading ? styles.avatarUploading : ''}`}
                  data-testid="agent-avatar-preview"
                >
                  <AntdImage
                    width={88}
                    height={88}
                    src={avatar}
                    fallback={AGENT_AVATAR_FALLBACK}
                    preview={{ mask: <span>{t('agent.basicInfo.preview')}</span> }}
                    className={styles.avatarPreview}
                  />
                </div>
                <input
                  ref={avatarInputRef}
                  className={styles.hiddenInput}
                  type="file"
                  accept="image/png,image/jpeg"
                  onChange={handleAvatarFileChange}
                  data-testid="agent-avatar-file-input"
                />
                <button
                  type="button"
                  className={styles.avatarChangeBtn}
                  onClick={openAvatarPicker}
                  disabled={avatarUploading || saving || deleting}
                  data-testid="agent-avatar-change-btn"
                >
                  {avatarUploading ? t('agent.basicInfo.uploading') : t('agent.basicInfo.change')}
                </button>
                {!isDefaultAvatar && (
                  <button
                    type="button"
                    className={styles.avatarResetBtn}
                    onClick={handleResetAvatar}
                    disabled={avatarUploading}
                    data-testid="agent-avatar-reset-btn"
                  >
                    {t('agent.basicInfo.reset')}
                  </button>
                )}
                <div className={styles.avatarHint}>{t('agent.basicInfo.hint')}</div>
              </div>
              <div className={styles.profileFields}>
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
                  <span className={styles.label}>{t('agent.description')}</span>
                  <input
                    className={styles.input}
                    value={description}
                    maxLength={MAX_DESCRIPTION}
                    placeholder={t('agent.descriptionPlaceholder')}
                    onChange={(e) => setDescription(e.target.value)}
                    data-testid="agent-description-input"
                  />
                  <span className={styles.charCount}>{description.length}/{MAX_DESCRIPTION}</span>
                </label>
              </div>
            </div>
          </section>

          <section className={styles.editorCard} data-testid="agent-behavior-card">
            <div className={styles.cardHead}>
              <div className={styles.sectionTitle}>{t('agent.behavior.title')}</div>
              <div className={styles.sectionDesc}>{t('agent.behavior.desc')}</div>
            </div>
            <label className={styles.field}>
              <span className={styles.label}>{t('agent.instructions')}</span>
              <textarea
                className={styles.textarea}
                value={instructions}
                maxLength={MAX_INSTRUCTIONS}
                rows={7}
                placeholder={t('agent.instructionsPlaceholder')}
                onChange={(e) => setInstructions(e.target.value)}
                data-testid="agent-instructions-input"
              />
              <span className={styles.charCount}>
                {instructions.length}/{MAX_INSTRUCTIONS}
              </span>
            </label>
          </section>

          <AgentKnowledgeCard agentId={isCreate ? null : (agent?.id ?? null)} />

          {!isCreate && (
            <section className={styles.editorCard} data-testid="agent-memory-entry">
              <div className={styles.cardHead}>
                <div className={styles.sectionTitle}>{t('agent.memory.entry.title')}</div>
                <div className={styles.sectionDesc}>{t('agent.memory.entry.desc')}</div>
              </div>
              <div className={styles.memoryEntryTags}>
                <span className={styles.memoryEntryTag}>{t('agent.memory.features.summary-tree.name')}</span>
                <span className={styles.memoryEntryTag}>{t('agent.memory.features.summaries.name')}</span>
                <span className={styles.memoryEntryTag}>
                  {t('agent.memory.features.group-memories.name')}
                </span>
                <span className={styles.memoryEntryTag}>{t('agent.memory.features.facts.name')}</span>
                <span className={styles.memoryEntryTag}>{t('agent.memory.features.threads.name')}</span>
                <span className={styles.memoryEntryTag}>{t('agent.memory.features.chunks.name')}</span>
              </div>
              <div className={styles.memoryEntryActions}>
                <button
                  type="button"
                  className={styles.primaryBtn}
                  onClick={() => navigate(`/agent/${agent!.id}/memory`)}
                  data-testid="agent-memory-entry-btn"
                >
                  {t('agent.memory.entry.action')} →
                </button>
              </div>
            </section>
          )}
        </div>
      </div>

      <CropperModal
        open={cropOpen}
        image={rawImage}
        onCancel={() => {
          if (!avatarUploading) setCropOpen(false);
        }}
        onOk={(blob) => void handleAvatarCropOk(blob)}
      />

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
