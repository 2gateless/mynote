// ── 메모 작성·수정 모달의 텍스트에어리어 커서(Caret) 미러 픽셀 측정 및 가시 스크롤 정밀 보정 유틸리티
import { $ } from './dom';

let caretMirrorEl: HTMLDivElement | null = null;
let caretMarkerEl: HTMLSpanElement | null = null;
let lastMirrorTa: HTMLTextAreaElement | null = null;
let lastMirrorWidth = -1;
let cachedLineHeight = 24;

export function releaseCaretMirror() {
  if (caretMirrorEl) {
    caretMirrorEl.remove();
    caretMirrorEl = null;
  }
  caretMarkerEl = null;
  lastMirrorTa = null;
  lastMirrorWidth = -1;
}

/**
 * 미러 엘리먼트를 사용해 textarea 내 특정 문자 인덱스의 정확한 픽셀 Y좌표·줄 높이를 측정합니다.
 */
export function getTextareaCaretMetrics(ta: HTMLTextAreaElement, charIndex: number): { top: number; lineHeight: number } {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return { top: 0, lineHeight: 24 };
  }
  if (!caretMirrorEl) {
    caretMirrorEl = document.createElement('div');
    caretMirrorEl.setAttribute('aria-hidden', 'true');
    caretMirrorEl.style.position = 'fixed';
    caretMirrorEl.style.top = '-9999px';
    caretMirrorEl.style.left = '-9999px';
    caretMirrorEl.style.visibility = 'hidden';
    caretMirrorEl.style.pointerEvents = 'none';
    caretMirrorEl.style.whiteSpace = 'pre-wrap';
    caretMirrorEl.style.wordWrap = 'break-word';
    caretMirrorEl.style.overflowWrap = 'break-word';
    document.body.appendChild(caretMirrorEl);
  }
  if (!caretMarkerEl) {
    caretMarkerEl = document.createElement('span');
  }

  const curWidth = ta.clientWidth;
  if (lastMirrorTa !== ta || lastMirrorWidth !== curWidth) {
    const cs = window.getComputedStyle(ta);
    caretMirrorEl.style.boxSizing = cs.boxSizing;
    caretMirrorEl.style.width = `${curWidth}px`;
    caretMirrorEl.style.padding = cs.padding;
    caretMirrorEl.style.border = 'none';
    caretMirrorEl.style.font = cs.font;
    caretMirrorEl.style.fontSize = cs.fontSize;
    caretMirrorEl.style.fontFamily = cs.fontFamily;
    caretMirrorEl.style.fontWeight = cs.fontWeight;
    caretMirrorEl.style.lineHeight = cs.lineHeight;
    caretMirrorEl.style.letterSpacing = cs.letterSpacing;
    const parsedLh = parseFloat(cs.lineHeight);
    cachedLineHeight = Number.isFinite(parsedLh) && parsedLh > 0 ? parsedLh : 0;
    lastMirrorTa = ta;
    lastMirrorWidth = curWidth;
  }

  const safeIdx = Math.max(0, Math.min(charIndex, ta.value.length));
  caretMirrorEl.textContent = ta.value.slice(0, safeIdx);
  caretMarkerEl.textContent = ta.value.slice(safeIdx, safeIdx + 1) || '\u200b';
  caretMirrorEl.appendChild(caretMarkerEl);

  const lineHeight = cachedLineHeight > 0 ? cachedLineHeight : (caretMarkerEl.offsetHeight || 24);
  const top = caretMarkerEl.offsetTop;
  caretMirrorEl.textContent = '';
  return { top, lineHeight };
}

/**
 * 390px 이상인 #note-body 전체를 scrollIntoView('center')로 튀게 하지 않고,
 * 실제 커서(caret) 줄이 가시 영역 밖일 때만 필요한 만큼만 정밀 스크롤합니다.
 */
export function scrollTextareaCaretIntoView(
  modalBox: HTMLElement,
  ta: HTMLTextAreaElement,
  caretPos: number,
  restoreScroll?: { modalScrollTop: number; textareaScrollTop: number } | null
) {
  if (restoreScroll) {
    modalBox.scrollTop = restoreScroll.modalScrollTop;
    ta.scrollTop = restoreScroll.textareaScrollTop;
  }

  const { top: caretTop, lineHeight } = getTextareaCaretMetrics(ta, caretPos);

  // 1) textarea 자체 내부 스크롤 보정
  if (ta.scrollHeight > ta.clientHeight + 2) {
    const pad = 12;
    if (caretTop < ta.scrollTop + pad) {
      ta.scrollTop = Math.max(0, caretTop - pad);
    } else if (caretTop + lineHeight > ta.scrollTop + ta.clientHeight - pad) {
      ta.scrollTop = Math.max(0, caretTop + lineHeight - ta.clientHeight + pad);
    }
  }

  // 2) 모달 스크롤 보정 (커서 줄이 이미 화면 안에 보이면 0px 이동 — 화면 점프 방지)
  const boxRect = modalBox.getBoundingClientRect();
  const taRect = ta.getBoundingClientRect();
  const footerEl = $('note-modal-footer');
  const footerHeight = footerEl ? footerEl.offsetHeight : 76;
  const visibleTop = boxRect.top + 18;
  const visibleBottom = boxRect.bottom - footerHeight - 14;

  if (visibleBottom <= visibleTop) return;

  const caretViewportTop = taRect.top + (caretTop - ta.scrollTop);
  const caretViewportBottom = caretViewportTop + lineHeight;

  if (caretViewportBottom > visibleBottom) {
    modalBox.scrollTop += (caretViewportBottom - visibleBottom) + 18;
  } else if (caretViewportTop < visibleTop) {
    modalBox.scrollTop = Math.max(0, modalBox.scrollTop - (visibleTop - caretViewportTop) - 18);
  }
}

/**
 * 모달 내 활성 입력 필드(제목·키워드·본문)가 모바일 소프트 키보드나 하단 고정 푸터에 가려지지 않도록 보정합니다.
 */
export function ensureActiveFieldVisibleInModal(modalBox: HTMLElement, fieldEl: HTMLElement, preferEnd = false) {
  if (fieldEl instanceof HTMLTextAreaElement && fieldEl.id === 'note-body') {
    const pos = preferEnd ? fieldEl.value.length : (fieldEl.selectionEnd ?? fieldEl.value.length);
    scrollTextareaCaretIntoView(modalBox, fieldEl, pos);
    return;
  }

  const boxRect = modalBox.getBoundingClientRect();
  const fieldRect = fieldEl.getBoundingClientRect();
  const footerEl = $('note-modal-footer');
  const footerHeight = footerEl ? footerEl.offsetHeight : 96;
  const visibleTop = boxRect.top + 16;
  const visibleBottom = boxRect.bottom - footerHeight - 16;

  if (visibleBottom <= visibleTop) return;

  const groupEl = fieldEl.id === 'note-keywords'
    ? (fieldEl.closest('.form-group') as HTMLElement | null)
    : null;
  const targetBottom = groupEl ? Math.min(groupEl.getBoundingClientRect().bottom, fieldRect.bottom + 44) : fieldRect.bottom;
  const targetTop = groupEl ? groupEl.getBoundingClientRect().top : fieldRect.top - 24;

  if (targetBottom > visibleBottom) {
    const minNeeded = (targetBottom - visibleBottom) + 16;
    const idealTopAlign = targetTop - (boxRect.top + 14);
    const delta = idealTopAlign > minNeeded ? Math.min(idealTopAlign, minNeeded + 48) : minNeeded;
    modalBox.scrollTop += Math.max(0, delta);
  } else if (fieldRect.top < visibleTop) {
    const topTarget = Math.min(fieldRect.top, targetTop);
    modalBox.scrollTop = Math.max(0, modalBox.scrollTop - (visibleTop - topTarget) - 12);
  }
}
