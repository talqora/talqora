import { describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_AVATAR_URL, resolveAgentAvatar } from './agentAvatar';

describe('resolveAgentAvatar', () => {
  it('空值回退 COS 默认头像', () => {
    expect(resolveAgentAvatar('')).toBe(DEFAULT_AGENT_AVATAR_URL);
    expect(resolveAgentAvatar(null)).toBe(DEFAULT_AGENT_AVATAR_URL);
    expect(resolveAgentAvatar(undefined)).toBe(DEFAULT_AGENT_AVATAR_URL);
    expect(resolveAgentAvatar('   ')).toBe(DEFAULT_AGENT_AVATAR_URL);
  });

  it('旧 emoji 或非 URL 文本回退默认头像', () => {
    expect(resolveAgentAvatar('🤖')).toBe(DEFAULT_AGENT_AVATAR_URL);
    expect(resolveAgentAvatar('📚')).toBe(DEFAULT_AGENT_AVATAR_URL);
    expect(resolveAgentAvatar('机器人')).toBe(DEFAULT_AGENT_AVATAR_URL);
  });

  it('绝对 URL 原样返回', () => {
    const url = 'https://talqora-biz-1374053421.cos.ap-nanjing.myqcloud.com/uploads/202612/a.jpg';
    expect(resolveAgentAvatar(url)).toBe(url);
    expect(resolveAgentAvatar(`  ${url}  `)).toBe(url);
  });

  it('相对路径转换为服务端地址', () => {
    expect(resolveAgentAvatar('/uploads/202612/a.jpg')).toMatch(/\/uploads\/202612\/a\.jpg$/);
    expect(resolveAgentAvatar('/uploads/202612/a.jpg')).not.toBe('/uploads/202612/a.jpg');
  });

  it('data URL 原样返回', () => {
    const dataUrl = 'data:image/jpeg;base64,abc';
    expect(resolveAgentAvatar(dataUrl)).toBe(dataUrl);
  });
});
