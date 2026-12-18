// 通用下拉选择组件。自定义触发器 + portal 浮层替代原生 <select> / AntD Select，
// 匹配项目微信/现代风格与暗色主题(色值走 --surface/--border/--text-*/--hover 等 CSS 变量)。
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import styles from './style.module.scss';

export type SelectValue = string | number;

export interface SelectOption<V extends SelectValue = SelectValue> {
  value: V;
  label: string;
  description?: string;
  disabled?: boolean;
}

export interface SelectProps<V extends SelectValue> {
  options: SelectOption<V>[];
  value: V | null | undefined;
  onChange: (value: V) => void;
  placeholder?: string;
  disabled?: boolean;
  size?: 'sm' | 'md';
  className?: string;
  label?: string;
  testId?: string;
  emptyText?: string;
}

interface Rect {
  top: number;
  left: number;
  width: number;
  height: number;
}

const GAP = 4; // 触发器与浮层的间距(px)
const VIEWPORT_PAD = 8; // 浮层距视口边缘的安全边距(px)
const MAX_MENU_HEIGHT = 280; // 浮层最大高度,超出滚动(px)

// 计算浮层位置与翻转方向:优先下方,空间不足则翻到上方。
function computeMenuRect(trigger: DOMRect, menuHeight: number): Rect {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const spaceBelow = vh - trigger.bottom - GAP - VIEWPORT_PAD;
  const spaceAbove = trigger.top - GAP - VIEWPORT_PAD;
  const wantHeight = Math.min(menuHeight, MAX_MENU_HEIGHT);
  const openUp = spaceBelow < wantHeight && spaceAbove > spaceBelow;
  const top = openUp ? trigger.top - GAP - wantHeight : trigger.bottom + GAP;
  // 宽度对齐触发器(不小于触发器宽),水平方向夹在视口内
  const width = trigger.width;
  const left = Math.max(VIEWPORT_PAD, Math.min(trigger.left, vw - width - VIEWPORT_PAD));
  return { top: Math.max(VIEWPORT_PAD, top), left, width, height: wantHeight };
}

function Select<V extends SelectValue>({
  options,
  value,
  onChange,
  placeholder,
  disabled = false,
  size = 'md',
  className,
  label,
  testId,
  emptyText,
}: SelectProps<V>) {
  const autoId = useId();
  const triggerId = testId ? `${testId}-label` : autoId;
  const [open, setOpen] = useState(false);
  const [highlighted, setHighlighted] = useState<number>(-1);
  const [menuRect, setMenuRect] = useState<Rect | null>(null);
  const triggerRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  // 尚未滚动过的首次定位:用 layout 效果拿到菜单真实高度,避免闪烁。
  const measuredRef = useRef(false);

  const selectedIndex = options.findIndex((opt) => opt.value === value);
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : undefined;

  // 下一个可用选项(处理 disabled 跳过)
  const findEnabled = useCallback(
    (from: number, step: number): number => {
      for (let i = from; i >= 0 && i < options.length; i += step) {
        if (!options[i].disabled) return i;
      }
      return -1;
    },
    [options],
  );

  const close = useCallback(() => {
    setOpen(false);
    setHighlighted(-1);
    measuredRef.current = false;
    setMenuRect(null);
  }, []);

  const openMenu = useCallback(() => {
    if (disabled) return;
    // 打开时把高亮落到已选项(若无则首个可用项)
    const initial = selectedIndex >= 0 ? selectedIndex : findEnabled(0, 1);
    setHighlighted(initial);
    measuredRef.current = false;
    setOpen(true);
  }, [disabled, selectedIndex, findEnabled]);

  const toggleMenu = useCallback(() => {
    if (open) close();
    else openMenu();
  }, [open, close, openMenu]);

  const commit = useCallback(
    (index: number) => {
      const opt = options[index];
      if (!opt || opt.disabled) return;
      onChange(opt.value);
      close();
    },
    [options, onChange, close],
  );

  // 定位计算:打开后 / 滚动 / resize 时重新对齐。
  const reposition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const menuEl = menuRef.current;
    const triggerRect = trigger.getBoundingClientRect();
    const menuHeight = menuEl?.offsetHeight ?? MAX_MENU_HEIGHT;
    setMenuRect(computeMenuRect(triggerRect, menuHeight));
    measuredRef.current = true;
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    reposition();
  }, [open, reposition]);

  // 监听:滚动(捕获所有滚动容器)、resize 重定位;ResizeObserver 跟踪尺寸变化。
  useEffect(() => {
    if (!open) return;
    const onScroll = (e: Event) => {
      // 菜单自身滚动不触发重定位
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) return;
      reposition();
    };
    const onResize = () => reposition();
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
    };
  }, [open, reposition]);

  // 打开后把高亮项滚入视野。
  useEffect(() => {
    if (!open) return;
    const menuEl = menuRef.current;
    if (!menuEl) return;
    const target = menuEl.querySelector<HTMLElement>(`[data-index="${highlighted}"]`);
    target?.scrollIntoView?.({ block: 'nearest' });
  }, [open, highlighted]);

  // 关闭时可点击外部关闭 / Esc 关闭
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, close]);

  // 点击组件外部关闭(遮罩点击由 overlay 处理,这里兜底 document 点击)
  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      close();
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [open, close]);

  // 键盘导航(焦点始终留在 trigger 上,菜单通过 data-index 高亮并滚动入视野)。
  // 打开/关闭、上下移动、Home/End、Enter/Space 选择、Esc 关闭、Tab 失焦关闭都由这里处理。
  const onTriggerKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    switch (e.key) {
      case 'ArrowDown': {
        e.preventDefault();
        if (!open) {
          openMenu();
          return;
        }
        if (options.length === 0) return;
        const start = highlighted < 0 ? 0 : highlighted + 1;
        const next = findEnabled(start, 1);
        if (next >= 0) setHighlighted(next);
        break;
      }
      case 'ArrowUp': {
        e.preventDefault();
        if (!open) {
          openMenu();
          return;
        }
        if (options.length === 0) return;
        const start = highlighted < 0 ? options.length - 1 : highlighted - 1;
        const prev = findEnabled(start, -1);
        if (prev >= 0) setHighlighted(prev);
        break;
      }
      case 'Home': {
        if (open) {
          e.preventDefault();
          setHighlighted(findEnabled(0, 1));
        }
        break;
      }
      case 'End': {
        if (open) {
          e.preventDefault();
          setHighlighted(findEnabled(options.length - 1, -1));
        }
        break;
      }
      case 'Enter':
      case ' ': {
        e.preventDefault();
        if (!open) openMenu();
        else if (highlighted >= 0) commit(highlighted);
        break;
      }
      case 'Escape': {
        if (open) {
          e.preventDefault();
          close();
        }
        break;
      }
      case 'Tab': {
        if (open) close();
        break;
      }
      default:
        break;
    }
  };

  const menuId = `${triggerId}-listbox`;
  const displayLabel = selectedOption?.label ?? placeholder ?? '';

  const menu = open ? (
    <>
      <div className={styles.overlay} onMouseDown={() => close()} data-testid={testId ? `${testId}-overlay` : undefined} />
      <div
        ref={menuRef}
        id={menuId}
        role="listbox"
        aria-labelledby={label ? triggerId : undefined}
        aria-activedescendant={highlighted >= 0 ? `${triggerId}-option-${highlighted}` : undefined}
        className={styles.menu}
        data-testid={testId ? `${testId}-menu` : undefined}
        style={
          menuRect
            ? { top: menuRect.top, left: menuRect.left, width: menuRect.width, maxHeight: MAX_MENU_HEIGHT }
            : { top: -9999, left: -9999, width: 160, maxHeight: MAX_MENU_HEIGHT }
        }
      >
        {options.length === 0 ? (
          <div className={styles.empty} data-testid={testId ? `${testId}-empty` : undefined}>
            {emptyText ?? '暂无数据'}
          </div>
        ) : (
          options.map((opt, index) => {
            const isSelected = opt.value === value;
            const isActive = index === highlighted;
            const optionClass = [
              styles.option,
              isActive ? styles.optionActive : '',
              isSelected ? styles.optionSelected : '',
              opt.disabled ? styles.optionDisabled : '',
            ]
              .filter(Boolean)
              .join(' ');
            return (
              <div
                key={String(opt.value)}
                id={`${triggerId}-option-${index}`}
                role="option"
                aria-selected={isSelected}
                aria-disabled={opt.disabled || undefined}
                data-index={index}
                className={optionClass}
                data-testid={testId ? `${testId}-option-${opt.value}` : undefined}
                onMouseEnter={() => {
                  if (!opt.disabled) setHighlighted(index);
                }}
                onMouseDown={(e) => {
                  // 阻止默认行为避免触发外部点击关闭/焦点转移
                  e.preventDefault();
                }}
                onClick={() => commit(index)}
              >
                <span className={styles.optionBody}>
                  <span className={styles.optionLabel}>{opt.label}</span>
                  {opt.description && (
                    <span className={styles.optionDesc}>{opt.description}</span>
                  )}
                </span>
                {isSelected && (
                  <span className={styles.check} aria-hidden="true">
                    <CheckIcon />
                  </span>
                )}
              </div>
            );
          })
        )}
      </div>
    </>
  ) : null;

  const triggerClass = [
    styles.trigger,
    size === 'sm' ? styles.triggerSm : styles.triggerMd,
    open ? styles.triggerOpen : '',
    disabled ? styles.triggerDisabled : '',
    !selectedOption && placeholder ? styles.triggerPlaceholder : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={styles.root}>
      {label && (
        <label htmlFor={triggerId} className={styles.label}>
          {label}
        </label>
      )}
      <div
        ref={triggerRef}
        id={triggerId}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-disabled={disabled || undefined}
        aria-label={label}
        tabIndex={disabled ? -1 : 0}
        className={triggerClass}
        data-testid={testId}
        onClick={() => {
          if (!disabled) toggleMenu();
        }}
        onKeyDown={onTriggerKeyDown}
      >
        <span className={styles.value}>{displayLabel}</span>
        <span className={styles.chevron} aria-hidden="true">
          <ChevronIcon />
        </span>
      </div>
      {menu && typeof document !== 'undefined' ? createPortal(menu, document.body) : null}
    </div>
  );
}

function ChevronIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M6 9l6 6 6-6"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M20 6L9 17l-5-5"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export default Select;
