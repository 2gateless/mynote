import { User } from 'firebase/auth';
import { CATEGORIES } from '../services/database';
import { escHtml, parseMarkdownBody } from '../utils/formatter';

export const $ = (id: string) => document.getElementById(id);

/**
 * 클립보드 API 우선 시도 후 구형 브라우저·비보안 컨텍스트에서 textarea + execCommand('copy') 폴백을 수행합니다.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 아래 폴백으로 진행
    }
  }
  if (typeof document === 'undefined') return false;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0;';
  document.body.appendChild(ta);
  try {
    ta.focus();
    ta.select();
    return Boolean(document.execCommand?.('copy'));
  } catch {
    return false;
  } finally {
    ta.remove();
  }
}

export interface ThrottledMarkdownRenderer {
  schedule: (md: string) => void;
  flushNow: (md: string) => Promise<void>;
  cancel: () => void;
}

/**
 * AI 스트리밍 응답을 일정 간격으로 마크다운 렌더링하며,
 * 단조 증가 시퀀스(renderSeq)로 비동기 역전 덮어쓰기를 차단하고 동일 마크다운 최종 재파싱을 생략합니다.
 */
export function createThrottledMarkdownRenderer(options: {
  intervalMs?: number;
  isActive: () => boolean;
  onHtml: (html: string, md: string) => void;
}): ThrottledMarkdownRenderer {
  const intervalMs = options.intervalMs ?? 120;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let latestMd = '';
  let lastRenderedMd = '';
  let lastRenderedHtml = '';
  let renderSeq = 0;

  const cancel = () => {
    renderSeq++;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const renderMarkdown = async (md: string): Promise<void> => {
    if (!options.isActive()) return;
    if (md === lastRenderedMd && lastRenderedHtml) {
      options.onHtml(lastRenderedHtml, md);
      return;
    }
    const seq = ++renderSeq;
    const html = await parseMarkdownBody(md);
    if (seq !== renderSeq || !options.isActive()) return;
    lastRenderedMd = md;
    lastRenderedHtml = html;
    options.onHtml(html, md);
  };

  const schedule = (md: string) => {
    latestMd = md;
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      void renderMarkdown(latestMd);
    }, intervalMs);
  };

  const flushNow = async (md: string): Promise<void> => {
    latestMd = md;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    await renderMarkdown(md);
  };

  return { schedule, flushNow, cancel };
}

let dialogHistorySyncHandler: (() => void) | null = null;

export function setDialogHistorySyncHandler(handler: (() => void) | null) {
  dialogHistorySyncHandler = handler;
}

/**
 * 네이티브 <dialog>를 Top Layer(showModal)로 안전하게 여는 헬퍼.
 * 구형 환경에서는 open 속성으로 폴백합니다.
 */
export function openDialog(idOrEl: string | HTMLElement | null, options?: { syncHistory?: boolean }) {
  const el = typeof idOrEl === 'string' ? $(idOrEl) : idOrEl;
  if (!el) return;
  const wasOpen = isDialogOpen(el);
  if (options?.syncHistory === false) {
    el.dataset.noHistorySync = '1';
  } else {
    delete el.dataset.noHistorySync;
  }
  if (typeof HTMLDialogElement !== 'undefined' && el instanceof HTMLDialogElement) {
    if (!el.open) {
      if (typeof el.showModal === 'function') {
        try {
          el.showModal();
        } catch {
          // 이미 열려 있거나 연결되지 않은 경우 open 속성 폴백
          el.setAttribute('open', '');
        }
      } else {
        el.setAttribute('open', '');
      }
    }
  } else {
    el.style.display = 'flex';
  }
  if (!wasOpen && options?.syncHistory !== false) {
    dialogHistorySyncHandler?.();
  }
}

/**
 * 네이티브 <dialog>를 안전하게 닫는 헬퍼.
 */
export function closeDialog(idOrEl: string | HTMLElement | null, options?: { syncHistory?: boolean }) {
  const el = typeof idOrEl === 'string' ? $(idOrEl) : idOrEl;
  if (!el) return;
  const wasOpen = isDialogOpen(el);
  delete el.dataset.noHistorySync;
  if (typeof HTMLDialogElement !== 'undefined' && el instanceof HTMLDialogElement) {
    if (el.open) {
      if (typeof el.close === 'function') {
        el.close();
      } else {
        el.removeAttribute('open');
      }
    }
  } else {
    el.style.display = 'none';
  }
  if (wasOpen && options?.syncHistory !== false) {
    dialogHistorySyncHandler?.();
  }
}

/**
 * 네이티브 <dialog> 또는 일반 오버레이가 현재 열려 있는지 판별합니다.
 */
export function isDialogOpen(idOrEl: string | HTMLElement | null): boolean {
  const el = typeof idOrEl === 'string' ? $(idOrEl) : idOrEl;
  if (!el) return false;
  if (typeof HTMLDialogElement !== 'undefined' && el instanceof HTMLDialogElement) {
    return el.open;
  }
  return Boolean(el.style.display && el.style.display !== 'none');
}

/**
 * 긴 작업 중간에 메인 스레드 제어권을 브라우저에 양보합니다 (scheduler.yield 우선, setTimeout 폴백).
 */
export function yieldToMain(): Promise<void> {
  const sched = (globalThis as any).scheduler;
  if (sched && typeof sched.yield === 'function') {
    return sched.yield();
  }
  return new Promise(resolve => setTimeout(resolve, 0));
}

// 태그 칩 HTML (클릭은 이벤트 위임으로 처리 — 키보드 접근성 포함)
export function tagChipHtml(category: string, tag: string, className: string, style = '') {
  return `<button type="button" class="${className}" data-tag-link data-cat="${escHtml(category)}" data-tag="${escHtml(tag)}"${style ? ` style="${style}"` : ''}>#${escHtml(tag)}</button>`;
}

// 위임된 클릭 이벤트에서 태그 칩을 처리. 처리했으면 true
export function handleTagLink(
  e: Event,
  onOpenList: (catId: string, tag: string | null) => void
): boolean {
  const el = (e.target as HTMLElement).closest('[data-tag-link]') as HTMLElement | null;
  if (!el) return false;
  e.preventDefault();
  e.stopPropagation();
  if (el.dataset.cat) onOpenList(el.dataset.cat, el.dataset.tag || null);
  return true;
}

export function insertAtCursor(
  ta: HTMLTextAreaElement,
  text: string,
  selection?: {
    start: number;
    end: number;
    preventScroll?: boolean;
    selectStartOffset?: number;
    selectEndOffset?: number;
  }
) {
  const len = ta.value.length;
  const start = selection ? Math.max(0, Math.min(selection.start, len)) : (ta.selectionStart ?? len);
  const end = selection ? Math.max(start, Math.min(selection.end, len)) : (ta.selectionEnd ?? start);
  const prevScrollTop = ta.scrollTop;

  ta.focus(selection?.preventScroll ? { preventScroll: true } : undefined);
  try {
    ta.setSelectionRange(start, end);
  } catch {}

  const normalizedText = text.replace(/\r\n/g, '\n');

  if (normalizedText === ta.value.slice(start, end)) {
    if (selection?.preventScroll) {
      ta.scrollTop = prevScrollTop;
    }
    const defaultNext = start + normalizedText.length;
    const nextStart =
      selection?.selectStartOffset !== undefined ? start + selection.selectStartOffset : defaultNext;
    const nextEnd =
      selection?.selectEndOffset !== undefined ? start + selection.selectEndOffset : nextStart;
    try {
      ta.setSelectionRange(nextStart, nextEnd);
    } catch {}
    return;
  }

  // 브라우저 네이티브 실행취소(Ctrl+Z) 스택을 보존하기 위해 execCommand('insertText')를 우선 시도
  let insertedWithUndo = false;
  if (
    typeof document !== 'undefined' &&
    document.activeElement === ta &&
    typeof document.execCommand === 'function'
  ) {
    try {
      const prevVal = ta.value;
      const ok = document.execCommand('insertText', false, normalizedText);
      const changed =
        ta.value !== prevVal ||
        (normalizedText === '' && ta.value.length === len - (end - start));
      if (ok && changed) {
        insertedWithUndo = true;
      }
    } catch {
      insertedWithUndo = false;
    }
  }

  if (!insertedWithUndo) {
    if (typeof ta.setRangeText === 'function') {
      ta.setRangeText(normalizedText, start, end, 'end');
    } else {
      ta.value = ta.value.slice(0, start) + normalizedText + ta.value.slice(end);
    }
  }

  if (selection?.preventScroll) {
    ta.scrollTop = prevScrollTop;
  }
  const defaultNext = start + normalizedText.length;
  const nextStart =
    selection?.selectStartOffset !== undefined ? start + selection.selectStartOffset : defaultNext;
  const nextEnd =
    selection?.selectEndOffset !== undefined ? start + selection.selectEndOffset : nextStart;
  const maxLen = ta.value.length;
  try {
    ta.setSelectionRange(
      Math.max(0, Math.min(nextStart, maxLen)),
      Math.max(0, Math.min(nextEnd, maxLen))
    );
  } catch {}
}

export function renderUserBar(user: Pick<User, 'displayName' | 'email' | 'photoURL'>) {
  const av = $('user-bar-avatar');
  const nameEl = $('user-bar-name');
  const displayName = user.displayName || user.email || '';
  if (nameEl && nameEl.textContent !== displayName) {
    nameEl.textContent = displayName;
  }
  if (av) {
    const safePhoto =
      typeof user.photoURL === 'string' && /^https:\/\//i.test(user.photoURL) ? user.photoURL : '';
    const initial = (user.displayName || user.email || 'U')[0].toUpperCase();
    if (safePhoto) {
      const existingImg = av.querySelector('img');
      if (
        av.className === 'user-bar-avatar' &&
        existingImg &&
        (existingImg.getAttribute('data-photo-url') === safePhoto ||
          existingImg.getAttribute('src') === safePhoto)
      ) {
        return;
      }
      av.textContent = '';
      av.className = 'user-bar-avatar';
      // innerHTML 대신 DOM API로 생성 (URL 이스케이프 문제 방지 및 중복 재렌더링 깜빡임 차단)
      const img = document.createElement('img');
      img.referrerPolicy = 'no-referrer';
      img.src = safePhoto;
      img.setAttribute('data-photo-url', safePhoto);
      img.alt = '';
      img.onerror = () => {
        av.textContent = initial;
        av.className = 'user-bar-avatar-default';
      };
      av.appendChild(img);
    } else {
      if (av.className === 'user-bar-avatar-default' && av.textContent === initial && !av.querySelector('img')) {
        return;
      }
      av.textContent = initial;
      av.className = 'user-bar-avatar-default';
    }
  }
}

/**
 * CATEGORIES 상수를 단일 진실 공급원(SSOT)으로 사용하여 홈 화면 폴더 목록을 렌더링합니다.
 * 기존 카운트 값이 있으면 함께 유지합니다.
 */
export function renderFoldersList(counts: Record<string, number> = {}) {
  const listEl = $('folders-list');
  if (!listEl) return;
  listEl.innerHTML = Object.entries(CATEGORIES)
    .map(([catId, info]) => {
      const count = Math.max(0, counts[catId] || 0);
      return `<button type="button" class="folder-row" data-cat="${escHtml(catId)}">
        <span class="folder-name">${escHtml(info.name)}</span>
        <span class="folder-meta"><span class="folder-count" id="cnt-${escHtml(catId)}">${count}</span> <span class="folder-arrow" aria-hidden="true">›</span></span>
      </button>`;
    })
    .join('');
}
