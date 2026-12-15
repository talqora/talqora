// 用户详情页关系口径：把「是否本人/是否 Agent/已接受好友/好友申请状态」收敛成单一展示状态。
export type UserRelation =
  | 'self'
  | 'agent'
  | 'friend'
  | 'pending_out'
  | 'pending_in'
  | 'blocked'
  | 'stranger';

export interface RelationInput {
  isSelf: boolean;
  isBot: boolean;
  hasAcceptedFriend: boolean;
  requestStatus?: string | null;
}

export function resolveUserRelation({
  isSelf,
  isBot,
  hasAcceptedFriend,
  requestStatus,
}: RelationInput): UserRelation {
  if (isSelf) return 'self';
  if (isBot) return 'agent';
  if (hasAcceptedFriend || requestStatus === 'accepted') return 'friend';
  if (requestStatus === 'sent') return 'pending_out';
  if (requestStatus === 'pending') return 'pending_in';
  if (requestStatus === 'blocked') return 'blocked';
  return 'stranger';
}

export function isFriendRelation(relation: UserRelation): boolean {
  return relation === 'friend';
}
