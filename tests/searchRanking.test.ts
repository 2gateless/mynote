import { describe, expect, it } from 'vitest';
import { hasExactKeywordToken, hasExactTitleWord } from '../src/ui/search';

describe('한글 1글자·단독 키워드 검색 순위 헬퍼', () => {
  it('hasExactKeywordToken은 쉼표로 구분된 단독 키워드 정확 일치만 true를 반환한다', () => {
    expect(hasExactKeywordToken('청도반시, 감, 홍시', '감')).toBe(true);
    expect(hasExactKeywordToken('감', '감')).toBe(true);
    expect(hasExactKeywordToken('단감, 대봉감, 홍시', '감')).toBe(false);
    expect(hasExactKeywordToken('AI, React, TypeScript', 'ai')).toBe(true);
    expect(hasExactKeywordToken('', '감')).toBe(false);
    expect(hasExactKeywordToken(undefined, '감')).toBe(false);
  });

  it('hasExactTitleWord는 공백·구두점으로 구분된 단독 어절 정확 일치만 true를 반환한다', () => {
    expect(hasExactTitleWord('청도 감 고르는 법', '감')).toBe(true);
    expect(hasExactTitleWord('감, 대추, 배', '감')).toBe(true);
    expect(hasExactTitleWord('감(청도반시)', '감')).toBe(true);
    expect(hasExactTitleWord('감-보관법', '감')).toBe(true);
    expect(hasExactTitleWord('감|홍시 비교', '감')).toBe(true);
    expect(hasExactTitleWord('<감> 영양성분', '감')).toBe(true);
    expect(hasExactTitleWord('React 학습 노트', 'react')).toBe(true);
    expect(hasExactTitleWord('감기약 복용법', '감')).toBe(false);
    expect(hasExactTitleWord('감사합니다', '감')).toBe(false);
    expect(hasExactTitleWord('', '감')).toBe(false);
  });
});
