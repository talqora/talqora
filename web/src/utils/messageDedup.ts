// 消息 seq 幂等:实时帧与 resync 增量拉取可能重叠(重放/兜底投递/回前台补齐),
// 同一会话内 seq 单调,按「会话 → 已见最大 seq」去重,防重复消息/双提示音。

const lastSeqByConv = new Map<string, number>();

/** 该消息是否已见过(seq <= 会话已见最大 seq)。seq 缺失按 0 处理(不去重)。 */
export function isDuplicateMessage(conversationId: string, seq: number | null | undefined): boolean {
  const s = seq ?? 0;
  const last = lastSeqByConv.get(conversationId) ?? 0;
  return s > 0 && s <= last;
}

/** 记录已见消息,推进会话最大 seq。 */
export function noteMessage(conversationId: string, seq: number | null | undefined): void {
  const s = seq ?? 0;
  if (s <= 0) return;
  const last = lastSeqByConv.get(conversationId) ?? 0;
  if (s > last) lastSeqByConv.set(conversationId, s);
}
