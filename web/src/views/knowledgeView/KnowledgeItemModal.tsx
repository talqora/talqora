// 文本知识条目编辑抽屉（新建/编辑）：右侧滑出、大文本编辑、字数统计、Esc/遮罩关闭。
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLang } from '@/i18n';
import styles from './knowledgePage.module.scss';

const MAX_TITLE = 120;
const MAX_CONTENT = 8000;

interface Props {
  open: boolean;
  mode: 'create' | 'edit';
  initialTitle?: string;
  initialContent?: string;
  saving: boolean;
  onClose: () => void;
  onSave: (title: string, content: string) => void;
}

function KnowledgeItemModal({
  open,
  mode,
  initialTitle = '',
  initialContent = '',
  saving,
  onClose,
  onSave,
}: Props) {
  const { t } = useLang();
  const [title, setTitle] = useState(initialTitle);
  const [content, setContent] = useState(initialContent);

  useEffect(() => {
    if (!open) return;
    setTitle(initialTitle);
    setContent(initialContent);
  }, [open, initialTitle, initialContent, mode]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, saving, onClose]);

  if (!open) return null;

  const canSave = !saving && content.trim().length > 0;

  return createPortal(
    <div
      className={styles.modalMask}
      data-testid="knowledge-item-modal"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div
        className={styles.drawer}
        role="dialog"
        aria-modal="true"
        aria-labelledby="knowledge-item-modal-title"
      >
        <div className={styles.drawerHead}>
          <div>
            <div id="knowledge-item-modal-title" className={styles.drawerTitle}>
              {mode === 'create'
                ? t('agent.knowledge.createItemTitle')
                : t('agent.knowledge.editItemTitle')}
            </div>
            <div className={styles.drawerSub}>{t('agent.knowledge.modalHint')}</div>
          </div>
          <button
            type="button"
            className={styles.iconBtn}
            onClick={onClose}
            disabled={saving}
            aria-label={t('common.close')}
            data-testid="knowledge-item-modal-close"
          >
            <i className="iconfont icon-close" />
          </button>
        </div>

        <div className={styles.drawerBody}>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>
              {t('agent.knowledge.itemTitleLabel')}
              <em className={styles.fieldOptional}>{t('agent.knowledge.optional')}</em>
            </span>
            <input
              className={styles.input}
              value={title}
              maxLength={MAX_TITLE}
              placeholder={t('agent.knowledge.itemTitlePlaceholder')}
              onChange={(e) => setTitle(e.target.value)}
              data-testid="knowledge-item-title-input"
            />
            <span className={styles.fieldCount}>
              {title.length}/{MAX_TITLE}
            </span>
          </label>

          <label className={`${styles.field} ${styles.fieldGrow}`}>
            <span className={styles.fieldLabel}>
              {t('agent.knowledge.itemContentLabel')}
              <em className={styles.fieldRequired}>*</em>
            </span>
            <textarea
              className={`${styles.input} ${styles.textarea}`}
              value={content}
              maxLength={MAX_CONTENT}
              placeholder={t('agent.knowledge.itemContentPlaceholder')}
              onChange={(e) => setContent(e.target.value)}
              data-testid="knowledge-item-content-input"
            />
            <span className={styles.fieldCount}>
              {content.length}/{MAX_CONTENT}
            </span>
          </label>

          <div className={styles.modalTip}>
            <span className={styles.modalTipIcon} aria-hidden>
              i
            </span>
            <span>{t('agent.knowledge.modalTip')}</span>
          </div>
        </div>

        <div className={styles.drawerFoot}>
          <button
            type="button"
            className={styles.secondaryBtn}
            onClick={onClose}
            disabled={saving}
            data-testid="knowledge-item-cancel-btn"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className={styles.primaryBtn}
            onClick={() => onSave(title.trim(), content)}
            disabled={!canSave}
            data-testid="knowledge-item-save-btn"
          >
            {saving
              ? t('common.submitting')
              : t(mode === 'create' ? 'agent.knowledge.addItem' : 'agent.knowledge.saveItem')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export default KnowledgeItemModal;
