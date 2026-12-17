// 群聊 @ 提及的结构化范围工具（不使用正则匹配昵称）。
//
// 约定：消息正文仍然保存人类可读的「@昵称」，但由输入框选定成员时，在消息 extra 中写入
// `mentionRanges: [{ userId, start, end, displayName? }]`（start/end 为正文 UTF-16 索引）。
// 渲染时只高亮 extra.mentionRanges 指向的区间：手动输入的「@某成员」没有范围记录，因此不会高亮，
// 也不要求正文出现固定格式。旧的 mentions(number[]) 字段仍用于后端通知 / Agent 事件派发。

export interface MentionRange {
  userId: number;
  start: number;
  end: number;
  displayName?: string;
}

export interface MentionSegment {
  type: 'text' | 'mention';
  text: string;
  userId?: number;
  start?: number;
  end?: number;
}

export const MENTION_RANGES_KEY = 'mentionRanges';

function isValidUserId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function normalizeRawRanges(raw: unknown): MentionRange[] {
  if (!Array.isArray(raw)) return [];
  const out: MentionRange[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const userId = row.userId;
    const start = row.start;
    const end = row.end;
    if (!isValidUserId(userId)) continue;
    if (!Number.isInteger(start) || !Number.isInteger(end)) continue;
    const s = start as number;
    const e = end as number;
    if (s < 0 || e <= s) continue;
    const range: MentionRange = {
      userId,
      start: s,
      end: e,
      displayName: typeof row.displayName === 'string' ? row.displayName : undefined,
    };
    out.push(range);
    if (out.length >= 100) break;
  }
  out.sort((a, b) => a.start - b.start || a.end - b.end);
  // 去掉重叠区间（保留靠前的），避免渲染异常
  const cleaned: MentionRange[] = [];
  for (const range of out) {
    const prev = cleaned[cleaned.length - 1];
    if (prev && range.start < prev.end) continue;
    cleaned.push(range);
  }
  return cleaned;
}

/** 从消息 extra 中解析并校验 mentionRanges（和正文长度对齐且必须以 @ 开头）。 */
export function parseMentionRanges(
  content: string,
  extra: Record<string, unknown> | null | undefined,
): MentionRange[] {
  if (!extra || typeof extra !== 'object') return [];
  const ranges = normalizeRawRanges(extra[MENTION_RANGES_KEY]);
  const valid: MentionRange[] = [];
  for (const range of ranges) {
    if (range.end > content.length) continue;
    if (content[range.start] !== '@') continue;
    valid.push(range);
  }
  return valid;
}

/** 把正文按 mentionRanges 切成文本/提及片段（纯函数，便于单测）。 */
export function buildMentionSegments(
  content: string,
  extra?: Record<string, unknown> | null,
): MentionSegment[] {
  const ranges = parseMentionRanges(content, extra);
  if (ranges.length === 0) return [{ type: 'text', text: content }];
  const segments: MentionSegment[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start > cursor) {
      segments.push({ type: 'text', text: content.slice(cursor, range.start) });
    }
    segments.push({
      type: 'mention',
      text: content.slice(range.start, range.end),
      userId: range.userId,
      start: range.start,
      end: range.end,
    });
    cursor = range.end;
  }
  if (cursor < content.length) {
    segments.push({ type: 'text', text: content.slice(cursor) });
  }
  return segments;
}

/**
 * 输入框文本变化时同步调整 mention ranges：
 * 用公共前后缀定位本次替换区间；完全位于替换区间前/后的范围保留（后者按长度差平移），
 * 与替换区间重叠的范围视为用户改动了提及文本，失效丢弃（退化为普通文本，不会错误高亮）。
 */
export function adjustMentionRangesOnTextChange(
  prevText: string,
  nextText: string,
  ranges: MentionRange[],
): MentionRange[] {
  if (prevText === nextText) return ranges;
  let prefix = 0;
  const minLen = Math.min(prevText.length, nextText.length);
  while (prefix < minLen && prevText[prefix] === nextText[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    prevText[prevText.length - 1 - suffix] === nextText[nextText.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const oldEnd = prevText.length - suffix;
  const delta = nextText.length - prevText.length;
  const next: MentionRange[] = [];
  for (const range of ranges) {
    if (range.end <= prefix) {
      next.push(range);
    } else if (range.start >= oldEnd) {
      const shifted: MentionRange = {
        ...range,
        start: range.start + delta,
        end: range.end + delta,
      };
      if (shifted.start >= 0 && shifted.end <= nextText.length) next.push(shifted);
    }
    // else: 编辑落在提及范围内部/覆盖范围 → 丢弃该 mention 范围
  }
  return next;
}

/**
 * 选择 @ 候选后，把查询中的 `@片段` 替换为 `@昵称 `，并登记新的 mention 范围。
 * 返回值中的 ranges 与 text 已同步，可直接写回输入框与状态。
 */
export function applyPickedMention(
  text: string,
  queryIndex: number,
  userId: number,
  displayName: string,
  ranges: MentionRange[],
): { text: string; ranges: MentionRange[]; mention: MentionRange } | null {
  if (queryIndex < 0 || queryIndex >= text.length || text[queryIndex] !== '@') return null;
  if (!isValidUserId(userId) || !displayName) return null;
  const before = text.slice(0, queryIndex);
  const after = text.slice(queryIndex + 1);
  const rest = after.replace(/^\S*/, '');
  const token = `@${displayName}`;
  const nextText = `${before}${token} ${rest}`;
  const adjusted = adjustMentionRangesOnTextChange(text, nextText, ranges);
  const start = before.length;
  const end = start + token.length;
  const mention: MentionRange = { userId, start, end, displayName };
  const nextRanges = adjusted
    .filter((r) => r.end <= start || r.start >= end)
    .concat(mention)
    .sort((a, b) => a.start - b.start);
  return { text: nextText, ranges: nextRanges, mention };
}

/**
 * 发送前按最终正文（ChatComposer 会 trim）裁剪 mentionRanges：
 * 去掉被 trim 的前导空白偏移，只保留落在最终正文内且仍以 @ 开头的有效区间。
 */
export function prepareMentionRangesForSend(
  draftText: string,
  finalText: string,
  ranges: MentionRange[],
): MentionRange[] {
  if (!finalText || ranges.length === 0) return [];
  let offset = 0;
  if (draftText !== finalText) {
    const trimmed = draftText.trim();
    if (trimmed === finalText) {
      offset = draftText.length - draftText.trimStart().length;
    } else {
      const found = draftText.indexOf(finalText);
      if (found < 0) return [];
      offset = found;
    }
  }
  const out: MentionRange[] = [];
  for (const range of ranges) {
    const start = range.start - offset;
    const end = range.end - offset;
    if (start < 0 || end > finalText.length || end <= start) continue;
    if (finalText[start] !== '@') continue;
    out.push({ ...range, start, end });
  }
  return out.sort((a, b) => a.start - b.start);
}

/** 由有效 mentionRanges 推导后端通知/Agent 派发所需的用户 id 列表（去重）。 */
export function mentionUserIds(ranges: MentionRange[]): number[] {
  const ids: number[] = [];
  for (const range of ranges) {
    if (!ids.includes(range.userId)) ids.push(range.userId);
  }
  return ids;
}
