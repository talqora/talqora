import { describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { renderWithProviders, screen } from '@/test/render';
import ChatAvatar from './index';
import { DEFAULT_AGENT_AVATAR_URL } from '@/utils/agentAvatar';

describe('<ChatAvatar>', () => {
  it('真人头像：展示图片；无回调时不渲染按钮', () => {
    renderWithProviders(
      <ChatAvatar user={{ userId: 7, username: 'alice', avatar: '' }} />,
    );
    expect(screen.getByTestId('chat-avatar').tagName).toBe('SPAN');
    const img = screen.getByRole('img', { name: 'alice' }) as HTMLImageElement;
    expect(img.getAttribute('src')).toContain('defaultAvatar');
  });

  it('Agent 头像：空头像回退 COS 默认 Agent 头像', () => {
    renderWithProviders(
      <ChatAvatar user={{ userId: 88, username: 'bot', type: 'bot', avatar: '🤖' }} />,
    );
    const img = screen.getByRole('img', { name: 'bot' }) as HTMLImageElement;
    expect(img.getAttribute('src')).toBe(DEFAULT_AGENT_AVATAR_URL);
  });

  it('点击头像回调完整用户对象，供群聊/私聊统一进入详情页', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    const target = {
      userId: 9,
      username: 'bob',
      nickname: '小波',
      avatar: '/uploads/a.jpg',
      type: 'user' as const,
    };
    renderWithProviders(<ChatAvatar user={target} onClick={onClick} />);
    await user.click(screen.getByTestId('chat-avatar'));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onClick.mock.calls[0][0]).toMatchObject({
      userId: 9,
      username: 'bob',
      nickname: '小波',
    });
    expect(screen.getByTestId('chat-avatar').getAttribute('data-avatar-type')).toBe('user');
  });
});
