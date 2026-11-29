// 通用下拉菜单(源自通讯录右上角「+」下拉:点触发按钮 → 下方弹出选项列表)。
// 微信式:整屏透明遮罩点击关闭、面板贴触发器右下角、项为「图标 + 文字」。
// 通讯录「发起群聊/添加朋友」与 game 移动端「作品列表/对话历史」共用。
import { useState, type ReactNode } from 'react';
import styles from './style.module.scss';

export interface DropdownMenuItem {
  key: string;
  label: string;
  icon?: string; // iconfont class
  onClick: () => void;
}

interface DropdownMenuProps {
  items: DropdownMenuItem[];
  /** 触发按钮内容(图标/任意节点) */
  trigger: ReactNode;
  /** 触发按钮外层类名(可选,用于自定义按钮尺寸/背景) */
  triggerClassName?: string;
}

function DropdownMenu({ items, trigger, triggerClassName }: DropdownMenuProps) {
  const [open, setOpen] = useState(false);
  return (
    <div className={styles.wrap}>
      <div className={triggerClassName ?? styles.trigger} onClick={() => setOpen((v) => !v)}>
        {trigger}
      </div>
      {open && (
        <>
          <div className={styles.mask} onClick={() => setOpen(false)} />
          <div className={styles.menu}>
            {items.map((it) => (
              <button
                key={it.key}
                type="button"
                className={styles.item}
                onClick={() => {
                  it.onClick();
                  setOpen(false);
                }}
              >
                {it.icon && <i className={`iconfont ${it.icon}`} />}
                <span>{it.label}</span>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

export default DropdownMenu;
