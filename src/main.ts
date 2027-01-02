import { appState, SearchIndexEntry } from './state';
import { initAuthListener, loginWithGoogle, logout } from './services/auth';
import {
  syncAiMetaFlagsToLocal,
  clearAiConfigLocalStorage,
} from './services/aiConfig';
import {
  CATEGORIES,
  getNoteCategories,
  getNoteTags,
  subscribeUserMeta,
  syncUserMetaCounts,
  subscribeAllNotes,
  syncMissingNoteBodiesForSearch,
  getSingleNote,
  updateNoteWithIndex,
  migrateLegacyTagsOnce,
  flushOfflineCategoryIndexes,
  fetchAllUserNotesForExport,
  importNotesFromBackupJson
} from './services/database';
import { showToast } from './utils/toast';
import { logIgnoredError } from './utils/logger';
import {
  stripMarkupForSearch,
  extractWikiLinks,
  linkFirstUnlinkedMention,
  escHtml,
  fmtDate,
  toMillis,
  clearFormatterTransientCaches,
  TITLE_WORD_SPLIT_RE
} from './utils/formatter';
import { invalidateBacklinkGraph, getBacklinksForNote, findUnlinkedMentionsForNote } from './services/backlinks';
import {
  initPinModal,
  scheduleInitialPinSetupCheck,
  clearPinMetaSyncState,
  clearPinVerifiedSession,
  applyPinDataFromUserMeta,
  closePinModalByBack,
  closePinModalSilently,
  verifyLockPinForNote,
  changeLockPinFlow
} from './ui/pinModal';
import {
  showAppScreen,
  showRootScreen,
  initPwaNavigation,
  syncNavigationHistory,
  currentScreen,
  getActiveAppScreen,
  LogicalNavState,
  registerServiceWorker
} from './pwa';
import { NoteIndexItem } from './types';
import {
  saveNotesToLocalDb,
  loadNotesFromLocalDb,
  clearNotesLocalDb,
  hydrateNoteBodiesFromLocalDb,
  getCachedPlainBodyLower,
  releaseNoteBodiesMemoryCache,
  removeNoteBodiesFromLocalDb,
  upsertNoteBodiesToLocalDb,
  pruneOrphanNoteBodies
} from './services/notesCache';
import { $, openDialog, closeDialog, isDialogOpen, setDialogHistorySyncHandler, renderUserBar, renderFoldersList } from './ui/dom';
import { initSearchModule, SearchModuleApi } from './ui/search';
import { initListDetailModule, ListDetailApi } from './ui/listDetail';
import { initNoteModalModule, NoteModalApi, NOTE_DRAFT_KEY, NOTE_EDIT_DRAFT_PREFIX } from './ui/noteModal';
import type { ChatbotModalApi } from './ui/chatbotModal';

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
let isNotesByIdDirty = true;
let persistCacheTimer: ReturnType<typeof setTimeout> | null = null;
let bgAllNotesTimer: ReturnType<typeof setTimeout> | null = null;
let bgHibernateTimer: ReturnType<typeof setTimeout> | null = null;
let autoMentionTimer: ReturnType<typeof setTimeout> | null = null;
let needsLockedEditorReauth = false;
let isLockedReauthInFlight = false;
let activeHomeQuickMode: 'recent' | null = null;
let hasReconciledMetaOnce = false;
let hasPrunedOrphanBodiesOnce = false;
let pendingAllNotesSubscription = false;
let hasNotesLoaded = false;

let lastCounts: Record<string, number> = {};
let lastMetaCounts: Record<string, number> | null = null;

let searchApi!: SearchModuleApi;
let listDetailApi!: ListDetailApi;
let noteModalApi!: NoteModalApi;
let chatbotApiRef: ChatbotModalApi | null = null;
let chatbotModulePromise: Promise<ChatbotModalApi> | null = null;

function getChatbot(): Promise<ChatbotModalApi> {
  if (chatbotApiRef) return Promise.resolve(chatbotApiRef);
  if (!chatbotModulePromise) {
    chatbotModulePromise = import('./ui/chatbotModal')
      .then(mod => {
        const api = mod.initChatbotModalModule({
          getAi,
          ensureSearchIndexReady,
          ensureAllNotesCache,
          warmFullBodySearchCache,
          releaseMemoryCaches: releaseTransientMemoryCaches,
          openAiConfigModal: () => searchApi.openAiConfigModal(),
          openNoteFromChatbot: async (noteId) => {
            listDetailApi.clearDetailHistory();
            await listDetailApi.openNoteById(noteId, 'chatbot', false);
          },
          openAddModal: (catId, prefillTitle, prefillBody) => noteModalApi.openAddModal(catId, prefillTitle, prefillBody),
        });
        chatbotApiRef = api;
        return api;
      })
      .catch(err => {
        chatbotModulePromise = null;
        throw err;
      });
  }
  return chatbotModulePromise;
}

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
    saveNotesToLocalDb(notes, appState.currentUser?.uid).catch(e => console.warn('IndexedDB 메모 인덱스 캐시 저장 실패:', e));
  }, 400);
}

function getSearchIndex(): SearchIndexEntry[] {
  if (isSearchIndexDirty || !Array.isArray(appState.searchIndex)) {
    const notes = appState.allNotesCache || [];
    // 메모리 폭주 방지: searchIndex에는 제목·200자 스니펫·키워드·태그 경량 문자열만 보관하고,
    // 200자 이후 전체 본문은 검색 시점에 getCachedPlainBodyLower(id)로 참조만 수행해 본문 2중 복제를 차단합니다.
    appState.searchIndex = notes.map(n => {
      const snipLower = n.locked ? '' : stripMarkupForSearch(n.snippet || '').toLowerCase();
      const titleLower = (n.title || '').toLowerCase();
      const summaryLower = n.locked ? '' : (n.summary || '').toLowerCase();
      const metaLower = `${n.keywords || ''} ${getNoteTags(n).join(' ')} ${summaryLower}`.toLowerCase();
      const keywordTokenSet = new Set<string>();
      if (n.keywords) {
        for (const rawTok of n.keywords.split(',')) {
          const tok = rawTok.trim().toLowerCase();
          if (tok) keywordTokenSet.add(tok);
        }
      }
      const titleWordSet = new Set<string>();
      if (titleLower) {
        for (const w of titleLower.split(TITLE_WORD_SPLIT_RE)) {
          if (w) titleWordSet.add(w);
        }
      }
      return {
        note: n,
        text: `${titleLower}\n${snipLower}\n${metaLower}`,
        titleLower,
        metaLower,
        keywordTokenSet,
        titleWordSet,
      };
    });
    isSearchIndexDirty = false;
  }
  return appState.searchIndex;
}

let bodySyncInFlight = false;
function warmFullBodySearchCache() {
  const uid = appState.currentUser?.uid;
  if (!uid) return;
  hydrateNoteBodiesFromLocalDb(uid)
    .then(hydrated => {
      if (hydrated) {
        const qSync = searchApi?.shouldSyncSearchOnCacheUpdate();
        if (qSync) searchApi.doSearch(qSync, true);
      }
      if (bodySyncInFlight) return false;
      bodySyncInFlight = true;
      return syncMissingNoteBodiesForSearch().finally(() => {
        bodySyncInFlight = false;
      });
    })
    .then(updated => {
      if (updated) {
        const qSync = searchApi?.shouldSyncSearchOnCacheUpdate();
        if (qSync) searchApi.doSearch(qSync, true);
      }
    })
    .catch(() => {});
}

function invalidateDerivedNoteCaches() {
  appState.searchIndex = null;
  isSearchIndexDirty = true;
  appState.notesByTitle = null;
  isNotesByTitleDirty = true;
  appState.notesById = null;
  isNotesByIdDirty = true;
  appState.sortedNotesByTitle = null;
  invalidateBacklinkGraph();
}

function syncCountsAndPersistCache(notes: NoteIndexItem[]) {
  lastCounts = computeCountsFromNotes(notes);
  try {
    localStorage.setItem('mynote_counts_cache', JSON.stringify(lastCounts));
  } catch (err) {
    logIgnoredError('countsCacheWrite', err);
  }
  applyCounts(lastCounts);
  schedulePersistSearchCache(notes);
}

let isImageViewerLoaded = false;

function releaseTransientMemoryCaches() {
  invalidateDerivedNoteCaches();
  clearFormatterTransientCaches();
  releaseNoteBodiesMemoryCache();
  listDetailApi?.releaseDetailMemoryCache();
  searchApi?.releaseSearchMemoryCache();
  if (isImageViewerLoaded && !isDialogOpen('img-viewer')) {
    import('./ui/imageViewerAssets').then(m => m.clearViewerAssetCaches()).catch(() => {});
  }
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

function getNotesById(): Map<string, NoteIndexItem> {
  if (isNotesByIdDirty || !(appState.notesById instanceof Map)) {
    const notes = appState.allNotesCache || [];
    const map = new Map<string, NoteIndexItem>();
    for (const n of notes) {
      if (n?.id) map.set(n.id, n);
    }
    appState.notesById = map;
    isNotesByIdDirty = false;
  }
  return appState.notesById;
}
appState.getNotesById = getNotesById;

function updateNotesCache(notes: NoteIndexItem[], persist = true) {
  hasNotesLoaded = true;
  isSearchIndexReady = true;
  appState.allNotesCache = notes;
  invalidateDerivedNoteCaches();

  if (persist) {
    schedulePersistSearchCache(notes);
  }

  noteModalApi?.refreshNoteLinkListIfOpen();
  listDetailApi?.syncListFromAllNotesCache(notes);
  syncHomeQuickPanelUI();

  const queryToSync = searchApi?.shouldSyncSearchOnCacheUpdate();
  if (queryToSync) {
    searchApi.doSearch(queryToSync, true);
  }
}

function getExpectedUidForLocalDb(): string | undefined {
  if (appState.currentUser?.uid) return appState.currentUser.uid;
  try {
    const raw = localStorage.getItem('mynote_user_cache');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (typeof parsed?.uid === 'string' && parsed.uid) return parsed.uid;
    }
  } catch {}
  return undefined;
}

function ensureSearchIndexReady(): boolean {
  if (isSearchIndexReady) return true;
  if (localDbLoadPromise) return false;

  const expectedUid = getExpectedUidForLocalDb();
  localDbLoadPromise = loadNotesFromLocalDb(expectedUid)
    .then(cachedNotes => {
      let notesToUse = cachedNotes;
      try {
        const rawLegacy = localStorage.getItem('mynote_search_cache');
        if (rawLegacy) {
          if (!notesToUse || notesToUse.length === 0) {
            const parsed = JSON.parse(rawLegacy);
            if (Array.isArray(parsed) && parsed.length > 0) {
              notesToUse = parsed;
              saveNotesToLocalDb(parsed, expectedUid).catch(() => {});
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
          } catch (err) {
            logIgnoredError('countsCacheWrite', err);
          }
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
      } catch (err) {
        logIgnoredError('countsCacheWrite', err);
      }
      applyCounts(exactCounts);
      reconcileUserMetaIfNeeded(exactCounts, notes.length);
      // 구버전 태그 유휴 시간 1회 영구 마이그레이션 및 고아 본문 캐시 자동 청소
      const runIdleMaintenance = () => {
        migrateLegacyTagsOnce(notes).catch(() => {});
        if (!hasPrunedOrphanBodiesOnce && appState.currentUser?.uid) {
          hasPrunedOrphanBodiesOnce = true;
          const validUnlocked = new Set<string>();
          for (const item of notes) {
            if (item?.id && !item.locked) validUnlocked.add(item.id);
          }
          pruneOrphanNoteBodies(appState.currentUser.uid, validUnlocked).catch(() => {});
        }
      };
      if ('requestIdleCallback' in window) {
        (window as any).requestIdleCallback(runIdleMaintenance, { timeout: 3000 });
      } else {
        setTimeout(runIdleMaintenance, 1200);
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
      syncAiMetaFlagsToLocal(rawMeta);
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
    } catch (err) {
      logIgnoredError('countsCacheWrite', err);
    }
    applyCounts(categoryCount);
  });
}

function clearAuthCache() {
  if (bgAllNotesTimer) {
    clearTimeout(bgAllNotesTimer);
    bgAllNotesTimer = null;
  }
  if (bgHibernateTimer) {
    clearTimeout(bgHibernateTimer);
    bgHibernateTimer = null;
  }
  if (persistCacheTimer) {
    clearTimeout(persistCacheTimer);
    persistCacheTimer = null;
  }
  if (autoMentionTimer) {
    clearTimeout(autoMentionTimer);
    autoMentionTimer = null;
  }
  dismissMentionSuggestBanner();
  noteModalApi?.clearDraftTimer();
  noteModalApi?.disposeDraftTimers();
  clearPinMetaSyncState(true);
  clearPinVerifiedSession();
  clearAiConfigLocalStorage();
  try {
    localStorage.removeItem('mynote_user_cache');
    localStorage.removeItem('mynote_counts_cache');
    localStorage.removeItem('mynote_search_cache');
    localStorage.removeItem('mynote_recent_searches_v1');
    localStorage.removeItem('mynote_pending_delete_v1');
    sessionStorage.removeItem('mynote_query_embed_cache_v1');
    localStorage.removeItem(NOTE_DRAFT_KEY);
    Object.keys(localStorage).forEach(k => {
      if (k.startsWith(NOTE_EDIT_DRAFT_PREFIX)) localStorage.removeItem(k);
    });
  } catch {}
  document.documentElement.classList.remove('has-cached-auth');
  chatbotApiRef?.clearChatbotSession();
  releaseTransientMemoryCaches();
  appState.allNotesCache = [];
  appState.isAllNotesComplete = false;
  appState.currentNote = null;
  appState.currentCat = null;
  appState.currentTag = null;
  appState.searchReturnTarget = null;
  appState.editingNoteId = null;
  appState.deleteTargetId = null;
  appState.existingImages = [];
  hasNotesLoaded = false;
  isSearchIndexReady = false;
  lastCounts = {};
  lastMetaCounts = null;
  activeHomeQuickMode = null;
  syncHomeQuickPanelUI();
  clearNotesLocalDb().catch(() => {});
  // 로그아웃 시 서비스 워커에 캐시된 메모 이미지도 즉시 파기하여 개인정보 잔류 방지
  if (typeof caches !== 'undefined') {
    caches.delete('mynote-images-v1').catch(() => {});
  }
  if (aiModulePromise) {
    aiModulePromise.then(ai => ai.clearAiLocalCache(true)).catch(() => {});
  } else if (typeof indexedDB !== 'undefined') {
    try { indexedDB.deleteDatabase('mynote_ai_vector_cache_db'); } catch (err) { logIgnoredError('vectorIdbDrop', err); }
  }
}

function stopAllSubscriptions() {
  if (bgAllNotesTimer) { clearTimeout(bgAllNotesTimer); bgAllNotesTimer = null; }
  if (bgHibernateTimer) { clearTimeout(bgHibernateTimer); bgHibernateTimer = null; }
  if (autoMentionTimer) { clearTimeout(autoMentionTimer); autoMentionTimer = null; }
  dismissMentionSuggestBanner();
  needsLockedEditorReauth = false;
  document.documentElement.classList.remove('pin-reauth-shield');
  if (notesUnsubscribe) { notesUnsubscribe(); notesUnsubscribe = null; }
  if (metaUnsubscribe) { metaUnsubscribe(); metaUnsubscribe = null; }
  listDetailApi?.stopListSubscription();
  listDetailApi?.clearDetailHistory();
  listDetailApi?.releaseDetailMemoryCache();
  releaseTransientMemoryCaches();
  appState.allNotesCache = [];
  appState.isAllNotesComplete = false;
  appState.currentNote = null;
  appState.currentCat = null;
  appState.currentTag = null;
  appState.searchReturnTarget = null;
  appState.editingNoteId = null;
  appState.deleteTargetId = null;
  appState.existingImages = [];
  hasNotesLoaded = false;
  isSearchIndexReady = false;
  lastCounts = {};
  lastMetaCounts = null;
  activeHomeQuickMode = null;
  pendingAllNotesSubscription = false;
  hasReconciledMetaOnce = false;
  hasPrunedOrphanBodiesOnce = false;
  const detailEl = $('detail-content');
  if (detailEl) detailEl.innerHTML = '';
  const listEl = $('list-content');
  if (listEl) listEl.innerHTML = '';
  const quickPanelEl = $('home-quick-panel');
  if (quickPanelEl) {
    quickPanelEl.style.display = 'none';
    quickPanelEl.innerHTML = '';
  }
  searchApi?.resetSearchUI();
  showAppScreen('home');
  closePinModalSilently();
  noteModalApi?.closeImageSubModals();
  noteModalApi?.closeModal(true);
  chatbotApiRef?.closeChatbotModal(false);
  chatbotApiRef?.clearChatbotSession();
  searchApi?.closeAiConfigModal();
  closeDialog('export-modal');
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
  openNoteById: (id, from, push) =>
    listDetailApi.openNoteById(id, from, push),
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
  openAddModal: (catId, prefillTitle) => noteModalApi.openAddModal(catId, prefillTitle),
  reopenChatbotModal: () => {
    return getChatbot()
      .then(api => api.openChatbotModal({ resume: true }))
      .catch(err => showToast('챗봇 열기 실패: ' + (err?.message || '오류')));
  },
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
      invalidateDerivedNoteCaches();
      syncCountsAndPersistCache(appState.allNotesCache);
      listDetailApi.syncListFromAllNotesCache(appState.allNotesCache, true);
    }
    syncHomeQuickPanelUI();
    searchApi.syncSearchResultOnNoteDeleted(noteId, detailFrom);
  },
  onCacheNoteRestored: (restoredIndexItem, restoredFullNote) => {
    if (appState.currentUser?.uid && restoredFullNote.id) {
      upsertNoteBodiesToLocalDb(appState.currentUser.uid, [
        {
          id: restoredFullNote.id,
          body: restoredFullNote.body || '',
          locked: !!restoredFullNote.locked,
          updatedMs: toMillis(restoredFullNote.updatedAt) || toMillis(restoredFullNote.createdAt) || Date.now(),
        },
      ]).catch(() => {});
    }
    if (Array.isArray(appState.allNotesCache)) {
      appState.allNotesCache = [
        restoredIndexItem,
        ...appState.allNotesCache.filter(n => n.id !== restoredIndexItem.id),
      ];
      invalidateDerivedNoteCaches();
      syncCountsAndPersistCache(appState.allNotesCache);
      listDetailApi.syncListFromAllNotesCache(appState.allNotesCache, true);
    }
    syncHomeQuickPanelUI();
  },
  onCacheNoteUpdated: (noteId, updated, detailFrom) => {
    handleCacheNoteUpdated(noteId, updated, detailFrom);
  },
  onInvalidateEmbeddingPipeline: (noteId) => noteModalApi.invalidateEmbeddingPipeline(noteId),
});

function handleCacheNoteCreated(newIndexItem: NoteIndexItem) {
  hasNotesLoaded = true;
  isSearchIndexReady = true;
  const base = Array.isArray(appState.allNotesCache) ? appState.allNotesCache : [];
  appState.allNotesCache = [newIndexItem, ...base.filter(n => n.id !== newIndexItem.id)];
  invalidateDerivedNoteCaches();
  syncCountsAndPersistCache(appState.allNotesCache);
  noteModalApi?.refreshNoteLinkListIfOpen();
  listDetailApi?.syncListFromAllNotesCache(appState.allNotesCache, true);
  syncHomeQuickPanelUI();

  const queryToSync = searchApi?.shouldSyncSearchOnCacheUpdate();
  if (queryToSync) {
    searchApi.doSearch(queryToSync, true);
  }

  // 제시안 1: 새 메모 저장 직후 기존 메모 본문에서 방금 만든 제목의 '숨은 언급'을 자동 감지하고 원클릭 연결 배너 표시
  if (!newIndexItem.locked && (newIndexItem.title || '').trim().length >= 2) {
    scheduleAutoMentionSuggestForNewNote(newIndexItem);
  }
}

let mentionBannerTimer: ReturnType<typeof setTimeout> | null = null;
function dismissMentionSuggestBanner() {
  if (mentionBannerTimer) {
    clearTimeout(mentionBannerTimer);
    mentionBannerTimer = null;
  }
  const existing = document.getElementById('mention-suggest-banner');
  if (existing) existing.remove();
}

function showMentionSuggestBanner(targetTitle: string, matchedNotes: NoteIndexItem[]) {
  dismissMentionSuggestBanner();
  if (matchedNotes.length === 0) return;

  const firstTitle = matchedNotes[0].title || '제목 없음';
  const countLabel = matchedNotes.length > 1
    ? `<b>"${escHtml(firstTitle)}"</b> 외 ${matchedNotes.length - 1}건`
    : `<b>"${escHtml(firstTitle)}"</b>`;

  const banner = document.createElement('div');
  banner.id = 'mention-suggest-banner';
  banner.setAttribute('role', 'status');
  banner.style.cssText =
    'position:fixed;left:50%;bottom:calc(72px + env(safe-area-inset-bottom, 0px));transform:translateX(-50%);' +
    'z-index:2600;max-width:min(92vw,460px);width:max-content;padding:11px 14px;border-radius:14px;' +
    'background:#1e293b;color:#fff;box-shadow:0 10px 30px rgba(15,23,42,0.35);' +
    'display:flex;align-items:center;gap:10px;font-size:12.5px;line-height:1.4;';
  banner.innerHTML =
    `<span style="flex:1;min-width:0">🔗 ${countLabel}에 <b>"${escHtml(targetTitle)}"</b> 언급이 있어요</span>` +
    `<button type="button" id="btn-mention-banner-link" style="padding:5px 11px;border-radius:9px;border:1px solid #818cf8;background:#4f46e5;color:#fff;font-weight:700;font-size:12px;cursor:pointer;white-space:nowrap;flex-shrink:0">연결하기</button>` +
    `<button type="button" id="btn-mention-banner-close" aria-label="닫기" style="border:none;background:transparent;color:#cbd5e1;font-size:16px;cursor:pointer;padding:0 2px;line-height:1;flex-shrink:0">✕</button>`;

  document.body.appendChild(banner);
  mentionBannerTimer = setTimeout(() => dismissMentionSuggestBanner(), 14000);

  const closeBtn = banner.querySelector('#btn-mention-banner-close') as HTMLButtonElement | null;
  if (closeBtn) closeBtn.onclick = () => dismissMentionSuggestBanner();

  const linkBtn = banner.querySelector('#btn-mention-banner-link') as HTMLButtonElement | null;
  if (linkBtn) {
    linkBtn.onclick = async () => {
      if (mentionBannerTimer) {
        clearTimeout(mentionBannerTimer);
        mentionBannerTimer = null;
      }
      linkBtn.disabled = true;
      linkBtn.textContent = '연결 중…';
      let linkedCount = 0;
      for (const mn of matchedNotes) {
        try {
          const full = await getSingleNote(mn.id);
          if (!full || full.locked || !full.body) continue;
          const res = linkFirstUnlinkedMention(full.body, targetTitle);
          if (!res.changed) continue;
          const saved = await updateNoteWithIndex(mn.id, { body: res.body }, full);
          handleCacheNoteUpdated(mn.id, { body: res.body, updatedAt: saved.updatedAt }, 'list');
          linkedCount++;
        } catch (err) {
          logIgnoredError('autoMentionLink', err);
        }
      }
      dismissMentionSuggestBanner();
      if (linkedCount > 0) {
        showToast(`🔗 ${linkedCount}건의 메모에 [[${targetTitle}]] 링크를 연결했어요`);
      } else {
        showToast('연결할 수 있는 언급을 찾지 못했어요');
      }
    };
  }
}

function scheduleAutoMentionSuggestForNewNote(newIndexItem: NoteIndexItem) {
  const uid = appState.currentUser?.uid;
  const targetTitle = (newIndexItem.title || '').trim();
  if (!uid || !newIndexItem.id || targetTitle.length < 2) return;

  if (autoMentionTimer) clearTimeout(autoMentionTimer);
  autoMentionTimer = setTimeout(async () => {
    autoMentionTimer = null;
    try {
      await hydrateNoteBodiesFromLocalDb(uid).catch(() => false);
      await syncMissingNoteBodiesForSearch().catch(() => false);
      if (appState.currentUser?.uid !== uid) return;
      const allNotes = appState.allNotesCache || [];
      const alreadyLinked = new Set(getBacklinksForNote(newIndexItem, allNotes).map(n => n.id));
      const mentions = await findUnlinkedMentionsForNote({
        targetId: newIndexItem.id,
        targetTitle,
        allNotes,
        alreadyLinkedIds: alreadyLinked,
        getBodyOrSnippet: (item) => {
          const plain = getCachedPlainBodyLower(item.id) || '';
          const snip = item.snippet || '';
          return plain && snip && !plain.includes(snip.slice(0, 40).toLowerCase())
            ? `${snip}\n${plain}`
            : (plain || snip);
        },
        limit: 5,
      });
      if (mentions.length > 0 && appState.currentUser?.uid === uid) {
        showMentionSuggestBanner(targetTitle, mentions.map(m => m.note));
      }
    } catch (err) {
      logIgnoredError('autoMentionSuggest', err);
    } finally {
      // 검색창·챗봇이 열려 있지 않다면 숨은 언급 스캔 직후 전체 본문 인메모리 캐시를 즉시 반납
      if (!searchApi?.isSearchWrapOpen() && !isDialogOpen('chatbot-modal')) {
        releaseNoteBodiesMemoryCache();
      }
    }
  }, 500);
}

function handleCacheNoteUpdated(
  noteId: string,
  updated: Partial<Omit<NoteIndexItem, 'tag'>> & { tag?: string | null; body?: string; locked?: boolean; title?: string },
  detailFrom: string
) {
  listDetailApi?.evictDetailCache(noteId);
  if (aiModulePromise) {
    aiModulePromise.then(ai => ai.invalidateRagBodyCache(noteId)).catch(() => {});
  }
  if (Array.isArray(appState.allNotesCache)) {
    const idx = appState.allNotesCache.findIndex(n => n.id === noteId);
    if (idx !== -1) {
      const prev = appState.allNotesCache[idx];
      appState.allNotesCache[idx] = {
        ...prev,
        title: updated.title ?? prev.title,
        category: updated.category ?? prev.category,
        categories: updated.categories ?? prev.categories,
        tag: updated.tag !== undefined ? (updated.tag || '') : prev.tag,
        tags: updated.tags ?? prev.tags,
        keywords: updated.keywords ?? prev.keywords,
        summary: updated.locked ? '' : (updated.summary ?? prev.summary),
        pinned: updated.pinned ?? prev.pinned,
        pinnedAt: updated.pinnedAt !== undefined ? updated.pinnedAt : prev.pinnedAt,
        updatedAt: updated.updatedAt !== undefined ? updated.updatedAt : prev.updatedAt,
        locked: updated.locked ?? prev.locked,
        snippet: updated.locked ? '' : (typeof updated.body === 'string' ? updated.body.substring(0, 200) : prev.snippet),
        links: updated.locked ? [] : (typeof updated.body === 'string' ? extractWikiLinks(updated.body) : prev.links),
      };
      invalidateDerivedNoteCaches();
      syncCountsAndPersistCache(appState.allNotesCache);
      listDetailApi?.syncListFromAllNotesCache(appState.allNotesCache, true);
    }
  }
  searchApi.syncSearchResultOnNoteUpdated(noteId, updated, detailFrom);
  syncHomeQuickPanelUI();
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
  openAiConfigModal: () => { searchApi.openAiConfigModal(); },
  onCacheNoteCreated: (newIndexItem) => {
    handleCacheNoteCreated(newIndexItem);
  },
  onCacheNoteUpdated: (noteId, updated, detailFrom) => {
    handleCacheNoteUpdated(noteId, updated, detailFrom);
  },
});

// ── 홈 화면: 최근 메모 바로가기 패널 & 빠른 새 메모(FAB) & 인앱 로컬 백업 내보내기
const btnHomeRecent = $('btn-home-recent') as HTMLButtonElement | null;
const homeQuickPanel = $('home-quick-panel') as HTMLElement | null;
const btnHomeQuickAdd = $('btn-home-quick-add') as HTMLButtonElement | null;

function syncHomeQuickPanelUI() {
  if (btnHomeRecent) {
    const isAct = activeHomeQuickMode === 'recent';
    btnHomeRecent.classList.toggle('active', isAct);
    btnHomeRecent.setAttribute('aria-expanded', String(isAct));
  }

  if (!homeQuickPanel) return;
  if (!activeHomeQuickMode || searchApi?.isSearchVisibleOnHome()) {
    homeQuickPanel.style.display = 'none';
    homeQuickPanel.innerHTML = '';
    return;
  }

  const allNotes = Array.isArray(appState.allNotesCache) ? appState.allNotesCache : [];
  const targetList = allNotes
    .filter(n => Boolean(n?.id))
    .slice()
    .sort((a, b) => {
      const bMs = Math.max(toMillis(b.updatedAt), toMillis(b.createdAt));
      const aMs = Math.max(toMillis(a.updatedAt), toMillis(a.createdAt));
      return bMs - aMs;
    })
    .slice(0, 8);

  const headLabel = `🕒 최근 작성·수정한 메모 (${targetList.length})`;

  if (targetList.length === 0) {
    homeQuickPanel.style.display = 'block';
    homeQuickPanel.innerHTML = `
      <div class="home-quick-panel-head">
        <span>${headLabel}</span>
        <button type="button" class="home-quick-close" data-close-quick="1">닫기 ✕</button>
      </div>
      <div style="padding:14px 8px;text-align:center;font-size:13px;color:var(--text-light)">
        ${!hasNotesLoaded ? '⏳ 메모 목록을 불러오는 중입니다...' : '표시할 최근 메모가 없어요'}
      </div>
    `;
    return;
  }

  const rowsHtml = targetList
    .map(n => {
      const cat = CATEGORIES[n.category];
      const catName = cat ? `${cat.icon} ${cat.name}` : '📝 메모';
      const dateStr = fmtDate(n.updatedAt || n.createdAt);
      return `<button type="button" class="home-quick-item" data-quick-note-id="${escHtml(n.id)}">
        <div class="home-quick-item-main">
          <div class="home-quick-item-title">${n.locked ? '🔒 ' : ''}${escHtml(n.title || '제목 없음')}</div>
          <div class="home-quick-item-sub">${escHtml(catName)}${dateStr ? ` · ${escHtml(dateStr)}` : ''}</div>
        </div>
        <span style="color:var(--text-light);font-size:15px" aria-hidden="true">${n.pinned ? '📌' : '›'}</span>
      </button>`;
    })
    .join('');

  homeQuickPanel.style.display = 'block';
  homeQuickPanel.innerHTML = `
    <div class="home-quick-panel-head">
      <span>${headLabel}</span>
      <button type="button" class="home-quick-close" data-close-quick="1">닫기 ✕</button>
    </div>
    <div>${rowsHtml}</div>
  `;
}

function toggleHomeQuickMode() {
  ensureSearchIndexReady();
  ensureAllNotesCache();
  activeHomeQuickMode = activeHomeQuickMode === 'recent' ? null : 'recent';
  syncHomeQuickPanelUI();
}

if (btnHomeRecent) btnHomeRecent.onclick = () => toggleHomeQuickMode();

if (homeQuickPanel) {
  homeQuickPanel.addEventListener('click', e => {
    const target = e.target as HTMLElement;
    if (target.closest('[data-close-quick]')) {
      activeHomeQuickMode = null;
      syncHomeQuickPanelUI();
      return;
    }
    const item = target.closest('[data-quick-note-id]') as HTMLElement | null;
    if (item?.dataset.quickNoteId) {
      if (searchApi.isSearchWrapOpen() || searchApi.isSearchVisibleOnHome()) {
        searchApi.closeSearchWrap();
      }
      listDetailApi.clearDetailHistory();
      listDetailApi.openNoteById(item.dataset.quickNoteId, 'home');
    }
  });
}

if (btnHomeQuickAdd) {
  btnHomeQuickAdd.onclick = () => {
    noteModalApi.openAddModal(null);
  };
}

// ── 홈 상단 & 검색 바: 내 메모 기반 멀티턴 AI 챗봇 (Personal RAG) 열기
const btnOpenChatbot = $('btn-open-chatbot');
const btnOpenChatbotFromSearch = $('btn-open-chatbot-from-search');

if (btnOpenChatbot) {
  btnOpenChatbot.onclick = () => {
    getChatbot()
      .then(api => api.openChatbotModal({ preferredCategoryId: null, resume: api.hasActiveChatHistory() }))
      .catch(err => showToast('AI 챗봇 로드 실패: ' + (err?.message || '오류')));
  };
}

if (btnOpenChatbotFromSearch) {
  btnOpenChatbotFromSearch.onclick = () => {
    const q = searchApi.getCurrentQuery();
    const scopedCat = appState.searchReturnTarget?.catId || appState.currentCat || null;
    getChatbot()
      .then(api =>
        api.openChatbotModal({
          initialQuery: q || undefined,
          preferredCategoryId: scopedCat,
          resume: !q && api.hasActiveChatHistory(),
        })
      )
      .catch(err => showToast('AI 챗봇 로드 실패: ' + (err?.message || '오류')));
  };
}

// ── 인앱 원클릭 로컬 백업 내보내기 (.json / .md) · 복원 (.json) · 잠금 PIN 변경
const btnOpenExport = $('btn-open-export');
const exportModal = $('export-modal');
const btnExportJson = $('btn-export-json') as HTMLButtonElement | null;
const btnExportMarkdown = $('btn-export-markdown') as HTMLButtonElement | null;
const btnImportJson = $('btn-import-json') as HTMLButtonElement | null;
const importJsonInput = $('import-json-input') as HTMLInputElement | null;
const btnChangePin = $('btn-change-pin') as HTMLButtonElement | null;
const btnExportCancel = $('btn-export-cancel');
const exportIncludeLockedCb = $('export-include-locked-cb') as HTMLInputElement | null;
let isExportBusy = false;

function downloadLocalTextFile(content: string, fileName: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    if (a.parentNode) a.parentNode.removeChild(a);
  }, 300);
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

async function handleLocalExport(format: 'json' | 'md') {
  if (isExportBusy) return;
  if (!appState.currentUser) {
    showToast('로그인 후 내보내기를 사용할 수 있어요');
    return;
  }
  const includeLocked = Boolean(exportIncludeLockedCb?.checked);
  closeDialog('export-modal');

  if (includeLocked) {
    const ok = await verifyLockPinForNote();
    if (!ok) {
      openDialog('export-modal');
      return;
    }
  }

  isExportBusy = true;
  showToast('메모 백업 파일을 준비하는 중... 📥');
  try {
    const notes = await fetchAllUserNotesForExport(includeLocked);
    if (notes.length === 0) {
      showToast('내보낼 메모가 없습니다');
      return;
    }
    const now = new Date();
    const dateStamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

    if (format === 'json') {
      const payload = {
        app: 'MyNote',
        version: '2.6',
        exportedAt: now.toISOString(),
        totalCount: notes.length,
        includeLocked,
        notes: notes.map(n => ({
          id: n.id,
          title: n.title,
          category: n.category,
          categories: getNoteCategories(n),
          tags: getNoteTags(n),
          keywords: n.keywords || '',
          summary: n.locked ? '' : (n.summary || ''),
          pinned: !!n.pinned,
          pinnedAtMs: toMillis(n.pinnedAt) || null,
          locked: !!n.locked,
          createdAtMs: toMillis(n.createdAt) || null,
          updatedAtMs: toMillis(n.updatedAt) || null,
          links: extractWikiLinks(n.body || ''),
          images: n.images || [],
          body: n.body || '',
        })),
      };
      downloadLocalTextFile(
        JSON.stringify(payload, null, 2),
        `mynote_backup_${dateStamp}.json`,
        'application/json;charset=utf-8'
      );
    } else {
      const lines: string[] = [
        `# MyNote 전체 메모 백업 (${dateStamp})`,
        ``,
        `- 총 메모 수: ${notes.length}건${includeLocked ? ' (잠금 메모 포함)' : ' (잠금 메모 제외)'}`,
        ``,
      ];
      const printedIds = new Set<string>();
      const pushNoteSection = (sectionTitle: string, sectionNotes: typeof notes) => {
        if (sectionNotes.length === 0) return;
        lines.push(`---`, ``, `## ${sectionTitle} (${sectionNotes.length})`, ``);
        for (const n of sectionNotes) {
          if (n.id) printedIds.add(n.id);
          const tags = getNoteTags(n).map(t => `#${t}`).join(' ');
          const dateStr = fmtDate(n.createdAt);
          lines.push(`### ${n.pinned ? '📌 ' : ''}${n.locked ? '🔒 ' : ''}${n.title || '제목 없음'}`);
          lines.push(`- 작성일: ${dateStr || '-'}${tags ? ` | 태그: ${tags}` : ''}${n.keywords ? ` | 키워드: ${n.keywords}` : ''}`);
          lines.push(``, n.body || '', ``);
        }
      };
      for (const [catId, catInfo] of Object.entries(CATEGORIES)) {
        const catNotes = notes.filter(n => (n.category || getNoteCategories(n)[0]) === catId);
        pushNoteSection(`${catInfo.icon} ${catInfo.name}`, catNotes);
      }
      // 구버전 카테고리 키 등으로 위 루프에서 빠진 미분류 메모도 한 건의 누락 없이 끝 섹션에 모두 출력
      const uncategorized = notes.filter(n => !n.id || !printedIds.has(n.id));
      pushNoteSection('📁 기타 / 미분류', uncategorized);
      downloadLocalTextFile(
        lines.join('\n'),
        `mynote_notes_${dateStamp}.md`,
        'text/markdown;charset=utf-8'
      );
    }
    showToast(`메모 ${notes.length}건을 파일로 저장했어요 ✅`);
  } catch (e: any) {
    showToast('백업 파일 생성 실패: ' + (e?.message || '오류'));
  } finally {
    isExportBusy = false;
  }
}

if (btnOpenExport) {
  btnOpenExport.onclick = () => {
    if (exportIncludeLockedCb) exportIncludeLockedCb.checked = false;
    openDialog('export-modal');
  };
}
if (btnExportCancel) btnExportCancel.onclick = () => closeDialog('export-modal');
if (btnExportJson) btnExportJson.onclick = () => handleLocalExport('json');
if (btnExportMarkdown) btnExportMarkdown.onclick = () => handleLocalExport('md');
if (btnImportJson && importJsonInput) {
  btnImportJson.onclick = () => {
    if (isExportBusy) return;
    if (!appState.currentUser) {
      showToast('로그인 후 백업 가져오기를 사용할 수 있어요');
      return;
    }
    importJsonInput.value = '';
    importJsonInput.click();
  };
  importJsonInput.onchange = async e => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    closeDialog('export-modal');
    isExportBusy = true;
    showToast('백업 JSON 파일을 분석하고 복원하는 중... 📤');
    try {
      const text = await file.text();
      importJsonInput.value = '';
      const res = await importNotesFromBackupJson(text);
      if (res.totalInFile === 0) {
        showToast('백업 파일에 복원할 메모가 없습니다');
      } else if (res.importedCount === 0) {
        showToast(`파일 내 ${res.totalInFile}건의 메모가 모두 이미 존재합니다 ✅`);
      } else {
        ensureAllNotesCache();
        showToast(
          `메모 ${res.importedCount}건을 복원했어요 ✅` +
            (res.skippedExistingCount > 0 ? ` (기존 ${res.skippedExistingCount}건 유지)` : '')
        );
      }
    } catch (err: any) {
      showToast('백업 가져오기 실패: ' + (err?.message || '파일 형식 오류'));
    } finally {
      importJsonInput.value = '';
      isExportBusy = false;
    }
  };
}
if (btnChangePin) {
  btnChangePin.onclick = async () => {
    closeDialog('export-modal');
    await changeLockPinFlow();
  };
}
if (exportModal) {
  exportModal.addEventListener('click', e => {
    if ((e.target as HTMLElement).id === 'export-modal') closeDialog('export-modal');
  });
}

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
    listDetailApi.resumeInterruptedDeletes().catch(() => {});
    flushOfflineCategoryIndexes().catch(() => {});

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

const handleSignOut = async () => {
  await listDetailApi.flushPendingDeleteImmediate().catch(() => {});
  stopAllSubscriptions();
  clearAuthCache();
  try {
    await logout();
  } catch (e: any) {
    showToast('로그아웃 실패: ' + (e?.message || '오류'));
  }
};
const btnLogout = $('btn-logout');
if (btnLogout) btnLogout.onclick = handleSignOut;
const btnDeniedSignout = $('btn-denied-signout');
if (btnDeniedSignout) btnDeniedSignout.onclick = handleSignOut;

// ── 이미지 뷰어 지연 로딩 & PIN 모달 초기화
const initViewerDeferred = () => {
  import('./ui/imageViewer')
    .then(m => {
      m.initImageViewer();
      isImageViewerLoaded = true;
    })
    .catch(console.warn);
};
if ('requestIdleCallback' in window) {
  (window as any).requestIdleCallback(initViewerDeferred, { timeout: 2000 });
} else {
  setTimeout(initViewerDeferred, 100);
}
initPinModal();

const TRACKED_DIALOG_IDS = [
  'note-modal',
  'note-link-modal',
  'pdf-insert-modal',
  'img-source-modal',
  'img-crop-modal',
  'img-viewer',
  'pdf-viewer-modal',
  'del-modal',
  'pin-modal',
  'ai-config-modal',
  'chatbot-modal',
  'export-modal',
] as const;

setDialogHistorySyncHandler(() => syncNavigationHistory());
for (const dlgId of TRACKED_DIALOG_IDS) {
  const dlgEl = $(dlgId);
  if (dlgEl) {
    dlgEl.addEventListener('close', () => {
      delete dlgEl.dataset.noHistorySync;
      syncNavigationHistory();
    });
  }
}

// ── PWA 다단계 뒤로가기 히스토리 스택 & 서비스 워커 등록
function computeLogicalNavState(): LogicalNavState {
  const baseScreen = getActiveAppScreen();
  const isSearchActive = Boolean(
    searchApi && (searchApi.isSearchWrapOpen() || searchApi.isSearchVisibleOnHome())
  );

  let baseState: LogicalNavState;
  if (baseScreen === 'home') {
    baseState = isSearchActive
      ? { step: 1, view: 'home-search' }
      : { step: 0, view: 'home' };
  } else if (baseScreen === 'list') {
    baseState = isSearchActive
      ? { step: 2, view: 'list-search' }
      : { step: 1, view: 'list' };
  } else {
    // 상세(detail) 화면: 진입 경로(홈 최근메모 / 하부메뉴 목록 / 홈 검색 / 하부메뉴 내 검색)와 위키·백링크 누적 깊이를 합산
    const from = listDetailApi ? listDetailApi.getDetailFrom() : 'list';
    const stackDepth = listDetailApi ? listDetailApi.getDetailHistoryDepth() : 0;
    if (from === 'chatbot') {
      // chatbot-modal이 (hasCat ? 2 : 1) 단계에 열려 있으므로 챗봇에서 연 상세 화면은 그보다 1단계 깊게 배치해
      // 뒤로가기 시 비제스처 pushState 없이 챗봇 모달로 매끄럽게 복귀
      const hasCat = Boolean(appState.currentCat && listDetailApi?.getListCatId() === appState.currentCat);
      baseState = {
        step: (hasCat ? 3 : 2) + stackDepth,
        view: `detail:chatbot:${stackDepth}`,
      };
    } else if (from === 'home') {
      baseState = { step: 1 + stackDepth, view: `detail:home:${stackDepth}` };
    } else if (from === 'search' && appState.searchReturnTarget) {
      baseState = { step: 3 + stackDepth, view: `detail:list-search:${stackDepth}` };
    } else {
      baseState = { step: 2 + stackDepth, view: `detail:${from}:${stackDepth}` };
    }
  }

  let openDialogCount = 0;
  for (const dlgId of TRACKED_DIALOG_IDS) {
    const dlgEl = $(dlgId);
    if (dlgEl && isDialogOpen(dlgEl) && !dlgEl.dataset.noHistorySync) {
      openDialogCount++;
    }
  }
  if (openDialogCount > 0) {
    return {
      step: baseState.step + openDialogCount,
      view: `${baseState.view}:dlg:${openDialogCount}`,
    };
  }
  return baseState;
}

function returnToHomeFromList() {
  appState.searchReturnTarget = null;
  appState.currentCat = null;
  appState.currentTag = null;
  listDetailApi.clearDetailHistory();
  listDetailApi.stopListSubscription();
  searchApi.resetSearchUI();
  showAppScreen('home');
}

initPwaNavigation(
  (screen) => {
    if (screen === 'ai-config-modal') {
      searchApi.closeAiConfigModal();
      return;
    }
    if (screen === 'chatbot-modal') {
      chatbotApiRef?.closeChatbotModal(false);
      return;
    }
    if (screen === 'export-modal') {
      closeDialog('export-modal');
      return;
    }
    if (screen === 'pin-modal') {
      closePinModalByBack();
      return;
    }
    if (screen === 'img-crop-modal' || screen === 'img-source-modal') {
      noteModalApi.closeImageSubModals();
      return;
    }
    if (screen === 'img-viewer') {
      appState.closeImageViewer?.();
      return;
    }
    if (screen === 'pdf-viewer-modal') {
      listDetailApi.closePdfViewerModal();
      return;
    }
    if (screen === 'pdf-insert-modal') {
      noteModalApi.closePdfInsertModal();
      return;
    }
    if (screen === 'note-link-modal') {
      noteModalApi.closeNoteLinkModal();
      return;
    }
    if (screen === 'modal') {
      noteModalApi.requestCloseModal(false);
      return;
    }
    if (screen === 'del-modal') {
      closeDialog(screen);
      return;
    }
    if (screen === 'detail') {
      return listDetailApi.goBackFromDetail();
    }
    if (screen === 'home') {
      if (searchApi.isSearchVisibleOnHome() || searchApi.isSearchWrapOpen()) {
        searchApi.exitSearchAndReturn();
        return;
      }
      return;
    }
    if (screen === 'list') {
      if (searchApi.isSearchVisibleOnHome() || searchApi.isSearchWrapOpen()) {
        searchApi.exitSearchAndReturn();
        return;
      }
      returnToHomeFromList();
      return;
    }
  },
  computeLogicalNavState
);

registerServiceWorker();

// ── 모바일 백그라운드 전환 시 임시 메모리 반납 · 잠금 메모 자동 보호 · 리스너 절전 & 포그라운드 복귀
const BG_LISTENER_HIBERNATE_MS = 60_000;

const handleForegroundResume = () => {
  if (document.visibilityState === 'hidden') {
    // 1) 앱이 백그라운드로 내려갈 때 검색/벡터/상세 임시 RAM 캐시를 반납해 모바일 OS 강제 종료(OOM) 예방
    releaseTransientMemoryCaches();

    // 2) 잠긴 메모가 열려 있던 경우 타인 노출을 즉시 차단
    if (noteModalApi.isLockedEditorOpen()) {
      if (!noteModalApi.isEditorDirty()) {
        noteModalApi.closeModal(true);
      } else {
        needsLockedEditorReauth = true;
        document.documentElement.classList.add('pin-reauth-shield');
      }
    }
    listDetailApi.closePdfViewerModal();
    listDetailApi.protectLockedDetailOnBackground();

    // 3) 백그라운드 상태가 60초 이상 지속되면 다중 실시간 Firestore 리스너를 일시 절전하여 배터리·RAM 보호
    if (bgHibernateTimer) clearTimeout(bgHibernateTimer);
    bgHibernateTimer = setTimeout(() => {
      bgHibernateTimer = null;
      if (document.visibilityState === 'hidden') {
        if (notesUnsubscribe) {
          notesUnsubscribe();
          notesUnsubscribe = null;
        }
        listDetailApi.stopListSubscription();
      }
    }, BG_LISTENER_HIBERNATE_MS);
    return;
  }

  if (document.visibilityState === 'visible') {
    if (bgHibernateTimer) {
      clearTimeout(bgHibernateTimer);
      bgHibernateTimer = null;
    }

    if (needsLockedEditorReauth && !isLockedReauthInFlight) {
      isLockedReauthInFlight = true;
      verifyLockPinForNote({ syncHistory: false })
        .then(ok => {
          needsLockedEditorReauth = false;
          document.documentElement.classList.remove('pin-reauth-shield');
          if (!ok) {
            noteModalApi.closeModal(false);
            listDetailApi.closePdfViewerModal();
    listDetailApi.protectLockedDetailOnBackground();
          }
        })
        .catch(() => {
          needsLockedEditorReauth = false;
          document.documentElement.classList.remove('pin-reauth-shield');
          noteModalApi.closeModal(false);
          listDetailApi.closePdfViewerModal();
    listDetailApi.protectLockedDetailOnBackground();
        })
        .finally(() => {
          isLockedReauthInFlight = false;
        });
    }

    if (appState.currentUser) {
      flushOfflineCategoryIndexes().catch(() => {});
      ensureAllNotesCache();
      if (currentScreen() === 'list' && appState.currentCat) {
        if (listDetailApi.getListNotesCache().length === 0 || !listDetailApi.hasActiveListSubscription()) {
          listDetailApi.loadList(appState.currentCat, true);
        }
      }
    }
  }
};
document.addEventListener('visibilitychange', handleForegroundResume);
window.addEventListener('pageshow', handleForegroundResume);
window.addEventListener('online', () => {
  if (appState.currentUser) {
    flushOfflineCategoryIndexes().catch(() => {});
    ensureAllNotesCache();
    if (currentScreen() === 'list' && appState.currentCat) {
      listDetailApi.loadList(appState.currentCat, true);
    }
  }
});

// ── PC 사용자를 위한 전역 키보드 단축키 (Ctrl+S 저장, Ctrl+K 또는 / 검색, Esc 닫기/뒤로가기)
const DIALOG_SCREENS: Record<string, string> = {
  'ai-config-modal': 'ai-config-modal',
  'chatbot-modal': 'chatbot-modal',
  'export-modal': 'export-modal',
  'pin-modal': 'pin-modal',
  'img-crop-modal': 'img-crop-modal',
  'img-source-modal': 'img-source-modal',
  'img-viewer': 'img-viewer',
  'pdf-viewer-modal': 'pdf-viewer-modal',
  'pdf-insert-modal': 'pdf-insert-modal',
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
          appState.currentCat = null;
          appState.currentTag = null;
          listDetailApi.clearDetailHistory();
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
    } else if (screen === 'chatbot-modal') {
      e.preventDefault();
      chatbotApiRef?.closeChatbotModal(false);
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
    } else if (screen === 'list' && !isTypingInInput) {
      e.preventDefault();
      returnToHomeFromList();
    }
  }
});
