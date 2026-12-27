import { describe, expect, it } from 'vitest';
import { shouldRunConditionalAutoMetaEnrich } from '../src/ui/noteModal';

describe('저장 시 조건부 자동 태깅/요약 실행 조건', () => {
  const longBody = '가'.repeat(200);

  it('비잠금 + 본문 200자 이상 + 키워드·요약 모두 비어 있을 때만 true를 반환한다', () => {
    expect(
      shouldRunConditionalAutoMetaEnrich({
        locked: false,
        keywords: '',
        summary: '',
        body: longBody,
      })
    ).toBe(true);
  });

  it('잠금 메모, 기존 키워드/요약 존재, 200자 미만 본문에서는 false를 반환한다', () => {
    expect(
      shouldRunConditionalAutoMetaEnrich({
        locked: true,
        keywords: '',
        summary: '',
        body: longBody,
      })
    ).toBe(false);

    expect(
      shouldRunConditionalAutoMetaEnrich({
        locked: false,
        keywords: '청도반시',
        summary: '',
        body: longBody,
      })
    ).toBe(false);

    expect(
      shouldRunConditionalAutoMetaEnrich({
        locked: false,
        keywords: '',
        summary: '이미 요약 있음',
        body: longBody,
      })
    ).toBe(false);

    expect(
      shouldRunConditionalAutoMetaEnrich({
        locked: false,
        keywords: '',
        summary: '',
        body: '가'.repeat(199),
      })
    ).toBe(false);
  });
});
