// ── 메모 작성·수정 로컬 임시저장(Draft) 자동 저장 · 만료 정리 · 비파괴 복구 배너 컨트롤러 모듈
import { appState } from '../state';
import { CATEGORIES } from '../services/database';
import { toMillis } from '../utils/formatter';
import { showToast } from '../utils/toast';
import { $, isDialogOpen } from './dom';

export const NOTE_DRAFT_KEY = 'mynote_new_note_draft_v1';
export const NOTE_EDIT_DRAFT_PREFIX = 'mynote_edit_draft_v1_';

export interface NoteFormSnapshot {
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

export interface PendingRecoveryDraftInfo {
  key: string;
  draft: NoteFormSnapshot;
  fallbackCats: string[];
  isEdit: boolean;
  isStale: boolean;
}

export interface NoteDraftControllerDeps {
  takeCurrentFormSnapshot: () => NoteFormSnapshot;
  isSnapshotDirty: (snap: NoteFormSnapshot) => boolean;
  getEditingBaseUpdatedMs: () => number;
  getSessionUploadedImages: () => { url: string; path: string }[];
  onApplyRestoredDraft: (params: {
    draft: NoteFormSnapshot;
    safeCats: string[];
    isEdit: boolean;
  }) => void;
  getProtectedImageRefs?: () => Set<string>;
  deleteOrphanImages: (paths: string[]) => void;
}

export function createNoteDraftController(deps: NoteDraftControllerDeps) {
  const draftRecoveryBanner = $('draft-recovery-banner') as HTMLElement | null;
  const draftRecoveryMsg = $('draft-recovery-msg') as HTMLElement | null;
  const btnDraftRestore = $('btn-draft-restore') as HTMLButtonElement | null;
  const btnDraftDiscard = $('btn-draft-discard') as HTMLButtonElement | null;

  let draftSaveTimer: ReturnType<typeof setTimeout> | null = null;
  let draftIdleId: number | null = null;
  let hasPrunedEditDraftsThisSession = false;
  const activeDiscardTimers = new Set<ReturnType<typeof setTimeout>>();
  let pendingRecoveryDraft: PendingRecoveryDraftInfo | null = null;

  function getActiveDraftKey(noteId?: string | null): string {
    const targetId = noteId !== undefined ? noteId : appState.editingNoteId;
    return targetId ? `${NOTE_EDIT_DRAFT_PREFIX}${targetId}` : NOTE_DRAFT_KEY;
  }

  function pruneOldEditDrafts(keepKey?: string) {
    if (hasPrunedEditDraftsThisSession) return;
    hasPrunedEditDraftsThisSession = true;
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

  function clearDraftTimer() {
    if (draftSaveTimer) {
      clearTimeout(draftSaveTimer);
      draftSaveTimer = null;
    }
    if (draftIdleId !== null && typeof window !== 'undefined' && typeof (window as Window & { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback === 'function') {
      (window as Window & { cancelIdleCallback: (id: number) => void }).cancelIdleCallback(draftIdleId);
      draftIdleId = null;
    }
  }

  /** 로그아웃 시에만 지연 삭제 타이머(실행 취소 대기)를 취소해 타 계정에 영향을 주지 않도록 정리합니다. */
  function disposeDiscardTimers() {
    for (const t of activeDiscardTimers) {
      clearTimeout(t);
    }
    activeDiscardTimers.clear();
  }

  function hasPendingSaveTimer(): boolean {
    return draftSaveTimer !== null || draftIdleId !== null;
  }

  function clearDraft(noteId?: string | null) {
    clearDraftTimer();
    try {
      localStorage.removeItem(getActiveDraftKey(noteId));
    } catch {}
  }

  function hideDraftRecoveryBanner() {
    pendingRecoveryDraft = null;
    if (draftRecoveryBanner) {
      draftRecoveryBanner.style.display = 'none';
    }
  }

  function showDraftRecoveryBanner(params: PendingRecoveryDraftInfo) {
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

  function flushDraftNow() {
    clearDraftTimer();
    const modal = $('note-modal');
    if (!modal || !isDialogOpen(modal)) return;
    try {
      const key = getActiveDraftKey();
      const snap = deps.takeCurrentFormSnapshot();
      // 잠금 메모는 보안을 위해 로컬 임시저장에 남기지 않음
      if (snap.locked) {
        localStorage.removeItem(key);
        return;
      }
      if (appState.editingNoteId) {
        if (deps.isSnapshotDirty(snap)) {
          pruneOldEditDrafts(key);
          const baseUpdatedMs =
            deps.getEditingBaseUpdatedMs() ||
            toMillis(appState.currentNote?.updatedAt) ||
            0;
          localStorage.setItem(
            key,
            JSON.stringify({
              ...snap,
              savedAt: Date.now(),
              baseUpdatedMs,
              uploadedImages: deps.getSessionUploadedImages(),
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
              uploadedImages: deps.getSessionUploadedImages(),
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
    if (draftIdleId !== null && typeof window !== 'undefined' && typeof (window as Window & { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback === 'function') {
      (window as Window & { cancelIdleCallback: (id: number) => void }).cancelIdleCallback(draftIdleId);
      draftIdleId = null;
    }
    // 타이핑 중 동기 localStorage 쓰기 빈도를 줄이고 브라우저 유휴 시점에 저장해 60fps 입력 유지
    draftSaveTimer = setTimeout(() => {
      draftSaveTimer = null;
      const w = typeof window !== 'undefined'
        ? (window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number })
        : null;
      if (w && typeof w.requestIdleCallback === 'function') {
        draftIdleId = w.requestIdleCallback(() => {
          draftIdleId = null;
          flushDraftNow();
        }, { timeout: 1200 });
      } else {
        flushDraftNow();
      }
    }, 2500);
  }

  function bindBannerButtons() {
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
        deps.onApplyRestoredDraft({ draft, safeCats, isEdit });
        showToast('임시저장 내용을 복구했어요 ✅');
      });
    }

    if (btnDraftDiscard) {
      btnDraftDiscard.addEventListener('click', () => {
        if (!pendingRecoveryDraft) return;
        const snapshotToDiscard = pendingRecoveryDraft;
        let rawBackup: string | null = null;
        try {
          rawBackup = localStorage.getItem(snapshotToDiscard.key);
          localStorage.removeItem(snapshotToDiscard.key);
        } catch {}
        hideDraftRecoveryBanner();

        let undone = false;
        const protectedRefs = deps.getProtectedImageRefs?.() || new Set<string>();
        const orphanImgs = Array.isArray(snapshotToDiscard.draft.uploadedImages)
          ? snapshotToDiscard.draft.uploadedImages
              .filter(i => {
                if (!i) return false;
                if (i.url && protectedRefs.has(i.url)) return false;
                if (i.path && protectedRefs.has(i.path)) return false;
                return Boolean(i.path || i.url);
              })
              .map(i => i.path || i.url)
              .filter(Boolean)
          : [];
        const cleanupTimer = orphanImgs.length > 0
          ? setTimeout(() => {
              if (cleanupTimer) activeDiscardTimers.delete(cleanupTimer);
              if (!undone) {
                deps.deleteOrphanImages(orphanImgs);
              }
            }, 5500)
          : null;
        if (cleanupTimer) activeDiscardTimers.add(cleanupTimer);

        showToast('임시저장본을 비웠어요 🗑️', {
          actionLabel: '↩ 실행 취소',
          durationMs: 5200,
          onAction: () => {
            undone = true;
            if (cleanupTimer) {
              clearTimeout(cleanupTimer);
              activeDiscardTimers.delete(cleanupTimer);
            }
            if (rawBackup) {
              try {
                localStorage.setItem(snapshotToDiscard.key, rawBackup);
              } catch {}
            }
            const modal = $('note-modal');
            if (modal && isDialogOpen(modal) && getActiveDraftKey() === snapshotToDiscard.key) {
              showDraftRecoveryBanner(snapshotToDiscard);
            }
            showToast('임시저장본을 다시 살렸어요 ✅');
          },
        });
      });
    }
  }

  return {
    getActiveDraftKey,
    clearDraftTimer,
    disposeDiscardTimers,
    hasPendingSaveTimer,
    clearDraft,
    flushDraftNow,
    scheduleSaveDraft,
    hideDraftRecoveryBanner,
    showDraftRecoveryBanner,
    bindBannerButtons,
  };
}
