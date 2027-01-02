import { appState } from '../state';

// 코드 블록(``` / ~~~) 및 인라인 코드(`...`) 공통 정규식
const CODE_SPAN_OR_FENCE_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`/g;

function stripCodeSpans(raw: string): string {
  return String(raw).replace(CODE_SPAN_OR_FENCE_RE, ' ');
}

function maskCodeSpans(raw: string, basePrefix: string): { masked: string; restore: (text: string) => string } {
  let ph = basePrefix;
  while (raw.includes(ph)) ph += 'X';
  const blocks: string[] = [];
  const masked = String(raw).replace(CODE_SPAN_OR_FENCE_RE, (match) => {
    const idx = blocks.length;
    blocks.push(match);
    return `${ph}${idx}END`;
  });
  return {
    masked,
    restore: (text: string) => {
      if (blocks.length === 0) return text;
      const re = new RegExp(`${ph}(\\d+)END`, 'g');
      return text.replace(re, (full, i) => {
        const block = blocks[parseInt(i, 10)];
        return block !== undefined ? block : full;
      });
    },
  };
}

/** 제목 단어 단위 정확 매칭용 공통 구분자 정규식 (main.ts · search.ts 단일 진실 공급원) */
export const TITLE_WORD_SPLIT_RE = /[\s,.;:!?()\[\]{}"'“”‘’/·\-—–_+|&~*#@<>=、「」『』《》【】〈〉]+/;

// Lazy loading marked & DOMPurify module (내장 공식 타입 사용)
let markedModule: typeof import('marked').marked | null = null;
let purifyModule: typeof import('dompurify').default | null = null;

async function loadMarkdownModules() {
  if (markedModule && purifyModule) return;
  const [m, p] = await Promise.all([
    import('marked'),
    import('dompurify')
  ]);
  markedModule = m.marked;
  purifyModule = p.default || (p as unknown as typeof import('dompurify').default);
}

/** 최초 메모 열람 지연을 줄이기 위해 유휴 시간에 마크다운 파서 모듈을 사전 로드합니다. */
export function warmupMarkdownModules(): void {
  loadMarkdownModules().catch(() => {});
}

// KaTeX 모듈 지연 로드
let katexModule: any = null;
async function loadKatex() {
  if (katexModule) return;
  // @ts-ignore - Vite 번들 시 CSS import 처리
  await import('katex/dist/katex.min.css');
  const mod = await import('katex');
  katexModule = (mod as any).default || mod;
}

// HTML 텍스트·속성값 모두에 안전하도록 따옴표까지 이스케이프
export function escHtml(s: string) {
  return String(s ?? '')
    .replace(/&/g,'&amp;')
    .replace(/</g,'&lt;')
    .replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;')
    .replace(/'/g,'&#39;');
}

export function linkify(text: string) {
  const urlRegex = /(https?:\/\/[^\s<>"]+)/g;
  return String(text).split(urlRegex).map((part, i) => {
    if (i % 2 === 1) {
      const escaped = escHtml(part);
      return `<a href="${escaped}" target="_blank" rel="noopener noreferrer" style="color:var(--sky-deep);word-break:break-all;text-decoration:underline;">${escaped}</a>`;
    }
    return escHtml(part);
  }).join('');
}

export function toMillis(ts: any): number {
  if (!ts) return 0;
  if (typeof ts.toMillis === 'function') return ts.toMillis();
  if (ts instanceof Date) return ts.getTime();
  if (typeof ts.seconds === 'number') return ts.seconds * 1000;
  if (typeof ts._seconds === 'number') return ts._seconds * 1000;
  if (typeof ts === 'number') return ts;
  return 0;
}

const koDateFormatter = new Intl.DateTimeFormat('ko-KR', {
  year: 'numeric',
  month: 'long',
  day: 'numeric'
});

export function fmtDate(ts: any) {
  const ms = toMillis(ts);
  if (!ms) return '';
  return koDateFormatter.format(ms);
}

export function stopAllVideos() {
  const container = document.getElementById('detail-content');
  if (container) {
    const iframes = container.querySelectorAll('iframe');
    iframes.forEach(iframe => {
      iframe.src = '';
    });
  }
}

function appendGoogleAuthUser(baseUrl: string, accountEmail?: string | null): string {
  const email = (accountEmail ?? appState.currentUser?.email ?? '').trim();
  if (!email) return baseUrl;
  try {
    const u = new URL(baseUrl);
    u.searchParams.set('authuser', email);
    return u.toString();
  } catch {
    return `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}authuser=${encodeURIComponent(email)}`;
  }
}

/**
 * Google Drive PDF 파일 ID를 검증하고 인앱 미리보기(preview) 및 외부 열람(view) URL을 생성합니다.
 */
export function buildPdfPreviewUrls(
  fileId: string,
  accountEmail?: string | null
): { previewUrl: string; viewUrl: string } | null {
  const cleanId = (fileId || '').trim();
  if (!/^[A-Za-z0-9_-]+$/.test(cleanId)) return null;
  return {
    previewUrl: appendGoogleAuthUser(`https://drive.google.com/file/d/${cleanId}/preview`, accountEmail),
    viewUrl: appendGoogleAuthUser(`https://drive.google.com/file/d/${cleanId}/view`, accountEmail),
  };
}

/**
 * Google Drive PDF 링크([제목.pdf](url) 등)를 카드형 HTML로 변환합니다.
 * - 현재 앱에 로그인한 Google 계정(authuser)을 자동 지정해 기기 내 계정 선택 팝업을 방지합니다.
 * - 향후 2단계에서 2gateless/doc 폴더 연동 시에도 동일한 마크다운 링크 형식을 그대로 재사용할 수 있습니다.
 */
export function buildPdfDriveCard(url: string, rawLabel: string, accountEmail?: string | null): string | null {
  const fileIdMatch =
    url.match(/https?:\/\/drive\.google\.com\/file\/d\/([A-Za-z0-9_-]+)/) ||
    url.match(/https?:\/\/drive\.google\.com\/(?:open|uc)\?(?:[^#\s]*&)?id=([A-Za-z0-9_-]+)/);
  if (!fileIdMatch) return null;

  const cleanLabel = rawLabel
    .replace(/<[^>]*>/g, '')
    .replace(/^📄\s*/u, '')
    .replace(/^PDF\s*:\s*/i, '')
    .trim();
  const isPdfLabel =
    /\.pdf\b/i.test(rawLabel) ||
    /^\s*(?:📄|PDF\s*:)/iu.test(rawLabel);
  if (!isPdfLabel) return null;

  const displayTitle = escHtml(cleanLabel || 'PDF 문서');
  const fileId = fileIdMatch[1];
  const openUrl = escHtml(
    appendGoogleAuthUser(`https://drive.google.com/file/d/${fileId}/view`, accountEmail)
  );
  return `<a class="pdf-drive-card" href="${openUrl}" data-pdf-file-id="${escHtml(fileId)}" data-pdf-title="${displayTitle}" target="_blank" rel="noopener noreferrer">`
    + `<span class="pdf-drive-icon" aria-hidden="true">📄</span>`
    + `<span class="pdf-drive-body">`
    + `<span class="pdf-drive-title">${displayTitle}</span>`
    + `<span class="pdf-drive-meta">Google Drive PDF · 탭하여 열람</span>`
    + `</span>`
    + `<span class="pdf-drive-arrow" aria-hidden="true">›</span>`
    + `</a>`;
}

// 동영상 URL → iframe embed HTML 생성
export function buildVideoEmbed(url: string, index = 0) {
  let embedUrl = null;
  let label = '';
  const shouldAutoplay = index === 0;

  const ytWatch = url.match(/youtube\.com\/watch\?(?:[^\s<>"&]*&)*v=([A-Za-z0-9_-]{11})/);
  const ytShort = url.match(/youtu\.be\/([A-Za-z0-9_-]{11})/);
  const ytShortsPage = url.match(/youtube\.com\/shorts\/([A-Za-z0-9_-]{11})/);
  const vimeo    = url.match(/vimeo\.com\/(\d+)/);
  const naverTv  = url.match(/tv\.naver\.com\/v\/(\d+)/);
  const kakaoTv  = url.match(/tv\.kakao\.com\/embed\/player\/cliplink\/(\d+)/) || url.match(/tv\.kakao\.com\/channel\/\d+\/cliplink\/(\d+)/);
  const daily    = url.match(/dailymotion\.com\/video\/([a-zA-Z0-9]+)/);
  const gDrive   = url.match(/drive\.google\.com\/file\/d\/([A-Za-z0-9_-]+)\/(?:view|preview)/);

  if (ytWatch)      { embedUrl = `https://www.youtube.com/embed/${ytWatch[1]}` + (shouldAutoplay ? `?autoplay=1` : ``); label = 'YouTube'; }
  else if (ytShort) { embedUrl = `https://www.youtube.com/embed/${ytShort[1]}` + (shouldAutoplay ? `?autoplay=1` : ``); label = 'YouTube'; }
  else if (ytShortsPage) { embedUrl = `https://www.youtube.com/embed/${ytShortsPage[1]}` + (shouldAutoplay ? `?autoplay=1` : ``); label = 'YouTube Shorts'; }
  else if (vimeo)   { embedUrl = `https://player.vimeo.com/video/${vimeo[1]}` + (shouldAutoplay ? `?autoplay=1` : ``); label = 'Vimeo'; }
  else if (naverTv) { embedUrl = `https://tv.naver.com/embed/${naverTv[1]}` + (shouldAutoplay ? `?autoPlay=true` : ``); label = 'Naver TV'; }
  else if (kakaoTv) { embedUrl = `https://tv.kakao.com/embed/player/cliplink/${kakaoTv[1]}?service=player_share` + (shouldAutoplay ? `&autoplay=1` : ``); label = 'Kakao TV'; }
  else if (daily)   { embedUrl = `https://www.dailymotion.com/embed/video/${daily[1]}` + (shouldAutoplay ? `?autoplay=1` : ``); label = 'Dailymotion'; }

  if (gDrive) {
    const fileId = gDrive[1];
    const thumbUrl = escHtml(`https://drive.google.com/thumbnail?id=${fileId}&sz=w640`);
    const openUrl = escHtml(appendGoogleAuthUser(`https://drive.google.com/file/d/${fileId}/view`));
    return `<a class="video-drive-card" href="${openUrl}" target="_blank" rel="noopener noreferrer">
<div class="video-drive-thumb">
  <img src="${thumbUrl}" alt="Google Drive 동영상" loading="lazy">
  <div class="video-drive-play">
    <div class="video-drive-play-btn">
      <svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M8 5v14l11-7z"/></svg>
    </div>
  </div>
</div>
<div class="video-drive-meta">
  <span class="video-drive-meta-icon">☁️</span>
  <span class="video-drive-meta-text">Google Drive 동영상 — 탭하여 재생</span>
  <span class="video-drive-meta-arrow">›</span>
</div>
</a>`;
  }

  const safeUrl = escHtml(url);
  if (!embedUrl) {
    return `<a href="${safeUrl}" target="_blank" rel="noopener noreferrer" style="color:var(--sky-deep);word-break:break-all;text-decoration:underline;">${safeUrl}</a>`;
  }

  return `<div class="video-embed-wrap">
<div class="video-embed-label">${escHtml(label)}</div>
<div class="video-embed-container">
  <iframe src="${escHtml(embedUrl)}" allow="autoplay; encrypted-media; picture-in-picture" referrerpolicy="strict-origin-when-cross-origin" allowfullscreen loading="lazy"></iframe>
</div>
<a class="video-embed-link" href="${safeUrl}" target="_blank" rel="noopener noreferrer">🔗 원본 링크로 열기</a>
</div>`;
}

export interface ParseMarkdownOptions {
  interactiveTasks?: boolean;
}

export async function parseMarkdownBody(rawBody: string, options?: ParseMarkdownOptions): Promise<string> {
  try {
    await loadMarkdownModules();
  } catch (e) {
    console.error('Markdown modules load error', e);
  }

  if (!markedModule || typeof purifyModule?.sanitize !== 'function') {
    return linkify(rawBody);
  }

  // ⓪ 코드 블록(```...```) 및 인라인 코드(`...`) 보호
  // 코드 내부의 [[...]], $...$, URL이 수식이나 링크로 변환되지 않도록 먼저 분리
  // 마크다운 강조(_, *) 및 원문 리터럴 문자열과 충돌하지 않도록 영숫자 전용 동적 접두사 사용
  let phPrefix = 'MYNOTEPH';
  while (rawBody.includes(phPrefix)) {
    phPrefix = `MYNOTEPH${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  }
  const codePhRe = new RegExp(`${phPrefix}CODE(\\d+)END`, 'g');
  const linkPhRe = new RegExp(`${phPrefix}LINK(\\d+)END`, 'g');
  const videoPhRe = new RegExp(`${phPrefix}VIDEO(\\d+)END`, 'g');
  const mathBPhRe = new RegExp(`${phPrefix}MATHB(\\d+)END`, 'g');
  const mathIPhRe = new RegExp(`${phPrefix}MATHI(\\d+)END`, 'g');

  const codeBlocks: string[] = [];
  let processed = rawBody.replace(CODE_SPAN_OR_FENCE_RE, (match) => {
    const idx = codeBlocks.length;
    codeBlocks.push(match);
    return `${phPrefix}CODE${idx}END`;
  });

  // ① [[메모 제목]] 패턴을 임시 플레이스홀더로 치환 (제목 내부에 대괄호 [말머리]가 포함된 경우도 안전하게 매칭)
  const noteLinkRefs: string[] = [];
  processed = processed.replace(/\[\[([^\n]+?)\]\]/g, (_, title) => {
    const idx = noteLinkRefs.length;
    noteLinkRefs.push(title);
    return `${phPrefix}LINK${idx}END`;
  });

  // ② 동영상 URL 임시 플레이스홀더 치환 (카카오TV embed/channel 두 형식 및 Dailymotion www 유무 모두 호환, 문장 끝 구두점 제외)
  const videoEmbeds: string[] = [];
  processed = processed.replace(
    /(^|\s)(https?:\/\/(?:www\.)?(?:youtube\.com\/watch\?(?:[^\s<>"&]*&)*v=[A-Za-z0-9_-]{11}|youtu\.be\/[A-Za-z0-9_-]{11}|youtube\.com\/shorts\/[A-Za-z0-9_-]{11}|vimeo\.com\/\d+|tv\.naver\.com\/v\/\d+|tv\.kakao\.com\/(?:embed\/player\/cliplink\/\d+|channel\/\d+\/cliplink\/\d+)|dailymotion\.com\/video\/[a-zA-Z0-9]+|drive\.google\.com\/file\/d\/[A-Za-z0-9_-]+\/(?:view|preview))[^\s<>"]*)/g,
    (_, prefix, rawUrl: string) => {
      const trimmed = rawUrl.trim();
      const tailMatch = trimmed.match(/[.,;:!?)]+$/);
      const tail = tailMatch ? tailMatch[0] : '';
      const cleanUrl = tail ? trimmed.slice(0, -tail.length) : trimmed;
      const idx = videoEmbeds.length;
      videoEmbeds.push(cleanUrl);
      return `${prefix}${phPrefix}VIDEO${idx}END${tail}`;
    }
  );

  // ③ 수식 블록 및 인라인 치환
  // 화폐 표기(예: "$100에서 $200")가 수식으로 오변환되어 KaTeX(287KB)를 강제 로드하지 않도록
  // 여는 $ 직후·닫는 $ 직전 공백을 금지하고, 닫는 $ 뒤에 숫자가 바로 오거나 "$숫자 + 한글조사/공백" 통화 패턴은 제외합니다.
  const mathBlocks: { type: 'block' | 'inline'; expr: string }[] = [];
  processed = processed
    .replace(/\$\$([\s\S]+?)\$\$/g, (_, expr) => {
      const idx = mathBlocks.length;
      mathBlocks.push({ type: 'block', expr: expr.trim() });
      return `${phPrefix}MATHB${idx}END`;
    })
    .replace(/(?<!\$)\$(?!\$|\s)([^$\n]+?)(?<!\s)\$(?!\$|\d)/g, (full, expr) => {
      const trimmedExpr = String(expr).trim();
      // "$180에서 $210" 같이 숫자로 시작하고 뒤에 한글 조사/단어가 붙어 다음 화폐 $와 연결된 일반 문장은 수식에서 제외
      if (/^\d[\d,.]*\s*[가-힣]/.test(trimmedExpr)) {
        return full;
      }
      const idx = mathBlocks.length;
      mathBlocks.push({ type: 'inline', expr: trimmedExpr });
      return `${phPrefix}MATHI${idx}END`;
    });

  // ④ 보호했던 코드 블록 복원 후 marked 파싱
  if (codeBlocks.length > 0) {
    processed = processed.replace(codePhRe, (full, i) => {
      const block = codeBlocks[parseInt(i, 10)];
      return block !== undefined ? block : full;
    });
  }
  const rawHtml = markedModule.parse(processed, { breaks: true, async: false }) as string;

  // ⑤ 1차 DOMPurify 살균 (사용자 원본 마크다운의 악성 스크립트 제거)
  let parsedBody: string = purifyModule.sanitize(rawHtml, {
    ADD_ATTR: ['target', 'rel', 'loading', 'decoding']
  });

  // HTML 태그 속성(alt="...", href="...", title="...") 내부에 들어간 플레이스홀더는 태그 깨짐 방지를 위해 원문 텍스트로 복원
  parsedBody = parsedBody.replace(/<[^>]+>/g, (tagHtml: string) => {
    if (!tagHtml.includes(phPrefix)) return tagHtml;
    return tagHtml
      .replace(linkPhRe, (_m, i) => escHtml(`[[${noteLinkRefs[parseInt(i, 10)] || ''}]]`))
      .replace(videoPhRe, (_m, i) => escHtml(videoEmbeds[parseInt(i, 10)] || ''))
      .replace(mathBPhRe, (_m, i) => escHtml(`$$${mathBlocks[parseInt(i, 10)]?.expr || ''}$$`))
      .replace(mathIPhRe, (_m, i) => escHtml(`$${mathBlocks[parseInt(i, 10)]?.expr || ''}$`));
  });

  // 마크다운 본문 내 외부 링크(<a>) 클릭 시 PWA 단독 창이 이탈하지 않도록 새 탭 열기 속성 보장
  parsedBody = parsedBody.replace(/<a\s+(?![^>]*\btarget=)([^>]*\bhref=["']https?:\/\/[^>]*)>/gi, '<a target="_blank" rel="noopener noreferrer" $1>');

  // 마크다운 본문 이미지 로딩 속성 보장 (상세 화면 첫 3장은 즉시 로드·동기 디코딩)
  let detailImgSeq = 0;
  parsedBody = parsedBody.replace(/<img\s+(?![^>]*\bloading=)/gi, () => {
    const eager = Boolean(options?.interactiveTasks && detailImgSeq < 3);
    detailImgSeq++;
    return eager ? '<img loading="eager" decoding="sync" ' : '<img loading="lazy" decoding="async" ';
  });

  // ⑥ KaTeX 수식 복원
  if (mathBlocks.length > 0) {
    try { await loadKatex(); } catch(e) { console.error('KaTeX load error', e); }
    if (katexModule) {
      parsedBody = parsedBody.replace(mathBPhRe, (full: string, i: string) => {
        const item = mathBlocks[parseInt(i, 10)];
        if (!item) return full;
        const expr = item.expr || '';
        try {
          return katexModule.renderToString(expr, { displayMode: true, throwOnError: false });
        } catch(e) { return `<code>$$${escHtml(expr)}$$</code>`; }
      });
      parsedBody = parsedBody.replace(mathIPhRe, (full: string, i: string) => {
        const item = mathBlocks[parseInt(i, 10)];
        if (!item) return full;
        const expr = item.expr || '';
        try {
          return katexModule.renderToString(expr, { displayMode: false, throwOnError: false });
        } catch(e) { return `<code>$${escHtml(expr)}$</code>`; }
      });
    } else {
      parsedBody = parsedBody.replace(mathBPhRe, (full: string, i: string) => {
        const item = mathBlocks[parseInt(i, 10)];
        return item ? `<code>$$${escHtml(item.expr || '')}$$</code>` : full;
      });
      parsedBody = parsedBody.replace(mathIPhRe, (full: string, i: string) => {
        const item = mathBlocks[parseInt(i, 10)];
        return item ? `<code>$${escHtml(item.expr || '')}$</code>` : full;
      });
    }
  }

  // ⑦ 동영상 iframe 복원
  if (videoEmbeds.length > 0) {
    parsedBody = parsedBody.replace(videoPhRe, (full: string, i: string) => {
      const idx = parseInt(i, 10);
      const url = videoEmbeds[idx];
      return url !== undefined ? buildVideoEmbed(url, idx) : full;
    });
  }

  // ⑧ [[메모 제목]] 또는 [[메모ID|표시 제목]] 복원 (지연 캐시된 ID Map + 제목 Map으로 O(1) 조회)
  if (noteLinkRefs.length > 0) {
    const titleMap: Map<string, any> | null | undefined =
      typeof appState.getNotesByTitle === 'function' ? appState.getNotesByTitle() : appState.notesByTitle;
    const allCached = Array.isArray(appState.allNotesCache) ? appState.allNotesCache : [];
    let idMap: Map<string, any> | null | undefined =
      typeof appState.getNotesById === 'function' ? appState.getNotesById() : appState.notesById;
    if (!idMap) {
      idMap = new Map<string, any>();
      for (const item of allCached) {
        if (item?.id) idMap.set(item.id, item);
      }
    }
    parsedBody = parsedBody.replace(linkPhRe, (_: string, i: string) => {
      const rawRef = noteLinkRefs[parseInt(i, 10)] || '';
      const parsedRef = parseWikiLinkInner(rawRef);
      let displayTitle = parsedRef.label;
      let found: any = undefined;

      if (parsedRef.targetId) {
        found = idMap!.get(parsedRef.targetId);
        // 파이프(|)가 포함된 일반 메모 제목(예: "TypeScript_v6 | 정리")이 ID로 오인된 경우 전체 원문 제목으로 재매칭
        if (!found && !rawRef.trim().startsWith('id:')) {
          const fullTitleCandidate = rawRef.trim();
          const fullNorm = normalizeWikiLinkKey(fullTitleCandidate);
          const byFullTitle =
            (titleMap && (titleMap.get(fullTitleCandidate) || titleMap.get(fullNorm))) ||
            (!titleMap ? allCached.find((n: any) => normalizeWikiLinkKey(n.title || '') === fullNorm) : undefined);
          if (byFullTitle) {
            found = byFullTitle;
            displayTitle = fullTitleCandidate;
          }
        }
      }
      const safeTitle = escHtml(displayTitle);
      const normTitle = normalizeWikiLinkKey(displayTitle);

      if (!found && titleMap) {
        found = titleMap.get(displayTitle) || titleMap.get(normTitle);
      }
      if (!found && !titleMap && allCached.length > 0) {
        found = allCached.find(
          (n: any) => normalizeWikiLinkKey(n.title || '') === normTitle
        );
      }
      if (found) {
        const resolvedLabel = escHtml(found.title || displayTitle);
        return `<button type="button" class="note-link" data-note-id="${escHtml(found.id)}" data-note-title="${resolvedLabel}" title="메모로 이동: ${resolvedLabel}">`
          + `${safeTitle}<span class="note-link-icon" aria-hidden="true">📝</span></button>`;
      } else {
        return `<button type="button" class="note-link broken" data-broken-title="${safeTitle}" title="연결된 메모 없음 — 탭하여 '${safeTitle}' 새 메모 작성">`
          + `<span class="note-link-icon" aria-hidden="true">➕</span>${safeTitle}</button>`;
      }
    });
  }

  // ⑨-a 상세 조회 화면에서는 marked가 생성한 disabled 체크리스트(- [ ] / - [x])만 원탭 토글 대상으로 활성화
  let hasPostSanitizeCustomHtml = mathBlocks.length > 0 || videoEmbeds.length > 0 || noteLinkRefs.length > 0;
  if (options?.interactiveTasks) {
    let taskSeq = 0;
    parsedBody = parsedBody.replace(/<input\b([^>]*)>/gi, (full, attrs: string) => {
      if (!/\btype=["']?checkbox["']?/i.test(attrs) || !/\bdisabled\b/i.test(attrs)) return full;
      const isChecked = /\bchecked\b/i.test(attrs);
      const idx = taskSeq++;
      hasPostSanitizeCustomHtml = true;
      return `<input type="checkbox" class="detail-task-cb" data-task-idx="${idx}"${isChecked ? ' checked' : ''} aria-label="체크리스트 항목 ${idx + 1} 완료 전환">`;
    });
  }

  // ⑨-b Google Drive PDF 마크다운 링크([제목.pdf](url) / [PDF: 제목](url) / [📄 제목](url))를 카드형 UI로 변환
  parsedBody = parsedBody.replace(
    /<a\b[^>]*\bhref=["'](https?:\/\/drive\.google\.com\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    (full, href: string, innerHtml: string) => {
      const card = buildPdfDriveCard(href.replace(/&amp;/g, '&'), innerHtml);
      if (card) {
        hasPostSanitizeCustomHtml = true;
        return card;
      }
      return full;
    }
  );

  // ⑨ 1차 살균 이후 추가 HTML 치환(수식·동영상·위키링크·체크박스·PDF카드)이 발생한 경우에만 최종 살균 수행
  // (일반 텍스트·이미지 메모는 1차 살균 1회로 마쳐 상세 화면 렌더링 지연을 절반으로 단축)
  if (hasPostSanitizeCustomHtml) {
    parsedBody = purifyModule.sanitize(parsedBody, {
      ADD_TAGS: ['iframe', 'button', 'input', 'svg', 'path', 'math', 'semantics', 'mrow', 'mi', 'mo', 'mn', 'msup', 'msub', 'mfrac', 'msqrt', 'mroot', 'mtable', 'mtr', 'mtd', 'mtext', 'mspace', 'mover', 'munder', 'munderover', 'annotation'],
      ADD_ATTR: [
        'target', 'rel', 'loading', 'decoding', 'type', 'checked', 'disabled',
        'data-note-id', 'data-note-title', 'data-broken-title', 'data-task-idx', 'aria-label',
        'data-pdf-file-id', 'data-pdf-title',
        'allow', 'allowfullscreen', 'referrerpolicy', 'frameborder', 'scrolling',
        'aria-hidden', 'viewBox', 'd', 'fill', 'stroke', 'stroke-width', 'xmlns', 'encoding'
      ]
    });
  }

  return parsedBody;
}

/**
 * 마크다운 원문(코드 블록 제외)에서 targetTaskIdx번째(0-based) 체크리스트(`- [ ]` / `- [x]`) 상태를 토글합니다.
 */
export function toggleMarkdownTaskAtIndex(
  rawBody: string,
  targetTaskIdx: number,
  explicitChecked?: boolean
): { body: string; changed: boolean; checked: boolean } {
  if (!rawBody || targetTaskIdx < 0) {
    return { body: rawBody, changed: false, checked: false };
  }

  const { masked: initialMasked, restore } = maskCodeSpans(rawBody, 'MYNOTEPHCBTASK');
  let masked = initialMasked;

  let currentIdx = 0;
  let changed = false;
  let finalChecked = false;

  masked = masked.replace(
    /^((?:[ \t]*>[ \t]*)*[ \t]*(?:[-*+]|\d+[.)])[ \t]+\[)([ xX])(\](?=[ \t]))/gm,
    (full, prefix: string, mark: string, suffix: string) => {
      const idx = currentIdx++;
      if (idx !== targetTaskIdx) return full;
      const wasChecked = mark.toLowerCase() === 'x';
      const nextChecked = explicitChecked !== undefined ? explicitChecked : !wasChecked;
      finalChecked = nextChecked;
      const nextMark = nextChecked ? 'x' : ' ';
      if (nextMark !== (wasChecked ? 'x' : ' ')) {
        changed = true;
      }
      return `${prefix}${nextMark}${suffix}`;
    }
  );

  if (!changed) {
    return { body: rawBody, changed: false, checked: finalChecked };
  }

  return { body: restore(masked), changed: true, checked: finalChecked };
}

// ─────────────────────────────────────────────
// 위키 링크([[메모 제목]] / [[메모ID|표시 제목]]) 추출 및 제목 변경 치환 유틸리티
// ─────────────────────────────────────────────

export function normalizeWikiLinkKey(title: string): string {
  return String(title || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function parseWikiLinkInner(rawInner: string): { targetId?: string; label: string } {
  const trimmed = String(rawInner || '').trim();
  const pipeIdx = trimmed.indexOf('|');
  if (pipeIdx > 0) {
    const leftRaw = trimmed.slice(0, pipeIdx).trim();
    const right = trimmed.slice(pipeIdx + 1).trim();
    const explicitId = leftRaw.startsWith('id:') ? leftRaw.slice(3).trim() : leftRaw;
    if (right && /^[A-Za-z0-9_-]{8,64}$/.test(explicitId)) {
      return { targetId: explicitId, label: right };
    }
  }
  return { label: trimmed };
}

/**
 * 마크다운 본문 전체(200자 이후 포함, 코드 블록 제외)에서 참조 중인 위키 링크 키 목록을 추출합니다.
 * - 제목 참조는 정규화 소문자 문자열로, ID 지정 참조([[id|제목]])는 `id:${targetId}`와 제목 모두 보관합니다.
 */
export function extractWikiLinks(rawBody: string): string[] {
  if (!rawBody) return [];
  const withoutCode = stripCodeSpans(rawBody);
  const out = new Set<string>();
  const re = /\[\[([^\n]+?)\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(withoutCode)) !== null) {
    const { targetId, label } = parseWikiLinkInner(m[1]);
    if (targetId) out.add(`id:${targetId}`);
    const norm = normalizeWikiLinkKey(label);
    if (norm) out.add(norm);
  }
  return Array.from(out);
}

export interface WikiLinkReference {
  targetId?: string;
  label: string;
  normKey: string;
  rawInner?: string;
}

/**
 * 본문(코드 블록 제외)에서 정방향 위키 링크([[제목]] 또는 [[ID|제목]])의 표시명·정규화 키 목록을 중복 없이 순서대로 추출합니다.
 */
export function extractWikiLinkDetails(rawBody: string): WikiLinkReference[] {
  if (!rawBody) return [];
  const withoutCode = stripCodeSpans(rawBody);
  const seen = new Set<string>();
  const refs: WikiLinkReference[] = [];
  const re = /\[\[([^\n]+?)\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(withoutCode)) !== null) {
    const rawInner = m[1].trim();
    const { targetId, label } = parseWikiLinkInner(m[1]);
    const cleanLabel = label.trim();
    const normKey = normalizeWikiLinkKey(cleanLabel);
    if (!cleanLabel || !normKey) continue;
    const dedupeKey = targetId ? `id:${targetId}` : normKey;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    refs.push({ targetId, label: cleanLabel, normKey, rawInner });
  }
  return refs;
}

/**
 * 참조 메모 본문에서 특정 대상 메모([[대상 제목]] 또는 [[대상ID|...]])가 언급된 주변 문맥 스니펫을 추출합니다.
 */
export function extractWikiLinkContextSnippet(
  rawBody: string,
  targetTitle: string,
  targetId?: string,
  maxLen = 140
): string {
  if (!rawBody) return '';
  const normTarget = normalizeWikiLinkKey(targetTitle);
  if (!normTarget && !targetId) return '';

  const cleaned = String(rawBody)
    .replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' 🖼️ ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';

  const re = /\[\[([^\n]+?)\]\]/g;
  let m: RegExpExecArray | null;
  let hitStart = -1;
  let hitLen = 0;

  while ((m = re.exec(cleaned)) !== null) {
    const parsed = parseWikiLinkInner(m[1]);
    const isIdMatch = Boolean(targetId && parsed.targetId === targetId);
    const isTitleMatch = Boolean(normTarget && normalizeWikiLinkKey(parsed.label) === normTarget);
    if (isIdMatch || isTitleMatch) {
      hitStart = m.index;
      hitLen = m[0].length;
      break;
    }
  }

  if (hitStart === -1) {
    // plainLower 캐시 폴백(대괄호가 벗겨진 정제 본문 등)에서 제목 위치 탐색
    const lower = cleaned.toLowerCase();
    const plainPos = normTarget ? lower.indexOf(normTarget) : -1;
    if (plainPos === -1) {
      return cleaned.slice(0, maxLen) + (cleaned.length > maxLen ? '…' : '');
    }
    hitStart = plainPos;
    hitLen = normTarget.length;
  }

  const leadBudget = Math.max(24, Math.floor((maxLen - hitLen) * 0.42));
  const start = Math.max(0, hitStart - leadBudget);
  const end = Math.min(cleaned.length, start + maxLen);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < cleaned.length ? '…' : '';
  return `${prefix}${cleaned.slice(start, end).trim()}${suffix}`;
}

/**
 * 코드 블록·마크다운 URL·기존 [[위키 링크]] 내부를 제외하고,
 * 본문 일반 텍스트에서 특정 메모 제목(2글자 이상)이 언급되었는지 탐지하여 주변 문맥을 반환합니다.
 */
export function findUnlinkedTitleMention(
  rawBody: string,
  targetTitle: string,
  maxLen = 140
): { matched: boolean; snippet: string } {
  const cleanTarget = String(targetTitle || '').trim().replace(/\s+/g, ' ');
  if (!rawBody || cleanTarget.length < 2) {
    return { matched: false, snippet: '' };
  }

  const targetLower = cleanTarget.toLowerCase();
  // 1차 고속 사전 필터: 대상 제목의 첫 단어가 원문에 전혀 없으면 정규식 마스킹 생략
  const firstToken = targetLower.split(' ')[0];
  if (firstToken && !String(rawBody).toLowerCase().includes(firstToken)) {
    return { matched: false, snippet: '' };
  }

  // linkFirstUnlinkedMention과 동일한 보호 대상(코드 블록, 기존 [[위키 링크]], 이미지·일반 마크다운 링크, HTML 태그, 단독 URL) 제외
  const scrubbed = String(rawBody)
    .replace(CODE_SPAN_OR_FENCE_RE, ' ')
    .replace(/\[\[([^\n]+?)\]\]/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[[^\]]+\]\([^)]*\)/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!scrubbed) return { matched: false, snippet: '' };

  const scrubbedLower = scrubbed.toLowerCase();
  let hitIdx = -1;

  if (isAlnumSearchToken(targetLower)) {
    const escaped = escapeRegExpStr(targetLower);
    const re = new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i');
    const m = re.exec(scrubbed);
    if (m) hitIdx = m.index;
  } else {
    hitIdx = scrubbedLower.indexOf(targetLower);
  }

  if (hitIdx === -1) return { matched: false, snippet: '' };

  const lead = Math.max(24, Math.floor((maxLen - cleanTarget.length) * 0.42));
  const start = Math.max(0, hitIdx - lead);
  const end = Math.min(scrubbed.length, start + maxLen);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < scrubbed.length ? '…' : '';
  return {
    matched: true,
    snippet: `${prefix}${scrubbed.slice(start, end).trim()}${suffix}`,
  };
}

/**
 * 본문 내 코드 블록·URL·이미지·기존 [[위키 링크]]를 건드리지 않고,
 * 첫 번째로 등장하는 연결되지 않은 제목 언급을 [[targetTitle]] 위키 링크로 안전하게 변환합니다.
 */
export function linkFirstUnlinkedMention(
  rawBody: string,
  targetTitle: string
): { body: string; changed: boolean } {
  const cleanTarget = String(targetTitle || '').trim();
  if (!rawBody || cleanTarget.length < 2) {
    return { body: rawBody, changed: false };
  }

  let protPh = 'MYNOTEPHPROTECT';
  while (rawBody.includes(protPh)) protPh += 'X';
  const protectedBlocks: string[] = [];
  const maskToken = (match: string) => {
    const idx = protectedBlocks.length;
    protectedBlocks.push(match);
    return `${protPh}${idx}END`;
  };

  let masked = String(rawBody)
    .replace(CODE_SPAN_OR_FENCE_RE, maskToken)
    .replace(/\[\[([^\n]+?)\]\]/g, maskToken)
    .replace(/!\[[^\]]*\]\([^)]*\)/g, maskToken)
    .replace(/\[[^\]]+\]\([^)]*\)/g, maskToken)
    .replace(/<[^>]+>/g, maskToken)
    .replace(/https?:\/\/\S+/gi, maskToken);

  const escaped = escapeRegExpStr(cleanTarget);
  const targetRe = isAlnumSearchToken(cleanTarget.toLowerCase())
    ? new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i')
    : new RegExp(escaped, 'i');

  let changed = false;
  masked = masked.replace(targetRe, () => {
    changed = true;
    return `[[${cleanTarget}]]`;
  });

  if (!changed) {
    return { body: rawBody, changed: false };
  }

  if (protectedBlocks.length > 0) {
    const protRe = new RegExp(`${protPh}(\\d+)END`, 'g');
    masked = masked.replace(protRe, (_, i) => protectedBlocks[parseInt(i, 10)]);
  }
  return { body: masked, changed: true };
}

/**
 * 메모 제목이 변경되었을 때 다른 메모 본문(코드 블록 제외) 내 [[이전 제목]] 링크를 [[새 제목]]으로 안전하게 갱신합니다.
 * - `[[id|사용자 지정 별칭]]`은 원문 별칭을 보존하고, 표시명이 이전 제목과 일치하는 동일 메모 ID 링크만 갱신합니다.
 */
export function replaceRenamedWikiLinks(rawBody: string, oldTitle: string, newTitle: string, targetNoteId?: string): { body: string; changed: boolean } {
  const normOld = normalizeWikiLinkKey(oldTitle);
  const cleanNew = String(newTitle || '').trim();
  if (!rawBody || !normOld || !cleanNew || normOld === normalizeWikiLinkKey(cleanNew)) {
    return { body: rawBody, changed: false };
  }

  const { masked: initialMasked, restore } = maskCodeSpans(rawBody, 'MYNOTEPHRNCODE');
  let masked = initialMasked;

  let changed = false;
  masked = masked.replace(/\[\[([^\n]+?)\]\]/g, (full, inner) => {
    const parsed = parseWikiLinkInner(inner);
    if (parsed.targetId) {
      if (
        normalizeWikiLinkKey(parsed.label) === normOld &&
        (!targetNoteId || parsed.targetId === targetNoteId)
      ) {
        const updated = `[[${parsed.targetId}|${cleanNew}]]`;
        if (updated !== full) changed = true;
        return updated;
      }
      if (normalizeWikiLinkKey(inner) === normOld) {
        const updated = `[[${cleanNew}]]`;
        if (updated !== full) changed = true;
        return updated;
      }
      return full;
    }
    if (normalizeWikiLinkKey(parsed.label) === normOld) {
      const updated = `[[${cleanNew}]]`;
      if (updated !== full) changed = true;
      return updated;
    }
    return full;
  });

  if (!changed) return { body: rawBody, changed: false };

  return { body: restore(masked), changed: true };
}

// ─────────────────────────────────────────────
// 검색 텍스트 정제 및 영문·숫자 단어 경계 매칭 유틸리티
// ─────────────────────────────────────────────

const tokenBoundaryRegexCache = new Map<string, RegExp>();

/**
 * 마크다운 이미지(data URI 포함), 링크 URL, HTML 태그를 제거하여 순수 텍스트만 추출합니다.
 * (HTML 속성이나 URL/base64 문자열 내부의 영문·숫자가 우연히 검색되는 현상 방지)
 */
export function stripMarkupForSearch(raw: string): string {
  if (!raw) return '';
  return String(raw)
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, ' $1 ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, ' $1 ')
    .replace(/data:image\/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=]+/gi, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function escapeRegExpStr(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ─────────────────────────────────────────────
// 한글 IME 조합 중간 상태(초성·연음 직전 받침) 호환 메모 제목 검색 유틸리티
// ─────────────────────────────────────────────
const HANGUL_CHO = [
  'ㄱ', 'ㄲ', 'ㄴ', 'ㄷ', 'ㄸ', 'ㄹ', 'ㅁ', 'ㅂ', 'ㅃ',
  'ㅅ', 'ㅆ', 'ㅇ', 'ㅈ', 'ㅉ', 'ㅊ', 'ㅋ', 'ㅌ', 'ㅍ', 'ㅎ'
];

// 종성 인덱스(1~27)가 다음 음절 초성으로 분리(연음)될 때: [앞 음절에 남는 종성 인덱스, 뒤 음절로 넘어가는 초성 문자]
const HANGUL_JONG_SPLIT: Record<number, [number, string]> = {
  1: [0, 'ㄱ'], 2: [0, 'ㄲ'], 3: [1, 'ㅅ'], 4: [0, 'ㄴ'], 5: [4, 'ㅈ'], 6: [4, 'ㅎ'],
  7: [0, 'ㄷ'], 8: [0, 'ㄹ'], 9: [8, 'ㄱ'], 10: [8, 'ㅁ'], 11: [8, 'ㅂ'], 12: [8, 'ㅅ'],
  13: [8, 'ㅌ'], 14: [8, 'ㅍ'], 15: [8, 'ㅎ'], 16: [0, 'ㅁ'], 17: [0, 'ㅂ'], 18: [17, 'ㅅ'],
  19: [0, 'ㅅ'], 20: [0, 'ㅆ'], 21: [0, 'ㅇ'], 22: [0, 'ㅈ'], 23: [0, 'ㅊ'], 24: [0, 'ㅋ'],
  25: [0, 'ㅌ'], 26: [0, 'ㅍ'], 27: [0, 'ㅎ']
};

const koreanImeRegexCache = new Map<string, RegExp>();
const koreanImeGlobalRegexCache = new Map<string, RegExp>();

function choRangePattern(choChar: string): string {
  const choIdx = HANGUL_CHO.indexOf(choChar);
  if (choIdx === -1) return escapeRegExpStr(choChar);
  const start = String.fromCharCode(0xac00 + choIdx * 588);
  const end = String.fromCharCode(0xac00 + choIdx * 588 + 587);
  return `(?:${escapeRegExpStr(choChar)}|[${start}-${end}])`;
}

/**
 * 한글 타이핑 도중의 토큰(초성 단독, 받침 입력 전, 다음 글자 초성이 앞 받침에 임시 결합된 상태 등)을
 * 끊김 없이 매칭하는 정규식을 생성합니다.
 */
export function buildKoreanImeTokenRegex(token: string): RegExp {
  const cached = koreanImeRegexCache.get(token);
  if (cached) return cached;

  const chars = Array.from(token);
  let pattern = '';

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const isLast = i === chars.length - 1;
    const code = ch.charCodeAt(0);

    // 1) 호환 초성 자모(ㄱ~ㅎ): 어느 위치에 있든 해당 초성 음절 전체 매칭
    if (HANGUL_CHO.includes(ch)) {
      pattern += choRangePattern(ch);
      continue;
    }

    // 2) 마지막 글자가 완성형 한글 음절(가~힣)인 경우: IME 조합 중간 상태까지 포괄
    if (isLast && code >= 0xac00 && code <= 0xd7a3) {
      const offset = code - 0xac00;
      const cho = Math.floor(offset / 588);
      const jung = Math.floor((offset % 588) / 28);
      const jong = offset % 28;

      if (jong === 0) {
        // 받침 없는 음절(예: '가' -> '가'~'갛' 모두 매칭하여 '강', '간' 등 타이핑 중 유지)
        const base = String.fromCharCode(0xac00 + cho * 588 + jung * 28);
        const endJong = String.fromCharCode(0xac00 + cho * 588 + jung * 28 + 27);
        pattern += `[${base}-${endJong}]`;
      } else {
        // 받침 있는 음절(예: '간' -> '간' 자체 또는 '가' + 초성 'ㄴ'[나-닣] 연음 대기 상태 매칭)
        const split = HANGUL_JONG_SPLIT[jong];
        if (split) {
          const [remainJong, nextCho] = split;
          const prevSyllable = String.fromCharCode(0xac00 + cho * 588 + jung * 28 + remainJong);
          pattern += `(?:${escapeRegExpStr(ch)}|${escapeRegExpStr(prevSyllable)}${choRangePattern(nextCho)})`;
        } else {
          pattern += escapeRegExpStr(ch);
        }
      }
      continue;
    }

    pattern += escapeRegExpStr(ch);
  }

  const re = new RegExp(pattern, 'i');
  if (koreanImeRegexCache.size > 250) {
    koreanImeRegexCache.clear();
  }
  koreanImeRegexCache.set(token, re);
  return re;
}

function boundedEditDistance(a: string, b: string, maxDist: number): number {
  const lenA = a.length;
  const lenB = b.length;
  if (Math.abs(lenA - lenB) > maxDist) return maxDist + 1;
  if (a === b) return 0;

  let prev = new Array<number>(lenB + 1);
  let curr = new Array<number>(lenB + 1);
  for (let j = 0; j <= lenB; j++) prev[j] = j;

  for (let i = 1; i <= lenA; i++) {
    curr[0] = i;
    let rowMin = curr[0];
    const chA = a.charCodeAt(i - 1);
    for (let j = 1; j <= lenB; j++) {
      const cost = chA === b.charCodeAt(j - 1) ? 0 : 1;
      const val = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + cost
      );
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[lenB];
}

function scoreFuzzyTitleToken(titleWords: string[], tokLower: string): number {
  if (tokLower.length < 2 || titleWords.length === 0) return 0;
  let best = 0;
  const maxEdit = tokLower.length >= 6 ? 2 : 1;

  for (const w of titleWords) {
    if (w.length < 2) continue;
    // 1) 오타 보정: 3글자 이상 단어에서 1~2글자 오타(예: "조선새대" ↔ "조선시대") 허용
    if (tokLower.length >= 3 && w.length >= 3) {
      const dist = boundedEditDistance(tokLower, w, maxEdit);
      if (dist <= maxEdit) {
        best = Math.max(best, dist === 1 ? 45 : 30);
        continue;
      }
    }
    // 2) 접두/어근 포함 보정: "조선시대" ↔ "조선"처럼 한쪽이 2글자 이상 공통 어근으로 시작
    if (w.length >= 2 && (tokLower.startsWith(w) || w.startsWith(tokLower.slice(0, 2)))) {
      best = Math.max(best, 25);
    }
  }
  return best;
}

/**
 * 메모 링크 검색 시 한글 조합 중(초성·연음 중간 단계 포함) 및 다중 단어·띄어쓰기 차이·경미한 오타까지 호환해 제목 매칭 점수를 산출.
 * 매칭되지 않으면 0, 매칭되면 우선순위 점수(> 0)를 반환합니다.
 */
export function scoreKoreanTitleMatch(title: string, rawQuery: string): number {
  if (!title) return 0;
  const q = rawQuery.trim();
  if (!q) return 1;

  const titleTrimmed = title.trim();
  const titleLower = titleTrimmed.toLowerCase();
  const qLower = q.toLowerCase();

  if (titleLower === qLower) return 1000;
  if (titleLower.startsWith(qLower)) return 600;

  const titleNoSpace = titleLower.replace(/\s+/g, '');
  const qNoSpace = qLower.replace(/\s+/g, '');
  if (qNoSpace.length >= 2 && titleNoSpace === qNoSpace) return 900;
  if (qNoSpace.length >= 2 && titleNoSpace.startsWith(qNoSpace)) return 560;

  const tokens = q.split(/\s+/).filter(Boolean);
  let directScore = 0;
  let exactMatchedCount = 0;
  let fuzzyScore = 0;
  let fuzzyMatchedCount = 0;
  let titleWords: string[] | null = null;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const tokLower = tok.toLowerCase();
    const directIdx = titleLower.indexOf(tokLower);
    if (directIdx !== -1) {
      exactMatchedCount++;
      if (i === 0 && directIdx === 0) directScore += 400;
      else if (directIdx === 0 || /[\s[\]()/_-]/.test(titleLower[directIdx - 1])) directScore += 120;
      else directScore += 60;
      continue;
    }
    const imeRe = buildKoreanImeTokenRegex(tok);
    const m = imeRe.exec(titleTrimmed);
    if (m) {
      exactMatchedCount++;
      if (i === 0 && m.index === 0) directScore += 320;
      else if (m.index === 0 || /[\s[\]()/_-]/.test(titleTrimmed[m.index - 1])) directScore += 90;
      else directScore += 40;
      continue;
    }

    if (!titleWords) {
      titleWords = titleLower.split(/[\s,./()[\]_-]+/).filter(Boolean);
    }
    const fScore = scoreFuzzyTitleToken(titleWords, tokLower);
    if (fScore > 0) {
      fuzzyMatchedCount++;
      fuzzyScore += fScore;
    }
  }

  // 1) 모든 검색 토큰이 직접/IME 매칭된 경우 (최우선 순위)
  if (exactMatchedCount === tokens.length) {
    return 100 + directScore;
  }

  // 2) 공백 차이("한글편지" ↔ "한글 편지")로 전체 문구가 포함되는 경우
  if (qNoSpace.length >= 2 && titleNoSpace.includes(qNoSpace)) {
    return 240;
  }

  // 3) 모든 토큰이 직접 매칭 + 오타/접두 보정으로 매칭된 경우 (예: "조선새대 한글 편지" → "조선시대 한글 사용 편지")
  const totalCovered = exactMatchedCount + fuzzyMatchedCount;
  if (tokens.length >= 2 && totalCovered === tokens.length && exactMatchedCount >= 1) {
    return 80 + directScore + fuzzyScore;
  }

  // 4) 다중 단어 중 과반(또는 2개 이상) 핵심 토큰이 직접 일치하는 부분 일치
  if (tokens.length >= 2 && exactMatchedCount >= Math.max(2, Math.ceil(tokens.length / 2))) {
    return 30 + directScore + fuzzyScore;
  }

  // 5) 단일 단어(3글자 이상) 오타 허용 (1글자 이내)
  if (tokens.length === 1 && tokens[0].length >= 3 && fuzzyScore >= 45) {
    return fuzzyScore;
  }

  return 0;
}

/**
 * 메모 제목에서 검색어(한글 조합 중간 상태 포함)와 일치하는 구간을 <mark class="search-hl">로 안전하게 강조합니다.
 */
export function highlightKoreanTitleMatch(title: string, rawQuery: string): string {
  if (!title) return '';
  const q = rawQuery.trim();
  if (!q) return escHtml(title);

  const tokens = q.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return escHtml(title);

  // 첫 번째 매칭 토큰 기준으로 깔끔하게 하이라이트 (다중 토큰은 순차 범위 마킹, 전역 정규식 캐시 재사용)
  const ranges: [number, number][] = [];
  for (const tok of tokens) {
    let re = koreanImeGlobalRegexCache.get(tok);
    if (!re) {
      re = new RegExp(buildKoreanImeTokenRegex(tok).source, 'gi');
      if (koreanImeGlobalRegexCache.size > 250) {
        koreanImeGlobalRegexCache.clear();
      }
      koreanImeGlobalRegexCache.set(tok, re);
    }
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(title)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex++;
        continue;
      }
      ranges.push([m.index, m.index + m[0].length]);
    }
  }
  if (ranges.length === 0) return escHtml(title);

  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: [number, number][] = [ranges[0]];
  for (let i = 1; i < ranges.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = ranges[i];
    if (cur[0] <= prev[1]) {
      prev[1] = Math.max(prev[1], cur[1]);
    } else {
      merged.push(cur);
    }
  }

  let out = '';
  let cursor = 0;
  for (const [s, e] of merged) {
    if (s > cursor) out += escHtml(title.slice(cursor, s));
    out += `<mark class="search-hl">${escHtml(title.slice(s, e))}</mark>`;
    cursor = e;
  }
  if (cursor < title.length) out += escHtml(title.slice(cursor));
  return out;
}

/** 영문·숫자(기호 ._ - 포함)로만 이루어진 토큰인지 판별 */
export function isAlnumSearchToken(token: string): boolean {
  const t = token.trim();
  return t.length > 0 && /^[a-z0-9][a-z0-9._-]*$/i.test(t);
}

/**
 * 정제된 소문자 텍스트에서 검색 토큰이 매칭되는지 판별합니다.
 * - 영문/숫자 2글자 이하(예: a4, ai): 앞뒤 모두 영문/숫자가 붙지 않은 완전 단어 경계만 허용
 * - 영문/숫자 3글자 이상(예: cal, obs): 앞쪽 단어 경계만 적용하여 3글자만 쳐도 접두어 매칭으로 즉시 검색 가능
 *   (exactBoundary=true 전달 시 길이에 관계없이 완전 단어 일치 여부를 판별하여 순위 정렬에 활용)
 */
export function matchesSearchToken(
  plainTextLower: string,
  tokenLower: string,
  exactBoundary = false
): boolean {
  if (!plainTextLower || !tokenLower) return false;
  if (!isAlnumSearchToken(tokenLower)) {
    return plainTextLower.includes(tokenLower);
  }
  const useExact = exactBoundary || tokenLower.length < 3;
  const cacheKey = `${useExact ? 'E:' : 'P:'}${tokenLower}`;
  let re = tokenBoundaryRegexCache.get(cacheKey);
  if (!re) {
    const escaped = escapeRegExpStr(tokenLower);
    re = useExact
      ? new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`)
      : new RegExp(`(?<![a-z0-9])${escaped}`);
    if (tokenBoundaryRegexCache.size > 200) {
      tokenBoundaryRegexCache.clear();
    }
    tokenBoundaryRegexCache.set(cacheKey, re);
  }
  return re.test(plainTextLower);
}

/**
 * 정제된 소문자 텍스트에서 검색 토큰이 등장한 횟수(TF)를 반환합니다.
 * - 영문/숫자 토큰은 matchesSearchToken과 동일한 단어 경계 규칙을 적용합니다.
 * - 한글 등 비영문 토큰은 겹치지 않는 부분 문자열 출현 횟수를 고속 집계합니다.
 */
export function countSearchTokenOccurrences(
  plainTextLower: string,
  tokenLower: string,
  maxCount = 20
): number {
  if (!plainTextLower || !tokenLower) return 0;
  if (!isAlnumSearchToken(tokenLower)) {
    let count = 0;
    let pos = 0;
    while (count < maxCount) {
      const idx = plainTextLower.indexOf(tokenLower, pos);
      if (idx === -1) break;
      count++;
      pos = idx + tokenLower.length;
    }
    return count;
  }
  const useExact = tokenLower.length < 3;
  const cacheKey = `${useExact ? 'EG:' : 'PG:'}${tokenLower}`;
  let re = tokenBoundaryRegexCache.get(cacheKey);
  if (!re) {
    const escaped = escapeRegExpStr(tokenLower);
    re = useExact
      ? new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'g')
      : new RegExp(`(?<![a-z0-9])${escaped}`, 'g');
    if (tokenBoundaryRegexCache.size > 200) {
      tokenBoundaryRegexCache.clear();
    }
    tokenBoundaryRegexCache.set(cacheKey, re);
  }
  re.lastIndex = 0;
  let count = 0;
  while (count < maxCount && re.exec(plainTextLower) !== null) {
    count++;
  }
  return count;
}

export interface MarkdownTextEditResult {
  replaceStart: number;
  replaceEnd: number;
  replacement: string;
  selectStartOffset: number;
  selectEndOffset: number;
}

/**
 * 마크다운 빠른 서식 바 액션(task, bullet, heading, bold, code, hr)을
 * 줄 중간 쪼개짐 없이 현재 줄/선택 줄 단위 접두사 토글 또는 인라인 감싸기로 계산합니다.
 */
export function computeMarkdownFormatEdit(
  text: string,
  selStartInput: number,
  selEndInput: number,
  action: 'task' | 'bullet' | 'heading' | 'bold' | 'code' | 'hr'
): MarkdownTextEditResult {
  const len = text.length;
  const selStart = Math.max(0, Math.min(selStartInput, len));
  const selEnd = Math.max(selStart, Math.min(selEndInput, len));

  if (action === 'task' || action === 'bullet' || action === 'heading') {
    const lineStart = selStart === 0 ? 0 : text.lastIndexOf('\n', selStart - 1) + 1;
    const effectiveEnd = selEnd > selStart && text[selEnd - 1] === '\n' ? selEnd - 1 : selEnd;
    const nextNl = text.indexOf('\n', Math.max(lineStart, effectiveEnd));
    const lineEnd = nextNl === -1 ? len : nextNl;
    const lines = text.slice(lineStart, lineEnd).split('\n');
    const nonEmpty = lines.filter(l => l.trim().length > 0);

    let transformed: string[];
    if (action === 'task') {
      const allTasks =
        nonEmpty.length > 0 && nonEmpty.every(l => /^([ \t]*)[-*+][ \t]+\[[ xX]\](?:[ \t]+|$)/.test(l));
      if (allTasks) {
        transformed = lines.map(l => l.replace(/^([ \t]*)[-*+][ \t]+\[[ xX]\](?:[ \t]+|$)/, '$1'));
      } else {
        transformed = lines.map((l, idx) => {
          if (lines.length > 1 && l.trim().length === 0 && idx > 0) return l;
          if (/^([ \t]*)[-*+][ \t]+\[[ xX]\](?:[ \t]+|$)/.test(l)) return l;
          if (/^([ \t]*)[-*+][ \t]+/.test(l)) {
            return l.replace(/^([ \t]*)[-*+][ \t]+/, '$1- [ ] ');
          }
          return l.replace(/^([ \t]*)/, '$1- [ ] ');
        });
      }
    } else if (action === 'bullet') {
      const allBullets =
        nonEmpty.length > 0 &&
        nonEmpty.every(l => /^([ \t]*)[-*+][ \t]+(?!\[[ xX]\](?:[ \t]|$))/.test(l));
      if (allBullets) {
        transformed = lines.map(l => l.replace(/^([ \t]*)[-*+][ \t]+/, '$1'));
      } else {
        transformed = lines.map((l, idx) => {
          if (lines.length > 1 && l.trim().length === 0 && idx > 0) return l;
          if (/^([ \t]*)[-*+][ \t]+\[[ xX]\](?:[ \t]+|$)/.test(l)) {
            return l.replace(/^([ \t]*)[-*+][ \t]+\[[ xX]\](?:[ \t]+|$)/, '$1- ');
          }
          if (/^([ \t]*)[-*+][ \t]+/.test(l)) return l;
          return l.replace(/^([ \t]*)/, '$1- ');
        });
      }
    } else {
      const allH2 = nonEmpty.length > 0 && nonEmpty.every(l => /^[ \t]*##[ \t]+/.test(l));
      if (allH2) {
        transformed = lines.map(l => l.replace(/^([ \t]*)##[ \t]+/, '$1'));
      } else {
        transformed = lines.map((l, idx) => {
          if (lines.length > 1 && l.trim().length === 0 && idx > 0) return l;
          return l.replace(/^([ \t]*)(?:#{1,6}[ \t]+)?/, '$1## ');
        });
      }
    }

    const replacement = transformed.join('\n');
    if (selStart === selEnd && lines.length === 1) {
      const delta = replacement.length - lines[0].length;
      const nextCaret = Math.max(0, Math.min(replacement.length, (selStart - lineStart) + delta));
      return {
        replaceStart: lineStart,
        replaceEnd: lineEnd,
        replacement,
        selectStartOffset: nextCaret,
        selectEndOffset: nextCaret,
      };
    }
    return {
      replaceStart: lineStart,
      replaceEnd: lineEnd,
      replacement,
      selectStartOffset: 0,
      selectEndOffset: replacement.length,
    };
  }

  const selected = text.slice(selStart, selEnd);
  if (action === 'bold') {
    if (selected.startsWith('**') && selected.endsWith('**') && selected.length >= 4) {
      const unwrapped = selected.slice(2, -2);
      return {
        replaceStart: selStart,
        replaceEnd: selEnd,
        replacement: unwrapped,
        selectStartOffset: 0,
        selectEndOffset: unwrapped.length,
      };
    }
    if (
      selStart >= 2 &&
      selEnd + 2 <= len &&
      text.slice(selStart - 2, selStart) === '**' &&
      text.slice(selEnd, selEnd + 2) === '**'
    ) {
      return {
        replaceStart: selStart - 2,
        replaceEnd: selEnd + 2,
        replacement: selected,
        selectStartOffset: 0,
        selectEndOffset: selected.length,
      };
    }
    const wrapped = `**${selected}**`;
    return {
      replaceStart: selStart,
      replaceEnd: selEnd,
      replacement: wrapped,
      selectStartOffset: 2,
      selectEndOffset: selected ? 2 + selected.length : 2,
    };
  }

  if (action === 'code') {
    if (selected.includes('\n')) {
      const needsLead = selStart > 0 && text[selStart - 1] !== '\n' ? '\n' : '';
      const fenced = `${needsLead}\`\`\`\n${selected}\n\`\`\`\n`;
      return {
        replaceStart: selStart,
        replaceEnd: selEnd,
        replacement: fenced,
        selectStartOffset: fenced.length,
        selectEndOffset: fenced.length,
      };
    }
    const wrapped = `\`${selected}\``;
    return {
      replaceStart: selStart,
      replaceEnd: selEnd,
      replacement: wrapped,
      selectStartOffset: 1,
      selectEndOffset: selected ? 1 + selected.length : 1,
    };
  }

  // hr
  const needsLead = selStart > 0 && text[selStart - 1] !== '\n' ? '\n' : '';
  const hrText = `${needsLead}\n---\n`;
  return {
    replaceStart: selStart,
    replaceEnd: selEnd,
    replacement: hrText,
    selectStartOffset: hrText.length,
    selectEndOffset: hrText.length,
  };
}

/**
 * 체크리스트·글머리·번호 목록 줄에서 Enter 입력 시 다음 항목 접두사를 자동 이어쓰거나,
 * 내용이 비어 있는 빈 항목에서 Enter 입력 시 목록을 깔끔하게 종료합니다.
 */
export function computeMarkdownListContinuation(
  text: string,
  selStart: number,
  selEnd: number
): MarkdownTextEditResult | null {
  if (selStart !== selEnd || selStart < 0 || selStart > text.length) return null;
  const lineStart = selStart === 0 ? 0 : text.lastIndexOf('\n', selStart - 1) + 1;
  const nextNl = text.indexOf('\n', selStart);
  const lineEnd = nextNl === -1 ? text.length : nextNl;
  const lineBefore = text.slice(lineStart, selStart);
  const lineAfter = text.slice(selStart, lineEnd);

  // 1) 체크리스트: - [ ] / - [x] / 1. [ ]
  const taskMatch = /^([ \t]*)([-*+]|\d+[.)])[ \t]+\[[ xX]\][ \t]+(.*)$/.exec(lineBefore);
  if (taskMatch) {
    const [, indent, marker, restBefore] = taskMatch;
    if (!restBefore.trim() && !lineAfter.trim()) {
      return {
        replaceStart: lineStart,
        replaceEnd: lineEnd,
        replacement: '',
        selectStartOffset: 0,
        selectEndOffset: 0,
      };
    }
    const numMarker = /^(\d+)([.)])$/.exec(marker);
    const nextMarker = numMarker ? `${parseInt(numMarker[1], 10) + 1}${numMarker[2]}` : marker;
    const ins = `\n${indent}${nextMarker} [ ] `;
    return {
      replaceStart: selStart,
      replaceEnd: selEnd,
      replacement: ins,
      selectStartOffset: ins.length,
      selectEndOffset: ins.length,
    };
  }

  // 2) 일반 글머리 기호: - / * / +
  const bulletMatch = /^([ \t]*)([-*+])[ \t]+(.*)$/.exec(lineBefore);
  if (bulletMatch) {
    const [, indent, bullet, restBefore] = bulletMatch;
    if (!restBefore.trim() && !lineAfter.trim()) {
      return {
        replaceStart: lineStart,
        replaceEnd: lineEnd,
        replacement: '',
        selectStartOffset: 0,
        selectEndOffset: 0,
      };
    }
    const ins = `\n${indent}${bullet} `;
    return {
      replaceStart: selStart,
      replaceEnd: selEnd,
      replacement: ins,
      selectStartOffset: ins.length,
      selectEndOffset: ins.length,
    };
  }

  // 3) 번호 목록: 1. / 1)
  const orderedMatch = /^([ \t]*)(\d+)([.)])[ \t]+(.*)$/.exec(lineBefore);
  if (orderedMatch) {
    const [, indent, numStr, delim, restBefore] = orderedMatch;
    if (!restBefore.trim() && !lineAfter.trim()) {
      return {
        replaceStart: lineStart,
        replaceEnd: lineEnd,
        replacement: '',
        selectStartOffset: 0,
        selectEndOffset: 0,
      };
    }
    const nextNum = parseInt(numStr, 10) + 1;
    const ins = `\n${indent}${nextNum}${delim} `;
    return {
      replaceStart: selStart,
      replaceEnd: selEnd,
      replacement: ins,
      selectStartOffset: ins.length,
      selectEndOffset: ins.length,
    };
  }

  return null;
}

/**
 * 목록 줄(또는 다중 줄 선택)에서 Tab / Shift+Tab 입력 시 2칸 들여쓰기·내어쓰기를 계산합니다.
 */
export function computeMarkdownListIndent(
  text: string,
  selStart: number,
  selEnd: number,
  outdent = false
): MarkdownTextEditResult | null {
  const len = text.length;
  const s = Math.max(0, Math.min(selStart, len));
  const e = Math.max(s, Math.min(selEnd, len));
  const lineStart = s === 0 ? 0 : text.lastIndexOf('\n', s - 1) + 1;
  const effectiveEnd = e > s && text[e - 1] === '\n' ? e - 1 : e;
  const nextNl = text.indexOf('\n', Math.max(lineStart, effectiveEnd));
  const lineEnd = nextNl === -1 ? len : nextNl;
  const lines = text.slice(lineStart, lineEnd).split('\n');

  const isListLine = (line: string) =>
    /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/.test(line);
  if (lines.length === 1 && s === e && !isListLine(lines[0])) {
    return null;
  }

  let firstLineDelta = 0;
  let totalDelta = 0;
  const updated = lines.map((line, idx) => {
    if (outdent) {
      if (line.startsWith('  ')) {
        if (idx === 0) firstLineDelta = -2;
        totalDelta -= 2;
        return line.slice(2);
      }
      if (line.startsWith('\t') || line.startsWith(' ')) {
        if (idx === 0) firstLineDelta = -1;
        totalDelta -= 1;
        return line.slice(1);
      }
      return line;
    } else {
      if (idx === 0) firstLineDelta = 2;
      totalDelta += 2;
      return '  ' + line;
    }
  });

  if (totalDelta === 0) return null;
  const replacement = updated.join('\n');
  const nextStart = Math.max(0, (s - lineStart) + firstLineDelta);
  const nextEnd = s === e ? nextStart : Math.max(nextStart, (e - lineStart) + totalDelta);
  return {
    replaceStart: lineStart,
    replaceEnd: lineEnd,
    replacement,
    selectStartOffset: nextStart,
    selectEndOffset: nextEnd,
  };
}

const REALTIME_KO_PARTICLE_RE =
  /(?:에서는|으로는|에게는|한테는|에서부터|으로부터|이라고|이라는|이라도|인가요|할까요|일까요|에서|에게|한테|으로|부터|까지|처럼|같이|보다|마다|조차|마저|밖에|대한|대해|하는|하기|은|는|이|가|을|를|의|에|로|와|과|도|만)$/;

/**
 * 실시간 키워드 검색용 쿼리 확장기:
 * - 한국어 조사·어미를 제거한 어근 후보 그룹([[원어, 어근], ...])을 생성해 "나무를 심는"으로 "나무 심기"도 매칭
 * - 초성 전용 입력(예: ㅅㅁㄹ, ㅇㅈㅇㅎ) 여부를 판별
 */
export function expandKoreanSearchQueryGroups(rawQuery: string): {
  groups: string[][];
  highlightTerms: string[];
  isChoseongQuery: boolean;
} {
  const trimmed = (rawQuery || '').trim();
  if (!trimmed) {
    return { groups: [], highlightTerms: [], isChoseongQuery: false };
  }
  const tokens = trimmed.toLowerCase().split(/\s+/).filter(Boolean);
  const isChoseongQuery = tokens.every(t => /^[ㄱ-ㅎ]+$/.test(t));

  const stopTokens = new Set(['법', '것', '점', '수', '등']);
  const groups: string[][] = [];
  const highlightSet = new Set<string>();

  for (const tok of tokens) {
    const cleanTok = tok.replace(/^[?!.,;:'"“”‘’()\[\]{}]+|[?!.,;:'"“”‘’()\[\]{}]+$/g, '');
    if (!cleanTok) continue;
    const variants = [cleanTok];
    highlightSet.add(cleanTok);

    if (cleanTok.length >= 2 && !isAlnumSearchToken(cleanTok)) {
      const stripped = cleanTok.replace(REALTIME_KO_PARTICLE_RE, '');
      if (stripped.length >= 1 && stripped !== cleanTok) {
        // 1글자 한자/명사(예: 책, 꽃, 새, 돌)도 조사 제거 시 유효 어근으로 허용
        variants.unshift(stripped);
        highlightSet.add(stripped);
      }
    }
    if (variants.length === 1 && stopTokens.has(variants[0]) && tokens.length > 1) {
      continue;
    }
    groups.push(variants);
  }

  if (groups.length === 0 && tokens.length > 0) {
    groups.push([tokens[0]]);
    highlightSet.add(tokens[0]);
  }

  return {
    groups,
    highlightTerms: Array.from(highlightSet),
    isChoseongQuery,
  };
}

/**
 * 검색어가 앞 200자(snippet) 뒤에 등장하는 긴 메모에서도 일치 문맥(±65자 KWIC)을 발췌해 보여줍니다.
 */
export function buildKwicSnippet(
  rawSnippet: string,
  fullBodyText: string | undefined,
  terms: string[],
  maxLen = 150
): string {
  const cleanSnip = (rawSnippet || '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '🖼️ ')
    .replace(/\s+/g, ' ')
    .trim();

  const validTerms = Array.from(new Set(terms.map(t => t.toLowerCase()).filter(Boolean)));
  if (validTerms.length === 0) return cleanSnip.slice(0, maxLen);

  // 긴 원본 검색어를 1글자 조사 제거 어근보다 우선 매칭 ("사과" 검색 시 앞부분의 "사람"에 걸려 점프 실패하는 문제 방지)
  const primaryTerms = validTerms.filter(t => t.length >= 2);
  const checkTerms = primaryTerms.length > 0 ? primaryTerms : validTerms;

  const snipLower = cleanSnip.toLowerCase();
  if (checkTerms.some(t => snipLower.includes(t))) {
    return cleanSnip.slice(0, maxLen);
  }

  const fullClean = (fullBodyText || '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '🖼️ ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!fullClean) return cleanSnip.slice(0, maxLen);

  const fullLower = fullClean.toLowerCase();
  let bestIdx = -1;
  for (const t of checkTerms) {
    const idx = fullLower.indexOf(t);
    if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
      bestIdx = idx;
    }
  }
  if (bestIdx === -1 && primaryTerms.length > 0) {
    const fallbackTerms = validTerms.filter(t => t.length === 1);
    if (fallbackTerms.some(t => snipLower.includes(t))) {
      return cleanSnip.slice(0, maxLen);
    }
    for (const t of fallbackTerms) {
      const idx = fullLower.indexOf(t);
      if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
        bestIdx = idx;
      }
    }
  }
  if (bestIdx === -1) return cleanSnip.slice(0, maxLen);

  const half = Math.floor(maxLen / 2);
  const start = Math.max(0, bestIdx - Math.min(55, half));
  const end = Math.min(fullClean.length, start + maxLen);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < fullClean.length ? '…' : '';
  return `${prefix}${fullClean.slice(start, end).trim()}${suffix}`;
}

/**
 * 유휴·백그라운드 전환 시 정규식 임시 캐시를 정리해 힙 메모리를 절감합니다.
 */
export function clearFormatterTransientCaches() {
  tokenBoundaryRegexCache.clear();
  koreanImeRegexCache.clear();
  koreanImeGlobalRegexCache.clear();
}
