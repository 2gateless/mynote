import { describe, it, expect } from 'vitest';
import {
  extractWikiLinkDetails,
  extractWikiLinkContextSnippet,
  findUnlinkedTitleMention,
  linkFirstUnlinkedMention
} from '../src/utils/formatter';
import {
  getBacklinksForNote,
  getBacklinkCountForNote,
  getOutboundLinksForBody,
  findUnlinkedMentionsForNote,
  invalidateBacklinkGraph
} from '../src/services/backlinks';
import { NoteIndexItem } from '../src/types';

describe('양방향 링크(Backlinks) 그래프 및 문맥 역추적 테스트', () => {
  const sampleNotes: NoteIndexItem[] = [
    {
      id: 'note_routine',
      title: '주간 운동 루틴',
      category: 'ref_others',
      tag: '건강',
      snippet: '월수금 상체, 화목 하체 분할 루틴 정리',
      links: [],
      locked: false,
      updatedAt: 1000 as any,
    },
    {
      id: 'note_log_1',
      title: '3월 운동 일지',
      category: 'memory',
      tag: '',
      snippet: '오늘부터 [[주간 운동 루틴]] 기준으로 스쿼트 무게를 5kg 증량했다.',
      links: ['주간 운동 루틴'],
      locked: false,
      updatedAt: 2000 as any,
    },
    {
      id: 'note_log_2',
      title: '하반기 체력 관리',
      category: 'ref_others',
      tag: '건강',
      snippet: '식단 조절과 함께 본문 하단에 링크를 기록함',
      links: ['id:note_routine', '주간 운동 루틴'],
      locked: false,
      updatedAt: 3000 as any,
    },
    {
      id: 'note_locked_ref',
      title: '비밀 일기',
      category: 'family',
      tag: 'private',
      snippet: '',
      links: ['주간 운동 루틴'],
      locked: true,
      updatedAt: 4000 as any,
    },
    {
      id: 'note_unlinked',
      title: '주말 회고',
      category: 'memory',
      tag: '',
      snippet: '이번 주에는 주간 운동 루틴을 하루도 빠짐없이 실천해서 뿌듯했다.',
      links: [],
      locked: false,
      updatedAt: 2500 as any,
    },
  ];

  it('getBacklinksForNote 및 getBacklinkCountForNote는 잠금 메모를 제외하고 최신순 역참조 메모를 O(1)로 반환해야 한다', () => {
    invalidateBacklinkGraph();
    const target = { id: 'note_routine', title: '주간 운동 루틴' };

    expect(getBacklinkCountForNote(target, sampleNotes)).toBe(2);
    const backlinks = getBacklinksForNote(target, sampleNotes);
    expect(backlinks.map(n => n.id)).toEqual(['note_log_2', 'note_log_1']);
  });

  it('extractWikiLinkContextSnippet은 [[대상 메모]]가 언급된 주변 문맥을 정확히 발췌해야 한다', () => {
    const longBody =
      '앞부분 다른 이야기입니다. '.repeat(15) +
      '여기서 핵심적으로 [[주간 운동 루틴]]을 참고하여 하체 스트레칭 15분을 추가했습니다. ' +
      '뒷부분 마무리 문장입니다. '.repeat(10);

    const snippet = extractWikiLinkContextSnippet(longBody, '주간 운동 루틴', 'note_routine', 90);
    expect(snippet).toContain('[[주간 운동 루틴]]');
    expect(snippet).toContain('하체 스트레칭');
  });

  it('extractWikiLinkDetails 및 getOutboundLinksForBody는 연결된 메모와 아직 없는 미작성 링크를 구분해야 한다', () => {
    const body = '참고: [[주간 운동 루틴]] 그리고 앞으로 작성할 [[식단 보충제 가이드]] 및 코드블록 `[[무시될링크]]`';
    const details = extractWikiLinkDetails(body);
    expect(details.map(d => d.label)).toEqual(['주간 운동 루틴', '식단 보충제 가이드']);

    const outbound = getOutboundLinksForBody(body, 'note_log_1', sampleNotes, null);
    expect(outbound.length).toBe(2);
    expect(outbound[0].resolvedNote?.id).toBe('note_routine');
    expect(outbound[1].resolvedNote).toBeNull();
    expect(outbound[1].label).toBe('식단 보충제 가이드');
  });

  it('findUnlinkedTitleMention 및 findUnlinkedMentionsForNote는 이미 [[연결된]] 링크와 코드블록을 제외하고 순수 텍스트 언급만 역추적해야 한다', async () => {
    // 이미 [[...]]로 연결된 경우 false
    expect(
      findUnlinkedTitleMention('오늘은 [[주간 운동 루틴]]대로 운동함', '주간 운동 루틴').matched
    ).toBe(false);

    // 코드 블록 내부에 있는 경우 false
    expect(
      findUnlinkedTitleMention('`주간 운동 루틴` 코드 예시', '주간 운동 루틴').matched
    ).toBe(false);

    // 일반 본문 텍스트 언급은 true 및 문맥 반환
    const hit = findUnlinkedTitleMention('이번 달 목표는 주간 운동 루틴을 꾸준히 지키는 것이다.', '주간 운동 루틴');
    expect(hit.matched).toBe(true);
    expect(hit.snippet).toContain('주간 운동 루틴');

    const alreadyLinked = new Set(
      getBacklinksForNote({ id: 'note_routine', title: '주간 운동 루틴' }, sampleNotes).map(n => n.id)
    );
    const mentions = await findUnlinkedMentionsForNote({
      targetId: 'note_routine',
      targetTitle: '주간 운동 루틴',
      allNotes: sampleNotes,
      alreadyLinkedIds: alreadyLinked,
      getBodyOrSnippet: (item) => item.snippet || '',
    });
    expect(mentions.map(m => m.note.id)).toEqual(['note_unlinked']);
  });

  it('linkFirstUnlinkedMention은 코드 블록·URL·기존 [[위키 링크]]를 보존하면서 첫 비연결 언급만 [[제목]]으로 변환해야 한다', () => {
    const original =
      '코드 `주간 운동 루틴`과 기존 [[주간 운동 루틴]]은 건드리지 않고, 본문의 주간 운동 루틴 텍스트만 연결합니다.';
    const res = linkFirstUnlinkedMention(original, '주간 운동 루틴');
    expect(res.changed).toBe(true);
    expect(res.body).toBe(
      '코드 `주간 운동 루틴`과 기존 [[주간 운동 루틴]]은 건드리지 않고, 본문의 [[주간 운동 루틴]] 텍스트만 연결합니다.'
    );
  });

  it('invalidateBacklinkGraph 이후 새 allNotes 참조로 정방향 링크 맵이 즉시 갱신되어야 한다', () => {
    const baseNotes = [...sampleNotes];
    const before = getOutboundLinksForBody('[[새로 추가된 메모]] 참고', 'note_1', baseNotes);
    expect(before[0]?.resolvedNote).toBeNull();

    const updatedNotes: NoteIndexItem[] = [
      ...baseNotes,
      {
        id: 'note_new',
        title: '새로 추가된 메모',
        category: 'ref_others',
        categories: ['ref_others'],
        tag: '',
        tags: [],
        snippet: '',
        keywords: '',
        links: [],
        createdAt: null,
        updatedAt: null,
        pinned: false,
        locked: false,
      },
    ];
    invalidateBacklinkGraph();
    const after = getOutboundLinksForBody('[[새로 추가된 메모]] 참고', 'note_1', updatedNotes);
    expect(after[0]?.resolvedNote?.id).toBe('note_new');
  });
});
