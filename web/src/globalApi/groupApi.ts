import { get, post, put } from '@/utils/http';

export interface GroupMember {
  userId: number;
  username: string;
  nickname?: string | null;
  avatar?: string | null;
  role: string;
  // biz /group/info 新增:成员类型(真人 user / Agent bot)与对应 agentId
  type?: 'user' | 'bot';
  agentId?: number | null;
}

export interface GroupInfo {
  id: number;
  name: string;
  avatar?: string | null;
  ownerId: number;
  memberCount: number;
  members: GroupMember[];
}

export interface CreateGroupResult {
  groupId: number;
  conversationId: string;
}

// 建群:name 可空(后端默认「群聊(N)」)
export const createGroup = (userId: number, memberIds: number[], name = '') => {
  return post<CreateGroupResult, { userId: string; memberIds: number[]; name: string }>('/group/create', {
    userId: String(userId),
    memberIds,
    name,
  });
};

export const getGroupInfo = (groupId: number) => {
  return get<GroupInfo>('/group/info', { params: { groupId } });
};

export const renameGroup = (payload: { userId: number; groupId: number; name: string }) => {
  return put<void, { userId: string; groupId: number; name: string }>('/group/rename', {
    userId: String(payload.userId),
    groupId: payload.groupId,
    name: payload.name,
  });
};

export const setGroupNickname = (payload: { userId: number; groupId: number; nickname: string }) => {
  return put<void, { userId: string; groupId: number; nickname: string }>('/group/nickname', {
    userId: String(payload.userId),
    groupId: payload.groupId,
    nickname: payload.nickname,
  });
};

export const addGroupMembers = (payload: { userId: number; groupId: number; memberIds: number[] }) => {
  return post<void, { userId: string; groupId: number; memberIds: number[] }>('/group/addMembers', {
    userId: String(payload.userId),
    groupId: payload.groupId,
    memberIds: payload.memberIds,
  });
};

// ── 群内 Agent(用户自建 Agent 邀请进群)────────────────────────────
export interface GroupAgent {
  agentId: number;
  botUserId: number;
  name: string;
  avatar?: string | null;
  ownerName?: string | null;
  ownerUserId?: number | null;
}

// 邀请自己的 Agent 进群(任意群成员可邀请自己的 Agent;后端强校验归属与成员关系)
export const inviteGroupAgent = (payload: { groupId: number; agentId: number }) => {
  return post<{ botUserId: number; conversationId: string }, { groupId: number; agentId: number }>(
    '/group/agents/invite',
    payload,
  );
};

// 移出群内 Agent:群主可移出任意 Agent,Agent 所有者可移出自己的 Agent
export const removeGroupAgent = (payload: { groupId: number; agentId?: number; botUserId?: number }) => {
  return post<void, { groupId: number; agentId?: number; botUserId?: number }>(
    '/group/agents/remove',
    payload,
  );
};

export const listGroupAgents = (groupId: number) => {
  return get<GroupAgent[]>('/group/agents', { params: { groupId } });
};
