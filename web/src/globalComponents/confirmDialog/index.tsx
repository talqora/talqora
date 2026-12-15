// 全局统一确认弹窗：替代 window.confirm，沿用项目弹窗视觉规范
// （createGroupModal / addMembersModal 的遮罩、圆角、阴影、按钮体系）。
// 支持 Esc / 点击遮罩取消、危险操作样式、异步 busy 态防重复提交。
import { useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useLang } from '@/i18n';
import styles from './style.module.scss';

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description?: string;
  confirmText?: string;
  cancelText?: string;
  /** 危险操作（删除/移出等）：确认按钮用红色危险样式 */
  danger?: boolean;
  /** 异步操作进行中：禁用按钮并显示处理中文案 */
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  testId?: string;
}

function ConfirmDialog({
  open,
  title,
  description,
  confirmText,
  cancelText,
  danger = false,
  busy = false,
  onCancel,
  onConfirm,
  testId = 'confirm-dialog',
}: ConfirmDialogProps) {
  const { t } = useLang();
  const titleId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        onCancel();
      }
    };
    document.addEventListener('keydown', onKey);
    // 危险操作默认把焦点放在取消上，避免回车误删；普通确认聚焦确认按钮。
    const focusTimer = window.setTimeout(() => {
      (danger ? cancelRef : confirmRef).current?.focus();
    }, 0);
    return () => {
      document.removeEventListener('keydown', onKey);
      window.clearTimeout(focusTimer);
    };
  }, [open, busy, danger, onCancel]);

  if (!open) return null;

  return createPortal(
    <div
      className={styles.mask}
      data-testid={testId}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onCancel();
      }}
    >
      <div
        className={styles.panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <button
          type="button"
          className={styles.close}
          onClick={onCancel}
          disabled={busy}
          aria-label={t('common.close')}
          data-testid="confirm-dialog-close"
        >
          <i className="iconfont icon-close" />
        </button>
        <div className={styles.body}>
          <div className={`${styles.iconWrap} ${danger ? styles.iconDanger : styles.iconInfo}`}>
            <svg viewBox="0 0 24 24" aria-hidden="true" className={styles.icon}>
              {danger ? (
                <>
                  <path d="M12 3.5 2.8 19.2h18.4L12 3.5Z" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
                  <path d="M12 9v4.6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                  <circle cx="12" cy="16.6" r="1" fill="currentColor" />
                </>
              ) : (
                <>
                  <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="1.8" />
                  <path d="M12 10.5v6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                  <circle cx="12" cy="7.6" r="1.05" fill="currentColor" />
                </>
              )}
            </svg>
          </div>
          <div className={styles.text}>
            <div id={titleId} className={styles.title}>
              {title}
            </div>
            {description && <div className={styles.desc}>{description}</div>}
          </div>
        </div>
        <div className={styles.footer}>
          <button
            ref={cancelRef}
            type="button"
            className={styles.cancel}
            onClick={onCancel}
            disabled={busy}
            data-testid="confirm-dialog-cancel"
          >
            {cancelText ?? t('common.cancel')}
          </button>
          <button
            ref={confirmRef}
            type="button"
            className={`${styles.confirm} ${danger ? styles.confirmDanger : ''}`}
            onClick={onConfirm}
            disabled={busy}
            data-testid="confirm-dialog-confirm"
          >
            {busy ? t('common.submitting') : (confirmText ?? t('common.confirm'))}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export default ConfirmDialog;
