// 持久化记忆各子页共享的小组件：三态块、状态 Tab、分页条。

import type { ReactNode } from 'react';
import { useLang } from '@/i18n';
import styles from './memory.module.scss';

// ── 加载 / 空 / 错误 三态块 ─────────────────────────────────────────
interface StateBlockProps {
  kind: 'loading' | 'empty' | 'error';
  title?: string;
  desc?: string;
  children?: ReactNode;
  testId?: string;
}

export function StateBlock({ kind, title, desc, children, testId }: StateBlockProps) {
  const { t } = useLang();
  let fallbackTitle = t('agent.memory.common.empty');
  if (kind === 'loading') fallbackTitle = t('agent.memory.common.loading');
  else if (kind === 'error') fallbackTitle = t('agent.memory.common.error');
  return (
    <div
      className={`${styles.stateBlock} ${kind === 'error' ? styles.stateBlockError : ''}`}
      data-testid={testId}
      data-state={kind}
      role={kind === 'error' ? 'alert' : undefined}
    >
      <span className={styles.stateIcon} aria-hidden="true">
        {kind === 'loading' ? (
          <span className={styles.stateSpinner} />
        ) : (
          <span className={styles.stateGlyph} data-kind={kind} />
        )}
      </span>
      <span className={styles.stateTitle}>{title ?? fallbackTitle}</span>
      {desc && <span className={styles.stateDesc}>{desc}</span>}
      {children && <div className={styles.stateActions}>{children}</div>}
    </div>
  );
}

// ── 状态筛选 Tab ──────────────────────────────────────────────────
export interface StatusTabOption {
  value: string;
  label: string;
}

interface StatusTabsProps {
  options: StatusTabOption[];
  value: string;
  onChange: (value: string) => void;
  testId?: string;
}

export function StatusTabs({ options, value, onChange, testId }: StatusTabsProps) {
  return (
    <div className={styles.tabs} role="tablist" data-testid={testId}>
      {options.map((option) => (
        <button
          key={option.value || 'all'}
          type="button"
          role="tab"
          aria-selected={value === option.value}
          className={`${styles.tab} ${value === option.value ? styles.tabActive : ''}`}
          onClick={() => onChange(option.value)}
          data-testid={`memory-status-tab-${option.value || 'all'}`}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

// ── 分页条 ────────────────────────────────────────────────────────
interface PagerProps {
  page: number;
  totalPages: number;
  total: number;
  onPrev: () => void;
  onNext: () => void;
  testId?: string;
}

export function Pager({ page, totalPages, total, onPrev, onNext, testId }: PagerProps) {
  const { t } = useLang();
  const id = testId ?? 'memory-pager';
  return (
    <div className={styles.pager} data-testid={id}>
      <button
        type="button"
        className={styles.pagerBtn}
        onClick={onPrev}
        disabled={page <= 1}
        data-testid={`${id}-prev`}
      >
        {t('agent.memory.common.prevPage')}
      </button>
      <span className={styles.pagerInfo}>
        {t('agent.memory.common.pageInfo', { page, totalPages, total })}
      </span>
      <button
        type="button"
        className={styles.pagerBtn}
        onClick={onNext}
        disabled={page >= totalPages}
        data-testid={`${id}-next`}
      >
        {t('agent.memory.common.nextPage')}
      </button>
    </div>
  );
}

// ── 状态徽标映射 ──────────────────────────────────────────────────
// 见 memoryStatus.ts（独立模块，避免 react-refresh 只允许导出组件）。
