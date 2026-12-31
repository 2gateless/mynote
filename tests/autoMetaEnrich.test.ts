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

    // 마크다운 이미지 URL만 길고 순수 본문 텍스트가 짧은 경우(200자 미만)에는 자동 보강하지 않아야 함
    expect(
      shouldRunConditionalAutoMetaEnrich({
        locked: false,
        keywords: '',
        summary: '',
        body: `사진 기록\n![이미지](https://firebasestorage.googleapis.com/v0/b/mynote-app.appspot.com/o/notes%2Fuser123%2F1700000000000_camera_very_long_filename_token_example_padding_1234567890.jpg?alt=media&token=abcdef01-2345-6789-abcd-ef0123456789)`,
      })
    ).toBe(false);
  });
});
