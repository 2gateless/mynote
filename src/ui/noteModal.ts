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
  updateNoteIndexFieldsMeta,
  propagateNoteTitleRename,
  toIndexItem,
  NoteConflictError
} from '../services/database';
import {
  escHtml,
  toMillis,
  stripMarkupForSearch,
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
import { Note, NoteImage, NoteIndexItem } from '../types';
import { $, insertAtCursor, openDialog, closeDialog, isDialogOpen } from './dom';
import { createBodyInsertStateController, LiveBodySelectionInput } from './bodyInsertState';
import {
  scrollTextareaCaretIntoView,
  ensureActiveFieldVisibleInModal,
  releaseCaretMirror
} from './caretScroll';
import { createVoiceInputController } from './voiceInput';
import {
  NOTE_DRAFT_KEY,
  NOTE_EDIT_DRAFT_PREFIX,
  NoteFormSnapshot,
  createNoteDraftController
} from './noteDraft';

export { NOTE_DRAFT_KEY, NOTE_EDIT_DRAFT_PREFIX };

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
  onCacheNoteCreated?: (newIndexItem: NoteIndexItem) => void;
  onCacheNoteUpdated: (
    noteId: string,
    updated: Partial<Omit<NoteIndexItem, 'tag'>> & { tag?: string | null; body?: string; locked?: boolean; title?: string },
    detailFrom: string
  ) => void;
}

export interface NoteModalApi {
  openAddModal: (preferredCatId?: string | null, prefillTitle?: string, prefillBody?: string) => void;
  openEditModal: (note: Note) => void;
  closeModal: (saved?: boolean) => void;
  requestCloseModal: (saved?: boolean) => boolean;
  closeNoteLinkModal: () => void;
  closePdfInsertModal: () => void;
  closeImageSubModals: () => void;
  isNoteLinkModalOpen: () => boolean;
  isLockedEditorOpen: () => boolean;
  isEditorDirty: () => boolean;
  refreshNoteLinkListIfOpen: () => void;
  clearDraftTimer: () => void;
  disposeDraftTimers: () => void;
  invalidateEmbeddingPipeline: (noteId: string) => void;
}

/**
 * 저장 직후 백그라운드 AI 자동 태깅/요약을 실행해야 하는지 판별하는 순수 함수.
 * - 잠금 메모 제외, 기존 키워드/요약 덮어쓰기 금지, 마크다운 이미지·URL을 제외한 순수 본문 200자 이상일 때만 허용
 */
export function shouldRunConditionalAutoMetaEnrich(params: {
  locked: boolean;
  keywords: string;
  summary: string;
  body: string;
}): boolean {
  if (params.locked) return false;
  if (params.keywords.trim().length > 0) return false;
  if (params.summary.trim().length > 0) return false;
  return stripMarkupForSearch(params.body || '').length >= 200;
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
  const LAST_CAT_STORAGE_KEY = 'mynote_last_used_cat_v1';

  let noteLinkRenderLimit = 80;
  let activeNoteLinkIndex = -1;
  let visibleNoteLinkTitles: string[] = [];
  let visibleNoteLinkIds: string[] = [];
  let suppressFocusRestoreUntil = 0;
  const bodyInsertState = createBodyInsertStateController();
  let savedNoteLinkPosition: {
    modalScrollTop: number;
    textareaScrollTop: number;
    selectionStart: number;
    selectionEnd: number;
  } | null = null;
  let triggeredLinkByDoubleBracket = false;
  let modalSessionToken = 0;
  let initialNoteFormSnapshot: NoteFormSnapshot | null = null;
  let editingBaseUpdatedMs = 0;
  let sessionUploadedInlineImages: { url: string; path: string }[] = [];
  let activeImageUploadCount = 0; // 연속 붙여넣기/업로드 시 버튼 상태 경합 방지 카운터
  let imagePastePlaceholderSeq = 0;
  let galleryPickNeedsCrop = false;
  let isAwaitingExternalPicker = false;
  let currentPinnedState = false;
  let pendingSuggestedSummary = '';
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
    isDialogOpen(noteLinkModal) ||
    isDialogOpen(imgSourceModal) ||
    isDialogOpen('img-crop-modal') ||
    isDialogOpen('pdf-insert-modal');
  let isSaving = false;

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

  let lastKeywordInputHeight = 0;
  let keywordResizeRafId = 0;
  let keywordChipsDebounceTimer: ReturnType<typeof setTimeout> | null = null;

  function autoResizeKeywordInput(): boolean {
    if (!noteKeywordsEl || !(noteKeywordsEl instanceof HTMLTextAreaElement)) return false;
    noteKeywordsEl.style.height = 'auto';
    const nextH = Math.min(120, Math.max(46, noteKeywordsEl.scrollHeight));
    noteKeywordsEl.style.height = `${nextH}px`;
    const changed = nextH !== lastKeywordInputHeight;
    lastKeywordInputHeight = nextH;
    return changed;
  }

  function scheduleKeywordChipsPreview(immediate = false) {
    if (keywordChipsDebounceTimer) {
      clearTimeout(keywordChipsDebounceTimer);
      keywordChipsDebounceTimer = null;
    }
    if (immediate) {
      renderKeywordChipsPreview();
      return;
    }
    keywordChipsDebounceTimer = setTimeout(() => {
      keywordChipsDebounceTimer = null;
      renderKeywordChipsPreview();
    }, 180);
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

  const draftCtrl = createNoteDraftController({
    takeCurrentFormSnapshot,
    isSnapshotDirty,
    getEditingBaseUpdatedMs: () => editingBaseUpdatedMs,
    getSessionUploadedImages: () => sessionUploadedInlineImages,
    onApplyRestoredDraft: ({ draft, safeCats, isEdit }) => {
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
    },
    getProtectedImageRefs: () => {
      const refs = new Set<string>();
      const cur = appState.editingNoteId ? appState.currentNote : null;
      if (cur) {
        for (const img of cur.images || []) {
          if (img?.url) refs.add(img.url);
          if (img?.path) refs.add(img.path);
        }
        if (cur.body) {
          const matches = cur.body.match(/https:\/\/[^\s)"'<]+/g) || [];
          for (const u of matches) refs.add(u);
        }
      }
      for (const img of appState.existingImages || []) {
        if (img?.url) refs.add(img.url);
        if (img?.path) refs.add(img.path);
      }
      return refs;
    },
    deleteOrphanImages: (paths) => {
      deps.getImage().then(m => m.deleteImagesFromStorage(paths)).catch(console.error);
    },
  });
  const {
    getActiveDraftKey,
    clearDraft,
    flushDraftNow,
    scheduleSaveDraft,
    hideDraftRecoveryBanner,
    showDraftRecoveryBanner,
  } = draftCtrl;
  draftCtrl.bindBannerButtons();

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
        if (e.isComposing || e.keyCode === 229) return;
        // 일반 문자 타이핑은 input 이벤트에서 이미 동기화하므로, 커서 이동 키에서만 보강 동기화
        if (
          e.key === 'ArrowLeft' ||
          e.key === 'ArrowRight' ||
          e.key === 'ArrowUp' ||
          e.key === 'ArrowDown' ||
          e.key === 'Home' ||
          e.key === 'End' ||
          e.key === 'PageUp' ||
          e.key === 'PageDown'
        ) {
          syncBodySelectionSnapshot(false);
        }
      },
      { passive: true }
    );
    noteBodyEl.addEventListener('contextmenu', () => syncBodySelectionSnapshot(true), { passive: true });
  }

  // 모바일 물방울 커서 핸들 드래그 및 터치 커서 이동 시 rAF 배칭으로 연속 타이핑 중복 호출 차단
  let selectionSyncRafId = 0;
  document.addEventListener(
    'selectionchange',
    () => {
      if (!noteBodyEl || document.activeElement !== noteBodyEl || isAnySubDialogOpen()) return;
      if (selectionSyncRafId) return;
      selectionSyncRafId = requestAnimationFrame(() => {
        selectionSyncRafId = 0;
        if (!noteBodyEl || document.activeElement !== noteBodyEl || isAnySubDialogOpen()) return;
        syncBodySelectionSnapshot(false);
      });
    },
    { passive: true }
  );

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
      if (draftCtrl.hasPendingSaveTimer()) {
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

  const voiceCtrl = createVoiceInputController({
    getBodyTextarea: () => $('note-body') as HTMLTextAreaElement | null,
    getModalSessionToken: () => modalSessionToken,
    syncBodySelectionBeforeStart: () => {
      if (noteBodyEl && document.activeElement === noteBodyEl) {
        syncBodySelectionSnapshot(true);
      }
    },
    resolveInsertRange: () => resolveBodyInsertRange(),
    setExplicitSelection: (sel) => bodyInsertState.setExplicitSelection(sel),
    onTextChanged: () => scheduleSaveDraft(),
  });
  const { stopRecording } = voiceCtrl;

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
      const token = modalSessionToken;
      const applyTitleFocusAndCaret = (refreshSelection: boolean) => {
        if (!titleEl || token !== modalSessionToken || !isDialogOpen('note-modal')) return;
        const active = document.activeElement;
        const canFocus =
          active === titleEl ||
          active === modalEl ||
          active === modalBox ||
          active === document.body ||
          !active;
        if (!canFocus) return;
        try {
          if (active !== titleEl) {
            titleEl.focus({ preventScroll: true });
          }
          if (refreshSelection && titleEl.selectionStart === titleEl.selectionEnd) {
            const pos = titleEl.value.length;
            titleEl.setSelectionRange(pos, pos);
          }
        } catch {}
      };
      applyTitleFocusAndCaret(true);
      // <dialog>의 @starting-style(opacity: 0) 및 slideUp/fadeIn 애니메이션 직후 커서(캐럿)가 실제로 껌벅이도록 재확인
      requestAnimationFrame(() => {
        requestAnimationFrame(() => applyTitleFocusAndCaret(titleEl?.value.length === 0));
      });
      setTimeout(() => applyTitleFocusAndCaret(titleEl?.value.length === 0), 240);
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
    if (selectionSyncRafId) {
      cancelAnimationFrame(selectionSyncRafId);
      selectionSyncRafId = 0;
    }
    if (keywordResizeRafId) {
      cancelAnimationFrame(keywordResizeRafId);
      keywordResizeRafId = 0;
    }
    if (keywordChipsDebounceTimer) {
      clearTimeout(keywordChipsDebounceTimer);
      keywordChipsDebounceTimer = null;
    }
    if (noteLinkSearchTimer) {
      clearTimeout(noteLinkSearchTimer);
      noteLinkSearchTimer = null;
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
    savedPdfCursorRange = null;
    triggeredLinkByDoubleBracket = false;
    bodyInsertState.resetSession();
    lastFocusedFieldId = null;
    clearAwaitingExternalPicker();
    galleryPickNeedsCrop = false;
    closeImageSubModals();
    closePdfInsertModal();
    closeDialog(noteLinkModal);
    visibleNoteLinkTitles = [];
    visibleNoteLinkIds = [];
    if (noteLinkList) noteLinkList.innerHTML = '';
    appState.sortedNotesByTitle = null;
    cachedTitleCountMap = null;
    cachedTitleCountSource = null;
    releaseCaretMirror();
    closeDialog('note-modal');
    resetNoteModalViewportStyle();
    stopRecording();
    resetInlineImgBtn(true);
    if (!saved && sessionUploadedInlineImages.length > 0) {
      const cur = appState.editingNoteId ? appState.currentNote : null;
      const savedRefs = new Set<string>();
      if (cur) {
        for (const img of cur.images || []) {
          if (img?.url) savedRefs.add(img.url);
          if (img?.path) savedRefs.add(img.path);
        }
      }
      for (const img of appState.existingImages || []) {
        if (img?.url) savedRefs.add(img.url);
        if (img?.path) savedRefs.add(img.path);
      }
      const pathsToDelete = sessionUploadedInlineImages
        .filter(i => {
          if (i.url && savedRefs.has(i.url)) return false;
          if (i.path && savedRefs.has(i.path)) return false;
          if (cur?.body && i.url && cur.body.includes(i.url)) return false;
          return true;
        })
        .map(i => i.path || i.url);
      sessionUploadedInlineImages = [];
      if (pathsToDelete.length > 0) {
        deps.getImage().then(m => m.deleteImagesFromStorage(pathsToDelete)).catch(console.error);
      }
    }
    appState.existingImages = [];
    appState.editingNoteId = null;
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

  function openAddModal(preferredCatId?: string | null, prefillTitle?: string, prefillBody?: string) {
    modalSessionToken++;
    appState.editingNoteId = null;
    editingBaseUpdatedMs = 0;
    pendingSuggestedSummary = '';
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

    fillNoteForm(prefillTitle || '', prefillBody || '', '', `새 메모 — ${CATEGORIES[catId]?.name || ''}`);
    renderCategorySelect(catId);
    renderTagOptions(catId, appState.currentTag || null);
    setPinToggleUI(false);
    setLockToggleUI(false);
    initialNoteFormSnapshot = takeCurrentFormSnapshot();

    if (!prefillTitle && !prefillBody) {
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
    pendingSuggestedSummary = typeof note.summary === 'string' ? note.summary : '';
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
  let cachedTitleCountSource: NoteIndexItem[] | null = null;
  let cachedTitleCountMap: Map<string, number> | null = null;

  function getSortedNotesByTitle(): NoteIndexItem[] {
    if (!appState.sortedNotesByTitle) {
      appState.sortedNotesByTitle = (appState.allNotesCache || [])
        .slice()
        .sort((a, b) => koCollator.compare(a.title || '', b.title || ''));
    }
    return appState.sortedNotesByTitle;
  }

  function getTitleCountMap(baseSorted: NoteIndexItem[]): Map<string, number> {
    if (cachedTitleCountSource === baseSorted && cachedTitleCountMap) {
      return cachedTitleCountMap;
    }
    const map = new Map<string, number>();
    for (const n of baseSorted) {
      const key = (n.title || '').trim().toLowerCase();
      if (key) map.set(key, (map.get(key) || 0) + 1);
    }
    cachedTitleCountSource = baseSorted;
    cachedTitleCountMap = map;
    return map;
  }

  function syncActiveNoteLinkItemUI(scrollIntoView = false) {
    if (!noteLinkList) return;
    const items = noteLinkList.querySelectorAll<HTMLElement>('[data-link-insert]');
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
      visibleNoteLinkIds = [];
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
        let s = scoreKoreanTitleMatch(n.title || '', kw);
        if (s === 0 && n.keywords) {
          const kwScore = scoreKoreanTitleMatch(n.keywords, kw);
          if (kwScore >= 100) s = Math.max(10, Math.floor(kwScore * 0.2));
        }
        if (s > 0) {
          scored.push({ note: n, score: s });
        }
      }
      scored.sort((a, b) => b.score - a.score);
      filtered = scored.map(x => x.note);
    }

    // 동명(같은 제목) 메모 판별 및 정확 일치 여부 확인용 캐시 Map (O(1) 조회)
    const titleCountMap = getTitleCountMap(baseSorted);
    const kwLower = kw.toLowerCase();
    const hasExactExistingTitle = kw.length > 0 && titleCountMap.has(kwLower);
    const canCreateCustomLink = kw.length > 0 && !hasExactExistingTitle && !kw.includes(']]');

    if (filtered.length === 0 && !canCreateCustomLink) {
      visibleNoteLinkTitles = [];
      visibleNoteLinkIds = [];
      activeNoteLinkIndex = -1;
      noteLinkList.innerHTML = `<div style="text-align:center;padding:24px;color:var(--text-light);font-size:13px">📝 연결할 메모가 없어요. 위 입력창에 새 메모 제목을 입력하면 바로 [[위키 링크]]를 만들 수 있어요.</div>`;
      return;
    }

    const visible = filtered.slice(0, noteLinkRenderLimit);
    const actionSpecs: string[] = [];
    const actionIds: string[] = [];
    let createBtnHtml = '';

    if (canCreateCustomLink) {
      actionSpecs.push(kw);
      actionIds.push('');
      const createActiveCls = activeNoteLinkIndex === 0 ? ' active' : '';
      createBtnHtml =
        `<button type="button" class="note-link-create-btn${createActiveCls}" data-link-insert="${escHtml(kw)}">` +
        `<span>➕</span><span>"<b>${escHtml(kw)}</b>" 새 위키 링크([[${escHtml(kw)}]])로 삽입</span>` +
        `</button>`;
    }

    const offset = canCreateCustomLink ? 1 : 0;
    const itemsHtml = visible.map((note, idx) => {
      const noteCats = getNoteCategories(note);
      const catInfo = CATEGORIES[noteCats[0] || note.category];
      const titleRaw = (note.title || '').trim();
      const isDuplicateTitle = (titleCountMap.get(titleRaw.toLowerCase()) || 0) > 1;
      const insertSpec = isDuplicateTitle && note.id ? `${note.id}|${titleRaw}` : titleRaw;
      actionSpecs.push(insertSpec);
      actionIds.push(note.id || '');

      const titleHtml = kw ? highlightKoreanTitleMatch(note.title || '', kw) : escHtml(note.title || '');
      const activeCls = idx + offset === activeNoteLinkIndex ? ' active' : '';
      const dupCatBadge = isDuplicateTitle && catInfo
        ? `<span class="note-link-item-tag" style="background:#EFECE1;color:var(--text)">${escHtml(catInfo.name)}</span>`
        : '';
      const tagsBadges = getNoteTags(note).map(t => `<span class="note-link-item-tag">#${escHtml(t)}</span>`).join('');
      const tagsRowHtml = dupCatBadge || tagsBadges
        ? `<span class="note-link-item-tags">${dupCatBadge}${tagsBadges}</span>`
        : '';
      return `<button type="button" class="note-link-item${activeCls}" data-link-insert="${escHtml(insertSpec)}" data-link-note-id="${escHtml(note.id || '')}">`
        + `<span class="note-link-item-row">`
        + `<span class="note-link-item-cat" aria-hidden="true">${catInfo?.icon || '📝'}</span>`
        + `<span class="note-link-item-title">${titleHtml}</span>`
        + `</span>`
        + tagsRowHtml
        + `</button>`;
    }).join('');

    visibleNoteLinkTitles = actionSpecs;
    visibleNoteLinkIds = actionIds;
    if (activeNoteLinkIndex >= actionSpecs.length) {
      activeNoteLinkIndex = -1;
    }

    const moreHtml = filtered.length > visible.length
      ? `<button type="button" class="note-link-more-btn" id="note-link-more-btn">더 보기 (${visible.length} / ${filtered.length}개)</button>`
      : '';
    const emptyFilteredHint = filtered.length === 0 && canCreateCustomLink
      ? `<div style="text-align:center;padding:12px 8px;color:var(--text-light);font-size:12px">기존 메모 중 일치하는 제목은 없지만, 위 버튼이나 Enter로 새 링크를 미리 걸어둘 수 있어요 🔗</div>`
      : '';
    noteLinkList.innerHTML = createBtnHtml + itemsHtml + emptyFilteredHint + moreHtml;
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
    if (noteLinkSearchTimer) {
      clearTimeout(noteLinkSearchTimer);
      noteLinkSearchTimer = null;
    }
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

  function insertNoteLink(title: string, targetNoteId?: string) {
    const pos = savedNoteLinkPosition;
    const wasDoubleBracket = triggeredLinkByDoubleBracket;
    const ta = $('note-body') as HTMLTextAreaElement | null;
    let finalTitle = title;
    // 본문에서 단어(예: "포자체")를 드래그 선택해 링크할 때, 대상 메모 제목("포자체 배우체")으로 덮어쓰지 않고
    // [[메모ID|포자체]] 별칭 링크로 삽입하여 본문 독서 흐름과 기존 메모 제목을 모두 보존
    if (ta && !wasDoubleBracket && pos) {
      const len = ta.value.length;
      const selStart = Math.max(0, Math.min(pos.selectionStart, len));
      const selEnd = Math.max(selStart, Math.min(pos.selectionEnd, len));
      const selectedLabel = ta.value.slice(selStart, selEnd).trim();
      if (selectedLabel && !selectedLabel.includes('\n') && !selectedLabel.includes('[[') && !selectedLabel.includes(']]') && !selectedLabel.includes('|')) {
        const pipeIdx = title.indexOf('|');
        const idFromSpec = pipeIdx > 0 ? title.slice(0, pipeIdx) : '';
        const baseTitle = pipeIdx > 0 ? title.slice(pipeIdx + 1).trim() : title.trim();
        const resolvedId = /^[A-Za-z0-9_-]{8,64}$/.test(idFromSpec)
          ? idFromSpec
          : (targetNoteId && /^[A-Za-z0-9_-]{8,64}$/.test(targetNoteId) ? targetNoteId : '');
        if (resolvedId && selectedLabel.toLowerCase() !== baseTitle.toLowerCase()) {
          finalTitle = `${resolvedId}|${selectedLabel}`;
        }
      }
    }
    const linkText = `[[${finalTitle}]]`;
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
    const pipeIdx = finalTitle.indexOf('|');
    const displayOnly = pipeIdx > 0 ? finalTitle.slice(pipeIdx + 1) : finalTitle;
    showToast(`"${displayOnly}" 메모 링크를 삽입했어요 📝`);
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

  function insertBodyPlaceholder(
    placeholder: string,
    explicitRange?: { start: number; end: number } | null
  ): string | null {
    if (!noteBodyEl) return null;
    const target = resolveBodyInsertRange(explicitRange);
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

  function insertImageUploadPlaceholder(
    explicitRange?: { start: number; end: number } | null
  ): string | null {
    return insertBodyPlaceholder(
      `\n![이미지 업로드 중... #${++imagePastePlaceholderSeq}]()\n`,
      explicitRange
    );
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

  /**
   * 충돌 사본 생성 시 원본 메모(oldNote)와 공유되는 Storage 이미지를 별도 객체로 복제하여
   * 추후 어느 한쪽 메모를 삭제·편집하더라도 반대쪽 메모의 이미지가 깨지지 않도록 격리합니다.
   */
  async function cloneSharedImagesForConflictCopy(
    rawBody: string,
    images: NoteImage[],
    oldNote: Note
  ): Promise<{ body: string; images: NoteImage[]; failedCount: number }> {
    const oldUrls = new Set<string>();
    for (const img of oldNote.images || []) {
      if (img?.url) oldUrls.add(img.url);
    }
    const bodyStorageMatches = (oldNote.body || '').match(/https:\/\/[^\s)"'<]*firebasestorage[^\s)"'<]+/g) || [];
    for (const u of bodyStorageMatches) oldUrls.add(u);

    const urlsToClone = Array.from(oldUrls).filter(
      u => rawBody.includes(u) || images.some(img => img?.url === u)
    );
    if (urlsToClone.length === 0) {
      return { body: rawBody, images, failedCount: 0 };
    }

    let failedCount = 0;
    try {
      const imgMod = await deps.getImage();
      const urlMap = new Map<string, NoteImage>();
      for (const srcUrl of urlsToClone) {
        if (!imgMod.isFirebaseStorageUrl(srcUrl)) continue;
        try {
          const blob = await imgMod.fetchImageBlobSafe(srcUrl);
          const uploaded = await imgMod.uploadImageToStorage(
            blob,
            imgMod.imageFileName('conflict_copy', blob)
          );
          urlMap.set(srcUrl, uploaded);
        } catch (cloneErr) {
          failedCount++;
          console.warn('충돌 사본 이미지 개별 복제 건너뜀 (원본 URL 유지):', cloneErr);
        }
      }
      if (urlMap.size === 0) {
        return { body: rawBody, images, failedCount };
      }
      let nextBody = rawBody;
      for (const [oldUrl, cloned] of urlMap.entries()) {
        nextBody = nextBody.split(oldUrl).join(cloned.url);
      }
      const nextImages = images.map(img => {
        const cloned = img?.url ? urlMap.get(img.url) : undefined;
        return cloned ? { url: cloned.url, path: cloned.path } : img;
      });
      return { body: nextBody, images: nextImages, failedCount };
    } catch {
      return { body: rawBody, images, failedCount: urlsToClone.length };
    }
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
      const uploadedAtSaveStart = new Set(sessionUploadedInlineImages.map(i => i.url));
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
          summary: locked ? '' : (pendingSuggestedSummary || ''),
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
                const copyTitle = `(충돌 사본) ${title}`.slice(0, 200);
                const isolated = await cloneSharedImagesForConflictCopy(body, allImages, oldNote);
                const copyPayload = {
                  category,
                  categories,
                  tag,
                  tags,
                  title: copyTitle,
                  body: isolated.body,
                  images: isolated.images,
                  pinned: false,
                  pinnedAt: null,
                  locked,
                  keywords,
                };
                const copyNoteId = await createNoteWithIndex(copyPayload);
                const copyIdxItem = toIndexItem(
                  copyNoteId,
                  {
                    ...copyPayload,
                    uid: appState.currentUser?.uid || '',
                    createdAt: Timestamp.now(),
                  },
                  category
                );
                deps.onCacheNoteCreated?.(copyIdxItem);
                runBackgroundEmbeddingPipeline({
                  noteId: copyNoteId,
                  uid: appState.currentUser?.uid || '',
                  candidate: { ...candidateForEmbedding, title: copyTitle, body: isolated.body },
                  isEdit: false,
                });
                if (unusedSessionInlinePaths.length > 0) {
                  deps.getImage().then(m => m.deleteImagesFromStorage(unusedSessionInlinePaths)).catch(console.error);
                }
                if (saveSessionToken === modalSessionToken) {
                  sessionUploadedInlineImages = sessionUploadedInlineImages.filter(i => !uploadedAtSaveStart.has(i.url));
                  clearDraft(editingIdSnapshot);
                  closeModal(true);
                }
                showToast(
                  isolated.failedCount > 0
                    ? `충돌 사본 저장 완료 🛡️ (이미지 ${isolated.failedCount}장은 원본과 URL을 공유합니다)`
                    : '충돌 사본을 새 메모로 안전하게 저장했어요 🛡️'
                );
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
          summary: locked ? '' : (pendingSuggestedSummary || ''),
          embedding: precomputedEmbedding,
          embeddingModel: precomputedModel,
          embeddingUpdatedAt: precomputedUpdatedAt
        };
        const newNoteId = await createNoteWithIndex(newNotePayload);
        const createdIdxItem = toIndexItem(
          newNoteId,
          {
            ...newNotePayload,
            uid: appState.currentUser?.uid || '',
            createdAt: Timestamp.now(),
          },
          category
        );
        deps.onCacheNoteCreated?.(createdIdxItem);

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

        // 조건부 자동 태깅 및 1~2줄 요약 (비잠금 + 본문 200자 이상 + 키워드·요약 모두 비어 있을 때만 1회 백그라운드 실행)
        if (shouldRunConditionalAutoMetaEnrich({ locked, keywords, summary: pendingSuggestedSummary, body })) {
          runConditionalAutoMetaEnrich({
            noteId: newNoteId,
            title,
            body,
            category,
            categories,
            existingTags: tags,
          });
        }
      }
      if (saveSessionToken === modalSessionToken) {
        const addedDuringSave = sessionUploadedInlineImages.filter(i => !uploadedAtSaveStart.has(i.url));
        const hasConcurrentEdit =
          addedDuringSave.length > 0 ||
          (bodyEl && stripImageUploadPlaceholders(bodyEl.value).trim() !== body) ||
          (titleEl && titleEl.value.trim() !== title);
        sessionUploadedInlineImages = addedDuringSave;
        if (hasConcurrentEdit) {
          scheduleSaveDraft();
          showToast('저장하는 동안 추가된 내용이 있어요. 한 번 더 저장해주세요 ✍️');
        } else {
          clearDraft(editingIdSnapshot);
          closeModal(true);
        }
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
      triggeredLinkByDoubleBracket = false;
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
      if ((e.target as HTMLElement).closest('[data-link-insert], #note-link-more-btn')) {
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
      const item = (e.target as HTMLElement).closest('[data-link-insert]') as HTMLElement | null;
      if (item && item.dataset.linkInsert !== undefined) {
        insertNoteLink(item.dataset.linkInsert, item.dataset.linkNoteId || undefined);
      }
    });
  }

  let noteLinkSearchTimer: ReturnType<typeof setTimeout> | null = null;

  if (noteLinkSearchClear && noteLinkSearchInput) {
    noteLinkSearchClear.addEventListener('mousedown', e => e.preventDefault());
    noteLinkSearchClear.addEventListener('click', () => {
      if (noteLinkSearchTimer) {
        clearTimeout(noteLinkSearchTimer);
        noteLinkSearchTimer = null;
      }
      noteLinkSearchInput.value = '';
      noteLinkRenderLimit = 80;
      activeNoteLinkIndex = -1;
      renderNoteLinkList('', true);
      noteLinkSearchInput.focus({ preventScroll: true });
    });
  }

  if (noteLinkSearchInput) {
    // 한글 조합(IME) 중에도 엔터 없이 실시간 필터링하되 70ms 디바운스로 매 자모마다 1,400건 전체 스캔·DOM 재생성 지연 방지
    noteLinkSearchInput.addEventListener('input', () => {
      noteLinkRenderLimit = 80;
      activeNoteLinkIndex = -1;
      if (noteLinkSearchTimer) clearTimeout(noteLinkSearchTimer);
      noteLinkSearchTimer = setTimeout(() => {
        noteLinkSearchTimer = null;
        renderNoteLinkList(noteLinkSearchInput.value, true);
      }, 70);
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
        if (noteLinkSearchTimer) {
          clearTimeout(noteLinkSearchTimer);
          noteLinkSearchTimer = null;
        }
        // 한글 조합 완료용 Enter 직후이거나 모바일 검색 키를 눌렀을 때도 최신 입력값으로 먼저 동기화
        renderNoteLinkList(noteLinkSearchInput.value, false);
        if (activeNoteLinkIndex >= 0 && activeNoteLinkIndex < visibleNoteLinkTitles.length) {
          insertNoteLink(
            visibleNoteLinkTitles[activeNoteLinkIndex],
            visibleNoteLinkIds[activeNoteLinkIndex] || undefined
          );
          return;
        }
        // 결과가 단 1개이거나 검색어와 정확히 일치하는 제목이 1순위이면 엔터로 즉시 삽입
        const qNorm = noteLinkSearchInput.value.trim().toLowerCase();
        if (
          visibleNoteLinkTitles.length === 1 ||
          (qNorm && visibleNoteLinkTitles.length > 0 && visibleNoteLinkTitles[0].trim().toLowerCase() === qNorm)
        ) {
          insertNoteLink(visibleNoteLinkTitles[0], visibleNoteLinkIds[0] || undefined);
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

    noteKeywordsEl.addEventListener('keydown', (evt: Event) => {
      const e = evt as KeyboardEvent;
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        insertCommaSeparator();
      }
    });

    noteKeywordsEl.addEventListener('click', () => {
      scheduleActiveFieldVisibilityCheck(noteKeywordsEl);
    });

    noteKeywordsEl.addEventListener('input', (e: Event) => {
      const ie = e as InputEvent;
      // 붙여넣기 등으로 줄바꿈이 들어온 경우에도 쉼표로 자동 치환
      if (noteKeywordsEl.value.includes('\n')) {
        const pos = noteKeywordsEl.selectionStart ?? noteKeywordsEl.value.length;
        noteKeywordsEl.value = noteKeywordsEl.value.replace(/\r?\n+/g, ', ');
        const safePos = Math.min(pos + 1, noteKeywordsEl.value.length);
        noteKeywordsEl.setSelectionRange(safePos, safePos);
      }
      // 매 키 입력마다 강제 동기 리플로우(scrollHeight + getBoundingClientRect)가 겹치지 않도록 rAF 배칭
      if (!keywordResizeRafId) {
        keywordResizeRafId = requestAnimationFrame(() => {
          keywordResizeRafId = 0;
          const heightChanged = autoResizeKeywordInput();
          if (heightChanged) {
            const modalBox = $('note-modal')?.querySelector('.modal') as HTMLElement | null;
            if (modalBox) ensureActiveFieldVisibleInModal(modalBox, noteKeywordsEl);
          }
        });
      }
      // 쉼표 입력이나 삭제 시에는 즉시, 일반 타이핑 중에는 디바운스로 칩 미리보기 갱신
      const shouldRenderChipsNow = ie.data === ',' || !noteKeywordsEl.value.trim();
      scheduleKeywordChipsPreview(shouldRenderChipsNow);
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
    if (!isDialogOpen('note-modal') || isSaving) {
      inputEl.value = '';
      clearAwaitingExternalPicker();
      bodyInsertState.cancelExternalPicker();
      return;
    }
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
      if (token === modalSessionToken) {
        activeImageUploadCount = Math.max(0, activeImageUploadCount - 1);
        resetInlineImgBtn();
        showToast('업로드 실패: ' + formatImageUploadError(err), { durationMs: 4200 });
      }
      return;
    } finally {
      // 파일 바이트가 인메모리 Blob으로 완전히 확보(또는 실패 확정)된 뒤에 input 값을 비워 동일 파일 재선택을 허용합니다.
      inputEl.value = '';
    }

    if (openCropEditor) {
      if (token === modalSessionToken) {
        activeImageUploadCount = Math.max(0, activeImageUploadCount - 1);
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
        if (token === modalSessionToken) {
          activeImageUploadCount = Math.max(0, activeImageUploadCount - 1);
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
      if (token === modalSessionToken) {
        activeImageUploadCount = Math.max(0, activeImageUploadCount - 1);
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
    return insertBodyPlaceholder(
      `\n[📝 글자 추출 중... #${++imagePastePlaceholderSeq}]\n`,
      explicitRange
    );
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
      if (token === modalSessionToken) {
        activeImageUploadCount = Math.max(0, activeImageUploadCount - 1);
        resetInlineImgBtn();
      }
    }
  }

  function launchExternalImagePicker(
    inputEl: HTMLInputElement | null,
    opts?: { needsCrop?: boolean; multiple?: boolean }
  ) {
    // <dialog>.close()의 비동기 close 이벤트가 예약 범위를 지우지 않도록 반드시 closeDialog 전에 상태 전이
    bodyInsertState.chooseExternalPicker({
      bodyLength: noteBodyEl ? noteBodyEl.value.length : 0,
    });
    closeDialog(imgSourceModal);
    if (opts?.needsCrop !== undefined) {
      galleryPickNeedsCrop = opts.needsCrop;
    }
    markAwaitingExternalPicker();
    if (inputEl) {
      if (opts?.multiple !== undefined) inputEl.multiple = opts.multiple;
      inputEl.value = '';
      inputEl.click();
    }
  }

  if (btnImgSourceCamera) {
    btnImgSourceCamera.onclick = () => launchExternalImagePicker(cameraImgInput);
  }

  if (btnImgSourceGallery) {
    btnImgSourceGallery.onclick = () =>
      launchExternalImagePicker(inlineImgInput, { needsCrop: false, multiple: true });
  }

  if (btnImgSourceGalleryCrop) {
    btnImgSourceGalleryCrop.onclick = () =>
      launchExternalImagePicker(inlineImgInput, { needsCrop: true, multiple: false });
  }

  if (btnImgSourceOcr) {
    btnImgSourceOcr.onclick = () => {
      // iOS Safari/WebKit에서 비동기 대기 후 file input.click() 차단을 막기 위해 사용자 제스처 안에서 즉시 호출하고,
      // AI 키/PIN 확인은 파일 스냅샷 확보 직후 runOcrAndInsertText 내부에서 수행합니다.
      launchExternalImagePicker(ocrImgInput);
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
        if (!isDialogOpen('note-modal') || isSaving) {
          inlineImgInput.value = '';
          clearAwaitingExternalPicker();
          bodyInsertState.cancelExternalPicker();
          return;
        }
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
          if (token !== modalSessionToken) break;
          try {
            const safeBlob = await blobPromise;
            if (token !== modalSessionToken) break;
            const ok = await uploadAndInsertImage(safeBlob, 'inline', token, placeholder);
            if (ok) uploaded++;
          } catch (err: any) {
            if (placeholder) replaceTextTokenPreservingSelection(placeholder, '');
            if (token === modalSessionToken) {
              showToast('일부 사진 업로드 실패: ' + formatImageUploadError(err), { durationMs: 4200 });
            }
          } finally {
            if (token === modalSessionToken) {
              activeImageUploadCount = Math.max(0, activeImageUploadCount - 1);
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
      if (!isDialogOpen('note-modal') || isSaving) {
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
      if (action === 'pdf') {
        openPdfInsertModal();
        return;
      }
      if (action === 'task') {
        applyQuickMarkdownFormat('task');
      }
    });
  }

  // Google Drive PDF 링크 삽입 모달 컨트롤
  const pdfInsertModal = $('pdf-insert-modal') as HTMLElement | null;
  const pdfLinkInput = $('pdf-link-input') as HTMLInputElement | null;
  const btnPdfPaste = $('btn-pdf-paste') as HTMLButtonElement | null;
  const btnPdfInsertCancel = $('btn-pdf-insert-cancel') as HTMLButtonElement | null;
  const btnPdfInsertConfirm = $('btn-pdf-insert-confirm') as HTMLButtonElement | null;
  let savedPdfCursorRange: { start: number; end: number } | null = null;

  function openPdfInsertModal() {
    if (!pdfInsertModal || !pdfLinkInput || !noteBodyEl) return;
    savedPdfCursorRange = resolveBodyInsertRange();
    pdfLinkInput.value = '';
    openDialog(pdfInsertModal);
    // 클립보드에 이미 구글 드라이브 링크가 복사되어 있으면 자동 채우기
    if (navigator.clipboard?.readText) {
      navigator.clipboard.readText()
        .then(txt => {
          const trimmed = (txt || '').trim();
          if (trimmed && /https?:\/\/drive\.google\.com\//i.test(trimmed) && !pdfLinkInput.value) {
            pdfLinkInput.value = trimmed;
          }
        })
        .catch(() => {});
    }
    setTimeout(() => {
      pdfLinkInput.focus();
      pdfLinkInput.select();
    }, 60);
  }

  function closePdfInsertModal() {
    if (pdfInsertModal && isDialogOpen(pdfInsertModal)) closeDialog(pdfInsertModal);
  }

  function confirmPdfInsert() {
    if (!pdfLinkInput || !noteBodyEl) return;
    const rawUrl = pdfLinkInput.value.trim();
    if (!rawUrl) {
      showToast('구글 드라이브 PDF 링크를 붙여넣어 주세요 📄');
      pdfLinkInput.focus();
      return;
    }
    if (!/^https?:\/\/drive\.google\.com\/(?:file\/d\/[A-Za-z0-9_-]+|(?:open|uc)\?(?:[^#\s]*&)?id=[A-Za-z0-9_-]+)/i.test(rawUrl)) {
      showToast('올바른 Google Drive PDF 공유 링크가 아닙니다');
      pdfLinkInput.focus();
      return;
    }
    const target = resolveBodyInsertRange(savedPdfCursorRange);
    savedPdfCursorRange = null;
    const current = noteBodyEl.value;
    const prefix = target.start > 0 && current[target.start - 1] !== '\n' ? '\n' : '';
    const suffix = target.end < current.length && current[target.end] !== '\n' ? '\n' : '';
    const fileIdMatch =
      rawUrl.match(/https?:\/\/drive\.google\.com\/file\/d\/([A-Za-z0-9_-]+)/i) ||
      rawUrl.match(/https?:\/\/drive\.google\.com\/(?:open|uc)\?(?:[^#\s]*&)?id=([A-Za-z0-9_-]+)/i);
    let normalizedUrl = fileIdMatch
      ? `https://drive.google.com/file/d/${fileIdMatch[1]}/view`
      : rawUrl;
    const loginEmail = (appState.currentUser?.email || '').trim();
    if (loginEmail) {
      normalizedUrl = `${normalizedUrl}${normalizedUrl.includes('?') ? '&' : '?'}authuser=${encodeURIComponent(loginEmail)}`;
    }
    const snippet = `${prefix}[📄 참조 PDF 보기](${normalizedUrl})${suffix}`;
    // 먼저 PDF 서브 모달을 닫아 #note-modal의 inert를 해제한 뒤 Undo 스택을 보존하며 커서 위치에 삽입
    closePdfInsertModal();
    insertAtCursor(noteBodyEl, snippet, { start: target.start, end: target.end, preventScroll: true });
    const nextPos = target.start + snippet.length;
    bodyInsertState.setExplicitSelection({
      start: nextPos,
      end: nextPos,
      scrollTop: noteBodyEl.scrollTop,
    });
    const modalBox = $('note-modal')?.querySelector('.modal') as HTMLElement | null;
    if (modalBox) scrollTextareaCaretIntoView(modalBox, noteBodyEl, nextPos);
    scheduleSaveDraft();
    showToast('📄 참조 PDF 보기 링크를 삽입했어요');
  }

  if (btnPdfPaste && pdfLinkInput) {
    btnPdfPaste.onclick = async () => {
      try {
        if (!navigator.clipboard?.readText) {
          showToast('입력창을 길게 눌러 직접 붙여넣어 주세요');
          pdfLinkInput.focus();
          return;
        }
        const txt = (await navigator.clipboard.readText()).trim();
        if (txt) {
          pdfLinkInput.value = txt;
          pdfLinkInput.focus();
        } else {
          showToast('클립보드가 비어 있어요');
        }
      } catch {
        showToast('입력창을 길게 눌러 직접 붙여넣어 주세요');
        pdfLinkInput.focus();
      }
    };
  }
  if (btnPdfInsertCancel) btnPdfInsertCancel.onclick = () => closePdfInsertModal();
  if (btnPdfInsertConfirm) btnPdfInsertConfirm.onclick = () => confirmPdfInsert();
  if (pdfLinkInput) {
    pdfLinkInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        confirmPdfInsert();
      }
    });
  }
  if (pdfInsertModal) {
    pdfInsertModal.addEventListener('click', e => {
      if ((e.target as HTMLElement).id === 'pdf-insert-modal') closePdfInsertModal();
    });
  }

  function runConditionalAutoMetaEnrich(params: {
    noteId: string;
    title: string;
    body: string;
    category: string;
    categories: string[];
    existingTags: string[];
  }) {
    const { noteId, title, body, category, categories, existingTags } = params;
    const uidAtStart = appState.currentUser?.uid || '';
    const seqAtStart = embeddingPipelineSeqMap.get(noteId) ?? 0;
    const isStaleEnrich = () => {
      if (!uidAtStart || appState.currentUser?.uid !== uidAtStart) return true;
      if (deletedNoteIds.has(noteId)) return true;
      if ((embeddingPipelineSeqMap.get(noteId) ?? 0) !== seqAtStart) return true;
      const latestIdx = Array.isArray(appState.allNotesCache)
        ? appState.allNotesCache.find(n => n.id === noteId)
        : null;
      if (latestIdx?.locked) return true;
      return false;
    };
    (async () => {
      try {
        const ai = await deps.getAi();
        if (!ai.hasAiCredentials() || isStaleEnrich()) return;
        const allowedTags = Array.from(new Set(categories.flatMap(cid => SUB_TAGS[cid] || [])));
        const suggested = await ai.suggestNoteTagsAndKeywords({
          title,
          body,
          allowedTags,
        });
        if (isStaleEnrich()) return;

        const patch: Record<string, unknown> = {};
        if (suggested.keywords.length > 0) {
          patch.keywords = suggested.keywords.join(', ').slice(0, 150);
        }
        if (suggested.summary) {
          patch.summary = suggested.summary.slice(0, 220);
        }
        if (existingTags.length === 0 && suggested.tags.length > 0) {
          patch.tags = suggested.tags;
          patch.tag = suggested.tags[0];
        }
        if (Object.keys(patch).length === 0) return;

        await updateDoc(doc(db, 'notes', noteId), patch);
        // 새로고침·다른 기기에서도 자동 보강된 키워드·태그·요약이 검색 및 검색 카드에 반영되도록 샤드 인덱스 동기화
        const indexFields: Partial<Pick<NoteIndexItem, 'keywords' | 'summary' | 'tags' | 'tag'>> = {};
        if (typeof patch.keywords === 'string') indexFields.keywords = patch.keywords;
        if (typeof patch.summary === 'string') indexFields.summary = patch.summary;
        if (Array.isArray(patch.tags)) {
          indexFields.tags = patch.tags as string[];
          indexFields.tag = (patch.tag as string) || '';
        }
        updateNoteIndexFieldsMeta(noteId, categories, indexFields).catch(err =>
          console.warn('카테고리 인덱스 자동 보강 메타 동기화 오류:', err)
        );
        if (appState.currentNote?.id === noteId) {
          if (typeof patch.keywords === 'string') appState.currentNote.keywords = patch.keywords;
          if (typeof patch.summary === 'string') appState.currentNote.summary = patch.summary;
          if (Array.isArray(patch.tags)) {
            appState.currentNote.tags = patch.tags as string[];
            appState.currentNote.tag = (patch.tag as string) || null;
          }
        }
        const idxItem = Array.isArray(appState.allNotesCache)
          ? appState.allNotesCache.find(n => n.id === noteId)
          : null;
        if (idxItem) {
          if (typeof patch.keywords === 'string') idxItem.keywords = patch.keywords;
          if (typeof patch.summary === 'string') idxItem.summary = patch.summary;
          if (Array.isArray(patch.tags)) {
            idxItem.tags = patch.tags as string[];
            idxItem.tag = (patch.tag as string) || '';
          }
        }
        if (category && Object.keys(indexFields).length > 0) {
          deps.onCacheNoteUpdated?.(
            noteId,
            {
              category,
              categories,
              ...(typeof patch.keywords === 'string' ? { keywords: patch.keywords } : {}),
              ...(typeof patch.summary === 'string' ? { summary: patch.summary } : {}),
              ...(Array.isArray(patch.tags) ? { tags: patch.tags as string[], tag: (patch.tag as string) || null } : {}),
            },
            'detail'
          );
        }
      } catch {
        // 조건부 자동 보강 실패(429, 한도 초과, 네트워크 오류 등)는 저장 흐름을 방해하지 않고 조용히 무시
      }
    })();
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
      const token = modalSessionToken;
      btnAiSuggestMeta.disabled = true;
      const prevLabel = btnAiSuggestMeta.textContent;
      btnAiSuggestMeta.textContent = '⏳ 준비 중...';
      try {
        const ai = await ensureAiReadyForAuthoring();
        if (!ai || token !== modalSessionToken) return;

        const selectedCats = getSelectedCategoriesFromUI();
        const allowedTags = Array.from(new Set(selectedCats.flatMap(cid => SUB_TAGS[cid] || [])));
        const isLockedDraft = Boolean(($('note-locked') as HTMLInputElement | null)?.checked);

        btnAiSuggestMeta.textContent = '⏳ 분석 중...';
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

        let appliedSummary = false;
        if (!isLockedDraft && suggested.summary) {
          pendingSuggestedSummary = suggested.summary;
          appliedSummary = true;
        }

        scheduleSaveDraft();
        if (appliedTagCount > 0 || appliedKwCount > 0 || appliedSummary) {
          const parts: string[] = [];
          if (appliedTagCount > 0) parts.push(`태그 ${appliedTagCount}개`);
          if (appliedKwCount > 0) parts.push(`키워드 ${appliedKwCount}개`);
          if (appliedSummary) parts.push('요약 1건');
          showToast(`✨ ${parts.join(' · ')}을(를) 반영했어요`);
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
    if (!noteBodyEl || isSaving || isAnySubDialogOpen()) return;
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
      if (token !== modalSessionToken) break;
      try {
        const safeBlob = await blobPromise;
        if (token !== modalSessionToken) break;
        const inserted = await uploadAndInsertImage(safeBlob, 'pasted', token, placeholder);
        if (inserted) uploadedCount++;
      } catch (err: any) {
        if (placeholder) replaceTextTokenPreservingSelection(placeholder, '');
        if (token === modalSessionToken) {
          showToast('이미지 붙여넣기 실패: ' + formatImageUploadError(err), { durationMs: 4200 });
        }
      } finally {
        if (token === modalSessionToken) {
          activeImageUploadCount = Math.max(0, activeImageUploadCount - 1);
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

  voiceCtrl.bindVoiceButton();

  const noteLockedCb = $('note-locked') as HTMLInputElement | null;
  if (noteLockedCb) {
    noteLockedCb.addEventListener('change', async () => {
      if (noteLockedCb.checked && !getStoredLockPin()) {
        const token = modalSessionToken;
        // PIN 확인/설정 완료 전까지는 체크박스를 먼저 false로 유지하여 미설정 상태로 저장되는 경합 차단
        setLockToggleUI(false);
        await syncPinFromUserMeta();
        if (token !== modalSessionToken) return;
        if (!getStoredLockPin()) {
          const ok = await openPinModal('setup', true);
          if (token !== modalSessionToken) return;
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
    closePdfInsertModal,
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
      draftCtrl.clearDraftTimer();
    },
    disposeDraftTimers: () => {
      draftCtrl.disposeDiscardTimers();
    },
    invalidateEmbeddingPipeline,
  };
}
