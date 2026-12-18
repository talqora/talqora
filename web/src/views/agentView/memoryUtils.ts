// 持久化记忆视图的共享格式化与结构化字段解析工具(无 React 依赖,便于测试)。

// ── 时间格式化 ─────────────────────────────────────────────────────
export function formatMemoryTime(value?: string | null): string {
  if (!value) return '—';
  // 后端可能返回带微秒/偏移的 ISO(如 2026-12-17T13:50:11.898029+00:00)。
  // 直觉展示优先截断到秒,保持 UTC 不变。
  const head = value.slice(0, 19).replace('T', ' ');
  return head || value;
}

export function formatTimeRange(from?: string | null, to?: string | null): string {
  if (!from && !to) return '';
  if (from && to) return `${formatMemoryTime(from)} ~ ${formatMemoryTime(to)}`;
  return formatMemoryTime(from ?? to);
}

// ── 摘要结构化字段(列表/标签)解析 ─────────────────────────────────
export interface StructuredListItem {
  text: string;
  seq?: number;
}

export function structuredListItems(raw: unknown): StructuredListItem[] {
  if (!Array.isArray(raw)) return [];
  const out: StructuredListItem[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const text = item.trim();
      if (text) out.push({ text });
      continue;
    }
    if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      const text = String(obj.text ?? obj.value ?? '').trim();
      if (!text) continue;
      const seqRaw = obj.seq;
      const seq = typeof seqRaw === 'number' ? seqRaw : Number(seqRaw);
      out.push(Number.isFinite(seq) && seq > 0 ? { text, seq } : { text });
    }
  }
  return out;
}

export function structuredChipItems(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const text = item.trim();
      if (text) out.push(text);
      continue;
    }
    if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      const text = String(obj.topic ?? obj.text ?? obj.name ?? '').trim();
      if (text) out.push(text);
    }
  }
  return out;
}

export const SUMMARY_STRUCTURED_LIST_KEYS = [
  'key_facts',
  'decisions',
  'commitments',
  'open_questions',
] as const;

export const SUMMARY_STRUCTURED_CHIP_KEYS = [
  'entities',
  'topic_tags',
  'uncertainties',
] as const;

// 通用结构化字段渲染:不假设字段固定,按值类型分派为「列表 / 标签 / 文本 / JSON」。
export interface StructuredField {
  key: string;
  list?: StructuredListItem[];
  chips?: string[];
  text?: string;
}

export function parseStructuredFields(
  structured: Record<string, unknown> | null | undefined,
): StructuredField[] {
  if (!structured || typeof structured !== 'object') return [];
  const fields: StructuredField[] = [];
  for (const [key, value] of Object.entries(structured)) {
    if (value == null) continue;
    if (Array.isArray(value)) {
      const list = structuredListItems(value);
      if (list.length > 0) {
        fields.push({ key, list });
        continue;
      }
      const chips = structuredChipItems(value);
      if (chips.length > 0) fields.push({ key, chips });
      continue;
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      fields.push({ key, text: String(value) });
      continue;
    }
    fields.push({ key, text: JSON.stringify(value) });
  }
  return fields;
}

// ── 值级兜底 ───────────────────────────────────────────────────────
export function safeText(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function safeNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// 把 0~1 的置信度映射成百分比字符串(0~1 已归一化;超出按 >1 当百分数兜底)。
export function confidencePercent(value?: number | null): number | null {
  if (value == null || !Number.isFinite(value)) return null;
  const normalized = value <= 1 ? value * 100 : value;
  return Math.max(0, Math.min(100, Math.round(normalized)));
}

export function confidenceWidth(value?: number | null): string {
  const percent = confidencePercent(value);
  return `${percent ?? 0}%`;
}

// ── 分页工具 ───────────────────────────────────────────────────────
export const DEFAULT_PAGE_SIZE = 20;

export function pageSlice<T>(items: T[], offset: number, limit: number): T[] {
  return items.slice(Math.max(0, offset), Math.max(0, offset) + limit);
}
