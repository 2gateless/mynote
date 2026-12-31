import { describe, it, expect, vi } from 'vitest';

vi.mock('dompurify', () => ({
  default: {
    sanitize: (html: string) => html,
  },
}));

import {
  escHtml,
  toMillis,
  buildVideoEmbed,
  buildPdfDriveCard,
  buildPdfPreviewUrls,
  parseMarkdownBody,
  linkify,
  scoreKoreanTitleMatch,
  highlightKoreanTitleMatch,
  extractWikiLinks,
  replaceRenamedWikiLinks,
  findUnlinkedTitleMention,
  linkFirstUnlinkedMention,
  toggleMarkdownTaskAtIndex,
  computeMarkdownFormatEdit,
  computeMarkdownListContinuation,
  computeMarkdownListIndent,
  expandKoreanSearchQueryGroups,
  buildKwicSnippet
} from '../src/utils/formatter';

describe('formatter 유틸리티', () => {
  it('escHtml은 HTML 특수문자 및 따옴표를 모두 이스케이프해야 한다', () => {
    expect(escHtml(`<script>"alert('xss')" & </script>`)).toBe(
      '&lt;script&gt;&quot;alert(&#39;xss&#39;)&quot; &amp; &lt;/script&gt;'
    );
  });

  it('toMillis는 다양한 타임스탬프 형식을 밀리초로 변환해야 한다', () => {
    expect(toMillis(null)).toBe(0);
    expect(toMillis(1700000000000)).toBe(1700000000000);
    expect(toMillis(new Date(1700000000000))).toBe(1700000000000);
    expect(toMillis({ seconds: 1700 })).toBe(1700000);
    expect(toMillis({ _seconds: 1700 })).toBe(1700000);
    expect(toMillis({ toMillis: () => 123456 })).toBe(123456);
  });

  it('linkify는 URL을 안전한 새 탭 링크로 변환하고 일반 텍스트는 이스케이프해야 한다', () => {
    const res = linkify('참고: https://example.com/a?x=1&y=2 <test>');
    expect(res).toContain('<a href="https://example.com/a?x=1&amp;y=2" target="_blank" rel="noopener noreferrer"');
    expect(res).toContain('&lt;test&gt;');
  });

  it('buildVideoEmbed는 YouTube URL을 embed iframe으로 변환해야 한다', () => {
    const html = buildVideoEmbed('https://www.youtube.com/watch?v=dQw4w9WgXcQ', 0);
    expect(html).toContain('https://www.youtube.com/embed/dQw4w9WgXcQ?autoplay=1');
    expect(html).toContain('YouTube');
  });

  it('scoreKoreanTitleMatch는 한글 타이핑 중간 상태(초성·받침 전·연음 대기)에서도 끊김 없이 매칭해야 한다', () => {
    const title = '양자역학 정리 노트';
    // 타이핑 전 과정: ㅇ -> 야 -> 양 -> 양ㅈ -> 양자 -> 양장(양자역 입력 중) -> 양자여 -> 양자역 -> 양자역ㅎ -> 양자역학
    for (const step of ['ㅇ', '야', '양', '양ㅈ', '양자', '양장', '양자여', '양자역', '양자역ㅎ', '양자역하', '양자역학', 'ㅇㅈㅇㅎ']) {
      expect(scoreKoreanTitleMatch(title, step)).toBeGreaterThan(0);
    }
    expect(scoreKoreanTitleMatch(title, '전혀다른검색어')).toBe(0);

    // 겹받침 연음 중간 상태: '달가'를 치는 중 '닭'이 된 경우에도 매칭 유지
    expect(scoreKoreanTitleMatch('달가운 기억', '닭')).toBeGreaterThan(0);

    // 접두어 일치가 단순 포함보다 높은 점수를 받아야 함
    expect(scoreKoreanTitleMatch('메모 링크 가이드', '메모')).toBeGreaterThan(
      scoreKoreanTitleMatch('나의 메모장', '메모')
    );
  });

  it('highlightKoreanTitleMatch는 매칭된 구간을 안전하게 하이라이트하고 XSS를 방지해야 한다', () => {
    const hl = highlightKoreanTitleMatch('양자역학 <정리>', '양ㅈ');
    expect(hl).toContain('<mark class="search-hl">양자</mark>');
    expect(hl).toContain('&lt;정리&gt;');
  });

  it('parseMarkdownBody는 카카오TV embed/player/cliplink URL도 동영상 플레이어로 변환해야 한다', async () => {
    const html = await parseMarkdownBody('영상 보기: https://tv.kakao.com/embed/player/cliplink/123456789');
    expect(html).toContain('video-embed-wrap');
    expect(html).toContain('Kakao TV');
    expect(html).toContain('https://tv.kakao.com/embed/player/cliplink/123456789');
  });

  it('extractWikiLinks는 코드 블록을 제외하고 200자 이후의 [[제목]] 및 [[ID|제목]] 링크를 모두 추출해야 한다', () => {
    const longPrefix = '가'.repeat(300);
    const body = `${longPrefix}\n참고: [[양자역학 정리]] 그리고 [[note_abc12345|상대성이론]] \`[[코드내부무시]]\``;
    const links = extractWikiLinks(body);
    expect(links).toContain('양자역학 정리');
    expect(links).toContain('id:note_abc12345');
    expect(links).toContain('상대성이론');
    expect(links).not.toContain('코드내부무시');
  });

  it('replaceRenamedWikiLinks는 코드 블록과 사용자 지정 별칭·타 메모 ID 링크를 보존하고 대상 링크만 치환해야 한다', () => {
    const raw =
      '본문 [[기존 제목]] 및 [[note_12345678|기존 제목]] · 별칭 [[note_12345678|포자체]] · 타메모 [[other_99999999|기존 제목]] · `[[기존 제목]]` 유지';
    const res = replaceRenamedWikiLinks(raw, '기존 제목', '새 제목', 'note_12345678');
    expect(res.changed).toBe(true);
    expect(res.body).toBe(
      '본문 [[새 제목]] 및 [[note_12345678|새 제목]] · 별칭 [[note_12345678|포자체]] · 타메모 [[other_99999999|기존 제목]] · `[[기존 제목]]` 유지'
    );
  });

  it('toggleMarkdownTaskAtIndex는 본문에 MYNOTEPHCBTASK 리터럴과 코드 블록이 공존해도 코드 블록을 손상 없이 복원해야 한다', () => {
    const md = '설명 MYNOTEPHCBTASK 텍스트\n```\n- [ ] 코드\n```\n- [ ] 실제 할 일';
    const toggled = toggleMarkdownTaskAtIndex(md, 0, true);
    expect(toggled.changed).toBe(true);
    expect(toggled.body).toBe('설명 MYNOTEPHCBTASK 텍스트\n```\n- [ ] 코드\n```\n- [x] 실제 할 일');
  });

  it('findUnlinkedTitleMention은 linkFirstUnlinkedMention과 동일하게 ~~~ 코드·마크다운 링크·HTML 태그를 제외해야 한다', () => {
    const onlyProtected = [
      '~~~',
      '양자역학 코드 블록',
      '~~~',
      '[양자역학](https://example.com)',
      '<span data-title="양자역학">태그</span>',
    ].join('\n');
    expect(findUnlinkedTitleMention(onlyProtected, '양자역학').matched).toBe(false);
    expect(linkFirstUnlinkedMention(onlyProtected, '양자역학').changed).toBe(false);

    const withPlain = `${onlyProtected}\n일반 문단에서 양자역학을 언급합니다.`;
    expect(findUnlinkedTitleMention(withPlain, '양자역학').matched).toBe(true);
    const linked = linkFirstUnlinkedMention(withPlain, '양자역학');
    expect(linked.changed).toBe(true);
    expect(linked.body).toContain('일반 문단에서 [[양자역학]]을 언급합니다.');
  });

  it('parseMarkdownBody는 일반 화폐 표기($180에서 $210)를 수식으로 오변환하지 않고 원문을 보존해야 한다', async () => {
    const html = await parseMarkdownBody('주가가 $180에서 $210으로 상승했습니다.');
    expect(html).toContain('$180에서 $210으로 상승했습니다.');
    expect(html).not.toContain('katex');
  });

  it('parseMarkdownBody는 이미지 alt 속성 내부에 위키링크나 수식 기호가 있어도 태그 속성이 깨지지 않아야 한다', async () => {
    const html = await parseMarkdownBody('![참고 [[메모]]](https://example.com/test.jpg)');
    expect(html).toContain('<img');
    expect(html).toContain('alt="참고 [[메모]]"');
    expect(html).not.toContain('<button');
  });

  it('toggleMarkdownTaskAtIndex 및 interactiveTasks는 코드 블록 내 체크박스를 건너뛰고 정확한 항목만 토글해야 한다', async () => {
    const md = [
      '```md',
      '- [ ] 코드 블록 내부 예시',
      '```',
      '- [ ] 첫 번째 할 일',
      '- [x] 두 번째 완료된 일',
      '1. [ ] 번호형 할 일',
    ].join('\n');

    const html = await parseMarkdownBody(md, { interactiveTasks: true });
    expect(html).toContain('data-task-idx="0"');
    expect(html).toContain('data-task-idx="1"');
    expect(html).toContain('data-task-idx="2"');
    expect(html).not.toContain('data-task-idx="3"');

    const firstToggled = toggleMarkdownTaskAtIndex(md, 0);
    expect(firstToggled.changed).toBe(true);
    expect(firstToggled.checked).toBe(true);
    expect(firstToggled.body).toContain('- [ ] 코드 블록 내부 예시');
    expect(firstToggled.body).toContain('- [x] 첫 번째 할 일');

    const secondUnchecked = toggleMarkdownTaskAtIndex(firstToggled.body, 1, false);
    expect(secondUnchecked.changed).toBe(true);
    expect(secondUnchecked.checked).toBe(false);
    expect(secondUnchecked.body).toContain('- [ ] 두 번째 완료된 일');

    // 인용문 내부 체크리스트(> - [ ])도 인덱스가 밀리지 않고 정확히 토글되어야 함
    const quotedMd = '> - [ ] 인용 할 일\n- [ ] 일반 할 일';
    const quotedToggled = toggleMarkdownTaskAtIndex(quotedMd, 0, true);
    expect(quotedToggled.changed).toBe(true);
    expect(quotedToggled.body).toBe('> - [x] 인용 할 일\n- [ ] 일반 할 일');
  });

  it('computeMarkdownFormatEdit는 줄 가운데에 커서가 있어도 줄을 쪼개지 않고 줄 시작 접두사를 토글해야 한다', () => {
    // '우유 사기' 가운데(인덱스 3)에 커서를 두고 task 실행 -> 줄이 쪼개지지 않고 '- [ ] 우유 사기'
    const first = computeMarkdownFormatEdit('우유 사기', 3, 3, 'task');
    expect(first.replaceStart).toBe(0);
    expect(first.replaceEnd).toBe(5);
    expect(first.replacement).toBe('- [ ] 우유 사기');

    // 이미 체크리스트인 줄에서 다시 task를 누르면 접두사가 해제(토글)되어야 함
    const second = computeMarkdownFormatEdit('- [ ] 우유 사기', 8, 8, 'task');
    expect(second.replacement).toBe('우유 사기');

    // 다중 줄 선택 시 모든 줄에 일괄 적용되어야 함
    const multi = computeMarkdownFormatEdit('사과\n바나나', 0, 6, 'bullet');
    expect(multi.replacement).toBe('- 사과\n- 바나나');
  });

  it('computeMarkdownListContinuation 및 computeMarkdownListIndent는 목록 자동 이어쓰기·종료·들여쓰기를 처리해야 한다', () => {
    // 완료된 체크리스트 줄 끝에서 Enter -> 미완료(- [ ] ) 다음 줄 생성
    const contTask = computeMarkdownListContinuation('- [x] 첫 할 일', 11, 11);
    expect(contTask).not.toBeNull();
    expect(contTask!.replacement).toBe('\n- [ ] ');

    // 번호 목록 끝에서 Enter -> 번호 +1 증가
    const contNum = computeMarkdownListContinuation('  1. 첫 단계', 9, 9);
    expect(contNum).not.toBeNull();
    expect(contNum!.replacement).toBe('\n  2. ');

    // 빈 목록 항목에서 Enter -> 접두사를 지우고 목록 종료
    const exitEmpty = computeMarkdownListContinuation('- [ ] ', 6, 6);
    expect(exitEmpty).not.toBeNull();
    expect(exitEmpty!.replaceStart).toBe(0);
    expect(exitEmpty!.replaceEnd).toBe(6);
    expect(exitEmpty!.replacement).toBe('');

    // Tab 들여쓰기 및 Shift+Tab 내어쓰기
    const indented = computeMarkdownListIndent('- 항목', 4, 4, false);
    expect(indented?.replacement).toBe('  - 항목');
    const outdented = computeMarkdownListIndent('  - 항목', 6, 6, true);
    expect(outdented?.replacement).toBe('- 항목');
  });

  it('expandKoreanSearchQueryGroups와 buildKwicSnippet은 한국어 조사 분리·초성 판별·깊은 본문 문맥 발췌를 수행해야 한다', () => {
    const parsed = expandKoreanSearchQueryGroups('나무를 심는 법');
    expect(parsed.isChoseongQuery).toBe(false);
    expect(parsed.groups[0]).toContain('나무');
    expect(parsed.groups[1]).toContain('심');

    const choseong = expandKoreanSearchQueryGroups('ㅅㅁㄹ');
    expect(choseong.isChoseongQuery).toBe(true);

    const head200 = '앞부분 일반 소개 문장입니다. '.repeat(12);
    const fullBody = `${head200}중요한 핵심 키워드 아눈나키 전승이 이 문단에 등장합니다.`;
    const kwic = buildKwicSnippet(head200.slice(0, 200), fullBody, ['아눈나키'], 80);
    expect(kwic).toContain('아눈나키');
    expect(kwic.startsWith('…')).toBe(true);
  });

  it('scoreKoreanTitleMatch는 다중 단어·부분 일치·띄어쓰기 차이·경미한 오타까지 호환해 제목을 검색하고 정확도 순으로 정렬해야 한다', () => {
    const exactMulti = scoreKoreanTitleMatch('조선시대 한글 사용 편지', '조선시대 한글 편지');
    const prefixAndPartial = scoreKoreanTitleMatch('조선 제22대 왕 정조, 한글 편지', '조선시대 한글 편지');
    const partialOnly = scoreKoreanTitleMatch('군관 나신걸 한글 편지', '조선시대 한글 편지');
    const typoMatch = scoreKoreanTitleMatch('조선시대 한글 사용 편지', '조선새대 한글 편지');
    const noSpaceMatch = scoreKoreanTitleMatch('조선시대 한글 사용 편지', '조선시대 한글편지');
    const unrelated = scoreKoreanTitleMatch('양자역학 슈뢰딩거 방정식', '조선시대 한글 편지');

    expect(exactMulti).toBeGreaterThan(prefixAndPartial);
    expect(prefixAndPartial).toBeGreaterThan(partialOnly);
    expect(partialOnly).toBeGreaterThan(0);
    expect(typoMatch).toBeGreaterThan(0);
    expect(noSpaceMatch).toBeGreaterThan(0);
    expect(unrelated).toBe(0);
  });

  it('buildPdfDriveCard는 Google Drive PDF 마크다운 링크를 안전한 카드 HTML로 변환하고 일반 링크는 null을 반환한다', () => {
    const html = buildPdfDriveCard('https://drive.google.com/file/d/AbC_123-xyZ/view?usp=sharing', '2026_자료집.pdf');
    expect(html).toContain('class="pdf-drive-card"');
    expect(html).toContain('href="https://drive.google.com/file/d/AbC_123-xyZ/view"');
    expect(html).toContain('2026_자료집.pdf');

    const byPrefix = buildPdfDriveCard('https://drive.google.com/open?id=FileId999', 'PDF: 회의록 정리');
    expect(byPrefix).toContain('href="https://drive.google.com/file/d/FileId999/view"');
    expect(byPrefix).toContain('회의록 정리');

    const xss = buildPdfDriveCard('https://drive.google.com/file/d/SafeId123/view', '📄 <script>alert(1)</script> 보고서.pdf');
    expect(xss).not.toContain('<script>');
    expect(xss).toContain('보고서.pdf');

    expect(buildPdfDriveCard('https://drive.google.com/file/d/Video123/view', '일반 문서 보기')).toBeNull();
    expect(buildPdfDriveCard('https://example.com/test.pdf', 'test.pdf')).toBeNull();

    const withAuth = buildPdfDriveCard(
      'https://drive.google.com/file/d/AuthTest123/view',
      '참조 PDF 보기',
      '2gateless@gmail.com'
    );
    expect(withAuth).toBeNull();

    const withAuthPdf = buildPdfDriveCard(
      'https://drive.google.com/file/d/AuthTest123/view',
      '📄 참조 PDF 보기',
      '2gateless@gmail.com'
    );
    expect(withAuthPdf).toContain('authuser=2gateless%40gmail.com');
  });

  it('buildPdfPreviewUrls는 파일 ID를 검증하고 authuser가 포함된 preview/view URL을 반환한다', () => {
    const urls = buildPdfPreviewUrls('AbC_123-xyZ', '2gateless@gmail.com');
    expect(urls).toEqual({
      previewUrl: 'https://drive.google.com/file/d/AbC_123-xyZ/preview?authuser=2gateless%40gmail.com',
      viewUrl: 'https://drive.google.com/file/d/AbC_123-xyZ/view?authuser=2gateless%40gmail.com',
    });
    expect(buildPdfPreviewUrls('bad/id?x=1', '2gateless@gmail.com')).toBeNull();
    expect(buildPdfPreviewUrls('', '2gateless@gmail.com')).toBeNull();
  });
});
