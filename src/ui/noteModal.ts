import { doc, Timestamp, updateDoc } from 'firebase/firestore';
import { db } from '../services/firebase';
import { appState } from '../state';
import {
  CATEGORIES,
  SUB_TAGS,
  getNoteCategories,
  getNoteTags,
  createNoteWithIndex,
  updateNoteWithIndex,
  updateNoteIndexEmbeddingMeta,
  propagateNoteTitleRename,
  NoteConflictError
} from '../services/database';
import {
  escHtml,
  toMillis,
  scoreKoreanTitleMatch,
  highlightKoreanTitleMatch,
  computeMarkdownFormatEdit,
  computeMarkdownListContinuation,
  computeMarkdownListIndent
} from '../utils/formatter';
import { collectImagePaths } from '../utils/imagePaths';
import { formatImageUploadError, snapshotImageInputToBlob } from '../utils/imageFileReader';
import { showToast } from '../utils/toast';
import { openPinModal, syncPinFromUserMeta, getStoredLockPin, requestVerifiedPin } from './pinModal';
import { Note, NoteIndexItem } from '../types';
import { $, insertAtCursor, openDialog, closeDialog, isDialogOpen } from './dom';
import { createBodyInsertStateController, LiveBodySelectionInput } from './bodyInsertState';

export const NOTE_DRAFT_KEY = 'mynote_new_note_draft_v1';
export const NOTE_EDIT_DRAFT_PREFIX = 'mynote_edit_draft_v1_';

export interface NoteModalDeps {
  getAi: () => Promise<typeof import('../services/ai')>;
  getImage: () => Promise<typeof import('../utils/image')>;
  ensureSearchIndexReady: () => boolean;
  ensureAllNotesCache: () => void;
  onEditorOpened?: () => void;
  isNotesLoaded: () => boolean;
  openList: (catId: string, tag?: string | null) => void;
  openDetail: (note: Note, from?: string) => Promise<void>;
  getDetailFrom: () => string;
  openAiConfigModal?: () => void;
  onCacheNoteUpdated: (
    noteId: string,
    updated: Partial<NoteIndexItem> & { body?: string; locked?: boolean; title?: string },
    detailFrom: string
  ) => void;
}

export interface NoteModalApi {
  openAddModal: (preferredCatId?: string | null, prefillTitle?: string) => void;
  openEditModal: (note: Note) => void;
  closeModal: (saved?: boolean) => void;
  requestCloseModal: (saved?: boolean) => boolean;
  closeNoteLinkModal: () => void;
  closeImageSubModals: () => void;
  isNoteLinkModalOpen: () => boolean;
  isLockedEditorOpen: () => boolean;
  isEditorDirty: () => boolean;
  refreshNoteLinkListIfOpen: () => void;
  clearDraftTimer: () => void;
  invalidateEmbeddingPipeline: (noteId: string) => void;
}

interface NoteFormSnapshot {
  title: string;
  body: string;
  keywords: string;
  pinned: boolean;
  locked: boolean;
  categories: string[];
  tags: string[];
  savedAt?: number;
  baseUpdatedMs?: number;
  uploadedImages?: { url: string; path: string }[];
}

export function initNoteModalModule(deps: NoteModalDeps): NoteModalApi {
  const koCollator = new Intl.Collator('ko');
  const noteLinkModal = $('note-link-modal') as HTMLElement | null;
  const noteLinkSearchInput = $('note-link-search-input') as HTMLInputElement | null;
  const noteLinkSearchClear = $('note-link-search-clear') as HTMLButtonElement | null;
  const noteLinkList = $('note-link-list') as HTMLElement | null;
  const noteCategoryOptionsEl = $('note-category-options') as HTMLElement | null;
  const catMultiselectTrigger = $('cat-multiselect-trigger') as HTMLButtonElement | null;
  const catMultiselectLabel = $('cat-multiselect-label') as HTMLElement | null;
  const catMultiselectArrow = $('cat-multiselect-arrow') as HTMLElement | null;
  const catMultiselectPanel = $('cat-multiselect-panel') as HTMLElement | null;
  const inlineImgBtn = $('inline-img-btn') as HTMLButtonElement | null;
  const inlineImgInput = $('inline-img-input') as HTMLInputElement | null;
  const cameraImgInput = $('camera-img-input') as HTMLInputElement | null;
  const ocrImgInput = $('ocr-img-input') as HTMLInputElement | null;
  const imgSourceModal = $('img-source-modal') as HTMLElement | null;
  const noteBodyEl = $('note-body') as HTMLTextAreaElement | null;
  const noteKeywordsEl = $('note-keywords') as (HTMLTextAreaElement | HTMLInputElement) | null;
  const keywordChipsPreviewEl = $('keyword-chips-preview') as HTMLElement | null;
  const btnKeywordAppend = $('btn-keyword-append') as HTMLButtonElement | null;
  const btnAiSuggestMeta = $('btn-ai-suggest-meta') as HTMLButtonElement | null;
  const mdQuickBar = $('md-quick-bar') as HTMLElement | null;
  const draftRecoveryBanner = $('draft-recovery-banner') as HTMLElement | null;
  const draftRecoveryMsg = $('draft-recovery-msg') as HTMLElement | null;
  const btnDraftRestore = $('btn-draft-restore') as HTMLButtonElement | null;
  const btnDraftDiscard = $('btn-draft-discard') as HTMLButtonElement | null;
  const LAST_CAT_STORAGE_KEY = 'mynote_last_used_cat_v1';

  let noteLinkRenderLimit = 80;
  let activeNoteLinkIndex = -1;
  let visibleNoteLinkTitles: string[] = [];
  let suppressFocusRestoreUntil = 0;
  const bodyInsertState = createBodyInsertStateController();
  let savedNoteLinkPosition: {
    modalScrollTop: number;
    textareaScrollTop: number;
    selectionStart: number;
    selectionEnd: number;
  } | null = null;
  let triggeredLinkByDoubleBracket = false;
  let draftSaveTimer: ReturnType<typeof setTimeout> | null = null;
  let modalSessionToken = 0;
  let initialNoteFormSnapshot: NoteFormSnapshot | null = null;
  let editingBaseUpdatedMs = 0;
  let pendingRecoveryDraft: {
    key: string;
    draft: NoteFormSnapshot;
    fallbackCats: string[];
    isEdit: boolean;
    isStale: boolean;
  } | null = null;
  let sessionUploadedInlineImages: { url: string; path: string }[] = [];
  let activeImageUploadCount = 0; // 연속 붙여넣기/업로드 시 버튼 상태 경합 방지 카운터
  let imagePastePlaceholderSeq = 0;
  let galleryPickNeedsCrop = false;
  let isAwaitingExternalPicker = false;
  let currentPinnedState = false;
  const IMG_UPLOAD_PLACEHOLDER_RE = /\n?(?:!\[이미지 업로드 중\.\.\. #\d+\]\(\)|\[📝 글자 추출 중\.\.\. #\d+\])\n?/g;
  function stripImageUploadPlaceholders(raw: string): string {
    return raw.replace(IMG_UPLOAD_PLACEHOLDER_RE, '\n');
  }
  let cropModalModulePromise: Promise<typeof import('./imageCropModal')> | null = null;
  function getCropModal() {
    if (!cropModalModulePromise) {
      cropModalModulePromise = import('./imageCropModal').catch(err => {
        cropModalModulePromise = null;
        throw err;
      });
    }
    return cropModalModulePromise;
  }
  let externalPickerResetTimer: ReturnType<typeof setTimeout> | null = null;
  function markAwaitingExternalPicker() {
    isAwaitingExternalPicker = true;
    if (externalPickerResetTimer) clearTimeout(externalPickerResetTimer);
    externalPickerResetTimer = setTimeout(() => {
      externalPickerResetTimer = null;
      isAwaitingExternalPicker = false;
    }, 60000);
  }
  function clearAwaitingExternalPicker() {
    isAwaitingExternalPicker = false;
    if (externalPickerResetTimer) {
      clearTimeout(externalPickerResetTimer);
      externalPickerResetTimer = null;
    }
  }
  const isAnySubDialogOpen = () =>
    isDialogOpen(noteLinkModal) || isDialogOpen(imgSourceModal) || isDialogOpen('img-crop-modal');
  let isSaving = false;
  let recognition: any = null;
  let isRecording = false;

  const embeddingPipelineSeqMap = new Map<string, number>();
  const deletedNoteIds = new Set<string>();

  function invalidateEmbeddingPipeline(noteId: string) {
    if (deletedNoteIds.size > 200) {
      const oldest = deletedNoteIds.values().next().value;
      if (oldest) deletedNoteIds.delete(oldest);
    }
    deletedNoteIds.add(noteId);
    embeddingPipelineSeqMap.set(noteId, (embeddingPipelineSeqMap.get(noteId) || 0) + 1);
  }

  function getSelectedCategoriesFromUI(): string[] {
    if (!noteCategoryOptionsEl) return appState.currentCat ? [appState.currentCat] : [Object.keys(CATEGORIES)[0]];
    return Array.from(noteCategoryOptionsEl.querySelectorAll<HTMLInputElement>('input.cat-option-cb:checked'))
      .map(cb => cb.value)
      .filter(v => v in CATEGORIES);
  }

  function setCategoryPanelOpen(open: boolean) {
    if (!catMultiselectPanel || !catMultiselectTrigger || !catMultiselectArrow) return;
    catMultiselectPanel.style.display = open ? 'block' : 'none';
    catMultiselectTrigger.classList.toggle('open', open);
    catMultiselectTrigger.setAttribute('aria-expanded', String(open));
    catMultiselectArrow.textContent = open ? '▲ 닫기' : '▾ 선택';
  }

  function updateCategoryMultiselectLabel(selectedCats: string[]) {
    const names = selectedCats
      .map(id => CATEGORIES[id] ? `${CATEGORIES[id].icon} ${CATEGORIES[id].name}` : '')
      .filter(Boolean);
    if (catMultiselectLabel) {
      catMultiselectLabel.textContent = names.length > 0
        ? (names.length > 1 ? `${names.join(' · ')} (${names.length}개)` : names[0])
        : '카테고리를 선택하세요';
    }
    if (!appState.editingNoteId && selectedCats.length > 0) {
      const modalTitle = $('modal-title');
      const titleSuffix = selectedCats.map(id => CATEGORIES[id]?.name || '').filter(Boolean).join(', ');
      if (modalTitle) modalTitle.textContent = `새 메모 — ${titleSuffix}`;
    }
  }

  function renderCategorySelect(selectedCatIds: string | string[]) {
    const arr = Array.isArray(selectedCatIds) ? selectedCatIds : [selectedCatIds];
    const valid = arr.filter(id => id && id in CATEGORIES);
    const selectedSet = new Set(valid.length > 0 ? valid : [Object.keys(CATEGORIES)[0]]);
    setCategoryPanelOpen(false);
    if (noteCategoryOptionsEl) {
      noteCategoryOptionsEl.innerHTML = Object.entries(CATEGORIES)
        .map(([id, info]) => {
          const isSel = selectedSet.has(id);
          return `<label class="cat-option-chip${isSel ? ' selected' : ''}" data-cat-id="${escHtml(id)}">
            <input type="checkbox" class="cat-option-cb" value="${escHtml(id)}"${isSel ? ' checked' : ''}>
            <span>${info.icon} ${escHtml(info.name)}</span>
            <span class="cat-option-check">${isSel ? '✓' : ''}</span>
          </label>`;
        })
        .join('');
    }
    updateCategoryMultiselectLabel(Array.from(selectedSet));
  }

  function getSelectedTagsFromUI(): string[] {
    const to = $('tag-options');
    if (!to) return [];
    return Array.from(to.querySelectorAll<HTMLInputElement>('input[name="note-tag"]:checked'))
      .map(el => el.value)
      .filter(Boolean);
  }

  function renderTagOptions(catIds: string | string[], selectedTagsInput: string | string[] | null) {
    const tg = $('tag-group');
    const to = $('tag-options');
    if (!tg || !to) return;
    const cats = Array.isArray(catIds) ? catIds : [catIds];
    const mergedTags = Array.from(new Set(cats.flatMap(cid => SUB_TAGS[cid] || [])));
    const selectedSet = new Set(
      Array.isArray(selectedTagsInput)
        ? selectedTagsInput.filter(Boolean)
        : (selectedTagsInput ? [selectedTagsInput] : [])
    );
    if (mergedTags.length > 0) {
      tg.style.display = 'block';
      to.innerHTML = mergedTags.map((tag) => `
        <label style="display:inline-flex">
          <input type="checkbox" name="note-tag" value="${escHtml(tag)}" class="tag-radio" ${selectedSet.has(tag) ? 'checked' : ''}>
          <span class="tag-label">${escHtml(tag)}</span>
        </label>
      `).join('');
    } else {
      tg.style.display = 'none';
      to.innerHTML = '';
    }
  }

  function setLockToggleUI(isLocked: boolean) {
    const cb = $('note-locked') as HTMLInputElement | null;
    const wrap = $('lock-toggle-wrap');
    if (cb) cb.checked = isLocked;
    if (wrap) {
      wrap.classList.toggle('active', isLocked);
      wrap.title = isLocked ? '잠금됨 (클릭 시 해제)' : '잠금 설정';
    }
  }

  function setPinToggleUI(isPinned: boolean) {
    currentPinnedState = isPinned;
  }

  function normalizeKeywordsString(raw: string): string {
    return raw
      .split(',')
      .map(k => k.trim())
      .filter(Boolean)
      .join(', ');
  }

  function autoResizeKeywordInput() {
    if (!noteKeywordsEl || !(noteKeywordsEl instanceof HTMLTextAreaElement)) return;
    noteKeywordsEl.style.height = 'auto';
    const nextH = Math.min(120, Math.max(46, noteKeywordsEl.scrollHeight));
    noteKeywordsEl.style.height = `${nextH}px`;
  }

  function renderKeywordChipsPreview() {
    if (!keywordChipsPreviewEl || !noteKeywordsEl) return;
    const items = noteKeywordsEl.value
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    if (items.length === 0) {
      keywordChipsPreviewEl.style.display = 'none';
      keywordChipsPreviewEl.innerHTML = '';
      return;
    }
    keywordChipsPreviewEl.style.display = 'flex';
    keywordChipsPreviewEl.innerHTML = items
      .map((kw, idx) =>
        `<button type="button" class="keyword-chip-item" data-kw-idx="${idx}" title="탭하여 '${escHtml(kw)}' 키워드 삭제">` +
        `<span>${escHtml(kw)}</span><span class="keyword-chip-remove" aria-hidden="true">✕</span></button>`
      )
      .join('');
  }

  function fillNoteForm(title: string, body: string, keywords: string, modalTitleText: string) {
    const titleEl = $('note-title') as HTMLInputElement | null;
    const bodyEl = $('note-body') as HTMLTextAreaElement | null;
    const keywordsEl = $('note-keywords') as (HTMLInputElement | HTMLTextAreaElement) | null;
    const modalTitle = $('modal-title');
    if (titleEl) titleEl.value = title;
    if (bodyEl) bodyEl.value = body;
    if (keywordsEl) keywordsEl.value = keywords;
    if (modalTitle) modalTitle.textContent = modalTitleText;
    autoResizeKeywordInput();
    renderKeywordChipsPreview();
  }

  function takeCurrentFormSnapshot(): NoteFormSnapshot {
    const titleEl = $('note-title') as HTMLInputElement | null;
    const bodyEl = $('note-body') as HTMLTextAreaElement | null;
    const keywordsEl = $('note-keywords') as (HTMLInputElement | HTMLTextAreaElement) | null;
    const lockedEl = $('note-locked') as HTMLInputElement | null;
    return {
      title: (titleEl?.value || '').trim(),
      body: stripImageUploadPlaceholders(bodyEl?.value || '').trim(),
      keywords: normalizeKeywordsString(keywordsEl?.value || ''),
      pinned: currentPinnedState,
      locked: !!lockedEl?.checked,
      categories: getSelectedCategoriesFromUI(),
      tags: getSelectedTagsFromUI()
    };
  }

  function isSnapshotDirty(current: NoteFormSnapshot): boolean {
    const init = initialNoteFormSnapshot;
    if (!init) return false;
    if (sessionUploadedInlineImages.length > 0) return true;
    if (current.title !== init.title) return true;
    if (current.body !== init.body) return true;
    if (current.keywords !== init.keywords) return true;
    if (current.pinned !== init.pinned) return true;
    if (current.locked !== init.locked) return true;
    if (init.categories.slice().sort().join(',') !== current.categories.slice().sort().join(',')) return true;
    if (init.tags.slice().sort().join(',') !== current.tags.slice().sort().join(',')) return true;
    return false;
  }

  function isNoteFormDirty(): boolean {
    const modal = $('note-modal');
    if (!modal || !isDialogOpen(modal) || !initialNoteFormSnapshot) return false;
    if (sessionUploadedInlineImages.length > 0) return true;
    return isSnapshotDirty(takeCurrentFormSnapshot());
  }

  function getActiveDraftKey(noteId?: string | null): string {
    const targetId = noteId !== undefined ? noteId : appState.editingNoteId;
    return targetId ? `${NOTE_EDIT_DRAFT_PREFIX}${targetId}` : NOTE_DRAFT_KEY;
  }

  function pruneOldEditDrafts(keepKey?: string) {
    try {
      const editEntries = Object.keys(localStorage)
        .filter(k => k.startsWith(NOTE_EDIT_DRAFT_PREFIX) && k !== keepKey)
        .map(k => {
          let savedAt = 0;
          try {
            const parsed = JSON.parse(localStorage.getItem(k) || '{}');
            savedAt = typeof parsed?.savedAt === 'number' ? parsed.savedAt : 0;
          } catch {}
          return { key: k, savedAt };
        })
        .sort((a, b) => a.savedAt - b.savedAt);
      if (editEntries.length > 4) {
        for (const entry of editEntries.slice(0, editEntries.length - 4)) {
          localStorage.removeItem(entry.key);
        }
      }
    } catch {}
  }

  function clearDraft(noteId?: string | null) {
    if (draftSaveTimer) {
      clearTimeout(draftSaveTimer);
      draftSaveTimer = null;
    }
    try {
      localStorage.removeItem(getActiveDraftKey(noteId));
    } catch {}
  }

  function flushDraftNow() {
    if (draftSaveTimer) {
      clearTimeout(draftSaveTimer);
      draftSaveTimer = null;
    }
    const modal = $('note-modal');
    if (!modal || !isDialogOpen(modal)) return;
    try {
      const key = getActiveDraftKey();
      const snap = takeCurrentFormSnapshot();
      // 잠금 메모는 보안을 위해 로컬 임시저장에 남기지 않음
      if (snap.locked) {
        localStorage.removeItem(key);
        return;
      }
      if (appState.editingNoteId) {
        if (isSnapshotDirty(snap)) {
          pruneOldEditDrafts(key);
          const baseUpdatedMs =
            editingBaseUpdatedMs ||
            toMillis(appState.currentNote?.updatedAt) ||
            0;
          localStorage.setItem(
            key,
            JSON.stringify({
              ...snap,
              savedAt: Date.now(),
              baseUpdatedMs,
              uploadedImages: sessionUploadedInlineImages,
            })
          );
          hideDraftRecoveryBanner();
        } else if (!pendingRecoveryDraft) {
          localStorage.removeItem(key);
        }
      } else {
        if (snap.title || snap.body || snap.keywords) {
          localStorage.setItem(
            key,
            JSON.stringify({
              ...snap,
              savedAt: Date.now(),
              uploadedImages: sessionUploadedInlineImages,
            })
          );
          hideDraftRecoveryBanner();
        } else if (!pendingRecoveryDraft) {
          localStorage.removeItem(key);
        }
      }
    } catch {}
  }

  function scheduleSaveDraft() {
    if (draftSaveTimer) clearTimeout(draftSaveTimer);
    // 타이핑 중 동기 localStorage 쓰기 빈도를 대폭 줄여 모바일 입력/스크롤 60fps 유지
    draftSaveTimer = setTimeout(() => {
      draftSaveTimer = null;
      flushDraftNow();
    }, 2500);
  }

  let lastFocusedFieldId: string | null = null;
  let lastModalPointerDownAt = 0;
  let restoreCursorTimer: ReturnType<typeof setTimeout> | null = null;
  let savedEditCursor: {
    modalScrollTop: number;
    fieldId: string | null;
    selectionStart: number;
    selectionEnd: number;
    textareaScrollTop: number;
  } | null = null;
  let lastViewportHeight = typeof window !== 'undefined' ? (window.visualViewport?.height || window.innerHeight) : 0;

  let focusVisibilityTimers: ReturnType<typeof setTimeout>[] = [];
  function clearFocusVisibilityTimers() {
    for (const t of focusVisibilityTimers) clearTimeout(t);
    focusVisibilityTimers = [];
  }

  function scheduleActiveFieldVisibilityCheck(fieldEl: HTMLElement) {
    clearFocusVisibilityTimers();
    const runCheck = () => {
      const overlay = $('note-modal');
      if (!overlay || !isDialogOpen(overlay) || isAnySubDialogOpen()) return;
      if (document.activeElement !== fieldEl) return;
      const modalBox = overlay.querySelector('.modal') as HTMLElement | null;
      if (modalBox) ensureActiveFieldVisibleInModal(modalBox, fieldEl);
    };
    requestAnimationFrame(runCheck);
    // 모바일 소프트 키보드 슬라이드업 애니메이션 진행 중 및 완료 시점에 걸쳐 가시성 보장
    focusVisibilityTimers.push(setTimeout(runCheck, 120));
    focusVisibilityTimers.push(setTimeout(runCheck, 280));
  }

  ['note-title', 'note-body', 'note-keywords'].forEach(id => {
    const el = $(id);
    if (el) {
      el.addEventListener('focus', () => {
        lastFocusedFieldId = id;
        // #note-body는 멀티라인 본문이므로 포커스 시 3연속 강제 스크롤 타이머를 돌리면 사용자 터치 스크롤이 꺾임
        if (id !== 'note-body') {
          scheduleActiveFieldVisibilityCheck(el);
        }
      });
    }
  });

  // 본문(#note-body) 커서 위치는 실제 본문에 포커스가 있고 서브 모달이 닫혀 있을 때만 기록합니다.
  // 주의: blur 이벤트에서는 모바일 키보드 닫힘·하위 <dialog> inert 전환 시 selectionStart가 0으로 리셋되어
  // 기존 커서 위치를 최상단(0)으로 오염시키므로 절대 blur에서 스냅샷을 덮어쓰지 않습니다.
  const getLiveBodySelection = (includeScrollTop = false): LiveBodySelectionInput | null => {
    if (!noteBodyEl) return null;
    return {
      start: noteBodyEl.selectionStart,
      end: noteBodyEl.selectionEnd,
      scrollTop: includeScrollTop ? noteBodyEl.scrollTop : undefined,
      isBodyFocused: document.activeElement === noteBodyEl,
      isSubDialogOpen: isAnySubDialogOpen(),
    };
  };

  const syncBodySelectionSnapshot = (includeScrollTop = false) => {
    if (!noteBodyEl) return;
    bodyInsertState.recordLiveSelection({
      start: noteBodyEl.selectionStart,
      end: noteBodyEl.selectionEnd,
      scrollTop: includeScrollTop ? noteBodyEl.scrollTop : undefined,
      isBodyFocused: document.activeElement === noteBodyEl,
      isSubDialogOpen: isAnySubDialogOpen(),
    });
  };

  let bodyPointerUpRafId = 0;
  if (noteBodyEl) {
    noteBodyEl.addEventListener(
      'pointerdown',
      () => {
        bodyInsertState.onBodyUserInteractionStart();
      },
      { passive: true }
    );
    noteBodyEl.addEventListener(
      'keydown',
      (e: KeyboardEvent) => {
        bodyInsertState.onBodyUserInteractionStart();
        if (e.isComposing || e.keyCode === 229) return;

        // 에디터 전용 단축키: Ctrl/Cmd + B (굵게), Ctrl/Cmd + L (메모링크)
        if ((e.ctrlKey || e.metaKey) && !e.altKey) {
          const keyLower = e.key.toLowerCase();
          if (keyLower === 'b' && !e.shiftKey) {
            e.preventDefault();
            applyQuickMarkdownFormat('bold');
            return;
          }
          if (keyLower === 'l' && !e.shiftKey) {
            e.preventDefault();
            captureNoteBodyPositionForLink();
            openNoteLinkModal();
            return;
          }
        }

        // 체크리스트·글머리·번호 목록 자동 이어쓰기(Enter) 및 빈 항목 종료
        if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
          const s = noteBodyEl.selectionStart ?? 0;
          const end = noteBodyEl.selectionEnd ?? s;
          const cont = computeMarkdownListContinuation(noteBodyEl.value, s, end);
          if (cont) {
            e.preventDefault();
            insertAtCursor(noteBodyEl, cont.replacement, {
              start: cont.replaceStart,
              end: cont.replaceEnd,
              preventScroll: true,
              selectStartOffset: cont.selectStartOffset,
              selectEndOffset: cont.selectEndOffset,
            });
            const nextPos = cont.replaceStart + cont.selectEndOffset;
            bodyInsertState.setExplicitSelection({
              start: cont.replaceStart + cont.selectStartOffset,
              end: nextPos,
              scrollTop: noteBodyEl.scrollTop,
            });
            const modalBox = $('note-modal')?.querySelector('.modal') as HTMLElement | null;
            if (modalBox) scrollTextareaCaretIntoView(modalBox, noteBodyEl, nextPos);
            scheduleSaveDraft();
            return;
          }
        }

        // 목록 줄(또는 다중 줄 선택) Tab / Shift+Tab 2칸 들여쓰기·내어쓰기
        if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
          const s = noteBodyEl.selectionStart ?? 0;
          const end = noteBodyEl.selectionEnd ?? s;
          const indentEdit = computeMarkdownListIndent(noteBodyEl.value, s, end, e.shiftKey);
          if (indentEdit) {
            e.preventDefault();
            insertAtCursor(noteBodyEl, indentEdit.replacement, {
              start: indentEdit.replaceStart,
              end: indentEdit.replaceEnd,
              preventScroll: true,
              selectStartOffset: indentEdit.selectStartOffset,
              selectEndOffset: indentEdit.selectEndOffset,
            });
            bodyInsertState.setExplicitSelection({
              start: indentEdit.replaceStart + indentEdit.selectStartOffset,
              end: indentEdit.replaceStart + indentEdit.selectEndOffset,
              scrollTop: noteBodyEl.scrollTop,
            });
            scheduleSaveDraft();
          }
        }
      }
    );
    noteBodyEl.addEventListener('click', () => syncBodySelectionSnapshot(true), { passive: true });
    noteBodyEl.addEventListener(
      'pointerup',
      () => {
        syncBodySelectionSnapshot(true);
        // 모바일 터치 직후 브라우저가 다음 프레임에 커서 배치를 확정하는 경우까지 누락 없이 반영
        if (bodyPointerUpRafId) cancelAnimationFrame(bodyPointerUpRafId);
        bodyPointerUpRafId = requestAnimationFrame(() => {
          bodyPointerUpRafId = 0;
          syncBodySelectionSnapshot(true);
        });
      },
      { passive: true }
    );
    noteBodyEl.addEventListener('select', () => syncBodySelectionSnapshot(false), { passive: true });
    noteBodyEl.addEventListener('input', (e: Event) => {
      syncBodySelectionSnapshot(false);
      const ie = e as InputEvent;
      if (!ie.isComposing && ie.data === '[' && !isAnySubDialogOpen()) {
        const pos = noteBodyEl.selectionStart ?? -1;
        if (pos >= 2 && noteBodyEl.value.slice(pos - 2, pos) === '[[') {
          captureNoteBodyPositionForLink();
          triggeredLinkByDoubleBracket = true;
          openNoteLinkModal();
        }
      }
    }, { passive: true });
    noteBodyEl.addEventListener(
      'keyup',
      (e: KeyboardEvent) => {
        if (!e.isComposing && e.keyCode !== 229) syncBodySelectionSnapshot(false);
      },
      { passive: true }
    );
    noteBodyEl.addEventListener('contextmenu', () => syncBodySelectionSnapshot(true), { passive: true });
  }

  // 모바일 물방울 커서 핸들 드래그 및 터치 커서 이동 시 레이아웃 리플로우 없이 정수 인덱스만 동기화
  document.addEventListener(
    'selectionchange',
    () => {
      if (!noteBodyEl || document.activeElement !== noteBodyEl || isAnySubDialogOpen()) return;
      syncBodySelectionSnapshot(false);
    },
    { passive: true }
  );

  // 미러 엘리먼트를 사용해 textarea 내 특정 문자 인덱스의 정확한 픽셀 Y좌표·줄 높이를 측정
  let caretMirrorEl: HTMLDivElement | null = null;
  function getTextareaCaretMetrics(ta: HTMLTextAreaElement, charIndex: number): { top: number; lineHeight: number } {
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
    const cs = window.getComputedStyle(ta);
    caretMirrorEl.style.boxSizing = cs.boxSizing;
    caretMirrorEl.style.width = `${ta.clientWidth}px`;
    caretMirrorEl.style.padding = cs.padding;
    caretMirrorEl.style.border = 'none';
    caretMirrorEl.style.font = cs.font;
    caretMirrorEl.style.fontSize = cs.fontSize;
    caretMirrorEl.style.fontFamily = cs.fontFamily;
    caretMirrorEl.style.fontWeight = cs.fontWeight;
    caretMirrorEl.style.lineHeight = cs.lineHeight;
    caretMirrorEl.style.letterSpacing = cs.letterSpacing;

    const safeIdx = Math.max(0, Math.min(charIndex, ta.value.length));
    caretMirrorEl.textContent = ta.value.slice(0, safeIdx);
    const marker = document.createElement('span');
    marker.textContent = ta.value.slice(safeIdx, safeIdx + 1) || '\u200b';
    caretMirrorEl.appendChild(marker);

    const parsedLh = parseFloat(cs.lineHeight);
    const lineHeight = Number.isFinite(parsedLh) && parsedLh > 0 ? parsedLh : (marker.offsetHeight || 24);
    const top = marker.offsetTop;
    caretMirrorEl.textContent = '';
    return { top, lineHeight };
  }

  /**
   * 390px 이상인 #note-body 전체를 scrollIntoView('center')로 튀게 하지 않고,
   * 실제 커서(caret) 줄이 가시 영역 밖일 때만 필요한 만큼만 정밀 스크롤합니다.
   */
  function scrollTextareaCaretIntoView(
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

  function captureModalEditPosition() {
    if (isAnySubDialogOpen() || isAwaitingExternalPicker || Date.now() < suppressFocusRestoreUntil) return;
    const overlay = $('note-modal');
    if (!overlay || !isDialogOpen(overlay)) return;
    const modalBox = overlay.querySelector('.modal') as HTMLElement | null;
    const activeId = (document.activeElement as HTMLElement | null)?.id || lastFocusedFieldId;
    const fieldId = activeId === 'note-body' || activeId === 'note-title' || activeId === 'note-keywords'
      ? activeId
      : lastFocusedFieldId;
    const isBodyActive = document.activeElement === noteBodyEl;
    const knownSnap = bodyInsertState.getSnapshot();
    const hasKnown = bodyInsertState.hasSelection();
    const selStart = noteBodyEl
      ? (isBodyActive
          ? (noteBodyEl.selectionStart ?? 0)
          : (hasKnown ? knownSnap.start : (noteBodyEl.selectionStart ?? 0)))
      : 0;
    const selEnd = noteBodyEl
      ? (isBodyActive
          ? (noteBodyEl.selectionEnd ?? selStart)
          : (hasKnown ? knownSnap.end : (noteBodyEl.selectionEnd ?? selStart)))
      : 0;
    savedEditCursor = {
      modalScrollTop: modalBox ? modalBox.scrollTop : 0,
      fieldId,
      selectionStart: selStart,
      selectionEnd: selEnd,
      textareaScrollTop: noteBodyEl ? noteBodyEl.scrollTop : 0
    };
  }

  function ensureActiveFieldVisibleInModal(modalBox: HTMLElement, fieldEl: HTMLElement, preferEnd = false) {
    // 본문(#note-body)처럼 긴 멀티라인 에디터는 커서 줄 기준으로만 최소 이동
    if (fieldEl instanceof HTMLTextAreaElement && fieldEl.id === 'note-body') {
      const pos = preferEnd ? fieldEl.value.length : (fieldEl.selectionEnd ?? fieldEl.value.length);
      scrollTextareaCaretIntoView(modalBox, fieldEl, pos);
      return;
    }

    // 제목(#note-title) · 검색용 키워드(#note-keywords) 등 상단 폼 필드:
    // scrollIntoView('nearest')는 하단 고정 바(#note-modal-footer) 높이를 무시하여 키보드/푸터 뒤에 가려지므로
    // 실제 가시 영역(visibleTop ~ visibleBottom) 기준으로 modalBox.scrollTop을 직접 정밀 보정
    const boxRect = modalBox.getBoundingClientRect();
    const fieldRect = fieldEl.getBoundingClientRect();
    const footerEl = $('note-modal-footer');
    const footerHeight = footerEl ? footerEl.offsetHeight : 96;
    const visibleTop = boxRect.top + 16;
    const visibleBottom = boxRect.bottom - footerHeight - 16;

    if (visibleBottom <= visibleTop) return;

    // 키워드 필드는 아래쪽 키워드 칩 프리뷰까지 함께 보이도록 그룹 하단을 우선 고려
    const groupEl = fieldEl.id === 'note-keywords'
      ? (fieldEl.closest('.form-group') as HTMLElement | null)
      : null;
    const targetBottom = groupEl ? Math.min(groupEl.getBoundingClientRect().bottom, fieldRect.bottom + 44) : fieldRect.bottom;
    const targetTop = groupEl ? groupEl.getBoundingClientRect().top : fieldRect.top - 24;

    if (targetBottom > visibleBottom) {
      const minNeeded = (targetBottom - visibleBottom) + 16;
      const idealTopAlign = targetTop - (boxRect.top + 14);
      // 라벨이 화면 위로 잘리지 않는 선에서 입력창과 커서를 가시 영역 상단으로 시원하게 끌어올림
      const delta = idealTopAlign > minNeeded ? Math.min(idealTopAlign, minNeeded + 48) : minNeeded;
      modalBox.scrollTop += Math.max(0, delta);
    } else if (fieldRect.top < visibleTop) {
      const topTarget = Math.min(fieldRect.top, targetTop);
      modalBox.scrollTop = Math.max(0, modalBox.scrollTop - (visibleTop - topTarget) - 12);
    }
  }

  function restoreModalEditPosition() {
    if (
      isAnySubDialogOpen() ||
      isAwaitingExternalPicker ||
      Date.now() < suppressFocusRestoreUntil ||
      Date.now() - lastModalPointerDownAt < 450
    ) {
      savedEditCursor = null;
      return;
    }
    const overlay = $('note-modal');
    if (!overlay || !isDialogOpen(overlay) || !savedEditCursor) return;
    const snapshot = savedEditCursor;
    savedEditCursor = null; // 1회 복원 후 즉시 소모하여 이후 포커스 이벤트 시 유령 점프 방지

    if (restoreCursorTimer) clearTimeout(restoreCursorTimer);
    // 비활성 창을 마우스 클릭/터치로 직접 깨울 때 window.focus가 pointerdown보다 수 ms 먼저 도착하더라도
    // 사용자가 방금 클릭한 본문 커서 위치가 이전 스냅샷(0 등)으로 덮어써지지 않도록 지연 재검증
    restoreCursorTimer = setTimeout(() => {
      restoreCursorTimer = null;
      if (
        !isDialogOpen(overlay) ||
        isAnySubDialogOpen() ||
        isAwaitingExternalPicker ||
        Date.now() < suppressFocusRestoreUntil ||
        Date.now() - lastModalPointerDownAt < 450
      ) {
        return;
      }
      const currentActive = document.activeElement as HTMLElement | null;
      if (
        currentActive &&
        (currentActive.id === 'note-body' || currentActive.id === 'note-title' || currentActive.id === 'note-keywords') &&
        currentActive.id !== snapshot.fieldId
      ) {
        return;
      }
      const modalBox = overlay.querySelector('.modal') as HTMLElement | null;
      syncNoteModalViewportHeight();
      if (snapshot.fieldId === 'note-body' && noteBodyEl) {
        if (
          document.activeElement === noteBodyEl &&
          snapshot.selectionStart === 0 &&
          snapshot.selectionEnd === 0 &&
          (noteBodyEl.selectionStart ?? 0) > 0
        ) {
          return;
        }
        try {
          noteBodyEl.focus({ preventScroll: true });
          const len = noteBodyEl.value.length;
          const s = Math.min(snapshot.selectionStart, len);
          const e = Math.min(snapshot.selectionEnd, len);
          noteBodyEl.setSelectionRange(s, e);
          bodyInsertState.setExplicitSelection({
            start: s,
            end: e,
            scrollTop: noteBodyEl.scrollTop,
          });
          if (modalBox) {
            scrollTextareaCaretIntoView(modalBox, noteBodyEl, e, {
              modalScrollTop: snapshot.modalScrollTop,
              textareaScrollTop: snapshot.textareaScrollTop
            });
          }
        } catch {}
      } else if (snapshot.fieldId) {
        if (modalBox && snapshot.modalScrollTop > 0) {
          modalBox.scrollTop = snapshot.modalScrollTop;
        }
        const el = $(snapshot.fieldId) as HTMLInputElement | null;
        if (el) {
          try { el.focus({ preventScroll: true }); } catch {}
          if (modalBox) ensureActiveFieldVisibleInModal(modalBox, el);
        }
      }
    }, 28);
  }

  // 앱 전환(다른 앱에서 텍스트/이미지 복사 후 복귀) 시 커서와 스크롤 위치를 보존·복원
  window.addEventListener('blur', () => {
    captureModalEditPosition();
  });

  window.addEventListener('focus', () => {
    if (isAwaitingExternalPicker) {
      // 외부 파일/카메라 피커를 취소하고 돌아왔을 때 onchange 미발생으로 포커스 복원 억제 플래그가 남는 현상 해소
      setTimeout(() => {
        if (isAwaitingExternalPicker && activeImageUploadCount === 0 && !isDialogOpen('img-crop-modal')) {
          clearAwaitingExternalPicker();
        }
      }, 1500);
    }
    if (savedEditCursor) {
      restoreModalEditPosition();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      captureModalEditPosition();
      if (draftSaveTimer) {
        flushDraftNow();
      }
    } else if (document.visibilityState === 'visible') {
      if (savedEditCursor) {
        restoreModalEditPosition();
      }
    }
  });

  function resetInlineImgBtn(force = false) {
    if (force) activeImageUploadCount = 0;
    if (!inlineImgBtn || activeImageUploadCount > 0) return;
    inlineImgBtn.textContent = '이미지 삽입';
    inlineImgBtn.classList.remove('uploading');
    inlineImgBtn.disabled = false;
  }

  function setInlineImgBtnUploading() {
    if (!inlineImgBtn) return;
    inlineImgBtn.textContent = activeImageUploadCount > 1
      ? `업로드(${activeImageUploadCount})`
      : '업로드중';
    inlineImgBtn.classList.add('uploading');
    inlineImgBtn.disabled = true;
  }

  function stopRecording() {
    if (recognition) {
      try {
        recognition.onresult = null;
        recognition.onerror = null;
        recognition.onend = null;
        if (typeof recognition.abort === 'function') {
          recognition.abort();
        } else {
          recognition.stop();
        }
      } catch {}
      recognition = null;
    }
    isRecording = false;
    const vb = $('voice-btn');
    if (vb) {
      vb.textContent = '음성';
      vb.classList.remove('recording');
    }
  }

  let lastAppliedVvHeight = 0;
  let lastAppliedVvOffsetTop = -1;
  let lastAppliedLinkVvHeight = 0;
  let lastAppliedLinkVvOffsetTop = -1;

  function syncNoteModalViewportHeight(force = false) {
    const vv = window.visualViewport;
    if (!vv) return;

    // 1) 메모 링크 검색 모달이 열려 있을 때: 가시 뷰포트(키보드 위쪽 영역) 상단에 정확히 맞춤
    if (noteLinkModal && isDialogOpen(noteLinkModal)) {
      const nextH = Math.floor(vv.height);
      const nextTop = Math.floor(vv.offsetTop);
      if (force || Math.abs(nextH - lastAppliedLinkVvHeight) >= 1 || Math.abs(nextTop - lastAppliedLinkVvOffsetTop) >= 1) {
        lastAppliedLinkVvHeight = nextH;
        lastAppliedLinkVvOffsetTop = nextTop;
        noteLinkModal.style.height = `${nextH}px`;
        noteLinkModal.style.top = `${nextTop}px`;
        noteLinkModal.style.bottom = 'auto';
        const linkBox = noteLinkModal.querySelector('.note-link-modal') as HTMLElement | null;
        if (linkBox) {
          linkBox.style.maxHeight = `${Math.max(180, nextH - 16)}px`;
        }
      }
    }

    // 2) 하위 메모 작성·수정 모달도 항상 최신 뷰포트 치수로 동기화 (링크 모달 닫힐 때 뒤늦은 점프 방지)
    const overlay = $('note-modal');
    if (!overlay || !isDialogOpen(overlay)) return;

    if (
      !force &&
      Math.abs(vv.height - lastAppliedVvHeight) < 1 &&
      Math.abs(vv.offsetTop - lastAppliedVvOffsetTop) < 1
    ) {
      return;
    }
    lastAppliedVvHeight = vv.height;
    lastAppliedVvOffsetTop = vv.offsetTop;

    const modalBox = overlay.querySelector('.modal') as HTMLElement | null;
    const prevHeight = lastViewportHeight;
    const prevScrollTop = modalBox ? modalBox.scrollTop : 0;
    lastViewportHeight = vv.height;

    overlay.style.height = `${vv.height}px`;
    overlay.style.top = `${vv.offsetTop}px`;
    overlay.style.bottom = 'auto';
    if (modalBox) {
      modalBox.style.maxHeight = `${Math.max(240, Math.floor(vv.height - 12))}px`;
      if (prevScrollTop > 0 && modalBox.scrollTop === 0) {
        modalBox.scrollTop = prevScrollTop;
      }
      // 소프트 키보드가 실제로 올라오며 뷰포트가 크게(80px 이상) 줄어들었을 때만 1회 가시성 보정
      // (1~5px 미세 뷰포트 흔들림에 반응하면 사용자 상하 스크롤을 커서 위치로 강제 되돌리는 버그 발생)
      if (!isAnySubDialogOpen() && prevHeight - vv.height > 80) {
        const activeEl = document.activeElement as HTMLElement | null;
        if (activeEl && (activeEl.id === 'note-body' || activeEl.id === 'note-title' || activeEl.id === 'note-keywords')) {
          requestAnimationFrame(() => ensureActiveFieldVisibleInModal(modalBox, activeEl));
        }
      }
    }
  }

  function resetNoteLinkModalViewportStyle() {
    lastAppliedLinkVvHeight = 0;
    lastAppliedLinkVvOffsetTop = -1;
    if (!noteLinkModal) return;
    noteLinkModal.style.height = '';
    noteLinkModal.style.top = '';
    noteLinkModal.style.bottom = '';
    const linkBox = noteLinkModal.querySelector('.note-link-modal') as HTMLElement | null;
    if (linkBox) linkBox.style.maxHeight = '';
  }

  function resetNoteModalViewportStyle() {
    lastAppliedVvHeight = 0;
    lastAppliedVvOffsetTop = -1;
    resetNoteLinkModalViewportStyle();
    const overlay = $('note-modal');
    if (!overlay) return;
    overlay.style.height = '';
    overlay.style.top = '';
    overlay.style.bottom = '';
    const modalBox = overlay.querySelector('.modal') as HTMLElement | null;
    if (modalBox) modalBox.style.maxHeight = '';
  }

  let vvRafId = 0;
  if (typeof window !== 'undefined' && window.visualViewport) {
    const onViewportChange = () => {
      if (vvRafId) return;
      vvRafId = requestAnimationFrame(() => {
        vvRafId = 0;
        syncNoteModalViewportHeight(false);
      });
    };
    window.visualViewport.addEventListener('resize', onViewportChange, { passive: true });
    window.visualViewport.addEventListener('scroll', onViewportChange, { passive: true });
  }

  function showNoteModalOverlay(focusTitle = false) {
    // 편집 진입 즉시 검색용 전체 본문/벡터 인메모리 캐시를 해제하여 모바일 가용 RAM 최대 확보
    deps.onEditorOpened?.();
    bodyInsertState.resetSession();
    const modalEl = $('note-modal');
    const modalBox = modalEl?.querySelector('.modal') as HTMLElement | null;
    if (!focusTitle && modalBox && !modalBox.hasAttribute('tabindex')) {
      modalBox.setAttribute('tabindex', '-1');
    }
    openDialog('note-modal');
    syncNoteModalViewportHeight(true);
    autoResizeKeywordInput();
    if (modalBox) modalBox.scrollTop = 0;
    if (focusTitle) {
      const titleEl = $('note-title') as HTMLInputElement | null;
      try { titleEl?.focus({ preventScroll: true }); } catch {}
    } else if (modalBox) {
      // 기존 메모 수정 진입 시 #note-title 자동 포커스로 소프트 키보드가 갑자기 튀어나오며 화면이 덜컥거리는 현상 방지
      try { modalBox.focus({ preventScroll: true }); } catch {}
    }
  }

  function closeModal(saved = false) {
    modalSessionToken++;
    if (vvRafId) {
      cancelAnimationFrame(vvRafId);
      vvRafId = 0;
    }
    if (bodyPointerUpRafId) {
      cancelAnimationFrame(bodyPointerUpRafId);
      bodyPointerUpRafId = 0;
    }
    clearFocusVisibilityTimers();
    if (restoreCursorTimer) {
      clearTimeout(restoreCursorTimer);
      restoreCursorTimer = null;
    }
    initialNoteFormSnapshot = null;
    editingBaseUpdatedMs = 0;
    hideDraftRecoveryBanner();
    savedEditCursor = null;
    savedNoteLinkPosition = null;
    triggeredLinkByDoubleBracket = false;
    bodyInsertState.resetSession();
    lastFocusedFieldId = null;
    clearAwaitingExternalPicker();
    galleryPickNeedsCrop = false;
    closeImageSubModals();
    appState.sortedNotesByTitle = null;
    if (caretMirrorEl) {
      caretMirrorEl.remove();
      caretMirrorEl = null;
    }
    closeDialog('note-modal');
    resetNoteModalViewportStyle();
    stopRecording();
    resetInlineImgBtn(true);
    if (!saved && sessionUploadedInlineImages.length > 0) {
      const pathsToDelete = sessionUploadedInlineImages.map(i => i.path || i.url);
      sessionUploadedInlineImages = [];
      deps.getImage().then(m => m.deleteImagesFromStorage(pathsToDelete)).catch(console.error);
    }
  }

  function hideDraftRecoveryBanner() {
    pendingRecoveryDraft = null;
    if (draftRecoveryBanner) {
      draftRecoveryBanner.style.display = 'none';
    }
  }

  function showDraftRecoveryBanner(params: {
    key: string;
    draft: NoteFormSnapshot;
    fallbackCats: string[];
    isEdit: boolean;
    isStale: boolean;
  }) {
    pendingRecoveryDraft = params;
    if (!draftRecoveryBanner || !draftRecoveryMsg) return;
    if (params.isEdit && params.isStale) {
      draftRecoveryMsg.textContent =
        '⚠️ 다른 기기에서 수정된 최신 메모입니다. 이 기기의 이전 임시저장본도 남아 있어요.';
      if (btnDraftRestore) btnDraftRestore.textContent = '임시본 불러오기';
    } else if (params.isEdit) {
      draftRecoveryMsg.textContent = '💾 저장되지 않은 이전 수정 임시저장본이 있습니다.';
      if (btnDraftRestore) btnDraftRestore.textContent = '복구';
    } else {
      draftRecoveryMsg.textContent = '💾 이전에 작성 중이던 임시저장 메모가 있습니다.';
      if (btnDraftRestore) btnDraftRestore.textContent = '복구';
    }
    draftRecoveryBanner.style.display = 'flex';
  }

  if (btnDraftRestore) {
    btnDraftRestore.addEventListener('click', () => {
      if (!pendingRecoveryDraft) return;
      const { draft, fallbackCats, isEdit } = pendingRecoveryDraft;
      hideDraftRecoveryBanner();
      const draftCats =
        Array.isArray(draft.categories) && draft.categories.length > 0
          ? draft.categories.filter(c => c in CATEGORIES)
          : fallbackCats;
      const safeCats = draftCats.length > 0 ? draftCats : fallbackCats;
      fillNoteForm(
        draft.title || '',
        draft.body || '',
        draft.keywords || '',
        isEdit ? '메모 수정 (임시저장 복구)' : '새 메모 (임시저장 복구)'
      );
      renderCategorySelect(safeCats);
      renderTagOptions(safeCats, Array.isArray(draft.tags) ? draft.tags : []);
      setPinToggleUI(!!draft.pinned);
      setLockToggleUI(!!draft.locked);
      if (Array.isArray(draft.uploadedImages) && draft.uploadedImages.length > 0) {
        const knownUrls = new Set(sessionUploadedInlineImages.map(i => i.url));
        for (const img of draft.uploadedImages) {
          if (img?.url && !knownUrls.has(img.url)) {
            sessionUploadedInlineImages.push({ url: img.url, path: img.path || img.url });
            knownUrls.add(img.url);
          }
        }
      }
      showToast('임시저장 내용을 복구했어요 ✅');
    });
  }

  if (btnDraftDiscard) {
    btnDraftDiscard.addEventListener('click', () => {
      if (!pendingRecoveryDraft) return;
      const snapshotToDiscard = pendingRecoveryDraft;
      const rawBackup = localStorage.getItem(snapshotToDiscard.key);
      localStorage.removeItem(snapshotToDiscard.key);
      hideDraftRecoveryBanner();

      let undone = false;
      const orphanImgs = Array.isArray(snapshotToDiscard.draft.uploadedImages)
        ? snapshotToDiscard.draft.uploadedImages.map(i => i.path || i.url).filter(Boolean)
        : [];
      const cleanupTimer = orphanImgs.length > 0
        ? setTimeout(() => {
            if (!undone) {
              deps.getImage().then(m => m.deleteImagesFromStorage(orphanImgs)).catch(console.error);
            }
          }, 5500)
        : null;

      showToast('임시저장본을 비웠어요 🗑️', {
        actionLabel: '↩ 실행 취소',
        durationMs: 5200,
        onAction: () => {
          undone = true;
          if (cleanupTimer) clearTimeout(cleanupTimer);
          if (rawBackup) {
            try {
              localStorage.setItem(snapshotToDiscard.key, rawBackup);
            } catch {}
          }
          const modal = $('note-modal');
          if (modal && isDialogOpen(modal)) {
            showDraftRecoveryBanner(snapshotToDiscard);
          }
          showToast('임시저장본을 다시 살렸어요 ✅');
        },
      });
    });
  }

  function requestCloseModal(saved = false): boolean {
    if (!saved && isSaving) {
      showToast('메모를 저장하는 중입니다. 잠시만 기다려주세요 ⏳');
      return false;
    }
    const dirty = isNoteFormDirty();
    if (!saved && dirty) {
      const leave = confirm('작성 중인 내용이 저장되지 않았습니다. 닫으시겠습니까?');
      if (!leave) return false;
    }
    // 복구 배너가 떠 있을 때 아무것도 수정하지 않고 그냥 창을 닫은 경우에는 기존 임시저장본을 파괴하지 않고 보존
    if (saved || dirty) {
      clearDraft();
    }
    closeModal(saved);
    return true;
  }

  function openAddModal(preferredCatId?: string | null, prefillTitle?: string) {
    modalSessionToken++;
    appState.editingNoteId = null;
    editingBaseUpdatedMs = 0;
    appState.existingImages = [];
    sessionUploadedInlineImages = [];
    hideDraftRecoveryBanner();
    resetInlineImgBtn(true);
    let savedLastCat = '';
    try {
      savedLastCat = localStorage.getItem(LAST_CAT_STORAGE_KEY) || '';
    } catch {}
    const candidateCat = preferredCatId || appState.currentCat || savedLastCat;
    const catId = candidateCat && candidateCat in CATEGORIES ? candidateCat : Object.keys(CATEGORIES)[0];

    fillNoteForm(prefillTitle || '', '', '', `새 메모 — ${CATEGORIES[catId]?.name || ''}`);
    renderCategorySelect(catId);
    renderTagOptions(catId, appState.currentTag || null);
    setPinToggleUI(false);
    setLockToggleUI(false);
    initialNoteFormSnapshot = takeCurrentFormSnapshot();

    if (!prefillTitle) {
      try {
        const rawDraft = localStorage.getItem(NOTE_DRAFT_KEY);
        if (rawDraft) {
          const draft = JSON.parse(rawDraft) as NoteFormSnapshot;
          if (draft && (draft.title || draft.body || draft.keywords)) {
            showDraftRecoveryBanner({
              key: NOTE_DRAFT_KEY,
              draft,
              fallbackCats: [catId],
              isEdit: false,
              isStale: false,
            });
          }
        }
      } catch {
        clearDraft();
      }
    }

    showNoteModalOverlay(!prefillTitle);
    if (prefillTitle && noteBodyEl) {
      try {
        noteBodyEl.focus({ preventScroll: true });
      } catch {}
    }
  }

  function openEditModal(note: Note) {
    modalSessionToken++;
    appState.editingNoteId = note.id || null;
    editingBaseUpdatedMs = toMillis(note.updatedAt) || 0;
    appState.existingImages = (note.images || []).map(i => ({ ...i }));
    sessionUploadedInlineImages = [];
    hideDraftRecoveryBanner();
    resetInlineImgBtn(true);

    // 구버전 메모 중 note.images에만 보관되고 본문(note.body)에 마크다운이 없던 첨부 이미지가 있는 경우,
    // 사용자가 '메모 수정'을 열었을 때 본문 하단에 자동으로 ![이미지](url) 마크다운을 통합 삽입하여
    // 이후 저장 시 화면 중앙 및 최적화된 마크다운 이미지로 일관되게 렌더링되도록 보정
    let initialBody = note.body || '';
    const unreferencedExisting = (note.images || []).filter(i => i?.url && !initialBody.includes(i.url));
    if (unreferencedExisting.length > 0) {
      const inlineAppend = unreferencedExisting
        .map(i => `\n\n![이미지](${i.url})`)
        .join('');
      initialBody = (initialBody ? initialBody.trimEnd() : '') + inlineAppend + '\n';
    }

    fillNoteForm(note.title || '', initialBody, note.keywords || '', '메모 수정');
    const editCats = getNoteCategories(note);
    renderCategorySelect(editCats);
    renderTagOptions(editCats, getNoteTags(note));

    setPinToggleUI(!!note.pinned);
    setLockToggleUI(!!note.locked);
    initialNoteFormSnapshot = takeCurrentFormSnapshot();

    // 기존 메모 수정 중 비정상 종료된 임시저장본이 있다면 비파괴 배너로 복구/버리기 선택 제공 (클라우드 최신본이 있어도 조용히 삭제하지 않음)
    if (note.id && !note.locked) {
      const draftKey = getActiveDraftKey(note.id);
      try {
        const rawEditDraft = localStorage.getItem(draftKey);
        if (rawEditDraft) {
          const draft = JSON.parse(rawEditDraft) as NoteFormSnapshot;
          const cloudUpdatedMs = editingBaseUpdatedMs;
          const isStaleAgainstCloud =
            typeof draft?.baseUpdatedMs === 'number' &&
            draft.baseUpdatedMs > 0 &&
            cloudUpdatedMs > draft.baseUpdatedMs + 1000;
          if (
            draft &&
            (draft.title !== undefined || draft.body !== undefined) &&
            isSnapshotDirty(draft)
          ) {
            showDraftRecoveryBanner({
              key: draftKey,
              draft,
              fallbackCats: editCats,
              isEdit: true,
              isStale: isStaleAgainstCloud,
            });
          } else {
            localStorage.removeItem(draftKey);
          }
        }
      } catch {
        clearDraft(note.id);
      }
    }

    showNoteModalOverlay(false);
  }

  // ── 메모 링크 삽입 모달
  function getSortedNotesByTitle(): NoteIndexItem[] {
    if (!appState.sortedNotesByTitle) {
      appState.sortedNotesByTitle = (appState.allNotesCache || [])
        .slice()
        .sort((a, b) => koCollator.compare(a.title || '', b.title || ''));
    }
    return appState.sortedNotesByTitle;
  }

  function syncActiveNoteLinkItemUI(scrollIntoView = false) {
    if (!noteLinkList) return;
    const items = noteLinkList.querySelectorAll<HTMLElement>('.note-link-item');
    items.forEach((el, idx) => {
      const isAct = idx === activeNoteLinkIndex;
      el.classList.toggle('active', isAct);
      if (isAct && scrollIntoView) {
        el.scrollIntoView({ block: 'nearest' });
      }
    });
  }

  function renderNoteLinkList(rawKeyword: string, resetScroll = true) {
    if (!noteLinkList) return;
    const kw = rawKeyword.trim();
    if (noteLinkSearchClear) {
      noteLinkSearchClear.style.display = rawKeyword.length > 0 ? 'block' : 'none';
    }

    const allNotes = appState.allNotesCache || [];
    if (allNotes.length === 0 && !deps.isNotesLoaded()) {
      visibleNoteLinkTitles = [];
      activeNoteLinkIndex = -1;
      noteLinkList.innerHTML = `<div style="text-align:center;padding:24px;color:var(--text-light);font-size:13px">⏳ 메모 목록을 불러오는 중...</div>`;
      return;
    }

    const baseSorted = getSortedNotesByTitle();
    let filtered: NoteIndexItem[];

    if (!kw) {
      filtered = baseSorted.filter(n => n.id !== appState.editingNoteId);
    } else {
      const scored: { note: NoteIndexItem; score: number }[] = [];
      for (const n of baseSorted) {
        if (n.id === appState.editingNoteId) continue;
        const s = scoreKoreanTitleMatch(n.title || '', kw);
        if (s > 0) {
          scored.push({ note: n, score: s });
        }
      }
      scored.sort((a, b) => b.score - a.score);
      filtered = scored.map(x => x.note);
    }

    if (filtered.length === 0) {
      visibleNoteLinkTitles = [];
      activeNoteLinkIndex = -1;
      noteLinkList.innerHTML = `<div style="text-align:center;padding:24px;color:var(--text-light);font-size:13px">`
        + (kw ? `🔍 "${escHtml(kw)}" 일치하는 메모 제목이 없어요` : '📝 메모가 없어요') + `</div>`;
      return;
    }

    const visible = filtered.slice(0, noteLinkRenderLimit);
    visibleNoteLinkTitles = visible.map(n => n.title || '');
    if (activeNoteLinkIndex >= visible.length) {
      activeNoteLinkIndex = -1;
    }

    const itemsHtml = visible.map((note, idx) => {
      const noteCats = getNoteCategories(note);
      const titleHtml = kw ? highlightKoreanTitleMatch(note.title || '', kw) : escHtml(note.title || '');
      const activeCls = idx === activeNoteLinkIndex ? ' active' : '';
      return `<button type="button" class="note-link-item${activeCls}" data-title="${escHtml(note.title)}">`
        + `<span class="note-link-item-cat" aria-hidden="true">${CATEGORIES[noteCats[0] || note.category]?.icon || '📝'}</span>`
        + `<span class="note-link-item-title">${titleHtml}</span>`
        + getNoteTags(note).map(t => `<span class="note-link-item-tag">#${escHtml(t)}</span>`).join('')
        + `</button>`;
    }).join('');

    const moreHtml = filtered.length > visible.length
      ? `<button type="button" class="note-link-more-btn" id="note-link-more-btn">더 보기 (${visible.length} / ${filtered.length}개)</button>`
      : '';
    noteLinkList.innerHTML = itemsHtml + moreHtml;
    if (resetScroll) {
      noteLinkList.scrollTop = 0;
    }
  }

  function captureNoteBodyPositionForLink() {
    const overlay = $('note-modal');
    const modalBox = overlay?.querySelector('.modal') as HTMLElement | null;
    if (!noteBodyEl) return;
    const isBodyActive = document.activeElement === noteBodyEl;
    if (isBodyActive) {
      syncBodySelectionSnapshot(true);
    }
    const knownSnap = bodyInsertState.getSnapshot();
    const hasKnown = bodyInsertState.hasSelection();
    const selStart = isBodyActive
      ? (noteBodyEl.selectionStart ?? noteBodyEl.value.length)
      : (hasKnown ? knownSnap.start : noteBodyEl.value.length);
    const selEnd = isBodyActive
      ? (noteBodyEl.selectionEnd ?? noteBodyEl.value.length)
      : (hasKnown ? knownSnap.end : noteBodyEl.value.length);
    savedNoteLinkPosition = {
      modalScrollTop: modalBox ? modalBox.scrollTop : 0,
      textareaScrollTop: noteBodyEl.scrollTop,
      selectionStart: selStart,
      selectionEnd: selEnd
    };
  }

  function restoreNoteBodyPositionAfterLink(insertedRange?: { start: number; end: number }) {
    const pos = savedNoteLinkPosition;
    savedNoteLinkPosition = null;
    suppressFocusRestoreUntil = Date.now() + 450;
    savedEditCursor = null;

    const overlay = $('note-modal');
    const modalBox = overlay?.querySelector('.modal') as HTMLElement | null;
    if (!noteBodyEl || !overlay || !isDialogOpen(overlay)) return;

    const len = noteBodyEl.value.length;
    const targetStart = insertedRange
      ? Math.max(0, Math.min(insertedRange.start, len))
      : (pos ? Math.max(0, Math.min(pos.selectionStart, len)) : (noteBodyEl.selectionStart ?? len));
    const targetEnd = insertedRange
      ? Math.max(targetStart, Math.min(insertedRange.end, len))
      : (pos ? Math.max(targetStart, Math.min(pos.selectionEnd, len)) : (noteBodyEl.selectionEnd ?? len));

    try {
      noteBodyEl.focus({ preventScroll: true });
      noteBodyEl.setSelectionRange(targetStart, targetEnd);
      if (modalBox) {
        scrollTextareaCaretIntoView(
          modalBox,
          noteBodyEl,
          targetEnd,
          pos ? { modalScrollTop: pos.modalScrollTop, textareaScrollTop: pos.textareaScrollTop } : null
        );
      }
      bodyInsertState.setExplicitSelection({
        start: targetStart,
        end: targetEnd,
        scrollTop: noteBodyEl.scrollTop
      });
    } catch {}

    // 모바일 가상 키보드 레이아웃 전환이 뒤늦게 완료될 때 커서가 가려진 경우에만 조용히 보정 (이미 보이면 0px 이동)
    setTimeout(() => {
      if (!isDialogOpen(overlay) || isDialogOpen(noteLinkModal) || document.activeElement !== noteBodyEl) return;
      if (modalBox) {
        scrollTextareaCaretIntoView(modalBox, noteBodyEl, noteBodyEl.selectionEnd ?? targetEnd);
      }
    }, 140);
  }

  function openNoteLinkModal() {
    suppressFocusRestoreUntil = Date.now() + 450;
    savedEditCursor = null;
    if (!savedNoteLinkPosition) {
      captureNoteBodyPositionForLink();
    }
    deps.ensureSearchIndexReady();
    deps.ensureAllNotesCache();
    noteLinkRenderLimit = 80;
    activeNoteLinkIndex = -1;
    if (noteLinkSearchInput) noteLinkSearchInput.value = '';
    renderNoteLinkList('', true);
    openDialog(noteLinkModal);
    syncNoteModalViewportHeight(true);
    noteLinkSearchInput?.focus({ preventScroll: true });
    requestAnimationFrame(() => {
      syncNoteModalViewportHeight(true);
      if (document.activeElement !== noteLinkSearchInput) {
        noteLinkSearchInput?.focus({ preventScroll: true });
      }
    });
  }

  function closeNoteLinkModal(restoreBodyFocus = true) {
    suppressFocusRestoreUntil = Date.now() + 450;
    savedEditCursor = null;
    activeNoteLinkIndex = -1;
    triggeredLinkByDoubleBracket = false;
    resetNoteLinkModalViewportStyle();
    closeDialog(noteLinkModal);
    syncNoteModalViewportHeight(true);
    if (restoreBodyFocus) {
      restoreNoteBodyPositionAfterLink();
    }
  }

  function insertNoteLink(title: string) {
    const pos = savedNoteLinkPosition;
    const wasDoubleBracket = triggeredLinkByDoubleBracket;
    const ta = $('note-body') as HTMLTextAreaElement | null;
    const linkText = `[[${title}]]`;
    // 1) 링크 모달을 즉시 닫아 하위 #note-modal의 inert 상태를 해제
    closeNoteLinkModal(false);
    // 2) 실행취소(Ctrl+Z) 스택을 보존하며 텍스트 삽입 + 커서 배치 + 정밀 스크롤 복원
    if (ta) {
      const len = ta.value.length;
      let start = pos ? Math.max(0, Math.min(pos.selectionStart, len)) : ta.selectionStart;
      const end = pos ? Math.max(start, Math.min(pos.selectionEnd, len)) : ta.selectionEnd;
      if (wasDoubleBracket && start >= 2 && ta.value.slice(start - 2, start) === '[[') {
        start -= 2;
      }
      insertAtCursor(ta, linkText, {
        start,
        end,
        preventScroll: true,
      });
      const nextCursor = start + linkText.length;
      savedNoteLinkPosition = pos;
      restoreNoteBodyPositionAfterLink({ start: nextCursor, end: nextCursor });
      scheduleSaveDraft();
    } else {
      savedNoteLinkPosition = null;
    }
    showToast(`"${title}" 메모 링크를 삽입했어요 📝`);
  }

  function resolveBodyInsertRange(
    explicitRange?: { start: number; end: number } | null
  ): { start: number; end: number } {
    if (!noteBodyEl) return { start: 0, end: 0 };
    return bodyInsertState.resolveInsertRange({
      bodyLength: noteBodyEl.value.length,
      explicitRange,
      liveSelection: getLiveBodySelection(false),
    });
  }

  function insertImageUploadPlaceholder(
    explicitRange?: { start: number; end: number } | null
  ): string | null {
    if (!noteBodyEl) return null;
    const target = resolveBodyInsertRange(explicitRange);
    const placeholder = `\n![이미지 업로드 중... #${++imagePastePlaceholderSeq}]()\n`;
    insertAtCursor(noteBodyEl, placeholder, {
      start: target.start,
      end: target.end,
      preventScroll: true
    });
    const nextCaret = target.start + placeholder.length;
    bodyInsertState.setExplicitSelection({
      start: nextCaret,
      end: nextCaret,
      scrollTop: noteBodyEl.scrollTop
    });
    const modalBox = $('note-modal')?.querySelector('.modal') as HTMLElement | null;
    if (modalBox) {
      scrollTextareaCaretIntoView(modalBox, noteBodyEl, nextCaret);
    }
    return placeholder;
  }

  function replaceTextTokenPreservingSelection(tokenText: string, replacement: string): boolean {
    if (!noteBodyEl || !tokenText) return false;
    const val = noteBodyEl.value;
    const idx = val.indexOf(tokenText);
    if (idx === -1) return false;

    const tokenEnd = idx + tokenText.length;
    const isFocused = document.activeElement === noteBodyEl;
    const knownSnap = bodyInsertState.getSnapshot();
    const hasKnown = bodyInsertState.hasSelection();
    const prevStart = isFocused
      ? (noteBodyEl.selectionStart ?? tokenEnd)
      : (hasKnown ? knownSnap.start : tokenEnd);
    const prevEnd = isFocused
      ? (noteBodyEl.selectionEnd ?? prevStart)
      : (hasKnown ? knownSnap.end : prevStart);
    const prevScrollTop = noteBodyEl.scrollTop;

    noteBodyEl.value = val.slice(0, idx) + replacement + val.slice(tokenEnd);

    const mapPos = (p: number) => {
      if (p <= idx) return p;
      if (p >= tokenEnd) return p + (replacement.length - tokenText.length);
      return idx + replacement.length;
    };
    const nextStart = Math.max(0, Math.min(mapPos(prevStart), noteBodyEl.value.length));
    const nextEnd = Math.max(nextStart, Math.min(mapPos(prevEnd), noteBodyEl.value.length));

    noteBodyEl.scrollTop = prevScrollTop;
    if (isFocused) {
      try {
        noteBodyEl.setSelectionRange(nextStart, nextEnd);
      } catch {}
    }
    bodyInsertState.setExplicitSelection({
      start: nextStart,
      end: nextEnd,
      scrollTop: noteBodyEl.scrollTop
    });
    return true;
  }

  async function uploadBlobAndInsertImage(
    blob: Blob,
    prefix: string,
    token: number,
    placeholderToken?: string | null,
    explicitRange?: { start: number; end: number } | null
  ): Promise<boolean> {
    const imgMod = await deps.getImage();
    const { url, path } = await imgMod.uploadImageToStorage(blob, imgMod.imageFileName(prefix, blob));
    if (token !== modalSessionToken) {
      imgMod.deleteImagesFromStorage([path || url]).catch(console.error);
      return false;
    }
    sessionUploadedInlineImages.push({ url, path });
    if (noteBodyEl) {
      const md = `\n![이미지](${url})\n`;
      if (placeholderToken) {
        const replaced = replaceTextTokenPreservingSelection(placeholderToken, md);
        if (!replaced) {
          // 업로드 도중 사용자가 표시자를 직접 지운 경우 원치 않는 재삽입을 하지 않고 미사용 스토리지 정리 대상에 맡김
          return false;
        }
      } else {
        const target = resolveBodyInsertRange(explicitRange);
        insertAtCursor(noteBodyEl, md, { start: target.start, end: target.end, preventScroll: true });
        const nextCaret = target.start + md.length;
        bodyInsertState.setExplicitSelection({
          start: nextCaret,
          end: nextCaret,
          scrollTop: noteBodyEl.scrollTop
        });
        const modalBox = $('note-modal')?.querySelector('.modal') as HTMLElement | null;
        if (modalBox) {
          scrollTextareaCaretIntoView(modalBox, noteBodyEl, nextCaret);
        }
      }
      scheduleSaveDraft();
    }
    return true;
  }

  async function uploadAndInsertImage(
    source: File | Blob,
    prefix: string,
    token: number,
    placeholderToken?: string | null,
    explicitRange?: { start: number; end: number } | null
  ): Promise<boolean> {
    const imgMod = await deps.getImage();
    const blob = await imgMod.compressImage(source, 2560, 2560, 0.88);
    return uploadBlobAndInsertImage(blob, prefix, token, placeholderToken, explicitRange);
  }

  function closeImageSubModals() {
    if (imgSourceModal && isDialogOpen(imgSourceModal)) {
      closeDialog(imgSourceModal);
    }
    if (cropModalModulePromise && isDialogOpen('img-crop-modal')) {
      cropModalModulePromise.then(m => m.closeImageCropModalCancel()).catch(() => {});
    } else if (isDialogOpen('img-crop-modal')) {
      closeDialog('img-crop-modal');
    }
  }

  function runBackgroundEmbeddingPipeline(params: {
    noteId: string;
    uid: string;
    candidate: {
      title: string;
      body: string;
      category: string;
      categories: string[];
      tag: string;
      tags: string[];
      keywords: string;
      locked: boolean;
    };
    isEdit: boolean;
    oldNote?: Note;
    pendingEmbeddingPromise?: Promise<number[] | null> | null;
    afterPrerequisitePromise?: Promise<unknown> | null;
  }) {
    const { noteId, uid, candidate, isEdit, oldNote, pendingEmbeddingPromise, afterPrerequisitePromise } = params;
    deletedNoteIds.delete(noteId);
    const seq = (embeddingPipelineSeqMap.get(noteId) || 0) + 1;
    embeddingPipelineSeqMap.set(noteId, seq);
    const isStaleOrDeleted = () =>
      embeddingPipelineSeqMap.get(noteId) !== seq || deletedNoteIds.has(noteId);

    (async () => {
      try {
        // 제목 일괄 변경 등 선행 인덱스 트랜잭션이 진행 중이면 완료 후 실행해 동일 샤드 트랜잭션 충돌 방지
        if (afterPrerequisitePromise) {
          await afterPrerequisitePromise.catch(() => {});
        }
        if (isStaleOrDeleted()) return;
        const ai = await deps.getAi();
        if (isStaleOrDeleted()) return;
        const currentInput = ai.buildNoteEmbeddingInput(candidate);

        if (
          isEdit &&
          oldNote &&
          ai.isCurrentEmbedding(oldNote.embeddingModel, oldNote.embedding) &&
          ai.buildNoteEmbeddingInput(oldNote) === currentInput
        ) {
          ai.upsertVectorNoteCache({
            id: noteId,
            uid,
            ...candidate,
            embedding: oldNote.embedding,
            embeddingModel: ai.EMBEDDING_VERSION,
            embeddingUpdatedAt: oldNote.embeddingUpdatedAt || Timestamp.now()
          });
          return;
        }

        // 신규 저장 시 650ms 레이스에서 이미 시작된 임베딩 요청이 있다면 중복 API 호출 없이 그대로 재사용
        const embedding = pendingEmbeddingPromise
          ? await pendingEmbeddingPromise
          : await ai.tryGenerateNoteEmbedding(candidate);
        if (isStaleOrDeleted()) return;

        if (embedding) {
          const nowTs = Timestamp.now();
          await updateDoc(doc(db, 'notes', noteId), {
            embedding,
            embeddingModel: ai.EMBEDDING_VERSION,
            embeddingUpdatedAt: nowTs
          });
          if (isStaleOrDeleted()) return;
          await updateNoteIndexEmbeddingMeta(
            noteId,
            candidate.categories,
            ai.EMBEDDING_VERSION,
            nowTs
          ).catch(err => console.warn('카테고리 인덱스 임베딩 메타 갱신 오류:', err));
          if (isStaleOrDeleted()) return;
          if (appState.currentNote?.id === noteId) {
            appState.currentNote.embedding = embedding;
            appState.currentNote.embeddingModel = ai.EMBEDDING_VERSION;
            appState.currentNote.embeddingUpdatedAt = nowTs;
          }
          ai.upsertVectorNoteCache({
            id: noteId,
            uid,
            ...candidate,
            embedding,
            embeddingModel: ai.EMBEDDING_VERSION,
            embeddingUpdatedAt: nowTs
          });
        } else if (isEdit) {
          await updateDoc(doc(db, 'notes', noteId), {
            embedding: null,
            embeddingModel: null,
            embeddingUpdatedAt: null
          });
          if (isStaleOrDeleted()) return;
          await updateNoteIndexEmbeddingMeta(
            noteId,
            candidate.categories,
            null,
            null
          ).catch(err => console.warn('카테고리 인덱스 임베딩 메타 초기화 오류:', err));
          if (appState.currentNote?.id === noteId) {
            appState.currentNote.embedding = null;
            appState.currentNote.embeddingModel = null;
            appState.currentNote.embeddingUpdatedAt = null;
          }
          ai.removeVectorNoteCache(noteId);
        }
      } catch (err) {
        console.warn('백그라운드 임베딩 파이프라인 처리 오류:', err);
      } finally {
        if (embeddingPipelineSeqMap.get(noteId) === seq) {
          embeddingPipelineSeqMap.delete(noteId);
        }
      }
    })();
  }

  async function saveNote() {
    if (isSaving) return;
    if (activeImageUploadCount > 0) {
      showToast('이미지 업로드가 끝날 때까지 잠시만 기다려주세요 ⏳');
      return;
    }
    const titleEl = $('note-title') as HTMLInputElement | null;
    const bodyEl = $('note-body') as HTMLTextAreaElement | null;
    const lockedEl = $('note-locked') as HTMLInputElement | null;
    const keywordsEl = $('note-keywords') as (HTMLInputElement | HTMLTextAreaElement) | null;

    const title = titleEl ? titleEl.value.trim() : '';
    const body = bodyEl ? stripImageUploadPlaceholders(bodyEl.value).trim() : '';
    const categories = getSelectedCategoriesFromUI();
    const category = categories[0] || appState.currentCat || Object.keys(CATEGORIES)[0];
    try {
      localStorage.setItem(LAST_CAT_STORAGE_KEY, category);
    } catch {}
    const tags = getSelectedTagsFromUI();
    const tag = tags[0] || null;
    const pinned = appState.editingNoteId ? (currentPinnedState || !!appState.currentNote?.pinned) : currentPinnedState;
    const locked = lockedEl ? lockedEl.checked : false;
    const keywords = keywordsEl ? normalizeKeywordsString(keywordsEl.value) : '';

    if (!title) { showToast('제목을 입력해주세요'); return; }
    isSaving = true;
    const btn = $('btn-save') as HTMLButtonElement | null;
    if (btn) {
      btn.textContent = '저장 중...';
      btn.disabled = true;
    }
    try {
      // 본문에 실제로 남아 있는 기존 첨부 이미지만 유지 (수정 시 본문에서 지운 이미지는 images 목록·스토리지에서도 정리되어
      // 다음 수정 시 본문 하단에 다시 자동 삽입되지 않도록 보장)
      const allImages = appState.existingImages.filter(img => img?.url && body.includes(img.url));
      const saveSessionToken = modalSessionToken;
      const editingIdSnapshot = appState.editingNoteId;
      const currentNoteSnapshot = appState.currentNote ? { ...appState.currentNote } : null;
      const isEdit = !!editingIdSnapshot;
      const prevPinned = isEdit ? !!currentNoteSnapshot?.pinned : false;
      const pinnedAt = pinned
        ? (prevPinned && currentNoteSnapshot?.pinnedAt ? currentNoteSnapshot.pinnedAt : Timestamp.now())
        : null;

      const unusedSessionInlinePaths = sessionUploadedInlineImages
        .filter(img => !body.includes(img.url))
        .map(img => img.path || img.url);

      const candidateForEmbedding = {
        title,
        body,
        category,
        categories,
        tag: tag || '',
        tags,
        keywords,
        locked
      };

      if (isEdit && editingIdSnapshot && currentNoteSnapshot) {
        const oldNote: Note = currentNoteSnapshot;
        const updateData: Partial<Note> = {
          category,
          categories,
          title,
          body,
          tag,
          tags,
          images: allImages,
          pinned,
          pinnedAt,
          locked,
          keywords,
          embedding: oldNote.embedding || null,
          embeddingModel: oldNote.embeddingModel || null,
          embeddingUpdatedAt: oldNote.embeddingUpdatedAt || null
        };

        let savedResult: { updatedAt: Timestamp };
        try {
          savedResult = await updateNoteWithIndex(editingIdSnapshot, updateData, oldNote, {
            expectedUpdatedMs: editingBaseUpdatedMs,
          });
        } catch (conflictErr) {
          if (conflictErr instanceof NoteConflictError) {
            const overwrite = confirm(
              '⚠️ 편집하는 동안 다른 기기에서 이 메모가 먼저 수정되었습니다.\n\n' +
              '• [확인]: 지금 작성한 내용으로 덮어쓰기\n' +
              '• [취소]: 덮어쓰지 않고 사본 저장 여부 선택'
            );
            if (overwrite) {
              savedResult = await updateNoteWithIndex(editingIdSnapshot, updateData, oldNote, {
                forceOverwrite: true,
              });
            } else {
              const saveAsCopy = confirm(
                `서버의 최신본을 보존하고, 지금 작성한 내용을 "(충돌 사본) ${title}" 새 메모로 별도 저장할까요?\n\n` +
                '([취소]를 누르면 편집 화면에 그대로 남습니다)'
              );
              if (saveAsCopy) {
                const copyTitle = `(충돌 사본) ${title}`.slice(0, 60);
                await createNoteWithIndex({
                  category,
                  categories,
                  tag,
                  tags,
                  title: copyTitle,
                  body,
                  images: allImages,
                  pinned: false,
                  pinnedAt: null,
                  locked,
                  keywords,
                });
                if (saveSessionToken === modalSessionToken) {
                  sessionUploadedInlineImages = [];
                  clearDraft(editingIdSnapshot);
                  closeModal(true);
                }
                showToast('충돌 사본을 새 메모로 안전하게 저장했어요 🛡️');
              }
              return;
            }
          } else {
            throw conflictErr;
          }
        }

        const oldPaths = collectImagePaths(oldNote);
        const newPathsSet = new Set(collectImagePaths({ images: allImages, body }));
        const removed = [
          ...oldPaths.filter(p => !newPathsSet.has(p)),
          ...unusedSessionInlinePaths
        ];
        if (removed.length) {
          deps.getImage().then(m => m.deleteImagesFromStorage(removed)).catch(console.error);
        }

        if (!appState.currentCat || !categories.includes(appState.currentCat)) {
          appState.currentCat = category;
          appState.currentTag = null;
          const listTitle = $('list-title');
          if (listTitle) {
            listTitle.textContent = (CATEGORIES[category]?.icon || '') + ' ' + (CATEGORIES[category]?.name || '');
          }
        }

        showToast(pinned ? '메모가 수정되었어요 📌' : '메모가 수정되었어요 ✅');
        const nextCurrentNote: Note = {
          ...oldNote,
          ...updateData,
          updatedAt: savedResult.updatedAt,
        };
        editingBaseUpdatedMs = savedResult.updatedAt.toMillis();
        if (saveSessionToken === modalSessionToken || appState.currentNote?.id === editingIdSnapshot) {
          appState.currentNote = nextCurrentNote;
        }
        deps.onCacheNoteUpdated(
          editingIdSnapshot,
          { ...updateData, body, updatedAt: savedResult.updatedAt } as any,
          deps.getDetailFrom()
        );
        if (saveSessionToken === modalSessionToken) {
          deps.openDetail(nextCurrentNote, deps.getDetailFrom());
        }

        // 제목이 변경된 경우 이 메모를 [[이전 제목]]으로 참조하던 다른 메모들의 링크도 자동으로 갱신
        let renamePromise: Promise<unknown> | null = null;
        if ((oldNote.title || '').trim() !== title) {
          const prevTitle = oldNote.title || '';
          renamePromise = propagateNoteTitleRename(editingIdSnapshot, prevTitle, title)
            .then(cnt => {
              if (cnt > 0) showToast(`연결된 메모 ${cnt}건의 위키 링크 제목도 함께 갱신했어요 🔗`);
            })
            .catch(err => console.warn('위키 링크 일괄 갱신 오류:', err));
        }

        runBackgroundEmbeddingPipeline({
          noteId: editingIdSnapshot,
          uid: appState.currentUser?.uid || '',
          candidate: candidateForEmbedding,
          isEdit: true,
          oldNote,
          afterPrerequisitePromise: renamePromise
        });
      } else {
        // 빠른 단일 트랜잭션 최적화: 자격 증명이 있다면 650ms 이내에 임베딩을 선행 시도하고, 초과 시 진행 중인 Promise를 백그라운드에서 재사용
        let precomputedEmbedding: number[] | null = null;
        let precomputedModel: string | null = null;
        let precomputedUpdatedAt: Timestamp | null = null;
        let inFlightEmbeddingPromise: Promise<number[] | null> | null = null;

        try {
          const ai = await deps.getAi();
          if (ai.hasAiCredentials()) {
            inFlightEmbeddingPromise = ai.tryGenerateNoteEmbedding(candidateForEmbedding);
            const timeoutPromise = new Promise<null>(resolve => setTimeout(() => resolve(null), 650));
            const emb = await Promise.race([inFlightEmbeddingPromise, timeoutPromise]);
            if (emb) {
              precomputedEmbedding = emb;
              precomputedModel = ai.EMBEDDING_VERSION;
              precomputedUpdatedAt = Timestamp.now();
            }
          }
        } catch {
          inFlightEmbeddingPromise = null;
        }

        const newNotePayload: Partial<Note> = {
          category,
          categories,
          tag,
          tags,
          title,
          body,
          images: allImages,
          pinned,
          pinnedAt,
          locked,
          keywords,
          embedding: precomputedEmbedding,
          embeddingModel: precomputedModel,
          embeddingUpdatedAt: precomputedUpdatedAt
        };
        const newNoteId = await createNoteWithIndex(newNotePayload);

        if (precomputedEmbedding && precomputedModel && precomputedUpdatedAt) {
          try {
            const ai = await deps.getAi();
            ai.upsertVectorNoteCache({
              id: newNoteId,
              uid: appState.currentUser?.uid || '',
              ...candidateForEmbedding,
              embedding: precomputedEmbedding,
              embeddingModel: precomputedModel,
              embeddingUpdatedAt: precomputedUpdatedAt
            });
          } catch {}
        }

        if (unusedSessionInlinePaths.length) {
          deps.getImage().then(m => m.deleteImagesFromStorage(unusedSessionInlinePaths)).catch(console.error);
        }
        if (saveSessionToken === modalSessionToken) {
          if (!appState.currentCat || !categories.includes(appState.currentCat)) {
            deps.openList(category, tag);
          } else if (appState.currentTag && !tags.includes(appState.currentTag)) {
            deps.openList(appState.currentCat, tag);
          }
        }
        showToast(pinned ? '메모가 저장되었어요 📌' : '메모가 저장되었어요 ✅');

        // 선행 임베딩이 성공했다면 중복 Firestore 트랜잭션을 생략하고, 타임아웃된 경우 진행 중이던 Promise를 재사용
        if (!precomputedEmbedding) {
          runBackgroundEmbeddingPipeline({
            noteId: newNoteId,
            uid: appState.currentUser?.uid || '',
            candidate: candidateForEmbedding,
            isEdit: false,
            pendingEmbeddingPromise: inFlightEmbeddingPromise
          });
        }
      }
      if (saveSessionToken === modalSessionToken) {
        sessionUploadedInlineImages = [];
        clearDraft(editingIdSnapshot);
        closeModal(true);
      }
    } catch (e: any) {
      console.error('메모 저장 실패:', e);
      const msg = String(e?.message || '알 수 없는 오류');
      if (e?.code === 'permission-denied' || /Missing or insufficient permissions/i.test(msg)) {
        showToast('저장 실패: 권한/보안 규칙 오류 — 규칙 배포 또는 재로그인을 확인해주세요');
      } else {
        showToast('저장 실패: ' + msg);
      }
    } finally {
      isSaving = false;
      if (btn) {
        btn.textContent = '💾 저장';
        btn.disabled = false;
      }
    }
  }

  // 이벤트 바인딩
  const btnAddNote = $('btn-add-note');
  if (btnAddNote) btnAddNote.onclick = () => openAddModal();

  const btnCancel = $('btn-cancel');
  if (btnCancel) btnCancel.onclick = () => requestCloseModal(false);

  const btnSave = $('btn-save');
  if (btnSave) btnSave.onclick = saveNote;

  const noteLinkBtn = $('note-link-btn');
  if (noteLinkBtn) {
    // 버튼 터치/클릭으로 #note-body 포커스가 풀리기 전에 커서/스크롤 위치를 선캡처하고 키보드 깜빡임 방지
    noteLinkBtn.addEventListener('touchstart', () => captureNoteBodyPositionForLink(), { passive: true });
    noteLinkBtn.addEventListener('pointerdown', () => captureNoteBodyPositionForLink(), { passive: true });
    noteLinkBtn.addEventListener('mousedown', e => e.preventDefault());
    noteLinkBtn.onclick = () => openNoteLinkModal();
  }

  const noteLinkCancel = $('note-link-cancel');
  if (noteLinkCancel) noteLinkCancel.onclick = () => closeNoteLinkModal();

  if (noteLinkModal) {
    noteLinkModal.addEventListener('click', e => {
      if ((e.target as HTMLElement).id === 'note-link-modal') closeNoteLinkModal();
    });
    noteLinkModal.addEventListener('cancel', e => {
      e.preventDefault();
      closeNoteLinkModal();
    });
    // closedby="any" 라이트 디스미스로 닫힌 경우에도 커서 복원 및 상태 정리가 누락되지 않도록 보강
    noteLinkModal.addEventListener('close', () => {
      activeNoteLinkIndex = -1;
      resetNoteLinkModalViewportStyle();
      syncNoteModalViewportHeight(true);
      if (savedNoteLinkPosition) {
        restoreNoteBodyPositionAfterLink();
      }
    });
  }

  if (noteLinkList) {
    // 항목 클릭 시 검색 입력창이 먼저 blur되어 모바일 키보드가 내려갔다 다시 올라오는 화면 출렁임 방지
    noteLinkList.addEventListener('mousedown', e => {
      if ((e.target as HTMLElement).closest('.note-link-item, #note-link-more-btn')) {
        e.preventDefault();
      }
    });
    noteLinkList.addEventListener('click', e => {
      const moreBtn = (e.target as HTMLElement).closest('#note-link-more-btn');
      if (moreBtn) {
        noteLinkRenderLimit += 100;
        renderNoteLinkList(noteLinkSearchInput ? noteLinkSearchInput.value : '', false);
        return;
      }
      const item = (e.target as HTMLElement).closest('.note-link-item') as HTMLElement | null;
      if (item && item.dataset.title !== undefined) insertNoteLink(item.dataset.title);
    });
  }

  if (noteLinkSearchClear && noteLinkSearchInput) {
    noteLinkSearchClear.addEventListener('mousedown', e => e.preventDefault());
    noteLinkSearchClear.addEventListener('click', () => {
      noteLinkSearchInput.value = '';
      noteLinkRenderLimit = 80;
      activeNoteLinkIndex = -1;
      renderNoteLinkList('', true);
      noteLinkSearchInput.focus({ preventScroll: true });
    });
  }

  if (noteLinkSearchInput) {
    // 한글 조합(IME) 중에도 엔터 없이 글자를 치는 즉시 아래 목록이 실시간 필터링되도록 즉시 렌더링
    noteLinkSearchInput.addEventListener('input', () => {
      noteLinkRenderLimit = 80;
      activeNoteLinkIndex = -1;
      renderNoteLinkList(noteLinkSearchInput.value, true);
    });

    noteLinkSearchInput.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'ArrowDown') {
        if (visibleNoteLinkTitles.length === 0) return;
        e.preventDefault();
        activeNoteLinkIndex = (activeNoteLinkIndex + 1) % visibleNoteLinkTitles.length;
        syncActiveNoteLinkItemUI(true);
        return;
      }
      if (e.key === 'ArrowUp') {
        if (visibleNoteLinkTitles.length === 0) return;
        e.preventDefault();
        activeNoteLinkIndex = activeNoteLinkIndex <= 0
          ? visibleNoteLinkTitles.length - 1
          : activeNoteLinkIndex - 1;
        syncActiveNoteLinkItemUI(true);
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        // 한글 조합 완료용 Enter 직후이거나 모바일 검색 키를 눌렀을 때도 최신 입력값으로 먼저 동기화
        renderNoteLinkList(noteLinkSearchInput.value, false);
        if (activeNoteLinkIndex >= 0 && activeNoteLinkIndex < visibleNoteLinkTitles.length) {
          insertNoteLink(visibleNoteLinkTitles[activeNoteLinkIndex]);
          return;
        }
        // 결과가 단 1개이거나 검색어와 정확히 일치하는 제목이 1순위이면 엔터로 즉시 삽입
        const qNorm = noteLinkSearchInput.value.trim().toLowerCase();
        if (
          visibleNoteLinkTitles.length === 1 ||
          (qNorm && visibleNoteLinkTitles.length > 0 && visibleNoteLinkTitles[0].trim().toLowerCase() === qNorm)
        ) {
          insertNoteLink(visibleNoteLinkTitles[0]);
        }
      }
    });
  }

  if (catMultiselectTrigger) {
    catMultiselectTrigger.onclick = () => {
      const isHidden = !catMultiselectPanel || catMultiselectPanel.style.display === 'none';
      setCategoryPanelOpen(isHidden);
    };
  }

  if (noteCategoryOptionsEl) {
    noteCategoryOptionsEl.addEventListener('change', (e) => {
      const cb = (e.target as HTMLElement).closest('input.cat-option-cb') as HTMLInputElement | null;
      if (!cb) return;
      let selected = getSelectedCategoriesFromUI();
      if (selected.length === 0) {
        cb.checked = true;
        showToast('최소 1개 이상의 카테고리를 선택해주세요');
        selected = getSelectedCategoriesFromUI();
      }
      const chip = cb.closest('.cat-option-chip');
      const checkMark = chip?.querySelector('.cat-option-check');
      if (chip) chip.classList.toggle('selected', cb.checked);
      if (checkMark) checkMark.textContent = cb.checked ? '✓' : '';

      updateCategoryMultiselectLabel(selected);
      renderTagOptions(selected, getSelectedTagsFromUI());
      scheduleSaveDraft();
    });
  }

  const tagOptionsEl = $('tag-options');
  if (tagOptionsEl) {
    tagOptionsEl.addEventListener('change', () => scheduleSaveDraft());
  }

  ['note-title', 'note-body', 'note-keywords'].forEach(id => {
    const el = $(id);
    if (el) el.addEventListener('input', () => scheduleSaveDraft());
  });

  // ── 검색용 키워드 손쉬운 추가·수정·개별 삭제 및 키보드 가시성 보정
  if (noteKeywordsEl) {
    const insertCommaSeparator = () => {
      const val = noteKeywordsEl.value;
      const start = noteKeywordsEl.selectionStart ?? val.length;
      const end = noteKeywordsEl.selectionEnd ?? val.length;
      const before = val.slice(0, start);
      const after = val.slice(end);
      // 이미 앞쪽이 쉼표로 끝나거나 비어 있으면 불필요한 중복 쉼표 방지
      if (!before.trim() || /,\s*$/.test(before)) {
        const cleanedBefore = before.replace(/,\s*$/, ', ');
        noteKeywordsEl.value = cleanedBefore + after;
        const pos = cleanedBefore.length;
        noteKeywordsEl.setSelectionRange(pos, pos);
      } else {
        const sep = after.startsWith(' ') ? ',' : ', ';
        noteKeywordsEl.value = before + sep + after;
        const pos = before.length + sep.length;
        noteKeywordsEl.setSelectionRange(pos, pos);
      }
      autoResizeKeywordInput();
      renderKeywordChipsPreview();
      scheduleSaveDraft();
      scheduleActiveFieldVisibilityCheck(noteKeywordsEl);
    };

    noteKeywordsEl.addEventListener('beforeinput', (e: Event) => {
      const ie = e as InputEvent;
      if (ie.isComposing) return;
      if (ie.inputType === 'insertLineBreak' || ie.inputType === 'insertParagraph') {
        e.preventDefault();
        insertCommaSeparator();
      }
    });

    noteKeywordsEl.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        insertCommaSeparator();
      }
    });

    noteKeywordsEl.addEventListener('click', () => {
      scheduleActiveFieldVisibilityCheck(noteKeywordsEl);
    });

    noteKeywordsEl.addEventListener('input', () => {
      // 붙여넣기 등으로 줄바꿈이 들어온 경우에도 쉼표로 자동 치환
      if (noteKeywordsEl.value.includes('\n')) {
        const pos = noteKeywordsEl.selectionStart ?? noteKeywordsEl.value.length;
        noteKeywordsEl.value = noteKeywordsEl.value.replace(/\r?\n+/g, ', ');
        const safePos = Math.min(pos + 1, noteKeywordsEl.value.length);
        noteKeywordsEl.setSelectionRange(safePos, safePos);
      }
      autoResizeKeywordInput();
      renderKeywordChipsPreview();
      const modalBox = $('note-modal')?.querySelector('.modal') as HTMLElement | null;
      if (modalBox) ensureActiveFieldVisibleInModal(modalBox, noteKeywordsEl);
    });
  }

  if (btnKeywordAppend && noteKeywordsEl) {
    btnKeywordAppend.addEventListener('mousedown', e => e.preventDefault());
    btnKeywordAppend.addEventListener('click', () => {
      const trimmed = normalizeKeywordsString(noteKeywordsEl.value);
      noteKeywordsEl.value = trimmed ? `${trimmed}, ` : '';
      autoResizeKeywordInput();
      renderKeywordChipsPreview();
      noteKeywordsEl.focus({ preventScroll: true });
      const endPos = noteKeywordsEl.value.length;
      noteKeywordsEl.setSelectionRange(endPos, endPos);
      scheduleActiveFieldVisibilityCheck(noteKeywordsEl);
    });
  }

  if (keywordChipsPreviewEl && noteKeywordsEl) {
    keywordChipsPreviewEl.addEventListener('mousedown', e => {
      if ((e.target as HTMLElement).closest('.keyword-chip-item')) {
        e.preventDefault();
      }
    });
    keywordChipsPreviewEl.addEventListener('click', e => {
      const chip = (e.target as HTMLElement).closest('.keyword-chip-item') as HTMLElement | null;
      if (!chip) return;
      const idx = Number(chip.dataset.kwIdx);
      if (!Number.isInteger(idx) || idx < 0) return;
      const items = noteKeywordsEl.value
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
      if (idx >= items.length) return;
      const [removed] = items.splice(idx, 1);
      const hadTrailingComma = /,\s*$/.test(noteKeywordsEl.value);
      noteKeywordsEl.value = items.length > 0
        ? (hadTrailingComma ? `${items.join(', ')}, ` : items.join(', '))
        : '';
      autoResizeKeywordInput();
      renderKeywordChipsPreview();
      scheduleSaveDraft();
      if (document.activeElement === noteKeywordsEl) {
        const endPos = noteKeywordsEl.value.length;
        noteKeywordsEl.setSelectionRange(endPos, endPos);
      }
      showToast(`'${removed}' 키워드를 삭제했어요`);
    });
  }

  async function processPickedFileFromInput(
    inputEl: HTMLInputElement,
    file: File,
    prefix: string,
    openCropEditor: boolean
  ) {
    // 핵심: input.value = '' 초기화나 동적 import 대기 전에 onchange의 동기 틱에서 즉시 파일 스트림 읽기를 시작하여
    // Android content:// 임시 파일 권한 해제(NotReadableError)를 원천 방지합니다.
    const safeBlobPromise = snapshotImageInputToBlob(file);

    const token = modalSessionToken;
    const targetRange = bodyInsertState.consumeRangeForPickedFile(
      noteBodyEl ? noteBodyEl.value.length : 0
    );
    clearAwaitingExternalPicker();
    suppressFocusRestoreUntil = Date.now() + 500;
    savedEditCursor = null;

    const placeholder = !openCropEditor ? insertImageUploadPlaceholder(targetRange) : null;
    activeImageUploadCount++;
    setInlineImgBtnUploading();

    let safeBlob: Blob;
    try {
      safeBlob = await safeBlobPromise;
    } catch (err: any) {
      if (placeholder) replaceTextTokenPreservingSelection(placeholder, '');
      activeImageUploadCount = Math.max(0, activeImageUploadCount - 1);
      if (token === modalSessionToken) {
        resetInlineImgBtn();
        showToast('업로드 실패: ' + formatImageUploadError(err), { durationMs: 4200 });
      }
      return;
    } finally {
      // 파일 바이트가 인메모리 Blob으로 완전히 확보(또는 실패 확정)된 뒤에 input 값을 비워 동일 파일 재선택을 허용합니다.
      inputEl.value = '';
    }

    if (openCropEditor) {
      activeImageUploadCount = Math.max(0, activeImageUploadCount - 1);
      if (token === modalSessionToken) {
        resetInlineImgBtn();
      } else {
        return;
      }

      let editedBlob: Blob | null = null;
      let wantOcrWithImage = false;
      try {
        const cropMod = await getCropModal();
        if (token !== modalSessionToken) return;
        editedBlob = await cropMod.openImageCropModal(safeBlob);
        wantOcrWithImage = cropMod.consumeLastCropOcrRequested();
      } catch (err: any) {
        if (token === modalSessionToken) {
          showToast('사진 편집기 열기 실패: ' + formatImageUploadError(err), { durationMs: 4200 });
        }
        return;
      }
      // 취소 시 업로드하지 않고 즉시 메모 편집 화면의 원래 커서 위치로 복귀
      if (!editedBlob || token !== modalSessionToken) {
        if (noteBodyEl && token === modalSessionToken) {
          try {
            noteBodyEl.focus({ preventScroll: true });
            const resolved = resolveBodyInsertRange(targetRange);
            noteBodyEl.setSelectionRange(resolved.start, resolved.end);
            bodyInsertState.setExplicitSelection({
              start: resolved.start,
              end: resolved.end,
              scrollTop: noteBodyEl.scrollTop,
            });
          } catch {}
        }
        return;
      }

      const cropPlaceholder = insertImageUploadPlaceholder(targetRange);
      activeImageUploadCount++;
      setInlineImgBtnUploading();
      try {
        const inserted = await uploadBlobAndInsertImage(editedBlob, prefix, token, cropPlaceholder, targetRange);
        if (inserted) {
          if (wantOcrWithImage) {
            await runOcrAndInsertText(editedBlob, token, undefined, true);
          } else {
            showToast('다듬은 사진이 본문에 삽입되었어요 📷');
          }
        }
      } catch (e: any) {
        if (cropPlaceholder) replaceTextTokenPreservingSelection(cropPlaceholder, '');
        if (token === modalSessionToken) {
          showToast('업로드 실패: ' + formatImageUploadError(e), { durationMs: 4200 });
        }
      } finally {
        activeImageUploadCount = Math.max(0, activeImageUploadCount - 1);
        if (token === modalSessionToken) {
          resetInlineImgBtn();
        }
      }
      return;
    }

    try {
      const inserted = await uploadAndInsertImage(safeBlob, prefix, token, placeholder, targetRange);
      if (inserted) showToast('이미지가 본문에 삽입되었어요 🖼️');
    } catch (e: any) {
      if (placeholder) replaceTextTokenPreservingSelection(placeholder, '');
      if (token === modalSessionToken) {
        showToast('업로드 실패: ' + formatImageUploadError(e), { durationMs: 4200 });
      }
    } finally {
      activeImageUploadCount = Math.max(0, activeImageUploadCount - 1);
      if (token === modalSessionToken) {
        resetInlineImgBtn();
      }
    }
  }

  if (inlineImgBtn) {
    const armBodyRangeBeforeBlur = () => {
      bodyInsertState.armImageInsertTrigger({
        bodyLength: noteBodyEl ? noteBodyEl.value.length : 0,
        liveSelection: getLiveBodySelection(true),
      });
    };
    inlineImgBtn.addEventListener('touchstart', armBodyRangeBeforeBlur, { passive: true });
    inlineImgBtn.addEventListener('pointerdown', armBodyRangeBeforeBlur, { passive: true });
    inlineImgBtn.addEventListener('mousedown', e => e.preventDefault());
    inlineImgBtn.onclick = () => {
      const fallbackParams = {
        bodyLength: noteBodyEl ? noteBodyEl.value.length : 0,
        liveSelection: getLiveBodySelection(false),
      };
      if (imgSourceModal) {
        bodyInsertState.openSourceSheet(fallbackParams);
        suppressFocusRestoreUntil = Date.now() + 450;
        savedEditCursor = null;
        openDialog(imgSourceModal);
      } else {
        bodyInsertState.chooseExternalPicker(fallbackParams);
        galleryPickNeedsCrop = false;
        markAwaitingExternalPicker();
        inlineImgInput?.click();
      }
    };
  }

  const btnImgSourceCamera = $('btn-img-source-camera');
  const btnImgSourceGallery = $('btn-img-source-gallery');
  const btnImgSourceGalleryCrop = $('btn-img-source-gallery-crop');
  const btnImgSourceOcr = $('btn-img-source-ocr');
  const btnImgSourceCancel = $('btn-img-source-cancel');

  async function ensureAiReadyForAuthoring(): Promise<typeof import('../services/ai') | null> {
    const ai = await deps.getAi();
    if (!ai.hasAiCredentials() && appState.currentUser) {
      await ai.syncAiConfigFromUserMeta(() =>
        requestVerifiedPin(
          'AI 설정 복호화',
          '클라우드에 암호화된 Gemini API 키를 불러오려면 4자리 암호를 입력해주세요'
        )
      );
    }
    if (!ai.hasAiCredentials()) {
      showToast('먼저 ⚙️ AI 설정에서 Gemini API 키를 등록해주세요 ✨');
      deps.openAiConfigModal?.();
      return null;
    }
    return ai;
  }

  function insertOcrPlaceholder(explicitRange?: { start: number; end: number } | null): string | null {
    if (!noteBodyEl) return null;
    const target = resolveBodyInsertRange(explicitRange);
    const placeholder = `\n[📝 글자 추출 중... #${++imagePastePlaceholderSeq}]\n`;
    insertAtCursor(noteBodyEl, placeholder, {
      start: target.start,
      end: target.end,
      preventScroll: true,
    });
    const nextCaret = target.start + placeholder.length;
    bodyInsertState.setExplicitSelection({
      start: nextCaret,
      end: nextCaret,
      scrollTop: noteBodyEl.scrollTop,
    });
    const modalBox = $('note-modal')?.querySelector('.modal') as HTMLElement | null;
    if (modalBox) {
      scrollTextareaCaretIntoView(modalBox, noteBodyEl, nextCaret);
    }
    return placeholder;
  }

  async function runOcrAndInsertText(
    source: File | Blob,
    token: number,
    explicitRange?: { start: number; end: number } | null,
    alreadyCompressed = false
  ) {
    const ai = await ensureAiReadyForAuthoring();
    if (!ai || token !== modalSessionToken) return;
    const placeholder = insertOcrPlaceholder(explicitRange);
    activeImageUploadCount++;
    setInlineImgBtnUploading();
    showToast('사진 속 글자를 AI로 추출하는 중... 📝');
    try {
      let blobToRead: Blob = source;
      if (!alreadyCompressed) {
        const imgMod = await deps.getImage();
        blobToRead = await imgMod.compressImage(source, 2200, 2200, 0.88);
      }
      if (token !== modalSessionToken) return;
      const extracted = await ai.extractTextFromImageBlob(blobToRead);
      if (token !== modalSessionToken) return;
      if (!extracted || extracted === '추출할 글자를 찾지 못했습니다.') {
        if (placeholder) replaceTextTokenPreservingSelection(placeholder, '');
        showToast('사진에서 읽을 수 있는 글자를 찾지 못했어요 📄');
        return;
      }
      const formatted = `\n${extracted}\n`;
      if (placeholder) {
        replaceTextTokenPreservingSelection(placeholder, formatted);
      } else if (noteBodyEl) {
        const target = resolveBodyInsertRange(explicitRange);
        insertAtCursor(noteBodyEl, formatted, { start: target.start, end: target.end, preventScroll: true });
      }
      scheduleSaveDraft();
      showToast('사진 속 글자를 본문에 추출했어요 📄');
    } catch (e: any) {
      if (placeholder) replaceTextTokenPreservingSelection(placeholder, '');
      if (token === modalSessionToken) {
        showToast('글자 추출 실패: ' + formatImageUploadError(e), { durationMs: 4200 });
      }
    } finally {
      activeImageUploadCount = Math.max(0, activeImageUploadCount - 1);
      if (token === modalSessionToken) {
        resetInlineImgBtn();
      }
    }
  }

  if (btnImgSourceCamera) {
    btnImgSourceCamera.onclick = () => {
      // <dialog>.close()의 비동기 close 이벤트가 예약 범위를 지우지 않도록 반드시 closeDialog 전에 상태 전이
      bodyInsertState.chooseExternalPicker({
        bodyLength: noteBodyEl ? noteBodyEl.value.length : 0,
      });
      closeDialog(imgSourceModal);
      markAwaitingExternalPicker();
      if (cameraImgInput) {
        cameraImgInput.value = '';
        cameraImgInput.click();
      }
    };
  }

  if (btnImgSourceGallery) {
    btnImgSourceGallery.onclick = () => {
      bodyInsertState.chooseExternalPicker({
        bodyLength: noteBodyEl ? noteBodyEl.value.length : 0,
      });
      closeDialog(imgSourceModal);
      galleryPickNeedsCrop = false;
      markAwaitingExternalPicker();
      if (inlineImgInput) {
        inlineImgInput.multiple = true;
        inlineImgInput.value = '';
        inlineImgInput.click();
      }
    };
  }

  if (btnImgSourceGalleryCrop) {
    btnImgSourceGalleryCrop.onclick = () => {
      bodyInsertState.chooseExternalPicker({
        bodyLength: noteBodyEl ? noteBodyEl.value.length : 0,
      });
      closeDialog(imgSourceModal);
      galleryPickNeedsCrop = true;
      markAwaitingExternalPicker();
      if (inlineImgInput) {
        inlineImgInput.multiple = false;
        inlineImgInput.value = '';
        inlineImgInput.click();
      }
    };
  }

  if (btnImgSourceOcr) {
    btnImgSourceOcr.onclick = async () => {
      const ai = await ensureAiReadyForAuthoring();
      if (!ai) {
        bodyInsertState.onSourceSheetClosed();
        closeDialog(imgSourceModal);
        return;
      }
      bodyInsertState.chooseExternalPicker({
        bodyLength: noteBodyEl ? noteBodyEl.value.length : 0,
      });
      closeDialog(imgSourceModal);
      markAwaitingExternalPicker();
      if (ocrImgInput) {
        ocrImgInput.value = '';
        ocrImgInput.click();
      }
    };
  }

  if (btnImgSourceCancel) {
    btnImgSourceCancel.onclick = () => {
      bodyInsertState.onSourceSheetClosed();
      closeDialog(imgSourceModal);
    };
  }

  if (imgSourceModal) {
    imgSourceModal.addEventListener('click', e => {
      if ((e.target as HTMLElement).id === 'img-source-modal') {
        bodyInsertState.onSourceSheetClosed();
        closeDialog(imgSourceModal);
      }
    });
    imgSourceModal.addEventListener('close', () => {
      // chooseExternalPicker()가 먼저 호출된 경우('awaiting-os-picker')에는 예약된 커서 위치를 그대로 보존하고,
      // 취소·배경 클릭·Esc 등으로 시트만 닫힌 경우('sheet-open')에만 예약 범위를 정리합니다.
      bodyInsertState.onSourceSheetClosed();
    });
  }

  if (cameraImgInput) {
    cameraImgInput.addEventListener('cancel', () => {
      clearAwaitingExternalPicker();
      bodyInsertState.cancelExternalPicker();
    });
    cameraImgInput.onchange = async e => {
      const files = (e.target as HTMLInputElement).files;
      const file = files && files.length > 0 ? files[0] : null;
      if (!file) {
        cameraImgInput.value = '';
        clearAwaitingExternalPicker();
        bodyInsertState.cancelExternalPicker();
        return;
      }
      await processPickedFileFromInput(cameraImgInput, file, 'camera', true);
    };
  }

  if (inlineImgInput) {
    inlineImgInput.addEventListener('cancel', () => {
      clearAwaitingExternalPicker();
      galleryPickNeedsCrop = false;
      bodyInsertState.cancelExternalPicker();
    });
    inlineImgInput.onchange = async e => {
      const fileList = (e.target as HTMLInputElement).files;
      const files = fileList ? Array.from(fileList) : [];
      const shouldCrop = galleryPickNeedsCrop;
      galleryPickNeedsCrop = false;
      if (files.length === 0) {
        inlineImgInput.value = '';
        clearAwaitingExternalPicker();
        bodyInsertState.cancelExternalPicker();
        return;
      }
      if (!shouldCrop && files.length > 1) {
        // 다중 사진 선택: 동기 틱에서 모든 파일 바이트 스냅샷을 즉시 시작하고 커서 위치에 순차 플레이스홀더 선삽입
        const blobPromises = files.map(f => snapshotImageInputToBlob(f));
        const token = modalSessionToken;
        let curRange = bodyInsertState.consumeRangeForPickedFile(
          noteBodyEl ? noteBodyEl.value.length : 0
        );
        clearAwaitingExternalPicker();
        suppressFocusRestoreUntil = Date.now() + 500;
        savedEditCursor = null;

        const entries: { blobPromise: Promise<Blob>; placeholder: string | null }[] = [];
        for (const bp of blobPromises) {
          const placeholder = insertImageUploadPlaceholder(curRange);
          entries.push({ blobPromise: bp, placeholder });
          if (noteBodyEl) {
            const nextPos = noteBodyEl.selectionEnd ?? noteBodyEl.value.length;
            curRange = { start: nextPos, end: nextPos };
          }
        }
        activeImageUploadCount += entries.length;
        setInlineImgBtnUploading();
        showToast(`선택한 사진 ${entries.length}장 업로드 중... ⏳`);

        let uploaded = 0;
        let clearedInput = false;
        Promise.allSettled(blobPromises).finally(() => {
          if (!clearedInput) {
            clearedInput = true;
            inlineImgInput.value = '';
          }
        });

        for (const { blobPromise, placeholder } of entries) {
          try {
            const safeBlob = await blobPromise;
            const ok = await uploadAndInsertImage(safeBlob, 'inline', token, placeholder);
            if (ok) uploaded++;
          } catch (err: any) {
            if (placeholder) replaceTextTokenPreservingSelection(placeholder, '');
            if (token === modalSessionToken) {
              showToast('일부 사진 업로드 실패: ' + formatImageUploadError(err), { durationMs: 4200 });
            }
          } finally {
            activeImageUploadCount = Math.max(0, activeImageUploadCount - 1);
            if (token === modalSessionToken) {
              resetInlineImgBtn();
            }
          }
        }
        if (uploaded > 0 && token === modalSessionToken) {
          showToast(`사진 ${uploaded}장이 커서 위치에 삽입되었어요 🖼️`);
        }
        return;
      }
      await processPickedFileFromInput(inlineImgInput, files[0], 'inline', shouldCrop);
    };
  }

  if (ocrImgInput) {
    ocrImgInput.addEventListener('cancel', () => {
      clearAwaitingExternalPicker();
      bodyInsertState.cancelExternalPicker();
    });
    ocrImgInput.onchange = async e => {
      const files = (e.target as HTMLInputElement).files;
      const file = files && files.length > 0 ? files[0] : null;
      if (!file) {
        ocrImgInput.value = '';
        clearAwaitingExternalPicker();
        bodyInsertState.cancelExternalPicker();
        return;
      }
      // PIN 복호화 모달 등 비동기 대기 전에 동기 틱에서 먼저 파일 바이트를 스냅샷하고 완료 후 input.value 초기화
      const safeBlobPromise = snapshotImageInputToBlob(file);
      const token = modalSessionToken;
      const targetRange = bodyInsertState.consumeRangeForPickedFile(
        noteBodyEl ? noteBodyEl.value.length : 0
      );
      clearAwaitingExternalPicker();
      suppressFocusRestoreUntil = Date.now() + 500;
      savedEditCursor = null;

      let safeBlob: Blob;
      try {
        safeBlob = await safeBlobPromise;
      } catch (err: any) {
        if (token === modalSessionToken) {
          showToast('글자 추출 실패: ' + formatImageUploadError(err), { durationMs: 4200 });
        }
        return;
      } finally {
        ocrImgInput.value = '';
      }
      await runOcrAndInsertText(safeBlob, token, targetRange, false);
    };
  }

  function applyQuickMarkdownFormat(action: 'task' | 'bullet' | 'heading' | 'bold' | 'code' | 'hr') {
    if (!noteBodyEl) return;
    const range = resolveBodyInsertRange();
    const edit = computeMarkdownFormatEdit(noteBodyEl.value, range.start, range.end, action);
    insertAtCursor(noteBodyEl, edit.replacement, {
      start: edit.replaceStart,
      end: edit.replaceEnd,
      preventScroll: true,
      selectStartOffset: edit.selectStartOffset,
      selectEndOffset: edit.selectEndOffset,
    });
    const nextStart = edit.replaceStart + edit.selectStartOffset;
    const nextEnd = edit.replaceStart + edit.selectEndOffset;
    bodyInsertState.setExplicitSelection({
      start: nextStart,
      end: nextEnd,
      scrollTop: noteBodyEl.scrollTop,
    });
    const modalBox = $('note-modal')?.querySelector('.modal') as HTMLElement | null;
    if (modalBox) scrollTextareaCaretIntoView(modalBox, noteBodyEl, nextEnd);
    scheduleSaveDraft();
  }

  // ── 1줄 마크다운 빠른 서식 툴바 & AI 태그·키워드 자동 추천
  if (mdQuickBar && noteBodyEl) {
    const preserveSelectionBeforeFormat = () => {
      if (document.activeElement === noteBodyEl) {
        syncBodySelectionSnapshot(true);
      }
    };
    mdQuickBar.addEventListener('touchstart', preserveSelectionBeforeFormat, { passive: true });
    mdQuickBar.addEventListener('pointerdown', preserveSelectionBeforeFormat, { passive: true });
    mdQuickBar.addEventListener('mousedown', e => e.preventDefault());
    mdQuickBar.addEventListener('click', e => {
      const btn = (e.target as HTMLElement).closest('[data-md-action]') as HTMLElement | null;
      if (!btn || !noteBodyEl) return;
      const action = btn.dataset.mdAction;
      if (
        action === 'task' ||
        action === 'bullet' ||
        action === 'heading' ||
        action === 'hr' ||
        action === 'bold' ||
        action === 'code'
      ) {
        applyQuickMarkdownFormat(action);
      }
    });
  }

  if (btnAiSuggestMeta) {
    btnAiSuggestMeta.addEventListener('mousedown', e => e.preventDefault());
    btnAiSuggestMeta.addEventListener('click', async () => {
      if (btnAiSuggestMeta.disabled) return;
      const titleVal = (($('note-title') as HTMLInputElement | null)?.value || '').trim();
      const bodyVal = stripImageUploadPlaceholders(noteBodyEl?.value || '').trim();
      if (!titleVal && !bodyVal) {
        showToast('먼저 메모 제목이나 본문 내용을 입력해주세요 ✏️');
        return;
      }
      const ai = await ensureAiReadyForAuthoring();
      if (!ai) return;

      const token = modalSessionToken;
      const selectedCats = getSelectedCategoriesFromUI();
      const allowedTags = Array.from(new Set(selectedCats.flatMap(cid => SUB_TAGS[cid] || [])));
      const isLockedDraft = Boolean(($('note-locked') as HTMLInputElement | null)?.checked);

      btnAiSuggestMeta.disabled = true;
      const prevLabel = btnAiSuggestMeta.textContent;
      btnAiSuggestMeta.textContent = '⏳ 분석 중...';
      try {
        const suggested = await ai.suggestNoteTagsAndKeywords({
          title: titleVal,
          // 잠금 메모는 임베딩 보안 정책과 일관되게 외부 AI API에 본문을 보내지 않고 제목만으로 추천
          body: isLockedDraft ? '' : bodyVal,
          allowedTags,
        });
        if (token !== modalSessionToken) return;

        let appliedTagCount = 0;
        if (suggested.tags.length > 0) {
          const currentTags = getSelectedTagsFromUI();
          const mergedTags = Array.from(new Set([...currentTags, ...suggested.tags]));
          appliedTagCount = mergedTags.length - currentTags.length;
          renderTagOptions(selectedCats, mergedTags);
        }

        let appliedKwCount = 0;
        if (suggested.keywords.length > 0 && noteKeywordsEl) {
          const existingKws = noteKeywordsEl.value
            .split(',')
            .map(s => s.trim())
            .filter(Boolean);
          const lowerSet = new Set(existingKws.map(k => k.toLowerCase()));
          for (const kw of suggested.keywords) {
            if (!lowerSet.has(kw.toLowerCase())) {
              const candidateJoined = [...existingKws, kw].join(', ');
              if (candidateJoined.length <= 150) {
                existingKws.push(kw);
                lowerSet.add(kw.toLowerCase());
                appliedKwCount++;
              }
            }
          }
          noteKeywordsEl.value = existingKws.join(', ');
          autoResizeKeywordInput();
          renderKeywordChipsPreview();
        }

        scheduleSaveDraft();
        if (appliedTagCount > 0 || appliedKwCount > 0) {
          showToast(`✨ 태그 ${appliedTagCount}개 · 키워드 ${appliedKwCount}개를 자동 추가했어요`);
        } else {
          showToast('이미 적합한 태그·키워드가 모두 반영되어 있어요 ✨');
        }
      } catch (e: any) {
        if (token === modalSessionToken) {
          showToast('AI 추천 실패: ' + (e?.message || '오류'));
        }
      } finally {
        btnAiSuggestMeta.disabled = false;
        btnAiSuggestMeta.textContent = prevLabel || '✨ AI 추천';
      }
    });
  }

  function extractClipboardImageFiles(cd: DataTransfer | null | undefined): File[] {
    if (!cd) return [];
    const files: File[] = [];
    if (cd.items && cd.items.length > 0) {
      for (let i = 0; i < cd.items.length; i++) {
        const item = cd.items[i];
        if (item.type && item.type.indexOf('image') !== -1) {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
    }
    if (files.length === 0 && cd.files && cd.files.length > 0) {
      for (let i = 0; i < cd.files.length; i++) {
        const f = cd.files[i];
        if (f && f.type && f.type.indexOf('image') !== -1) {
          files.push(f);
        }
      }
    }
    return files;
  }

  async function handleClipboardImagePaste(e: ClipboardEvent) {
    if (!noteBodyEl || isAnySubDialogOpen()) return;
    const imageFiles = extractClipboardImageFiles(e.clipboardData);
    if (imageFiles.length === 0) return;

    const isTargetBody = e.target === noteBodyEl;
    // 제목·키워드 입력칸에 포커스가 있을 때 텍스트+이미지 복합 클립보드면 기본 텍스트 붙여넣기를 존중
    if (!isTargetBody) {
      const plainText = e.clipboardData?.getData('text/plain') || '';
      if (plainText.trim()) return;
    }

    e.preventDefault();
    const token = modalSessionToken;

    // 비동기 압축·업로드 대기 전에 붙여넣기 순간의 정확한 커서 위치에 표시자를 선삽입하고,
    // 첫 번째 이미지 업로드 동안 나머지 클립보드 File 핸들이 만료되지 않도록 동기 틱에서 모든 파일 읽기를 즉시 개시
    let currentRange = resolveBodyInsertRange();
    const entries: { blobPromise: Promise<Blob>; placeholder: string | null }[] = [];
    for (const file of imageFiles) {
      const blobPromise = snapshotImageInputToBlob(file);
      blobPromise.catch(() => {});
      const placeholder = insertImageUploadPlaceholder(currentRange);
      entries.push({ blobPromise, placeholder });
      if (noteBodyEl) {
        const nextPos = noteBodyEl.selectionEnd ?? noteBodyEl.value.length;
        currentRange = { start: nextPos, end: nextPos };
      }
    }

    activeImageUploadCount += entries.length;
    setInlineImgBtnUploading();
    showToast('붙여넣은 이미지 업로드 중... ⏳');

    let uploadedCount = 0;
    for (const { blobPromise, placeholder } of entries) {
      try {
        const safeBlob = await blobPromise;
        const inserted = await uploadAndInsertImage(safeBlob, 'pasted', token, placeholder);
        if (inserted) uploadedCount++;
      } catch (err: any) {
        if (placeholder) replaceTextTokenPreservingSelection(placeholder, '');
        if (token === modalSessionToken) {
          showToast('이미지 붙여넣기 실패: ' + formatImageUploadError(err), { durationMs: 4200 });
        }
      } finally {
        activeImageUploadCount = Math.max(0, activeImageUploadCount - 1);
        if (token === modalSessionToken) {
          resetInlineImgBtn();
        }
      }
    }

    if (uploadedCount > 0 && token === modalSessionToken) {
      showToast(
        uploadedCount > 1
          ? `이미지 ${uploadedCount}장이 커서 위치에 붙여넣어졌어요 🖼️`
          : '이미지가 본문에 붙여넣어졌어요 🖼️'
      );
    }
  }

  const voiceBtn = $('voice-btn');
  if (voiceBtn) {
    // 음성 버튼 터치/클릭 시 본문(#note-body) 포커스 해제 전 커서 위치를 보존
    const syncBodyBeforeVoice = () => {
      if (noteBodyEl && document.activeElement === noteBodyEl) {
        syncBodySelectionSnapshot(true);
      }
    };
    voiceBtn.addEventListener('touchstart', syncBodyBeforeVoice, { passive: true });
    voiceBtn.addEventListener('pointerdown', syncBodyBeforeVoice, { passive: true });
    voiceBtn.addEventListener('mousedown', e => e.preventDefault());

    voiceBtn.onclick = () => {
      if (isRecording) { stopRecording(); return; }
      const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
      if (!SR) { showToast('이 브라우저는 음성 입력을 지원하지 않아요'); return; }
      const bodyTa = $('note-body') as HTMLTextAreaElement | null;
      if (!bodyTa) return;
      const sessionTokenAtStart = modalSessionToken;
      const targetRange = resolveBodyInsertRange();

      // 음성 인식 구간(voiceSpanStart ~ voiceSpanEnd)만 부분 교체하여 녹음 중 키보드 편집이나 이미지 첨부 내용 보존
      const initialBefore = bodyTa.value.slice(0, targetRange.start);
      const initialAfter = bodyTa.value.slice(targetRange.end);
      const leadPad = initialBefore && !/\s$/.test(initialBefore) ? ' ' : '';
      const trailPad = initialAfter && !/^\s/.test(initialAfter) ? ' ' : '';
      if (leadPad || trailPad || targetRange.start !== targetRange.end) {
        bodyTa.value = initialBefore + leadPad + trailPad + initialAfter;
      }
      let voiceSpanStart = initialBefore.length + leadPad.length;
      let voiceSpanEnd = voiceSpanStart;
      let lastInjectedSpoken = '';
      let finalText = '';

      const rec = new SR();
      recognition = rec;
      rec.lang = 'ko-KR';
      rec.continuous = true;
      rec.interimResults = true;
      rec.onresult = (e: any) => {
        if (recognition !== rec || sessionTokenAtStart !== modalSessionToken) return;
        let interim = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          if (e.results[i].isFinal) finalText += e.results[i][0].transcript;
          else interim += e.results[i][0].transcript;
        }
        const spoken = finalText + interim;
        const currentVal = bodyTa.value;
        // 사용자가 녹음 중 앞쪽을 직접 수정해 인덱스가 밀렸다면 직전 음성 문자열 위치를 재탐색해 안전하게 치환
        if (lastInjectedSpoken && currentVal.slice(voiceSpanStart, voiceSpanEnd) !== lastInjectedSpoken) {
          const foundIdx = currentVal.indexOf(lastInjectedSpoken);
          if (foundIdx !== -1) {
            voiceSpanStart = foundIdx;
            voiceSpanEnd = foundIdx + lastInjectedSpoken.length;
          } else {
            const cur = resolveBodyInsertRange();
            voiceSpanStart = cur.start;
            voiceSpanEnd = cur.end;
          }
        } else if (!lastInjectedSpoken) {
          voiceSpanStart = Math.min(voiceSpanStart, currentVal.length);
          voiceSpanEnd = Math.min(Math.max(voiceSpanStart, voiceSpanEnd), currentVal.length);
        }

        bodyTa.value = currentVal.slice(0, voiceSpanStart) + spoken + currentVal.slice(voiceSpanEnd);
        voiceSpanEnd = voiceSpanStart + spoken.length;
        lastInjectedSpoken = spoken;
        const caret = voiceSpanEnd;
        bodyInsertState.setExplicitSelection({
          start: caret,
          end: caret,
          scrollTop: bodyTa.scrollTop
        });
        try {
          if (document.activeElement === bodyTa) {
            bodyTa.setSelectionRange(caret, caret);
          }
          const modalBox = $('note-modal')?.querySelector('.modal') as HTMLElement | null;
          if (modalBox) scrollTextareaCaretIntoView(modalBox, bodyTa, caret);
        } catch {}
        scheduleSaveDraft();
      };
      rec.onerror = () => {
        if (recognition !== rec) return;
        stopRecording();
        showToast('음성 인식 오류');
      };
      rec.onend = () => {
        if (recognition === rec && isRecording) stopRecording();
      };
      rec.start();
      isRecording = true;
      voiceBtn.textContent = '녹음중';
      voiceBtn.classList.add('recording');
    };
  }

  const noteLockedCb = $('note-locked') as HTMLInputElement | null;
  if (noteLockedCb) {
    noteLockedCb.addEventListener('change', async () => {
      if (noteLockedCb.checked && !getStoredLockPin()) {
        // PIN 확인/설정 완료 전까지는 체크박스를 먼저 false로 유지하여 미설정 상태로 저장되는 경합 차단
        setLockToggleUI(false);
        await syncPinFromUserMeta();
        if (!getStoredLockPin()) {
          const ok = await openPinModal('setup', true);
          if (!ok) {
            setLockToggleUI(false);
            scheduleSaveDraft();
            return;
          }
        }
        setLockToggleUI(true);
        scheduleSaveDraft();
        return;
      }
      setLockToggleUI(noteLockedCb.checked);
      scheduleSaveDraft();
    });
  }

  const noteModal = $('note-modal');
  if (noteModal) {
    // 비활성 창에서 본문의 원하는 위치를 클릭해 복귀할 때 이전 창 이탈 시점 커서(0 등)가 덮어써지지 않도록 선차단
    noteModal.addEventListener(
      'pointerdown',
      () => {
        lastModalPointerDownAt = Date.now();
        savedEditCursor = null;
        if (restoreCursorTimer) {
          clearTimeout(restoreCursorTimer);
          restoreCursorTimer = null;
        }
      },
      { capture: true, passive: true }
    );
    noteModal.addEventListener('paste', e => {
      handleClipboardImagePaste(e as ClipboardEvent);
    });
    noteModal.addEventListener('click', e => {
      const target = e.target as HTMLElement;
      if (target.id === 'note-modal') {
        requestCloseModal(false);
        return;
      }
      if (catMultiselectPanel && catMultiselectPanel.style.display !== 'none' && !target.closest('#cat-multiselect')) {
        setCategoryPanelOpen(false);
      }
    });
    // 네이티브 <dialog> Esc / 플랫폼 뒤로가기 취소 시 작성 중 내용 확인 보호
    noteModal.addEventListener('cancel', e => {
      e.preventDefault();
      requestCloseModal(false);
    });
  }

  return {
    openAddModal,
    openEditModal,
    closeModal,
    requestCloseModal,
    closeNoteLinkModal,
    closeImageSubModals,
    isNoteLinkModalOpen: () => isDialogOpen(noteLinkModal),
    isLockedEditorOpen: () => {
      const modal = $('note-modal');
      if (!modal || !isDialogOpen(modal)) return false;
      const lockedCb = $('note-locked') as HTMLInputElement | null;
      return Boolean(lockedCb?.checked || (appState.editingNoteId && appState.currentNote?.locked));
    },
    isEditorDirty: () => isNoteFormDirty(),
    refreshNoteLinkListIfOpen: () => {
      if (isDialogOpen(noteLinkModal)) {
        renderNoteLinkList(noteLinkSearchInput ? noteLinkSearchInput.value : '', false);
      }
    },
    clearDraftTimer: () => {
      if (draftSaveTimer) {
        clearTimeout(draftSaveTimer);
        draftSaveTimer = null;
      }
    },
    invalidateEmbeddingPipeline,
  };
}
