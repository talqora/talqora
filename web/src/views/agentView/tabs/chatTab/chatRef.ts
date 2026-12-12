// 聊天引用解析(S3):把 final_answer 里的 [cN] 编号映射成可点击跳转的会话引用。
//
// 数据来源:run_events 里 name=chat_search 的 tool_result 片段文本,格式:
//   [c1] (群聊 group_5,时间 12-12 16:00) 消息内容
//   [c2] (私聊 single_1_2,时间 12-11 09:30) 消息内容
// 会话编号 conversationId 形如 group_<id> / single_<a>_<b>,即 chatView 的 /chat/<convId> 路径参数。
import type { RunEvent } from '../../type';

export interface ChatRef {
  n: number;            // [cN] 中的 N
  conversationId: string; // group_5 / single_1_2
  scope: string;          // 「群聊」/「私聊」(原始文本,前端展示用,已由 i18n 决定是否覆盖)
  time: string;           // 「12-12 16:00」
}

// 匹配单行片段:捕获 [cN]、scope、conversationId、时间。
// 会话编号只取非空白字符(不含逗号),兼容 single_1_2 里的下划线。
const LINE_RE =
  /\[c(\d+)\]\s*\((\S+?)\s+([^\s,]+?),\s*时间\s+([^)]+)\)/;

// 从 run_events 里收集全部 chat_search 的 tool_result 文本,解析出 [cN] → ChatRef 映射。
// 多条 tool_result(多轮检索)会合并;同编号后者覆盖前者。
export function extractChatRefs(events: RunEvent[]): Map<number, ChatRef> {
  const map = new Map<number, ChatRef>();
  for (const e of events) {
    if (e.type !== 'tool_result') continue;
    const payload = (e.data?.payload ?? {}) as Record<string, unknown>;
    if (String(payload.name ?? '') !== 'chat_search') continue;
    const result = String(payload.result ?? '');
    for (const line of result.split('\n')) {
      const m = LINE_RE.exec(line);
      if (!m) continue;
      const n = Number(m[1]);
      if (!Number.isFinite(n)) continue;
      map.set(n, {
        n,
        scope: m[2],
        conversationId: m[3],
        time: m[4],
      });
    }
  }
  return map;
}

// 把 final_answer 文本按 [cN] 切分成段,返回 (文本段 | 引用编号) 序列,供渲染层替换成 chip。
// 映射缺失的 [cN] 仍返回编号(渲染层据此渲染「无跳转」chip,不报错)。
export type AnswerSeg = { kind: 'text'; text: string } | { kind: 'ref'; n: number };

export function parseAnswerRefs(text: string): AnswerSeg[] {
  const segs: AnswerSeg[] = [];
  const re = /\[c(\d+)\]/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) segs.push({ kind: 'text', text: text.slice(last, m.index) });
    segs.push({ kind: 'ref', n: Number(m[1]) });
    last = m.index + m[0].length;
  }
  if (last < text.length) segs.push({ kind: 'text', text: text.slice(last) });
  return segs;
}
