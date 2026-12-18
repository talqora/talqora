// 通用下拉选择组件测试：鼠标选择、键盘导航、Esc/外部点击关闭、disabled、空态、选中态。
import { describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { renderWithProviders, screen } from '@/test/render';
import Select from './index';
import type { SelectOption } from './index';

const options: SelectOption<string>[] = [
  { value: 'a', label: '选项 A', description: '描述 A' },
  { value: 'b', label: '选项 B' },
  { value: 'c', label: '选项 C', disabled: true },
];

function renderSelect(props?: Partial<Parameters<typeof Select<string>>[0]>) {
  return renderWithProviders(
    <Select<string>
      options={options}
      value="a"
      onChange={vi.fn()}
      placeholder="请选择"
      testId="demo-select"
      {...props}
    />,
  );
}

describe('<Select>', () => {
  it('点击触发器打开菜单，点击选项触发 onChange 并关闭', async () => {
    const change = vi.fn();
    const user = userEvent.setup();
    renderSelect({ onChange: change });

    const trigger = screen.getByTestId('demo-select');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveTextContent('选项 A');

    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('demo-select-menu')).toBeInTheDocument();
    expect(screen.getByTestId('demo-select-option-a')).toHaveAttribute('aria-selected', 'true');

    await user.click(screen.getByTestId('demo-select-option-b'));
    expect(change).toHaveBeenCalledWith('b');
    expect(screen.queryByTestId('demo-select-menu')).not.toBeInTheDocument();
  });

  it('选中态显示对勾(aria-selected)', async () => {
    const user = userEvent.setup();
    renderSelect({ value: 'b' });
    await user.click(screen.getByTestId('demo-select'));
    expect(screen.getByTestId('demo-select-option-b')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('demo-select-option-a')).toHaveAttribute('aria-selected', 'false');
  });

  it('键盘导航：ArrowDown/ArrowUp/Enter 选择', async () => {
    const change = vi.fn();
    const user = userEvent.setup();
    renderSelect({ onChange: change });

    const trigger = screen.getByTestId('demo-select');
    trigger.focus();
    // 打开
    await user.keyboard('{ArrowDown}');
    expect(screen.getByTestId('demo-select-menu')).toBeInTheDocument();

    // 高亮下一项(a → b)
    await user.keyboard('{ArrowDown}');
    // 再次下移跳过禁用项 c 后循环?  从 b 到 c 是禁用,findEnabled 会返回 -1 → 保持
    // 这里直接选择当前高亮 b
    await user.keyboard('{Enter}');
    expect(change).toHaveBeenCalledWith('b');
    expect(screen.queryByTestId('demo-select-menu')).not.toBeInTheDocument();
  });

  it('键盘导航：ArrowUp 选择上一项', async () => {
    const change = vi.fn();
    const user = userEvent.setup();
    renderSelect({ value: 'b', onChange: change });

    const trigger = screen.getByTestId('demo-select');
    trigger.focus();
    await user.keyboard('{ArrowDown}');
    await user.keyboard('{ArrowUp}');
    await user.keyboard('{Enter}');
    expect(change).toHaveBeenCalledWith('a');
  });

  it('按 Esc 关闭菜单', async () => {
    const user = userEvent.setup();
    renderSelect();
    const trigger = screen.getByTestId('demo-select');
    await user.click(trigger);
    expect(screen.getByTestId('demo-select-menu')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('demo-select-menu')).not.toBeInTheDocument();
  });

  it('点击外部遮罩关闭菜单', async () => {
    const user = userEvent.setup();
    renderSelect();
    const trigger = screen.getByTestId('demo-select');
    await user.click(trigger);
    expect(screen.getByTestId('demo-select-menu')).toBeInTheDocument();
    await user.click(screen.getByTestId('demo-select-overlay'));
    expect(screen.queryByTestId('demo-select-menu')).not.toBeInTheDocument();
  });

  it('disabled 时不可打开', async () => {
    const user = userEvent.setup();
    renderSelect({ disabled: true });
    const trigger = screen.getByTestId('demo-select');
    expect(trigger).toHaveAttribute('aria-disabled', 'true');
    await user.click(trigger);
    expect(screen.queryByTestId('demo-select-menu')).not.toBeInTheDocument();
  });

  it('空选项显示空态文案', async () => {
    const user = userEvent.setup();
    renderSelect({ options: [], value: null, emptyText: '没有可选' });
    await user.click(screen.getByTestId('demo-select'));
    expect(screen.getByTestId('demo-select-empty')).toHaveTextContent('没有可选');
  });
});
