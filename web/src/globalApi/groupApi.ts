import { get, post, put } from '@/utils/http';

export interface GroupMember {
  userId: number;
  username: string;
  nickname?: string | null;
  avatar?: string | null;
  role: string;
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

// 群智能助手:群主开关(bot 开启后以 agent_bot_<gid> 成员身份出现在群成员列表)
export const enableGroupAgent = (payload: { groupId: number; userId: number }) => {
  return post<{ botUserId: number; conversationId: string }, { groupId: number; userId: string }>(
    '/group/agent/enable',
    { groupId: payload.groupId, userId: String(payload.userId) },
  );
};

export const disableGroupAgent = (payload: { groupId: number; userId: number }) => {
  return post<{ botUserId: number; conversationId: string }, { groupId: number; userId: string }>(
    '/group/agent/disable',
    { groupId: payload.groupId, userId: String(payload.userId) },
  );
};

export interface GroupAgentStatus {
  enabled: boolean;
  botUserId?: number;
}

export const getGroupAgentStatus = (groupId: number) => {
  return get<GroupAgentStatus>('/group/agent/status', { params: { groupId } });
};
