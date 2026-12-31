/// <reference types="vite/client" />
import { describe, it, expect, vi } from 'vitest';
import indexHtml from '../index.html?raw';
import rulesText from '../firestore.rules?raw';

vi.mock('../src/services/firebase', () => ({
  db: {},
  auth: {},
  app: {},
}));

import {
  CATEGORIES,
  getNoteCategories,
  getNoteTags,
  toIndexItem,
  splitNotesIntoIndexShards,
  parseBackupNotesJson,
  NoteConflictError
} from '../src/services/database';
import { collectImagePaths } from '../src/utils/imagePaths';

describe('database 및 imagePaths 헬퍼', () => {
  it('getNoteCategories는 복수 categories와 구버전 단일 category를 안전하게 정규화해야 한다', () => {
    expect(getNoteCategories(null)).toEqual([]);
    expect(getNoteCategories({ category: 'memory' })).toEqual(['memory']);
    expect(getNoteCategories({ categories: ['memory', 'ref_science', 'memory', 'invalid_cat'] })).toEqual([
      'memory',
      'ref_science',
    ]);
  });

  it('getNoteTags는 중복·빈 문자열을 제거하고 카테고리별 레거시 태그(문학, 기타)만 정확히 정규화해야 한다', () => {
    expect(getNoteTags(null)).toEqual([]);
    expect(getNoteTags({ tag: ' 물리 ' })).toEqual(['물리']);
    expect(getNoteTags({ tags: ['물리', '', '  ', '화학', '물리'] })).toEqual(['물리', '화학']);
    expect(getNoteTags({ category: 'ref_art', tag: '문학' })).toEqual(['문학/철학']);
    expect(getNoteTags({ category: 'ref_art', tags: ['문학', '미술', '문학/철학'] })).toEqual(['문학/철학', '미술']);
    expect(getNoteTags({ category: 'ref_art', tag: '기타' })).toEqual(['언어/미학/책']);
    expect(getNoteTags({ categories: ['it_history', 'ref_art'], tags: ['IT', '기타'] })).toEqual(['IT', '언어/미학/책']);
    expect(getNoteTags({ category: 'nature', tags: ['새', '기타'] })).toEqual(['새', '동/식물(포괄)']);
    expect(getNoteTags({ categories: ['it_history', 'nature'], tags: ['IT', '기타'] })).toEqual(['IT', '동/식물(포괄)']);
    expect(getNoteTags({ category: 'ref_science', tag: '기타' })).toEqual(['과학일반']);
    expect(getNoteTags({ categories: ['it_history', 'ref_science'], tags: ['IT', '기타'] })).toEqual(['IT', '과학일반']);
    // 좋은글/건강/기타 카테고리의 '기타'는 그대로 유지되어야 함
    expect(getNoteTags({ category: 'ref_others', tag: '기타' })).toEqual(['기타']);
  });

  it('collectImagePaths는 첨부 이미지와 본문 인라인 Firebase Storage URL을 모두 추출해야 한다', () => {
    const paths = collectImagePaths({
      images: [{ url: 'https://example.com/a.jpg', path: 'notes/u1/a.jpg' }],
      body: '본문 ![img](https://firebasestorage.googleapis.com/v0/b/mynote/o/notes%2F1.jpg?alt=media)',
    });
    expect(paths).toEqual([
      'notes/u1/a.jpg',
      'https://firebasestorage.googleapis.com/v0/b/mynote/o/notes%2F1.jpg?alt=media',
    ]);
  });

  it('toIndexItem은 본문 200자 이후의 위키 링크까지 links에 포함하고 잠금 메모는 비워야 한다', () => {
    const longBody = `${'내용 '.repeat(120)} 끝부분 참조 [[깊은 메모]]`;
    const normalIdx = toIndexItem('n1', { title: '일반', category: 'memory', body: longBody, locked: false });
    expect(normalIdx.snippet.length).toBe(200);
    expect(normalIdx.links).toContain('깊은 메모');

    const lockedIdx = toIndexItem('n2', { title: '잠금', category: 'memory', body: longBody, locked: true });
    expect(lockedIdx.snippet).toBe('');
    expect(lockedIdx.links).toEqual([]);
  });

  it('splitNotesIntoIndexShards는 지정된 최대 개수 초과 시 오버플로우 샤드로 안전하게 분할해야 한다', () => {
    const sampleItems = Array.from({ length: 5 }, (_, i) =>
      toIndexItem(`id_${i}`, { title: `메모 ${i}`, category: 'memory', body: '본문' })
    );
    const shards = splitNotesIntoIndexShards(sampleItems, 2);
    expect(shards.length).toBe(3);
    expect(shards[0].length).toBe(2);
    expect(shards[1].length).toBe(2);
    expect(shards[2].length).toBe(1);
    expect(splitNotesIntoIndexShards([])).toEqual([[]]);
  });

  it('parseBackupNotesJson은 인앱 배열 백업과 관리자 스크립트 객체 맵 백업을 모두 정규화해 파싱해야 한다', () => {
    const inAppJson = JSON.stringify({
      app: 'MyNote',
      notes: [
        {
          id: 'note_1',
          title: '수메르 메모',
          categories: ['it_history'],
          tags: ['국가/역사/문화'],
          createdAtMs: 1700000000000,
          updatedAtMs: 1700000050000,
          pinned: true,
          body: '본문 내용',
        },
      ],
    });
    const parsedA = parseBackupNotesJson(inAppJson);
    expect(parsedA.length).toBe(1);
    expect(parsedA[0].id).toBe('note_1');
    expect(parsedA[0].category).toBe('it_history');
    expect(parsedA[0].createdAtMs).toBe(1700000000000);
    expect(parsedA[0].pinned).toBe(true);

    const adminCliJson = JSON.stringify({
      notes: {
        doc_abc: {
          title: '레거시 카테고리 메모',
          category: 'unknown_old_cat',
          createdAt: { _seconds: 1700000, _nanoseconds: 0 },
          body: '관리자 백업 본문',
        },
      },
    });
    const parsedB = parseBackupNotesJson(adminCliJson);
    expect(parsedB.length).toBe(1);
    expect(parsedB[0].id).toBe('doc_abc');
    expect(parsedB[0].category).toBe('ref_others');
    expect(parsedB[0].createdAtMs).toBe(1700000000);

    const err = new NoteConflictError({ id: 'note_1', title: '서버 최신본' }, 1700000099000);
    expect(err.name).toBe('NoteConflictError');
    expect(err.serverUpdatedMs).toBe(1700000099000);

    // firestore.rules 스키마 상한(title <= 200자, tag <= 100자) 준수 검증
    const overLimitJson = JSON.stringify({
      notes: [
        {
          id: 'note_long',
          title: '가'.repeat(350),
          category: 'memory',
          tags: ['태그'.repeat(80)],
          body: '본문',
        },
      ],
    });
    const parsedLong = parseBackupNotesJson(overLimitJson);
    expect(parsedLong[0].title.length).toBe(200);
    expect(parsedLong[0].tags[0].length).toBe(100);
    expect(parsedLong[0].tag?.length).toBe(100);
  });

  it('CATEGORIES 키 목록이 index.html과 firestore.rules(isNoteIndexOwner)와 정확히 일치해야 한다', () => {
    const expectedCats = Object.keys(CATEGORIES);

    const dataCatMatches = Array.from(indexHtml.matchAll(/class="folder-row"\s+data-cat="([^"]+)"/g)).map(m => m[1]);
    expect(dataCatMatches).toEqual(expectedCats);

    const inlineCatsMatch = indexHtml.match(/var\s+cats\s*=\s*\[([^\]]+)\]/);
    expect(inlineCatsMatch).not.toBeNull();
    const inlineCats = inlineCatsMatch![1]
      .split(',')
      .map(s => s.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean);
    expect(inlineCats).toEqual(expectedCats);

    const rulesCatsMatch = rulesText.match(/request\.auth\.uid\s*\+\s*'_\(([^)]+)\)\(__s/);
    expect(rulesCatsMatch).not.toBeNull();
    expect(rulesCatsMatch![1].split('|')).toEqual(expectedCats);
  });
});
