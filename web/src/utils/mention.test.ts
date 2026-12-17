import { describe, expect, it } from 'vitest';
import {
  adjustMentionRangesOnTextChange,
  applyPickedMention,
  buildMentionSegments,
  mentionUserIds,
  prepareMentionRangesForSend,
  type MentionRange,
} from './mention';

describe('结构化 mention 范围工具', () => {
  it('选择候选时登记 range 并替换查询片段', () => {
    const picked = applyPickedMention('你好 @涂', 3, 10301, '涂将', []);
    expect(picked).not.toBeNull();
    expect(picked!.text).toBe('你好 @涂将 ');
    expect(picked!.ranges).toEqual([
      { userId: 10301, start: 3, end: 6, displayName: '涂将' },
    ]);
  });

  it('在文首/中间插入或删除内容时保持后续 range 偏移正确', () => {
    const ranges: MentionRange[] = [{ userId: 7, start: 3, end: 6, displayName: '张三' }];
    const shifted = adjustMentionRangesOnTextChange('你好 @张三 在吗', '你好呀 @张三 在吗', ranges);
    expect(shifted).toEqual([{ userId: 7, start: 4, end: 7, displayName: '张三' }]);

    const deleted = adjustMentionRangesOnTextChange('你好呀 @张三 在吗', '你好 @张三 在吗', shifted);
    expect(deleted).toEqual(ranges);
  });

  it('编辑落在 mention 文本内部时该范围失效，不错误高亮', () => {
    const ranges: MentionRange[] = [{ userId: 7, start: 3, end: 6, displayName: '张三' }];
    const edited = adjustMentionRangesOnTextChange('你好 @张三', '你好 @张', ranges);
    expect(edited).toEqual([]);
  });

  it('手动输入的 @ 文本没有 range，不产生高亮片段', () => {
    const segments = buildMentionSegments('@涂将 手动输入的内容', null);
    expect(segments).toEqual([{ type: 'text', text: '@涂将 手动输入的内容' }]);
  });

  it('只高亮 extra.mentionRanges 指向的区间，其余 @ 文本保持普通', () => {
    const content = '@涂将 你好，@张三 也在';
    const extra = {
      mentionRanges: [{ userId: 10301, start: 0, end: 3, displayName: '涂将' }],
    };
    const segments = buildMentionSegments(content, extra);
    expect(segments).toEqual([
      { type: 'mention', text: '@涂将', userId: 10301, start: 0, end: 3 },
      { type: 'text', text: ' 你好，@张三 也在' },
    ]);
  });

  it('非法/越界/不以 @ 开头的范围被忽略，重叠区间去重', () => {
    const content = '@涂将 hi';
    expect(
      buildMentionSegments(content, {
        mentionRanges: [
          { userId: 1, start: 0, end: 99 },
          { userId: 2, start: 4, end: 6 }, // 不以 @ 开头
          { userId: 3, start: 0, end: 2 },
          { userId: 4, start: 1, end: 3 },
        ],
      }),
    ).toEqual([
      { type: 'mention', text: '@涂', userId: 3, start: 0, end: 2 },
      { type: 'text', text: '将 hi' },
    ]);
  });

  it('发送前按 trim 后正文裁剪范围，导出有效用户 id 去重', () => {
    const draft = '  @涂将 请问   ';
    const finalText = draft.trim();
    const ranges: MentionRange[] = [
      { userId: 10301, start: 2, end: 5, displayName: '涂将' },
    ];
    const prepared = prepareMentionRangesForSend(draft, finalText, ranges);
    expect(prepared).toEqual([
      { userId: 10301, start: 0, end: 3, displayName: '涂将' },
    ]);
    expect(mentionUserIds(prepared)).toEqual([10301]);
    expect(mentionUserIds([...prepared, ...prepared])).toEqual([10301]);
  });

  it('范围已脱离正文（如被删掉）时发送不携带 mention', () => {
    const prepared = prepareMentionRangesForSend('@涂将 ', '你好', [
      { userId: 10301, start: 0, end: 3 },
    ]);
    expect(prepared).toEqual([]);
  });
});
