// 记忆状态 → 徽标样式类映射（独立于组件文件，避免 react-refresh 限制）。

import styles from './memory.module.scss';

export function memoryStatusClass(status: string): string {
  switch (status) {
    case 'active': return styles.badgeGreen;
    case 'superseded': return styles.badgeMuted;
    case 'forgotten': return styles.badgeRed;
    case 'disputed': return styles.badgeAmber;
    case 'stale': return styles.badgeAmber;
    default: return styles.badgeBlue;
  }
}
