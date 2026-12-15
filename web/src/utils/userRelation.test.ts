import { describe, expect, it } from 'vitest';
import { isFriendRelation, resolveUserRelation } from './userRelation';

describe('resolveUserRelation', () => {
  const base = { isSelf: false, isBot: false, hasAcceptedFriend: false, requestStatus: null };

  it('本人优先于一切关系', () => {
    expect(resolveUserRelation({ ...base, isSelf: true, hasAcceptedFriend: true })).toBe('self');
  });

  it('Agent 不走好友关系', () => {
    expect(resolveUserRelation({ ...base, isBot: true, hasAcceptedFriend: true })).toBe('agent');
    expect(resolveUserRelation({ ...base, isBot: true, requestStatus: 'pending' })).toBe('agent');
  });

  it('已接受好友关系优先于申请状态', () => {
    expect(resolveUserRelation({ ...base, hasAcceptedFriend: true })).toBe('friend');
    expect(resolveUserRelation({ ...base, requestStatus: 'accepted' })).toBe('friend');
    expect(resolveUserRelation({ ...base, hasAcceptedFriend: true, requestStatus: 'sent' })).toBe('friend');
  });

  it('区分申请中/对方申请/被拒绝/陌生人', () => {
    expect(resolveUserRelation({ ...base, requestStatus: 'sent' })).toBe('pending_out');
    expect(resolveUserRelation({ ...base, requestStatus: 'pending' })).toBe('pending_in');
    expect(resolveUserRelation({ ...base, requestStatus: 'blocked' })).toBe('blocked');
    expect(resolveUserRelation({ ...base, requestStatus: undefined })).toBe('stranger');
  });

  it('isFriendRelation 只认 friend', () => {
    expect(isFriendRelation('friend')).toBe(true);
    expect(isFriendRelation('self')).toBe(false);
    expect(isFriendRelation('pending_in')).toBe(false);
  });
});
