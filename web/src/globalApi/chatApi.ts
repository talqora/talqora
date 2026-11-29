import { get,post } from '@/utils/http';
import type { UserConversation, Conversation } from '@/globalType/chat';
import type { Message } from '@/globalType/message';
import type { ApiResponse } from '@/globalType/apiResponse';

// 获取用户会话列表
export const getUserConversationList = async (userId: number) => {
  const res = await get<UserConversation[]>(`/user/userConversations?userId=${userId}`);
  return res;
};

// 获取会话列表
// 注： 不同浏览器中axios对params参数的序列化方式不同，chrome会自动省略空参数（空数组）
export const getConversationList = async (userConversations: UserConversation[]) => {
  // 性能优化：提取userConversations的conversation_id转换成id数组，减少请求参数大小
  const userConversationIds = userConversations.map(conversation => conversation.conversationId);
  const res = await get<Record<string, Conversation>>(`/user/conversations`, { params: { userConversationIds: JSON.stringify(userConversationIds) } });
  return res;
};

// 获取会话消息
// 服务端(报告问题03 修复后)三种形态:
//  - 不传参:最近 50 条,升序,附 hasMore / beforeSeq(首屏与「向上翻历史」都用它);
//  - beforeSeq:再往前一页,返回 seq DESC(调用方反转成升序后 prepend);
//  - all:兼容旧「一次要全部」的调用,服务端仍硬上限 2000 条。
export type MessagesPage = ApiResponse<Message[]> & { hasMore?: boolean; beforeSeq?: number };

export const getConversationMessages = async (
  conversationId: string,
  opts?: { beforeSeq?: number; limit?: number; all?: boolean },
): Promise<MessagesPage> => {
  const qs = new URLSearchParams({ conversationId });
  if (opts?.beforeSeq) qs.set('beforeSeq', String(opts.beforeSeq));
  if (opts?.limit) qs.set('limit', String(opts.limit));
  if (opts?.all) qs.set('all', '1');
  const res = await get<Message[]>(`/user/messages?${qs.toString()}`);
  return res;
};

// 更新会话时间（用于点击发送消息后保证对话渲染在最前面
// 注：设计为用户可以单向删除会话记录，存在好友但未必有会话记录,可能需要创建会话记录
// 不过无需担心，组件调用时使用了双方的id拼接了conversation_id
export const updateConversationTime = async ({conversationId, userId}: {conversationId: string, userId: number}) => {
  const res = await post<void>(`/user/updateConversationTime`, { conversationId, userId });
  return res;
};

// 获取最后一条消息
export const getLastMessage = async (userConversations: UserConversation[]) => {
  const userConversationIds = userConversations.map(conversation => conversation.conversationId);
  const res = await get<Record<string, Message>>(`/user/lastMessages`, { params: { userConversationIds: JSON.stringify(userConversationIds) } });
  return res;
};

// 增量补拉会话消息(seq > since,升序,最多 200 条/页)。
// 回前台 resync 用:补齐后台期间错过的消息(receiveMessage 实时帧丢失的兜底)。
export const syncMessages = async (
  conversationId: string,
  since: number,
  device: string,
  limit = 200,
): Promise<{ messages: Message[]; hasMore: boolean }> => {
  const qs = new URLSearchParams({ conv: conversationId, since: String(Math.max(0, since)), device, limit: String(limit) });
  const res = await get<{ messages: Message[]; hasMore?: boolean }>(`/user/sync?${qs.toString()}`);
  return { messages: res.data?.messages ?? [], hasMore: Boolean(res.data?.hasMore) };
};
