import { appState, SearchIndexEntry } from './state';
import { initAuthListener, loginWithGoogle, logout } from './services/auth';
import {
  CATEGORIES,
  getNoteCategories,
  getNoteTags,
  subscribeUserMeta,
  syncUserMetaCounts,
  subscribeAllNotes,
  syncMissingNoteBodiesForSearch,
  migrateLegacyTagsOnce
} from './services/database';
import { showToast } from './utils/toast';
import { stripMarkupForSearch, extractWikiLinks } from './utils/formatter';
import {
  initPinModal,
  scheduleInitialPinSetupCheck,
  clearPinMetaSyncState,
  applyPinDataFromUserMeta,
  closePinModalByBack,
  closePinModalSilently
} from './ui/pinModal';
import { showAppScreen, showRootScreen, initPwaNavigation, currentScreen, registerServiceWorker } from './pwa';
import { NoteIndexItem } from './types';
import {
  saveNotesToLocalDb,
  loadNotesFromLocalDb,
  clearNotesLocalDb,
  hydrateNoteBodiesFromLocalDb,
  releaseNoteBodiesMemoryCache,
  removeNoteBodiesFromLocalDb
} from './services/notesCache';
import { $, closeDialog, renderUserBar, renderFoldersList } from './ui/dom';
import { initSearchModule, SearchModuleApi } from './ui/search';
import { initListDetailModule, ListDetailApi } from './ui/listDetail';
import { initNoteModalModule, NoteModalApi, NOTE_DRAFT_KEY, NOTE_EDIT_DRAFT_PREFIX } from './ui/noteModal';

// 동적 임포트 지연 로더 (네트워크 일시 오류나 새 배포 직후 청크 미스 시 실패 상태가 고착되지 않도록 catch에서 캐시 해제)
let aiModulePromise: Promise<typeof import('./services/ai')> | null = null;
function getAi() {
  if (!aiModulePromise) {
    aiModulePromise = import('./services/ai').catch(err => {
      aiModulePromise = null;
      throw err;
    });
  }
  return aiModulePromise;
}

let imageModulePromise: Promise<typeof import('./utils/image')> | null = null;
function getImage() {
  if (!imageModulePromise) {
    imageModulePromise = import('./utils/image').catch(err => {
      imageModulePromise = null;
      throw err;
    });
  }
  return imageModulePromise;
}

let metaUnsubscribe: (() => void) | null = null;
let notesUnsubscribe: (() => void) | null = null;

let isSearchIndexReady = false;
let localDbLoadPromise: Promise<boolean> | null = null;
let isSearchIndexDirty = true;
let isNotesByTitleDirty = true;
let persistCacheTimer: ReturnType<typeof setTimeout> | null = null;
let bgAllNotesTimer: ReturnType<typeof setTimeout> | null = null;
let hasReconciledMetaOnce = false;
let pendingAllNotesSubscription = false;
let hasNotesLoaded = false;

let lastCounts: Record<string, number> = {};
let lastMetaCounts: Record<string, number> | null = null;

let searchApi!: SearchModuleApi;
let listDetailApi!: ListDetailApi;
let noteModalApi!: NoteModalApi;

function computeCountsFromNotes(notes: NoteIndexItem[]): Record<string, number> {
  const counts: Record<string, number> = {};
  const perCatSeen: Record<string, Set<string>> = {};
  const allSeen = new Set<string>();
  Object.keys(CATEGORIES).forEach(catId => {
    counts[catId] = 0;
    perCatSeen[catId] = new Set<string>();
  });
  for (const n of notes) {
    if (!n?.id) continue;
    allSeen.add(n.id);
    for (const c of getNoteCategories(n)) {
      if (perCatSeen[c]) perCatSeen[c].add(n.id);
    }
  }
  Object.keys(CATEGORIES).forEach(catId => {
    counts[catId] = perCatSeen[catId].size;
  });
  counts._total = allSeen.size;
  return counts;
}

function applyCounts(counts: Record<string, number>) {
  let sumTotal = 0;
  Object.keys(CATEGORIES).forEach(catId => {
    const n = Math.max(0, counts[catId] || 0);
    sumTotal += n;
    const cnt = $('cnt-' + catId);
    if (cnt) cnt.textContent = String(n);
  });
  const resolvedTotal =
    typeof counts._total === 'number' && counts._total >= 0
      ? counts._total
      : typeof lastCounts._total === 'number' && lastCounts._total >= 0
        ? lastCounts._total
        : Array.isArray(appState.allNotesCache) && appState.allNotesCache.length > 0
          ? appState.allNotesCache.length
          : sumTotal;
  const totalCnt = $('cnt-total-notes');
  if (totalCnt) totalCnt.textContent = String(resolvedTotal);
}

function schedulePersistSearchCache(notes: NoteIndexItem[]) {
  if (persistCacheTimer) clearTimeout(persistCacheTimer);
  persistCacheTimer = setTimeout(() => {
    persistCacheTimer = null;
    saveNotesToLocalDb(notes).catch(e => console.warn('IndexedDB 메모 인덱스 캐시 저장 실패:', e));
  }, 400);
}

function getSearchIndex(): SearchIndexEntry[] {
  if (isSearchIndexDirty || !Array.isArray(appState.searchIndex)) {
    const notes = appState.allNotesCache || [];
    // 메모리 폭주 방지: searchIndex에는 제목·200자 스니펫·키워드·태그 경량 문자열만 보관하고,
    // 200자 이후 전체 본문은 검색 시점에 getCachedPlainBodyLower(id)로 참조만 수행해 본문 2중 복제를 차단합니다.
    appState.searchIndex = notes.map(n => {
      const snipLower = n.locked ? '' : stripMarkupForSearch(n.snippet || '').toLowerCase();
      return {
        note: n,
        text: `${n.title || ''}\n${snipLower}\n${n.keywords || ''}\n${getNoteTags(n).join(' ')}`.toLowerCase()
      };
    });
    isSearchIndexDirty = false;
  }
  return appState.searchIndex;
}

let bodyHydrateInFlight = false;
function warmFullBodySearchCache() {
  const uid = appState.currentUser?.uid;
  if (!uid || bodyHydrateInFlight) return;
  bodyHydrateInFlight = true;
  hydrateNoteBodiesFromLocalDb(uid)
    .then(hydrated => {
      if (hydrated) {
        const qSync = searchApi?.shouldSyncSearchOnCacheUpdate();
        if (qSync) searchApi.doSearch(qSync, true);
      }
      return syncMissingNoteBodiesForSearch();
    })
    .then(updated => {
      if (updated) {
        const qSync = searchApi?.shouldSyncSearchOnCacheUpdate();
        if (qSync) searchApi.doSearch(qSync, true);
      }
    })
    .catch(() => {})
    .finally(() => {
      bodyHydrateInFlight = false;
    });
}

function releaseTransientMemoryCaches() {
  appState.searchIndex = null;
  isSearchIndexDirty = true;
  releaseNoteBodiesMemoryCache();
  listDetailApi?.releaseDetailMemoryCache();
  if (aiModulePromise) {
    aiModulePromise.then(ai => ai.releaseVectorMemoryCache()).catch(() => {});
  }
}

function getNotesByTitle(): Map<string, NoteIndexItem> {
  if (isNotesByTitleDirty || !(appState.notesByTitle instanceof Map)) {
    const notes = appState.allNotesCache || [];
    const map = new Map<string, NoteIndexItem>();
    for (const n of notes) {
      if (!n.title) continue;
      const trimmed = n.title.trim();
      if (trimmed && !map.has(trimmed)) map.set(trimmed, n);
      const norm = trimmed.replace(/\s+/g, ' ').toLowerCase();
      if (norm && !map.has(norm)) map.set(norm, n);
    }
    appState.notesByTitle = map;
    isNotesByTitleDirty = false;
  }
  return appState.notesByTitle;
}
appState.getNotesByTitle = getNotesByTitle;

function updateNotesCache(notes: NoteIndexItem[], persist = true) {
  hasNotesLoaded = true;
  isSearchIndexReady = true;
  appState.allNotesCache = notes;
  isSearchIndexDirty = true;
  isNotesByTitleDirty = true;
  appState.searchIndex = null;
  appState.notesByTitle = null;
  appState.sortedNotesByTitle = null;

  if (persist) {
    schedulePersistSearchCache(notes);
  }

  noteModalApi?.refreshNoteLinkListIfOpen();
  listDetailApi?.syncListFromAllNotesCache(notes);

  const queryToSync = searchApi?.shouldSyncSearchOnCacheUpdate();
  if (queryToSync) {
    searchApi.doSearch(queryToSync, true);
  }
}

function ensureSearchIndexReady(): boolean {
  if (isSearchIndexReady) return true;
  if (localDbLoadPromise) return false;

  localDbLoadPromise = loadNotesFromLocalDb()
    .then(cachedNotes => {
      let notesToUse = cachedNotes;
      try {
        const rawLegacy = localStorage.getItem('mynote_search_cache');
        if (rawLegacy) {
          if (!notesToUse || notesToUse.length === 0) {
            const parsed = JSON.parse(rawLegacy);
            if (Array.isArray(parsed) && parsed.length > 0) {
              notesToUse = parsed;
              saveNotesToLocalDb(parsed).catch(() => {});
            }
          }
          localStorage.removeItem('mynote_search_cache');
        }
      } catch {}

      if (notesToUse && notesToUse.length > 0 && !hasNotesLoaded) {
        updateNotesCache(notesToUse, false);
        if (typeof lastCounts._total !== 'number') {
          lastCounts = computeCountsFromNotes(notesToUse);
          try {
            localStorage.setItem('mynote_counts_cache', JSON.stringify(lastCounts));
          } catch {}
          applyCounts(lastCounts);
        }
        const activeListCat = listDetailApi?.getListCatId();
        if (activeListCat && listDetailApi.getListNotesCache().length === 0) {
          const cachedForCat = notesToUse.filter(n => getNoteCategories(n).includes(activeListCat));
          if (cachedForCat.length > 0) {
            listDetailApi.setListNotesCache(cachedForCat);
            listDetailApi.renderList();
          }
        }
        return true;
      }
      return false;
    })
    .catch(() => false)
    .finally(() => {
      localDbLoadPromise = null;
    });

  return false;
}

function reconcileUserMetaIfNeeded(exactCounts: Record<string, number>, totalNotes: number) {
  if (!lastMetaCounts || hasReconciledMetaOnce) return;
  hasReconciledMetaOnce = true;
  const needsSync =
    lastMetaCounts._total !== totalNotes ||
    Object.keys(CATEGORIES).some(catId => (lastMetaCounts![catId] || 0) !== (exactCounts[catId] || 0));
  if (needsSync) {
    lastMetaCounts = { ...exactCounts, _total: totalNotes };
    syncUserMetaCounts(exactCounts, totalNotes).catch(err =>
      console.warn('user_meta 카운트 동기화 오류:', err)
    );
  }
}

function subscribeAllNotesCache() {
  if (bgAllNotesTimer) { clearTimeout(bgAllNotesTimer); bgAllNotesTimer = null; }
  if (notesUnsubscribe) { notesUnsubscribe(); notesUnsubscribe = null; }
  notesUnsubscribe = subscribeAllNotes((notes, isComplete, actualCatCounts) => {
    appState.isAllNotesComplete = isComplete;
    updateNotesCache(notes, true);
    if (isComplete) {
      const exactCounts: Record<string, number> = {
        ...(actualCatCounts || computeCountsFromNotes(notes)),
        _total: notes.length
      };
      lastCounts = exactCounts;
      try {
        localStorage.setItem('mynote_counts_cache', JSON.stringify(exactCounts));
      } catch {}
      applyCounts(exactCounts);
      reconcileUserMetaIfNeeded(exactCounts, notes.length);
      // 구버전 태그(예술/종교·식물/새/곤충) 유휴 시간 1회 영구 마이그레이션
      const runTagMig = () => {
        migrateLegacyTagsOnce(notes).catch(() => {});
      };
      if ('requestIdleCallback' in window) {
        (window as any).requestIdleCallback(runTagMig, { timeout: 3000 });
      } else {
        setTimeout(runTagMig, 1200);
      }
      // 부팅 시 전체 메모 본문을 RAM에 올리지 않음 (검색창 오픈 시에만 온디맨드 로드하여 편집 메모리 확보)
      if (searchApi?.isSearchWrapOpen()) {
        warmFullBodySearchCache();
      }
    } else if (typeof lastCounts._total !== 'number') {
      const totalCnt = $('cnt-total-notes');
      if (totalCnt) totalCnt.textContent = String(notes.length);
    }
  });
}

function ensureAllNotesCache() {
  if (notesUnsubscribe) return;
  if (!appState.currentUser) {
    pendingAllNotesSubscription = true;
    return;
  }
  pendingAllNotesSubscription = false;
  subscribeAllNotesCache();
}

function loadAllCounts() {
  if (metaUnsubscribe) metaUnsubscribe();
  metaUnsubscribe = subscribeUserMeta((categoryCount, rawMeta) => {
    lastMetaCounts = { ...categoryCount };

    // 단일 user_meta 구독 데이터로 PIN 상태 및 클라우드 AI 설정 유무를 동기화 (별도 getDoc 2회 및 ai.ts 초기 강제 로드 제거)
    if (rawMeta && appState.currentUser?.uid) {
      applyPinDataFromUserMeta(appState.currentUser.uid, rawMeta);
      try {
        if (rawMeta.encryptedAiConfig && typeof rawMeta.encryptedAiConfig.cipherText === 'string') {
          localStorage.setItem('mynote_has_cloud_encrypted_ai_cfg', '1');
          localStorage.setItem('mynote_ai_cloud_sync_enabled', '1');
        } else {
          if (typeof rawMeta.geminiApiKey === 'string' && rawMeta.geminiApiKey.trim() && !localStorage.getItem('mynote_gemini_api_key')) {
            localStorage.setItem('mynote_gemini_api_key', rawMeta.geminiApiKey.trim());
            localStorage.setItem('mynote_ai_cloud_sync_enabled', '1');
          }
          if (typeof rawMeta.aiProxyUrl === 'string' && rawMeta.aiProxyUrl.trim() && !localStorage.getItem('mynote_ai_proxy_url')) {
            localStorage.setItem('mynote_ai_proxy_url', rawMeta.aiProxyUrl.trim());
            localStorage.setItem('mynote_ai_cloud_sync_enabled', '1');
          }
        }
      } catch {}
    }
    scheduleInitialPinSetupCheck().catch(() => {});

    if (appState.isAllNotesComplete && Array.isArray(appState.allNotesCache) && !hasReconciledMetaOnce) {
      reconcileUserMetaIfNeeded(lastCounts, appState.allNotesCache.length);
    }

    if (typeof categoryCount._total !== 'number') {
      if (typeof lastCounts._total === 'number') {
        categoryCount._total = lastCounts._total;
      }
      ensureAllNotesCache();
    } else if (
      Array.isArray(appState.allNotesCache) &&
      appState.allNotesCache.length !== categoryCount._total
    ) {
      // 다른 기기에서 메모가 추가되거나 삭제되어 총 개수가 달라진 경우 즉시 동기화
      ensureAllNotesCache();
    }

    lastCounts = categoryCount;
    try {
      localStorage.setItem('mynote_counts_cache', JSON.stringify(categoryCount));
    } catch {}
    applyCounts(categoryCount);
  });
}

function clearAuthCache() {
  if (persistCacheTimer) {
    clearTimeout(persistCacheTimer);
    persistCacheTimer = null;
  }
  noteModalApi?.clearDraftTimer();
  clearPinMetaSyncState(true);
  try {
    localStorage.removeItem('mynote_user_cache');
    localStorage.removeItem('mynote_counts_cache');
    localStorage.removeItem('mynote_search_cache');
    localStorage.removeItem('mynote_gemini_api_key');
    localStorage.removeItem('mynote_ai_proxy_url');
    localStorage.removeItem('mynote_ai_cloud_sync_enabled');
    localStorage.removeItem('mynote_has_cloud_encrypted_ai_cfg');
    sessionStorage.removeItem('mynote_query_embed_cache_v1');
    localStorage.removeItem(NOTE_DRAFT_KEY);
    Object.keys(localStorage).forEach(k => {
      if (k.startsWith(NOTE_EDIT_DRAFT_PREFIX)) localStorage.removeItem(k);
    });
  } catch {}
  document.documentElement.classList.remove('has-cached-auth');
  clearNotesLocalDb().catch(() => {});
  if (aiModulePromise) {
    aiModulePromise.then(ai => ai.clearAiLocalCache(true)).catch(() => {});
  } else if (typeof indexedDB !== 'undefined') {
    try { indexedDB.deleteDatabase('mynote_ai_vector_cache_db'); } catch {}
  }
}

function stopAllSubscriptions() {
  if (bgAllNotesTimer) { clearTimeout(bgAllNotesTimer); bgAllNotesTimer = null; }
  if (notesUnsubscribe) { notesUnsubscribe(); notesUnsubscribe = null; }
  if (metaUnsubscribe) { metaUnsubscribe(); metaUnsubscribe = null; }
  listDetailApi?.stopListSubscription();
  listDetailApi?.releaseDetailMemoryCache();
  pendingAllNotesSubscription = false;
  hasReconciledMetaOnce = false;
  closePinModalSilently();
  noteModalApi?.closeImageSubModals();
  noteModalApi?.closeModal(true);
  searchApi?.closeAiConfigModal();
  noteModalApi?.closeNoteLinkModal();
  closeDialog('del-modal');
  appState.closeImageViewer?.();
}

// ── UI 모듈 초기화 및 상호 연결
searchApi = initSearchModule({
  getAi,
  ensureSearchIndexReady,
  ensureAllNotesCache,
  warmFullBodySearchCache,
  releaseSearchMemoryCaches: releaseTransientMemoryCaches,
  getSearchIndex,
  isNotesLoaded: () => hasNotesLoaded,
  openNoteById: (id, from, push) => listDetailApi.openNoteById(id, from, push),
  setDetailFrom: (from) => listDetailApi.setDetailFrom(from),
  clearDetailHistory: () => listDetailApi.clearDetailHistory(),
  setSavedSearchScrollY: (y) => listDetailApi.setSavedSearchScrollY(y),
  getSavedSearchScrollY: () => listDetailApi.getSavedSearchScrollY(),
});

listDetailApi = initListDetailModule({
  getAi,
  getImage,
  ensureSearchIndexReady,
  ensureAllNotesCache,
  getLastCounts: () => lastCounts,
  openEditModal: (note) => noteModalApi.openEditModal(note),
  openSearchFromList: () => {
    if (searchApi.isSearchWrapOpen()) {
      searchApi.exitSearchAndReturn();
    } else {
      searchApi.openSearchWrapAndFocus('list');
    }
  },
  closeSearchWrapIfOpen: () => {
    if (searchApi.isSearchWrapOpen() || searchApi.isSearchVisibleOnHome()) {
      searchApi.closeSearchWrap();
    }
  },
  restoreSearchScreenIfHasContent: () => searchApi.restoreSearchScreenIfHasContent(),
  resetSearchUI: () => searchApi.resetSearchUI(),
  onCacheNoteDeleted: (noteId, detailFrom) => {
    removeNoteBodiesFromLocalDb([noteId]).catch(() => {});
    if (Array.isArray(appState.allNotesCache)) {
      appState.allNotesCache = appState.allNotesCache.filter(n => n.id !== noteId);
      isSearchIndexDirty = true;
      isNotesByTitleDirty = true;
      appState.sortedNotesByTitle = null;
      if (!notesUnsubscribe) {
        schedulePersistSearchCache(appState.allNotesCache);
      }
    }
    searchApi.syncSearchResultOnNoteDeleted(noteId, detailFrom);
  },
  onCacheNoteUpdated: (noteId, updated, detailFrom) => {
    handleCacheNoteUpdated(noteId, updated, detailFrom);
  },
  onInvalidateEmbeddingPipeline: (noteId) => noteModalApi.invalidateEmbeddingPipeline(noteId),
});

function handleCacheNoteUpdated(
  noteId: string,
  updated: Partial<NoteIndexItem> & { body?: string; locked?: boolean; title?: string },
  detailFrom: string
) {
  if (Array.isArray(appState.allNotesCache)) {
    const idx = appState.allNotesCache.findIndex(n => n.id === noteId);
    if (idx !== -1) {
      const prev = appState.allNotesCache[idx];
      appState.allNotesCache[idx] = {
        ...prev,
        title: updated.title ?? prev.title,
        category: updated.category ?? prev.category,
        categories: updated.categories ?? prev.categories,
        tag: updated.tag ?? prev.tag,
        tags: updated.tags ?? prev.tags,
        keywords: updated.keywords ?? prev.keywords,
        pinned: updated.pinned ?? prev.pinned,
        pinnedAt: updated.pinnedAt !== undefined ? updated.pinnedAt : prev.pinnedAt,
        updatedAt: updated.updatedAt !== undefined ? updated.updatedAt : prev.updatedAt,
        locked: updated.locked ?? prev.locked,
        snippet: updated.locked ? '' : (typeof updated.body === 'string' ? updated.body.substring(0, 200) : prev.snippet),
        links: updated.locked ? [] : (typeof updated.body === 'string' ? extractWikiLinks(updated.body) : prev.links),
      };
      isSearchIndexDirty = true;
      isNotesByTitleDirty = true;
      appState.sortedNotesByTitle = null;
      if (!notesUnsubscribe) {
        schedulePersistSearchCache(appState.allNotesCache);
      }
    }
  }
  searchApi.syncSearchResultOnNoteUpdated(noteId, updated, detailFrom);
}

noteModalApi = initNoteModalModule({
  getAi,
  getImage,
  ensureSearchIndexReady,
  ensureAllNotesCache,
  onEditorOpened: releaseTransientMemoryCaches,
  isNotesLoaded: () => hasNotesLoaded,
  openList: (catId, tag) => listDetailApi.openList(catId, tag),
  openDetail: (note, from) => listDetailApi.openDetail(note, from),
  getDetailFrom: () => listDetailApi.getDetailFrom(),
  onCacheNoteUpdated: (noteId, updated, detailFrom) => {
    handleCacheNoteUpdated(noteId, updated, detailFrom);
  },
});

// ── 홈 폴더 목록 동적 렌더링 및 이벤트 위임
const foldersList = $('folders-list');
if (foldersList) {
  foldersList.addEventListener('click', e => {
    const row = (e.target as HTMLElement).closest('.folder-row') as HTMLElement | null;
    if (!row) return;
    const catId = row.dataset.cat;
    if (catId) listDetailApi.openList(catId);
  });
}

// ── 초기 캐시 복원 (0.001초 즉시 렌더링)
function applyEarlyCache() {
  try {
    const rawCounts = localStorage.getItem('mynote_counts_cache');
    if (rawCounts) {
      lastCounts = JSON.parse(rawCounts);
    }
    if (!foldersList?.querySelector('.folder-row')) {
      renderFoldersList(lastCounts);
    }
    applyCounts(lastCounts);

    const rawUser = localStorage.getItem('mynote_user_cache');
    if (rawUser) {
      renderUserBar(JSON.parse(rawUser));
      showRootScreen('app');
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => { scheduleInitialPinSetupCheck().catch(() => {}); });
      } else {
        setTimeout(() => { scheduleInitialPinSetupCheck().catch(() => {}); }, 0);
      }
    }

    const scheduleWarmup = () => {
      if ('requestIdleCallback' in window) {
        (window as any).requestIdleCallback(() => ensureSearchIndexReady(), { timeout: 2500 });
      } else {
        setTimeout(ensureSearchIndexReady, 300);
      }
    };

    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => scheduleWarmup());
    } else {
      setTimeout(scheduleWarmup, 50);
    }
  } catch (e) {
    console.warn('초기 캐시 복원 실패:', e);
    renderFoldersList({});
  }
}

applyEarlyCache();

// ── AUTH 리스너
initAuthListener(
  async (user) => {
    try {
      localStorage.setItem('mynote_user_cache', JSON.stringify({
        displayName: user.displayName,
        email: user.email,
        photoURL: user.photoURL,
        uid: user.uid
      }));
    } catch {}
    renderUserBar(user);
    showRootScreen('app');
    loadAllCounts();

    const targetCat = listDetailApi.getPendingListCat() || (currentScreen() === 'list' ? appState.currentCat : null);
    if (targetCat) {
      listDetailApi.clearPendingListCat();
      listDetailApi.loadList(targetCat, true);
    }

    if (pendingAllNotesSubscription || searchApi.isSearchWrapOpen()) {
      ensureAllNotesCache();
    } else {
      if (bgAllNotesTimer) clearTimeout(bgAllNotesTimer);
      bgAllNotesTimer = setTimeout(() => {
        bgAllNotesTimer = null;
        if ('requestIdleCallback' in window) {
          (window as any).requestIdleCallback(() => ensureAllNotesCache(), { timeout: 1500 });
        } else {
          ensureAllNotesCache();
        }
      }, 600);
    }
  },
  (email) => {
    clearAuthCache();
    stopAllSubscriptions();
    const el = $('denied-email');
    if (el) el.textContent = email || '';
    showRootScreen('denied-screen');
  },
  () => {
    clearAuthCache();
    stopAllSubscriptions();
    showRootScreen('auth-screen');
  }
);

setTimeout(() => {
  const ls = $('loading-screen');
  if (ls && ls.style.display !== 'none' && localStorage.getItem('mynote_user_cache')) {
    showRootScreen('app');
  }
}, 1000);

setTimeout(() => {
  const ls = $('loading-screen');
  if (ls && ls.style.display !== 'none' && !localStorage.getItem('mynote_user_cache')) {
    showRootScreen('auth-screen');
  }
}, 4000);

const btnLogin = $('btn-google-login');
if (btnLogin) {
  btnLogin.onclick = async () => {
    try { await loginWithGoogle(); }
    catch (e: any) { showToast('로그인 실패: ' + e.message); }
  };
}

const handleSignOut = () => {
  clearAuthCache();
  logout();
};
const btnLogout = $('btn-logout');
if (btnLogout) btnLogout.onclick = handleSignOut;
const btnDeniedSignout = $('btn-denied-signout');
if (btnDeniedSignout) btnDeniedSignout.onclick = handleSignOut;

// ── 이미지 뷰어 지연 로딩 & PIN 모달 초기화
const initViewerDeferred = () => {
  import('./ui/imageViewer').then(m => m.initImageViewer()).catch(console.warn);
};
if ('requestIdleCallback' in window) {
  (window as any).requestIdleCallback(initViewerDeferred, { timeout: 2000 });
} else {
  setTimeout(initViewerDeferred, 100);
}
initPinModal();

// ── PWA 뒤로가기 & 서비스 워커 등록
initPwaNavigation((screen) => {
  if (screen === 'ai-config-modal') {
    searchApi.closeAiConfigModal();
    history.pushState(null, '', location.href);
    return;
  }
  if (screen === 'pin-modal') {
    closePinModalByBack();
    history.pushState(null, '', location.href);
    return;
  }
  if (screen === 'img-crop-modal' || screen === 'img-source-modal') {
    noteModalApi.closeImageSubModals();
    history.pushState(null, '', location.href);
    return;
  }
  if (screen === 'img-viewer') {
    appState.closeImageViewer?.();
    history.pushState(null, '', location.href);
    return;
  }
  if (screen === 'note-link-modal') {
    noteModalApi.closeNoteLinkModal();
    history.pushState(null, '', location.href);
    return;
  }
  if (screen === 'modal') {
    noteModalApi.requestCloseModal(false);
    history.pushState(null, '', location.href);
    return;
  }
  if (screen === 'del-modal') {
    closeDialog(screen);
    history.pushState(null, '', location.href);
    return;
  }
  if (screen === 'detail') {
    listDetailApi.goBackFromDetail();
    history.pushState(null, '', location.href);
    return;
  }
  if (screen === 'home') {
    if (searchApi.isSearchVisibleOnHome() || searchApi.isSearchWrapOpen()) {
      searchApi.exitSearchAndReturn();
      history.pushState(null, '', location.href);
      return;
    }
  }
  if (screen === 'list') {
    if (searchApi.isSearchVisibleOnHome() || searchApi.isSearchWrapOpen()) {
      searchApi.exitSearchAndReturn();
      history.pushState(null, '', location.href);
      return;
    }
    appState.searchReturnTarget = null;
    listDetailApi.stopListSubscription();
    searchApi.resetSearchUI();
    showAppScreen('home');
    history.pushState(null, '', location.href);
    return;
  }
});

registerServiceWorker();

// ── 모바일 백그라운드 전환 시 임시 메모리 반납 & 포그라운드 복귀/네트워크 재연결 리스너
const handleForegroundResume = () => {
  if (document.visibilityState === 'hidden') {
    // 앱이 백그라운드로 내려갈 때 검색/벡터/상세 임시 RAM 캐시를 반납해 모바일 OS 강제 종료(OOM) 예방
    releaseTransientMemoryCaches();
    return;
  }
  if (document.visibilityState === 'visible' && appState.currentUser) {
    // 폰 등 다른 기기에서 추가된 메모를 즉시 반영할 수 있도록 인덱스 동기화 상태 점검
    ensureAllNotesCache();
    if (currentScreen() === 'list' && appState.currentCat) {
      if (listDetailApi.getListNotesCache().length === 0 || !listDetailApi.hasActiveListSubscription()) {
        listDetailApi.loadList(appState.currentCat, true);
      }
    }
  }
};
document.addEventListener('visibilitychange', handleForegroundResume);
window.addEventListener('pageshow', handleForegroundResume);
window.addEventListener('online', () => {
  if (appState.currentUser && currentScreen() === 'list' && appState.currentCat) {
    listDetailApi.loadList(appState.currentCat, true);
  }
});

// ── PC 사용자를 위한 전역 키보드 단축키 (Ctrl+S 저장, Ctrl+K 또는 / 검색, Esc 닫기/뒤로가기)
const DIALOG_SCREENS: Record<string, string> = {
  'ai-config-modal': 'ai-config-modal',
  'pin-modal': 'pin-modal',
  'img-crop-modal': 'img-crop-modal',
  'img-source-modal': 'img-source-modal',
  'img-viewer': 'img-viewer',
  'note-link-modal': 'note-link-modal',
  modal: 'note-modal',
  'del-modal': 'del-modal',
};

document.addEventListener('keydown', (e: KeyboardEvent) => {
  // 한글 IME 조합 중이거나 일반 문자 타이핑 시에는 DOM 조회(currentScreen) 없이 0ms 즉시 종료
  if (e.isComposing || e.keyCode === 229) return;
  const key = e.key;
  const hasCmdOrCtrl = e.ctrlKey || e.metaKey;
  const isModShortcut = hasCmdOrCtrl && (key === 's' || key === 'S' || key === 'k' || key === 'K');
  if (!isModShortcut && key !== '/' && key !== 'Escape') return;
  if (!appState.currentUser) return;

  const screen = currentScreen();
  const target = e.target as HTMLElement | null;
  const isTypingInInput = Boolean(
    target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
  );

  // Ctrl+S / Cmd+S: 메모 작성·수정 모달에서 즉시 저장
  if (hasCmdOrCtrl && (key === 's' || key === 'S')) {
    if (screen === 'modal') {
      e.preventDefault();
      const saveBtn = $('btn-save') as HTMLButtonElement | null;
      if (saveBtn && !saveBtn.disabled) saveBtn.click();
    }
    return;
  }

  // Ctrl+K / Cmd+K: 검색창 즉시 열기 및 포커스
  if (hasCmdOrCtrl && (key === 'k' || key === 'K')) {
    if (screen === 'home' || screen === 'list' || screen === 'detail') {
      e.preventDefault();
      if (screen === 'list' && appState.currentCat) {
        appState.searchReturnTarget = { catId: appState.currentCat, tag: appState.currentTag };
        searchApi.openSearchWrapAndFocus('list');
      } else {
        if (screen !== 'home') {
          listDetailApi.stopListSubscription();
          showAppScreen('home');
        }
        appState.searchReturnTarget = null;
        searchApi.openSearchWrapAndFocus('home');
      }
    }
    return;
  }

  // '/' 키: 입력 중이 아닐 때 홈·목록 화면에서 검색창 열기
  if (key === '/' && !hasCmdOrCtrl && !e.altKey && !isTypingInInput) {
    if (screen === 'home' || screen === 'list') {
      e.preventDefault();
      if (screen === 'list' && appState.currentCat) {
        appState.searchReturnTarget = { catId: appState.currentCat, tag: appState.currentTag };
        searchApi.openSearchWrapAndFocus('list');
      } else {
        appState.searchReturnTarget = null;
        searchApi.openSearchWrapAndFocus('home');
      }
    }
    return;
  }

  // Esc: 모달 닫기 또는 상세 화면 뒤로가기
  // (네이티브 HTMLDialogElement가 열려 있는 경우에는 브라우저 고유 cancel/close 이벤트가 단독 처리하도록 중복 호출 방지)
  if (key === 'Escape') {
    const dialogId = DIALOG_SCREENS[screen];
    if (dialogId) {
      const dialogEl = $(dialogId);
      if (typeof HTMLDialogElement !== 'undefined' && dialogEl instanceof HTMLDialogElement) {
        return;
      }
    }
    if (screen === 'ai-config-modal') {
      e.preventDefault();
      searchApi.closeAiConfigModal();
    } else if (screen === 'pin-modal') {
      e.preventDefault();
      closePinModalByBack();
    } else if (screen === 'img-crop-modal' || screen === 'img-source-modal') {
      e.preventDefault();
      noteModalApi.closeImageSubModals();
    } else if (screen === 'img-viewer') {
      e.preventDefault();
      appState.closeImageViewer?.();
    } else if (screen === 'note-link-modal') {
      e.preventDefault();
      noteModalApi.closeNoteLinkModal();
    } else if (screen === 'modal') {
      e.preventDefault();
      noteModalApi.requestCloseModal(false);
    } else if (screen === 'del-modal') {
      e.preventDefault();
      closeDialog('del-modal');
    } else if (screen === 'detail') {
      e.preventDefault();
      listDetailApi.goBackFromDetail();
    } else if ((screen === 'home' || screen === 'list') && (searchApi.isSearchWrapOpen() || searchApi.isSearchVisibleOnHome())) {
      e.preventDefault();
      searchApi.exitSearchAndReturn();
    }
  }
});
