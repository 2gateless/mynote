import { appState, SearchIndexEntry } from '../state';
import { CATEGORIES, getNoteCategories, getNoteTags } from '../services/database';
import {
  escHtml,
  matchesSearchToken,
  parseMarkdownBody,
  toMillis,
  scoreKoreanTitleMatch,
  expandKoreanSearchQueryGroups,
  buildKwicSnippet
} from '../utils/formatter';
import { getCachedPlainBodyLower, isNoteBodiesMemoryHydrated } from '../services/notesCache';
import { showToast } from '../utils/toast';
import { currentScreen, showAppScreen, syncNavigationHistory } from '../pwa';
import { NoteIndexItem } from '../types';
import { $, openDialog, closeDialog } from './dom';
import { requestVerifiedPin } from './pinModal';

export interface SearchModuleDeps {
  getAi: () => Promise<typeof import('../services/ai')>;
  ensureSearchIndexReady: () => boolean;
  ensureAllNotesCache: () => void;
  warmFullBodySearchCache?: () => void;
  releaseSearchMemoryCaches?: () => void;
  getSearchIndex: () => SearchIndexEntry[];
  isNotesLoaded: () => boolean;
  openNoteById: (
    noteId: string,
    from: string,
    pushCurrentToHistory?: boolean
  ) => Promise<void>;
  setDetailFrom: (from: string) => void;
  clearDetailHistory: () => void;
  setSavedSearchScrollY: (y: number) => void;
  getSavedSearchScrollY: () => number;
}

export interface SearchModuleApi {
  resetSearchUI: () => void;
  releaseSearchMemoryCache: () => void;
  openAiConfigModal: () => Promise<void>;
  closeAiConfigModal: () => void;
  doSearch: (keyword: string, fromCacheSync?: boolean) => void;
  getCurrentQuery: () => string;
  restoreSearchScreenIfHasContent: () => boolean;
  isSearchVisibleOnHome: () => boolean;
  isSearchWrapOpen: () => boolean;
  openSearchWrapAndFocus: (mode?: 'home' | 'list') => void;
  closeSearchWrap: () => void;
  exitSearchAndReturn: () => void;
  shouldSyncSearchOnCacheUpdate: () => string | null;
  syncSearchResultOnNoteUpdated: (
    noteId: string,
    updated: Partial<Omit<NoteIndexItem, 'tag'>> & { tag?: string | null; body?: string; locked?: boolean; title?: string },
    detailFrom: string
  ) => void;
  syncSearchResultOnNoteDeleted: (noteId: string, detailFrom: string) => void;
}

/**
 * 모바일(Android/iOS) 가상 키보드에서 한글 조합 중 Enter 또는 blur가 발생할 때
 * 마지막 완성형 음절(예: '나무' -> '나무무')이 한 번에 중복 삽입되는 현상인지 판별.
 */
function isMobileImeTrailingDuplicate(newRaw: string, prevRaw: string, inputType?: string): boolean {
  if (!prevRaw || inputType === 'insertFromPaste') return false;
  if (newRaw.length !== prevRaw.length + 1) return false;
  const lastChar = prevRaw.slice(-1);
  if (!/[가-힣]/.test(lastChar)) return false;
  return newRaw === prevRaw + lastChar;
}

/**
 * 쉼표(,)로 구분된 keywords 문자열에 검색 토큰과 정확히 일치하는 단독 키워드가 있는지 판별합니다.
 * 예: keywords="청도반시, 감, 홍시", variantLower="감" -> true / keywords="단감, 홍시" -> false
 */
export function hasExactKeywordToken(keywords: string | undefined | null, variantLower: string): boolean {
  if (!keywords || !variantLower) return false;
  const target = variantLower.trim().toLowerCase();
  if (!target) return false;
  return keywords
    .split(',')
    .some(tok => tok.trim().toLowerCase() === target);
}

/**
 * 메모 제목을 공백·구두점 기준으로 분리했을 때 검색 토큰과 정확히 일치하는 단독 어절이 있는지 판별합니다.
 * 예: titleLower="청도 감 고르는 법", variantLower="감" -> true / titleLower="감기약 복용법" -> false
 */
export function hasExactTitleWord(title: string, variantLower: string): boolean {
  if (!title || !variantLower) return false;
  const target = variantLower.trim().toLowerCase();
  if (!target) return false;
  return title
    .toLowerCase()
    .split(/[\s,.;:!?()\[\]{}"'“”‘’/·\-—–_+|&~*#@<>=、「」『』《》【】〈〉]+/)
    .some(word => word === target);
}

export function initSearchModule(deps: SearchModuleDeps): SearchModuleApi {
  const searchInput = $('search-input') as HTMLInputElement | null;
  const searchClear = $('search-clear') as HTMLElement | null;
  const searchResults = $('search-results') as HTMLElement | null;
  const searchWrap = $('search-wrap') as HTMLElement | null;
  const btnToggleSearch = $('btn-toggle-search');
  const aiRagContainer = $('ai-rag-container') as HTMLElement | null;
  const btnAiSearch = $('btn-ai-search') as HTMLButtonElement | null;
  const btnOpenAiConfig = $('btn-open-ai-config') as HTMLButtonElement | null;
  const aiConfigModal = $('ai-config-modal') as HTMLElement | null;
  const aiApiKeyInput = $('ai-api-key-input') as HTMLInputElement | null;
  const aiProxyUrlInput = $('ai-proxy-url-input') as HTMLInputElement | null;
  const aiSyncCloudCb = $('ai-sync-cloud-cb') as HTMLInputElement | null;
  const btnBackfillEmbeddings = $('btn-backfill-embeddings') as HTMLButtonElement | null;
  const aiBackfillStatus = $('ai-backfill-status') as HTMLElement | null;

  let searchTimeout: ReturnType<typeof setTimeout> | null = null;
  let lastSearchedQuery = '';
  let isAiSearchActive = false;
  let lastRenderedSearchSignature = '';
  let isSelectingSearchResult = false;
  let isPointerDownOnSearchResults = false;
  let lastValidSearchInputRaw = '';
  let imeEnterLockedRaw: string | null = null;
  let imeEnterLockUntil = 0;
  let lastEnterHandledAt = 0;
  let aiSearchSessionToken = 0;
  let activeAiAbortController: AbortController | null = null;

  function resetAiSearchButton() {
    if (btnAiSearch) {
      btnAiSearch.disabled = false;
      btnAiSearch.innerHTML = '<span>✨</span><span>AI 의미 검색</span>';
    }
  }

  function abortActiveAiSearch() {
    aiSearchSessionToken++;
    if (activeAiAbortController) {
      activeAiAbortController.abort();
      activeAiAbortController = null;
    }
  }

  function mountSearchPanelTo(target: 'home' | 'list') {
    const parent = target === 'list' ? $('screen-list') : $('screen-home');
    const anchor = target === 'list' ? $('list-content') : $('folders-meta-header');
    if (parent && anchor && anchor.parentNode === parent) {
      if (searchWrap && searchWrap.parentNode !== parent) {
        parent.insertBefore(searchWrap, anchor);
      }
      if (aiRagContainer && aiRagContainer.parentNode !== parent) {
        parent.insertBefore(aiRagContainer, anchor);
      }
      if (searchResults && searchResults.parentNode !== parent) {
        parent.insertBefore(searchResults, anchor);
      }
    }
    const listSearchBtn = $('btn-list-search');
    if (listSearchBtn) {
      const isOpenInList = target === 'list' && Boolean(searchWrap && searchWrap.style.display !== 'none');
      listSearchBtn.classList.toggle('active', isOpenInList);
    }
  }

  function setHomeListVisible(visible: boolean) {
    const fl = $('folders-list');
    const mh = $('folders-meta-header');
    const lc = $('list-content');
    const qp = $('home-quick-panel');
    const fab = $('btn-home-quick-add');
    if (appState.searchReturnTarget) {
      if (lc) lc.style.display = visible ? '' : 'none';
      if (fl) fl.style.display = '';
      if (mh) mh.style.display = '';
      if (fab) fab.style.display = '';
    } else {
      if (lc) lc.style.display = '';
      if (fl) fl.style.display = visible ? '' : 'none';
      if (mh) mh.style.display = visible ? '' : 'none';
      if (fab) fab.style.display = visible ? '' : 'none';
      if (!visible && qp) qp.style.display = 'none';
    }
  }

  function releaseSearchMemoryCache() {
    lastKeywordResults = [];
    lastKeywordTerms = [];
    lastKeywordShownCount = 0;
    pendingRagContext = null;
  }

  function resetSearchUI() {
    abortActiveAiSearch();
    resetAiSearchButton();
    releaseSearchMemoryCache();
    deps.setSavedSearchScrollY(0);
    deps.clearDetailHistory();
    if (searchTimeout) clearTimeout(searchTimeout);
    lastSearchedQuery = '';
    lastValidSearchInputRaw = '';
    imeEnterLockedRaw = null;
    imeEnterLockUntil = 0;
    isAiSearchActive = false;
    pendingRagContext = null;
    lastKeywordResults = [];
    lastKeywordTerms = [];
    lastKeywordShownCount = 0;
    lastRenderedSearchSignature = '';
    isSelectingSearchResult = false;
    isPointerDownOnSearchResults = false;
    if (searchInput) searchInput.value = '';
    if (searchClear) searchClear.style.display = 'none';
    if (aiRagContainer) {
      aiRagContainer.style.display = 'none';
      aiRagContainer.innerHTML = '';
    }
    if (searchResults) {
      searchResults.style.display = 'none';
      searchResults.innerHTML = '';
    }
    renderRecentSearchBar(searchWrap ? searchWrap.style.display !== 'none' : false);
    setHomeListVisible(true);
  }

  function syncSearchInputPlaceholder() {
    if (!searchInput) return;
    const catId = appState.searchReturnTarget?.catId;
    const cat = catId ? CATEGORIES[catId] : null;
    searchInput.placeholder = cat
      ? `${cat.icon} ${cat.name} 내 키워드 검색 또는 AI 질문`
      : '키워드 검색 또는 AI에게 자연어로 질문하세요';
  }

  function getSearchExitLabel(): string {
    return appState.searchReturnTarget ? '← 돌아가기' : '🏠 홈으로';
  }

  function exitSearchAndReturn() {
    const ret = appState.searchReturnTarget;
    appState.searchReturnTarget = null;
    if (searchWrap) searchWrap.style.display = 'none';
    resetSearchUI();
    deps.releaseSearchMemoryCaches?.();
    syncSearchInputPlaceholder();
    mountSearchPanelTo('home');
    if (ret && ret.catId) {
      const lc = $('list-content');
      if (lc) lc.style.display = '';
      if (currentScreen() === 'list' && appState.currentCat === ret.catId && appState.currentTag === ret.tag) {
        showAppScreen('list');
      } else if (appState.openList) {
        appState.openList(ret.catId, ret.tag);
      }
    } else {
      showAppScreen('home');
    }
  }

  function lockAndBlurSearchInput(lockedRaw: string) {
    imeEnterLockedRaw = lockedRaw;
    imeEnterLockUntil = Date.now() + 500;
    if (searchInput && searchInput.value !== lockedRaw) {
      searchInput.value = lockedRaw;
    }
    setTimeout(() => {
      if (!searchInput) return;
      if (imeEnterLockedRaw !== null && searchInput.value !== imeEnterLockedRaw) {
        searchInput.value = imeEnterLockedRaw;
      }
      searchInput.blur();
      if (imeEnterLockedRaw !== null && searchInput.value !== imeEnterLockedRaw) {
        searchInput.value = imeEnterLockedRaw;
      }
    }, 25);
  }

  async function openAiConfigModal() {
    if (!aiConfigModal) return;
    const ai = await deps.getAi();
    if (!ai.hasAiCredentials() && ai.hasPendingCloudEncryptedAiConfig()) {
      await ai.syncAiConfigFromUserMeta(() =>
        requestVerifiedPin(
          'AI 설정 복호화',
          '클라우드에 암호화된 API 키를 불러오려면 4자리 암호를 입력해주세요'
        )
      );
    }
    if (aiApiKeyInput) aiApiKeyInput.value = ai.getGeminiApiKey();
    if (aiProxyUrlInput) aiProxyUrlInput.value = ai.getAiProxyUrl();
    if (aiSyncCloudCb) aiSyncCloudCb.checked = ai.isAiCloudSyncEnabled();
    openDialog(aiConfigModal);
  }

  function closeAiConfigModal() {
    closeDialog(aiConfigModal);
  }

  const AI_AUTO_RAG_KEY = 'mynote_ai_auto_rag_v1';
  const RECENT_SEARCH_STORAGE_KEY = 'mynote_recent_searches_v1';
  const MAX_RECENT_SEARCHES = 8;
  const searchRecentBar = $('search-recent-bar');
  let pendingRagContext: { queryText: string; results: any[]; token: number } | null = null;

  function loadRecentSearches(): string[] {
    try {
      const raw = localStorage.getItem(RECENT_SEARCH_STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed)
        ? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, MAX_RECENT_SEARCHES)
        : [];
    } catch {
      return [];
    }
  }

  function recordRecentSearchQuery(query: string) {
    const q = (query || '').trim();
    // 단독 자음/모음(예: ㄱ, ㅏ)이나 1글자 영문은 제외하되, 완성형 한글 1글자 명사(예: 감, 책, 꽃)는 저장 허용
    if (q.length < 2 && !/^[가-힣]$/.test(q)) return;
    try {
      const prev = loadRecentSearches().filter(item => item.toLowerCase() !== q.toLowerCase());
      const next = [q, ...prev].slice(0, MAX_RECENT_SEARCHES);
      localStorage.setItem(RECENT_SEARCH_STORAGE_KEY, JSON.stringify(next));
    } catch {}
  }

  function clearRecentSearches() {
    try {
      localStorage.removeItem(RECENT_SEARCH_STORAGE_KEY);
    } catch {}
    renderRecentSearchBar(false);
  }

  function renderRecentSearchBar(visible: boolean) {
    if (!searchRecentBar) return;
    if (!visible || (searchInput && searchInput.value.trim().length > 0)) {
      searchRecentBar.style.display = 'none';
      searchRecentBar.innerHTML = '';
      return;
    }
    const items = loadRecentSearches();
    if (items.length === 0) {
      searchRecentBar.style.display = 'none';
      searchRecentBar.innerHTML = '';
      return;
    }
    searchRecentBar.style.display = 'flex';
    searchRecentBar.innerHTML =
      `<span class="search-recent-label">최근 검색</span>` +
      items
        .map(
          q =>
            `<button type="button" class="search-recent-chip" data-recent-query="${escHtml(q)}">${escHtml(q)}</button>`
        )
        .join('') +
      `<button type="button" class="search-recent-clear-all" data-clear-recent="1">지우기</button>`;
  }

  if (searchRecentBar) {
    searchRecentBar.addEventListener('click', e => {
      const target = e.target as HTMLElement;
      if (target.closest('[data-clear-recent]')) {
        clearRecentSearches();
        return;
      }
      const chip = target.closest('[data-recent-query]') as HTMLElement | null;
      const q = chip?.dataset.recentQuery;
      if (q && searchInput) {
        searchInput.value = q;
        lastValidSearchInputRaw = q;
        if (searchClear) searchClear.style.display = 'block';
        renderRecentSearchBar(false);
        deps.ensureSearchIndexReady();
        deps.ensureAllNotesCache();
        doSearch(q);
      }
    });
  }

  function getAutoRagEnabled(): boolean {
    try {
      return localStorage.getItem(AI_AUTO_RAG_KEY) === '1';
    } catch {
      return false;
    }
  }

  function setAutoRagEnabled(enabled: boolean) {
    try {
      localStorage.setItem(AI_AUTO_RAG_KEY, enabled ? '1' : '0');
    } catch {}
  }

  async function runRagAnswerForContext(
    queryText: string,
    results: any[],
    token: number,
    existingSignal?: AbortSignal
  ) {
    const ai = await deps.getAi();
    let localAbortController: AbortController | null = null;
    let signal = existingSignal;
    if (!signal) {
      localAbortController = new AbortController();
      activeAiAbortController = localAbortController;
      signal = localAbortController.signal;
    }

    const initialUnlockedCount = Math.min(4, results.filter(r => !r.note.locked).length);
    if (aiRagContainer) {
      aiRagContainer.style.display = 'block';
      aiRagContainer.innerHTML = `
        <div class="ai-rag-card">
          <div class="ai-rag-header">
            <div class="ai-rag-title"><span>🤖</span><span>AI 종합 및 추론 답변</span></div>
            <label class="ai-auto-rag-toggle" title="체크 시 검색마다 AI 종합 답변을 자동으로 바로 생성합니다">
              <input type="checkbox" id="cb-ai-auto-rag"${getAutoRagEnabled() ? ' checked' : ''}>
              <span>자동 요약</span>
            </label>
          </div>
          <div class="ai-rag-body" id="ai-rag-stream-body" style="color:var(--text-light)">
            ✍️ 상위 ${initialUnlockedCount}개 메모를 바탕으로 핵심 답변을 작성 중입니다...
          </div>
        </div>
      `;
    }

    try {
      // 최대 500ms까지만 긴 메모 본문을 보충 조회하여 AI 스트리밍 시작 지연 최소화
      await ai.hydrateTopSearchResults(results, signal, 500);
      if (token !== aiSearchSessionToken || signal.aborted) return;

      const unlockedRefs = results.filter(r => !r.note.locked && r.note.id).slice(0, 4);
      const unlockedRefCount = unlockedRefs.length;

      let lastStreamRenderAt = 0;
      let streamRenderPending = false;
      let streamRenderTimer: ReturnType<typeof setTimeout> | null = null;
      let latestStreamText = '';

      const renderStreamBody = async (markdownText: string) => {
        if (token !== aiSearchSessionToken || signal.aborted) return;
        const cleanPartial = markdownText.replace(/!\[[^\]]*\]\([^)]*\)/g, '').trim();
        if (!cleanPartial) return;
        const html = await parseMarkdownBody(cleanPartial);
        if (token !== aiSearchSessionToken || signal.aborted) return;
        const streamBodyEl = $('ai-rag-stream-body');
        if (streamBodyEl) {
          streamBodyEl.style.color = '';
          streamBodyEl.innerHTML = html;
        }
      };

      let answerMarkdown: string;
      try {
        answerMarkdown = await ai.generateRagAnswerStream(
          queryText,
          results,
          (accumulated) => {
            if (token !== aiSearchSessionToken || signal.aborted) return;
            latestStreamText = accumulated;
            const now = Date.now();
            if (!streamRenderPending && now - lastStreamRenderAt >= 110) {
              lastStreamRenderAt = now;
              renderStreamBody(accumulated).catch(() => {});
            } else if (!streamRenderPending) {
              streamRenderPending = true;
              streamRenderTimer = setTimeout(() => {
                streamRenderTimer = null;
                streamRenderPending = false;
                lastStreamRenderAt = Date.now();
                if (latestStreamText) renderStreamBody(latestStreamText).catch(() => {});
              }, 110);
            }
          },
          signal
        );
      } finally {
        if (streamRenderTimer) {
          clearTimeout(streamRenderTimer);
          streamRenderTimer = null;
        }
        streamRenderPending = false;
      }
      if (token !== aiSearchSessionToken || signal.aborted) return;

      const cleanAnswer = answerMarkdown.replace(/!\[[^\]]*\]\([^)]*\)/g, '').trim();
      const renderedHtml = await parseMarkdownBody(cleanAnswer);
      if (token !== aiSearchSessionToken || signal.aborted) return;

      if (aiRagContainer) {
        const sourcesHtml =
          unlockedRefs.length > 0
            ? `<div class="ai-rag-sources">
                <span style="font-size:11.5px;color:var(--text-light);font-weight:700">참조 메모:</span>
                ${unlockedRefs
                  .map(r => {
                    const c = CATEGORIES[r.note.category];
                    const icon = c ? c.icon : '📝';
                    return `<button type="button" class="ai-rag-source-chip" data-source-id="${escHtml(r.note.id)}"><span>${icon}</span><span>${escHtml(r.note.title || '제목 없음')}</span></button>`;
                  })
                  .join('')}
              </div>`
            : '';
        aiRagContainer.innerHTML = `
          <div class="ai-rag-card">
            <div class="ai-rag-header">
              <div class="ai-rag-title"><span>✨</span><span>AI 종합 및 추론 답변</span></div>
              <div style="display:flex;align-items:center;gap:8px">
                <span class="ai-rag-badge">참조 ${unlockedRefCount}건</span>
                <label class="ai-auto-rag-toggle" title="체크 시 검색마다 AI 종합 답변을 자동으로 바로 생성합니다">
                  <input type="checkbox" id="cb-ai-auto-rag"${getAutoRagEnabled() ? ' checked' : ''}>
                  <span>자동 요약</span>
                </label>
              </div>
            </div>
            <div class="ai-rag-body">${renderedHtml}${sourcesHtml}</div>
          </div>
        `;
      }
    } catch (e: any) {
      if (ai.isAbortError(e, signal) || token !== aiSearchSessionToken) return;
      if (aiRagContainer) {
        aiRagContainer.innerHTML = `
          <div class="ai-rag-card" style="border-color:var(--danger)">
            <div class="ai-rag-header">
              <div class="ai-rag-title" style="color:var(--danger)"><span>⚠️</span><span>AI 답변 생성 오류</span></div>
            </div>
            <div class="ai-rag-body" style="color:var(--danger)">${escHtml(e?.message || '알 수 없는 오류가 발생했습니다.')}</div>
          </div>
        `;
      }
    } finally {
      if (localAbortController && activeAiAbortController === localAbortController) {
        activeAiAbortController = null;
      }
    }
  }

  async function runAiSemanticSearch(rawQuery: string) {
    const queryText = rawQuery.trim();
    if (!queryText) {
      showToast('검색어나 질문을 입력해주세요');
      searchInput?.focus();
      return;
    }
    const ai = await deps.getAi();
    if (!ai.hasAiCredentials() && appState.currentUser) {
      await ai.syncAiConfigFromUserMeta(() =>
        requestVerifiedPin(
          'AI 설정 복호화',
          '클라우드에 암호화된 API 키를 불러오려면 4자리 암호를 입력해주세요'
        )
      );
    }
    if (!ai.hasAiCredentials()) {
      showToast('AI 검색을 위해 먼저 Gemini API 키를 설정해주세요 ✨');
      openAiConfigModal();
      return;
    }

    abortActiveAiSearch();
    const token = aiSearchSessionToken;
    const abortController = new AbortController();
    activeAiAbortController = abortController;
    const { signal } = abortController;
    const startedAt = performance.now();

    pendingRagContext = null;
    isAiSearchActive = true;
    lastSearchedQuery = queryText;
    recordRecentSearchQuery(queryText);
    renderRecentSearchBar(false);
    imeEnterLockedRaw = queryText;
    imeEnterLockUntil = Date.now() + 600;
    if (searchTimeout) clearTimeout(searchTimeout);
    setHomeListVisible(false);
    deps.ensureSearchIndexReady();
    deps.ensureAllNotesCache();

    if (btnAiSearch) {
      btnAiSearch.disabled = true;
      btnAiSearch.innerHTML = '<span>⚡</span><span>의미 검색 중...</span>';
    }

    // 0ms 점진적 렌더링: 화면을 비우지 않고 즉시 로컬 키워드 결과를 선(先) 표시한 뒤 시맨틱 점수로 재정렬
    if (searchResults && (searchResults.style.display === 'none' || !searchResults.querySelector('.search-result-item'))) {
      doSearch(queryText, true);
    }

    if (aiRagContainer) {
      aiRagContainer.style.display = 'block';
      aiRagContainer.innerHTML = `
        <div class="ai-rag-compact-status">
          <span>⚡</span>
          <span>의미 기반 하이브리드 정밀 분석 중...</span>
        </div>
      `;
    }

    try {
      const scopeCatId = appState.searchReturnTarget?.catId || null;
      const scopeCat = scopeCatId ? CATEGORIES[scopeCatId] : null;
      const scopeLabel = scopeCat ? `${scopeCat.icon} ${scopeCat.name} ` : '';

      // 1단계: 로컬 벡터(0ms 비블로킹) + 질문 임베딩으로 초고속 하이브리드 상위 메모 추출
      const { results, embeddedNotesCount } = await ai.semanticSearchNotes(queryText, 5, {
        skipHydration: true,
        categoryId: scopeCatId,
        signal
      });
      if (token !== aiSearchSessionToken || signal.aborted) return;

      const elapsedSec = Math.max(0.1, (performance.now() - startedAt) / 1000).toFixed(1);

      if (results.length === 0) {
        if (aiRagContainer) {
          aiRagContainer.innerHTML = `
            <div class="ai-rag-card">
              <div class="ai-rag-header">
                <div class="ai-rag-title"><span>✨</span><span>AI 검색 결과 안내</span></div>
              </div>
              <div class="ai-rag-body">
                ${embeddedNotesCount === 0
                  ? `${scopeLabel ? `<b>${escHtml(scopeLabel.trim())}</b> 메뉴에 ` : '아직 '}임베딩 벡터가 저장된 메모가 없습니다. <b>⚙️ AI 설정 → 기존 메모 일괄 임베딩 생성</b>을 먼저 실행하시거나 새 메모를 저장해 주세요.`
                  : `${scopeLabel ? `<b>${escHtml(scopeLabel.trim())}</b> 내에서 ` : ''}"<b>${escHtml(queryText)}</b>"와(과) 의미적으로 연관도가 높은 메모를 찾지 못했습니다.`}
              </div>
            </div>
          `;
        }
        if (searchResults) {
          searchResults.innerHTML = `<div class="search-no-result">🔍 ${scopeLabel ? `${escHtml(scopeLabel.trim())} 내 ` : ''}연관된 메모가 없어요</div>`;
        }
        return;
      }

      // 2단계: 하이브리드 검색 결과 카드를 즉시 렌더링
      const header = `<div style="display:flex;align-items:center;justify-content:space-between;padding:0 4px 10px">
        <span style="font-size:12px;color:#4338CA;font-weight:700">✨ ${scopeLabel ? `${escHtml(scopeLabel.trim())} · ` : ''}하이브리드 연관 상위 ${results.length}개 메모 · ${elapsedSec}초</span>
        <button id="search-home-btn" style="font-size:12px;padding:5px 12px;border-radius:8px;border:1.5px solid var(--border-color);background:transparent;color:var(--text);cursor:pointer;font-weight:600">${getSearchExitLabel()}</button>
      </div>`;

      const { highlightTerms } = expandKoreanSearchQueryGroups(queryText);
      const searchTokens = highlightTerms.length > 0
        ? highlightTerms
        : queryText.toLowerCase().split(/\s+/).filter(Boolean);
      const items = results.map(({ note, score, hasEmbedding, bestChunkText }) => {
        const noteCats = getNoteCategories(note);
        const catBadgesHtml = noteCats.map(cid => {
          const c = CATEGORIES[cid];
          return c ? `<span class="detail-cat-badge">${c.icon} ${escHtml(c.name)}</span>` : '';
        }).join('');
        const simPct = Math.round(score * 100);
        const simBadge = `<span class="ai-sim-badge">${hasEmbedding ? `🎯 관련도 ${simPct}%` : `키워드 매칭`}</span>`;
        const snippet = buildKwicSnippet(
          note.body || '',
          bestChunkText || (note.id ? getCachedPlainBodyLower(note.id) : undefined),
          searchTokens,
          145
        );
        const titleHtml = note.locked
          ? '🔒 ' + escHtml(note.title || '제목 없음')
          : escHtml(note.title || '제목 없음');
        const snippetHtml = note.locked
          ? '🔒 잠긴 메모입니다'
          : escHtml(snippet);

        return `<div class="search-result-item" data-id="${escHtml(note.id || '')}" data-cat="${escHtml(note.category)}" role="button" tabindex="0">
          <div class="search-result-title">${titleHtml}${simBadge}</div>
          ${catBadgesHtml}
          ${getNoteTags(note).map(t => `<span class="search-result-cat" style="background:var(--sky-dark);color:white;margin-left:4px">#${escHtml(t)}</span>`).join('')}
          <div class="search-result-body">${snippetHtml}</div>
        </div>`;
      }).join('');

      if (searchResults) {
        searchResults.style.display = 'block';
        searchResults.innerHTML = header + items;
      }

      // 하이브리드 메모 목록 추출이 끝났으므로 검색 버튼을 즉시 활성화
      if (token === aiSearchSessionToken) {
        resetAiSearchButton();
      }

      pendingRagContext = { queryText, results, token };
      const unlockedCount = Math.min(4, results.filter(r => !r.note.locked).length);

      // 3단계: '항상 자동 요약'이 켜져 있으면 즉시 RAG 답변 생성, 꺼져 있으면 초고속 1줄 요약 버튼 표시
      if (getAutoRagEnabled()) {
        await runRagAnswerForContext(queryText, results, token, signal);
      } else if (aiRagContainer) {
        aiRagContainer.innerHTML = `
          <div class="ai-rag-prompt-bar">
            <button type="button" class="btn-ai-rag-trigger" id="btn-run-rag-answer">
              <span>✨</span><span>AI 종합 답변 보기${unlockedCount > 0 ? ` (${unlockedCount}건)` : ''}</span>
            </button>
            <label class="ai-auto-rag-toggle" title="체크 시 검색마다 AI 종합 답변을 자동으로 바로 생성합니다">
              <input type="checkbox" id="cb-ai-auto-rag">
              <span>항상 자동 요약</span>
            </label>
          </div>
        `;
      }
    } catch (e: any) {
      if (ai.isAbortError(e, signal) || token !== aiSearchSessionToken) return;
      if (aiRagContainer) {
        aiRagContainer.innerHTML = `
          <div class="ai-rag-card" style="border-color:var(--danger)">
            <div class="ai-rag-header">
              <div class="ai-rag-title" style="color:var(--danger)"><span>⚠️</span><span>AI 검색 오류</span></div>
            </div>
            <div class="ai-rag-body" style="color:var(--danger)">${escHtml(e?.message || '알 수 없는 오류가 발생했습니다.')}</div>
          </div>
        `;
      }
    } finally {
      if (activeAiAbortController === abortController) {
        activeAiAbortController = null;
      }
      if (token === aiSearchSessionToken) {
        resetAiSearchButton();
      }
    }
  }

  const SEARCH_RENDER_LIMIT = 40;
  let lastKeywordResults: NoteIndexItem[] = [];
  let lastKeywordTerms: string[] = [];
  let lastKeywordRawQuery = '';
  let lastKeywordIsChoseong = false;
  let lastKeywordShownCount = 0;
  let keywordSortMode: 'relevance' | 'latest' = 'relevance';
  let keywordMetaOnly = false;

  function renderKeywordCardHtml(
    note: NoteIndexItem,
    keywords: string[],
    isChoseong = false,
    rawQuery = ''
  ): string {
    const noteCats = getNoteCategories(note);
    const catBadgesHtml = noteCats.map(cid => {
      const c = CATEGORIES[cid];
      return c ? `<span class="detail-cat-badge">${c.icon} ${escHtml(c.name)}</span>` : '';
    }).join('');
    const titleHtml = note.locked
      ? '🔒 ' + escHtml(note.title || '제목 없음')
      : escHtml(note.title || '제목 없음');
    const fullBodyLower = note.locked ? undefined : getCachedPlainBodyLower(note.id);
    const summaryText = !note.locked && typeof note.summary === 'string' ? note.summary.trim() : '';
    const summaryLower = summaryText.toLowerCase();
    const titleLower = (note.title || '').toLowerCase();
    // 요약이 있으면 검색 카드 미리보기로 우선 표시 (단, 검색어가 제목·요약에 없고 본문 깊숙한 곳에만 있을 때만 KWIC 유지)
    const hasHitInTitleOrSummary =
      keywords.length === 0 ||
      keywords.some(k => {
        const kl = k.toLowerCase();
        return kl && (titleLower.includes(kl) || summaryLower.includes(kl));
      });
    const kwicSnippet = buildKwicSnippet(note.snippet || '', fullBodyLower, keywords, 145);
    const snippetHtml = note.locked
      ? '🔒 잠긴 메모입니다'
      : summaryText && hasHitInTitleOrSummary
        ? `<span style="color:#4338CA;font-weight:700;font-size:11.5px;margin-right:4px">📝 요약</span>${escHtml(summaryText)}`
        : escHtml(kwicSnippet);

    return `<div class="search-result-item" data-id="${escHtml(note.id)}" data-cat="${escHtml(note.category)}" role="button" tabindex="0">
      <div class="search-result-title">${titleHtml}</div>
      ${catBadgesHtml}
      ${getNoteTags(note).map(t => `<span class="search-result-cat" style="background:var(--sky-dark);color:white;margin-left:4px">#${escHtml(t)}</span>`).join('')}
      <div class="search-result-body">${snippetHtml}</div>
    </div>`;
  }

  function appendMoreKeywordResults() {
    if (!searchResults || lastKeywordShownCount >= lastKeywordResults.length) return;
    const moreBtn = searchResults.querySelector('#btn-search-more');
    const nextEnd = Math.min(lastKeywordShownCount + SEARCH_RENDER_LIMIT, lastKeywordResults.length);
    const chunkHtml = lastKeywordResults
      .slice(lastKeywordShownCount, nextEnd)
      .map(n => renderKeywordCardHtml(n, lastKeywordTerms, lastKeywordIsChoseong, lastKeywordRawQuery))
      .join('');
    lastKeywordShownCount = nextEnd;
    if (moreBtn) {
      moreBtn.insertAdjacentHTML('beforebegin', chunkHtml);
      const remaining = lastKeywordResults.length - lastKeywordShownCount;
      if (remaining > 0) {
        moreBtn.textContent = `더 보기 (남은 ${remaining}건)`;
      } else {
        moreBtn.remove();
      }
    }
  }

  function doSearch(keyword: string, fromCacheSync = false) {
    if (!searchResults) return;
    renderRecentSearchBar(false);
    if (!fromCacheSync) {
      abortActiveAiSearch();
      resetAiSearchButton();
      isAiSearchActive = false;
      pendingRagContext = null;
      if (aiRagContainer) {
        aiRagContainer.style.display = 'none';
        aiRagContainer.innerHTML = '';
      }
    }
    setHomeListVisible(false);
    searchResults.style.display = 'block';
    deps.ensureSearchIndexReady();
    // 유휴 타이머(45초/90초)로 본문 인메모리 캐시가 비워진 상태에서 검색을 재개한 경우 자동으로 IndexedDB에서 복원
    if (!fromCacheSync && !isNoteBodiesMemoryHydrated()) {
      deps.warmFullBodySearchCache?.();
    }
    try {
      lastSearchedQuery = keyword;
      const { groups, highlightTerms, isChoseongQuery } = expandKoreanSearchQueryGroups(keyword);
      const searchIdx = deps.getSearchIndex();

      if (searchIdx.length === 0 && !deps.isNotesLoaded()) {
        lastRenderedSearchSignature = '';
        searchResults.innerHTML = `<div class="search-no-result" style="color:var(--text-light);font-size:14px;padding:24px 0">🔍 메모 색인을 불러오는 중입니다...</div>`;
        deps.ensureAllNotesCache();
        return;
      }

      const scopeCatId = appState.searchReturnTarget?.catId || null;
      const scopeCat = scopeCatId ? CATEGORIES[scopeCatId] : null;
      const scopeLabel = scopeCat ? `${scopeCat.icon} ${scopeCat.name}` : '';
      const scopedIdx = scopeCatId
        ? searchIdx.filter(entry => getNoteCategories(entry.note).includes(scopeCatId))
        : searchIdx;

      const cleanQueryLower = keyword.trim().toLowerCase();
      // 조사 제거로 생성된 1글자 어근("종이"→"종", "사과"→"사")이 최상위 단독 일치 가산점(180/160)을 가로채지 않도록 원본 토큰만 별도 기록
      const originalQueryTokens = new Set(
        cleanQueryLower
          .split(/\s+/)
          .map(t => t.replace(/^[?!.,;:'"“”‘’()\[\]{}]+|[?!.,;:'"“”‘’()\[\]{}]+$/g, ''))
          .filter(Boolean)
      );
      let isPartialOrFallback = false;

      let matchedScored: { note: NoteIndexItem; rank: number; latestMs: number }[] = [];

      if (isChoseongQuery) {
        // 초성 전용 검색(예: ㅅㅁㄹ, ㅇㅈㅇㅎ): 제목 초성·연음 매칭 점수 순 정렬
        for (const entry of scopedIdx) {
          const score = scoreKoreanTitleMatch(entry.note.title || '', keyword);
          if (score > 0) {
            const latestMs = Math.max(toMillis(entry.note.updatedAt), toMillis(entry.note.createdAt));
            matchedScored.push({ note: entry.note, rank: score, latestMs });
          }
        }
      } else {
        const scoreCandidate = (entry: SearchIndexEntry, matchedGroups: number) => {
          const n = entry.note;
          const titleLower = entry.titleLower ?? (n.title || '').toLowerCase();
          const metaLower = entry.metaLower ?? `${n.keywords || ''} ${getNoteTags(n).join(' ')}`.toLowerCase();
          const fullBodyLower = (n.locked || keywordMetaOnly) ? '' : (getCachedPlainBodyLower(n.id) || '');
          let rank = matchedGroups * 50;
          if (titleLower.trim() === cleanQueryLower) {
            rank += 220;
          }
          for (const group of groups) {
            let groupBest = 0;
            for (const variant of group) {
              const isOriginal = originalQueryTokens.has(variant);
              const exactKw = entry.keywordTokenSet
                ? entry.keywordTokenSet.has(variant)
                : hasExactKeywordToken(n.keywords, variant);
              const exactTitleW = entry.titleWordSet
                ? entry.titleWordSet.has(variant)
                : hasExactTitleWord(titleLower, variant);
              if (isOriginal && exactKw) groupBest = Math.max(groupBest, 180);
              else if (isOriginal && exactTitleW) groupBest = Math.max(groupBest, 160);
              else if (matchesSearchToken(titleLower, variant, true)) groupBest = Math.max(groupBest, isOriginal ? 120 : 80);
              else if (matchesSearchToken(titleLower, variant)) groupBest = Math.max(groupBest, isOriginal ? 90 : 55);
              else if (matchesSearchToken(metaLower, variant, true)) groupBest = Math.max(groupBest, isOriginal ? 60 : 35);
              else if (matchesSearchToken(metaLower, variant)) groupBest = Math.max(groupBest, isOriginal ? 45 : 25);
              else if (
                !keywordMetaOnly &&
                (matchesSearchToken(entry.text, variant, true) ||
                  (fullBodyLower && matchesSearchToken(fullBodyLower, variant, true)))
              ) {
                groupBest = Math.max(groupBest, isOriginal ? 22 : 12);
              } else if (
                !keywordMetaOnly &&
                (matchesSearchToken(entry.text, variant) ||
                  (fullBodyLower && matchesSearchToken(fullBodyLower, variant)))
              ) {
                groupBest = Math.max(groupBest, isOriginal ? 10 : 6);
              }
            }
            rank += groupBest;
          }
          const latestMs = Math.max(toMillis(n.updatedAt), toMillis(n.createdAt));
          return { note: n, rank, latestMs };
        };

        const partialCandidates: { entry: SearchIndexEntry; count: number }[] = [];
        for (const entry of scopedIdx) {
          const titleLower = entry.titleLower ?? (entry.note.title || '').toLowerCase();
          const metaLower = entry.metaLower ?? `${entry.note.keywords || ''} ${getNoteTags(entry.note).join(' ')}`.toLowerCase();
          const fullBodyLower = (entry.note.locked || keywordMetaOnly) ? '' : (getCachedPlainBodyLower(entry.note.id) || '');
          let matchedGroupCount = 0;
          for (const group of groups) {
            const groupHit = keywordMetaOnly
              ? group.some(
                  variant =>
                    matchesSearchToken(titleLower, variant) ||
                    matchesSearchToken(metaLower, variant)
                )
              : group.some(
                  variant =>
                    matchesSearchToken(entry.text, variant) ||
                    (fullBodyLower ? matchesSearchToken(fullBodyLower, variant) : false)
                );
            if (groupHit) matchedGroupCount++;
          }
          if (matchedGroupCount === groups.length && groups.length > 0) {
            matchedScored.push(scoreCandidate(entry, matchedGroupCount));
          } else if (matchedGroupCount > 0 && groups.length >= 2) {
            partialCandidates.push({ entry, count: matchedGroupCount });
          }
        }

        // 모든 어근이 동시에 들어간 메모가 0건일 때 일부 어근이 일치하는 후보를 부분 일치로 제시
        if (matchedScored.length === 0 && partialCandidates.length > 0) {
          isPartialOrFallback = true;
          matchedScored = partialCandidates.map(c => scoreCandidate(c.entry, c.count));
        }
      }

      // 정렬 기준(관련도순 / 최신순) 반영
      if (keywordSortMode === 'latest') {
        matchedScored.sort((a, b) => b.latestMs - a.latestMs || b.rank - a.rank);
      } else {
        matchedScored.sort((a, b) => b.rank - a.rank || b.latestMs - a.latestMs);
      }
      const results = matchedScored.map(item => item.note);

      // DOM 과부하 방지: 상위 SEARCH_RENDER_LIMIT(40건)만 우선 시그니처 비교 및 렌더링
      const visibleSlice = results.slice(0, SEARCH_RENDER_LIMIT);
      const signature = `${scopeCatId || 'ALL'}::${keyword}::${keywordSortMode}::${keywordMetaOnly ? 'M' : 'A'}::${isPartialOrFallback ? 'P' : 'F'}::${results.length}::${visibleSlice.map(n => `${n.id}|${n.title || ''}|${n.locked ? 1 : 0}|${toMillis(n.updatedAt)}|${getNoteTags(n).join(',')}|${getNoteCategories(n).join(',')}|${n.locked ? 0 : (getCachedPlainBodyLower(n.id)?.length || 0)}`).join(';;')}`;
      if (fromCacheSync && signature === lastRenderedSearchSignature) {
        return;
      }
      lastRenderedSearchSignature = signature;
      lastKeywordResults = results;
      lastKeywordTerms = Array.from(new Set([...Array.from(originalQueryTokens), ...highlightTerms]));
      lastKeywordRawQuery = keyword;
      lastKeywordIsChoseong = isChoseongQuery;
      lastKeywordShownCount = visibleSlice.length;

      if (results.length === 0) {
        const metaResetHtml = keywordMetaOnly
          ? `<button type="button" id="btn-search-meta-toggle" style="padding:8px 12px;border-radius:10px;border:1.5px solid var(--sky-dark);background:var(--white);color:var(--sky-dark);font-weight:700;font-size:12.5px;cursor:pointer">본문 포함 전체로 검색</button>`
          : '';
        searchResults.innerHTML = `<div class="search-no-result">
          <div>🔍 ${scopeLabel ? `<b>${escHtml(scopeLabel)}</b> 내에서 ` : ''}"<b>${escHtml(keyword)}</b>" ${keywordMetaOnly ? '제목·키워드 ' : ''}일치 결과가 없어요</div>
          <div style="margin-top:12px;display:flex;justify-content:center;gap:8px;flex-wrap:wrap">
            ${metaResetHtml}
            <button type="button" data-run-ai-search="1" style="padding:8px 14px;border-radius:10px;border:1.5px solid #6366F1;background:#EEF2FF;color:#4338CA;font-weight:700;font-size:13px;cursor:pointer">✨ 이 내용으로 AI 의미 검색 · 추론 실행</button>
          </div>
        </div>`;
        return;
      }

      const prevScrollY = window.scrollY;
      const countLabel = isPartialOrFallback
        ? `부분 일치 ${results.length}개`
        : `${results.length}개 검색됨`;
      const sortBtnLabel = keywordSortMode === 'latest' ? '🕒 최신순' : '🎯 관련도순';
      const sortBtnStyle = keywordSortMode === 'latest'
        ? 'border:1px solid var(--sky-dark);background:#E0F2FE;color:var(--sky-dark);'
        : 'border:1px solid var(--border-color);background:var(--white);color:var(--text-light);';
      const metaBtnStyle = keywordMetaOnly
        ? 'border:1px solid var(--sky-dark);background:#E0F2FE;color:var(--sky-dark);'
        : 'border:1px solid var(--border-color);background:var(--white);color:var(--text-light);';
      const header = `<div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;padding:0 4px 10px">
        <span style="font-size:12px;color:var(--text-light)">${scopeLabel ? `${escHtml(scopeLabel)} 내 ` : ''}${countLabel}</span>
        <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap">
          <button type="button" id="btn-search-meta-toggle" style="font-size:11px;padding:4px 8px;border-radius:8px;${metaBtnStyle}cursor:pointer;font-weight:600" title="제목·키워드·태그에서만 검색">${keywordMetaOnly ? '✓ ' : ''}제목·키워드만</button>
          <button type="button" id="btn-search-sort-toggle" style="font-size:11px;padding:4px 8px;border-radius:8px;${sortBtnStyle}cursor:pointer;font-weight:600" title="정렬 전환 (관련도순 ↔ 최신순)">${sortBtnLabel}</button>
          <button type="button" data-run-ai-search="1" style="font-size:11.5px;padding:5px 10px;border-radius:8px;border:1px solid #C7D2FE;background:#EEF2FF;color:#4338CA;cursor:pointer;font-weight:700">✨ AI 의미 검색</button>
          <button id="search-home-btn" style="font-size:12px;padding:5px 12px;border-radius:8px;border:1.5px solid var(--border-color);background:transparent;color:var(--text);cursor:pointer;font-weight:600">${getSearchExitLabel()}</button>
        </div>
      </div>`;
      const items = visibleSlice
        .map(note => renderKeywordCardHtml(note, highlightTerms, isChoseongQuery, keyword))
        .join('');
      const remaining = results.length - visibleSlice.length;
      const moreBtnHtml = remaining > 0
        ? `<button type="button" id="btn-search-more" style="width:100%;margin-top:6px;padding:10px;border-radius:10px;border:1.5px solid var(--border-color);background:var(--white);color:var(--text);font-size:13px;font-weight:600;cursor:pointer">더 보기 (남은 ${remaining}건)</button>`
        : '';
      searchResults.innerHTML = header + items + moreBtnHtml;
      if (fromCacheSync && prevScrollY > 0) {
        window.scrollTo(0, prevScrollY);
      }
    } catch (e: any) {
      searchResults.innerHTML = `<div style="color:var(--danger);font-size:13px">${escHtml(e.message)}</div>`;
    }
  }

  async function goToSearchDetailById(id: string, itemEl?: HTMLElement | null) {
    if (!id || isSelectingSearchResult) return;
    isSelectingSearchResult = true;
    if (searchTimeout) clearTimeout(searchTimeout);

    if (itemEl && searchResults) {
      searchResults.querySelectorAll('.search-result-item.selected').forEach(el => el.classList.remove('selected'));
      itemEl.classList.add('selected');
    }

    if (searchInput) {
      const raw = isMobileImeTrailingDuplicate(searchInput.value, lastValidSearchInputRaw)
        ? lastValidSearchInputRaw
        : searchInput.value;
      lastSearchedQuery = raw.trim();
      lockAndBlurSearchInput(raw);
    }
    if (searchTimeout) clearTimeout(searchTimeout);

    try {
      if (lastSearchedQuery) {
        recordRecentSearchQuery(lastSearchedQuery);
      }
      deps.setSavedSearchScrollY(window.scrollY);
      deps.clearDetailHistory();
      await deps.openNoteById(id, 'search', false);
    } finally {
      isSelectingSearchResult = false;
    }
  }

  function handleSearchEnterAction() {
    if (!searchInput) return;
    const now = Date.now();
    if (now - lastEnterHandledAt < 250) return;
    lastEnterHandledAt = now;

    let raw = searchInput.value;
    if (isMobileImeTrailingDuplicate(raw, lastValidSearchInputRaw)) {
      raw = lastValidSearchInputRaw;
      searchInput.value = raw;
    } else {
      lastValidSearchInputRaw = raw;
    }

    const v = raw.trim();
    lockAndBlurSearchInput(raw);
    if (!v) return;
    if (searchTimeout) {
      clearTimeout(searchTimeout);
      searchTimeout = null;
    }
    recordRecentSearchQuery(v);
    deps.ensureSearchIndexReady();
    deps.ensureAllNotesCache();
    // Enter(모바일 키보드 '검색' 키)는 전체 키워드 결과를 축소시키거나 설정 모달을 강제로 띄우지 않고 즉시 키워드 검색을 확정
    if (!isAiSearchActive) {
      doSearch(v);
    }
  }

  // 이벤트 바인딩
  if (btnToggleSearch && searchWrap) {
    btnToggleSearch.addEventListener('click', () => {
      deps.ensureSearchIndexReady();
      deps.ensureAllNotesCache();
      const isHidden = searchWrap.style.display === 'none';
      if (isHidden) {
        appState.searchReturnTarget = null;
        mountSearchPanelTo('home');
        syncSearchInputPlaceholder();
        searchWrap.style.display = 'block';
        syncNavigationHistory();
        renderRecentSearchBar(true);
        deps.warmFullBodySearchCache?.();
        searchInput?.focus();
      } else {
        exitSearchAndReturn();
      }
    });
  }

  if (searchInput) {
    searchInput.addEventListener('beforeinput', (e: InputEvent) => {
      if (e.inputType === 'insertLineBreak') {
        e.preventDefault();
        handleSearchEnterAction();
      }
    });

    searchInput.addEventListener('input', (e: Event) => {
      const ie = e as InputEvent;
      if (imeEnterLockedRaw !== null && Date.now() < imeEnterLockUntil) {
        if (searchInput.value !== imeEnterLockedRaw) {
          searchInput.value = imeEnterLockedRaw;
        }
        return;
      }

      let rawVal = searchInput.value;
      if (isMobileImeTrailingDuplicate(rawVal, lastValidSearchInputRaw, ie.inputType)) {
        rawVal = lastValidSearchInputRaw;
        searchInput.value = rawVal;
      } else {
        lastValidSearchInputRaw = rawVal;
      }

      const v = rawVal.trim();
      if (searchClear) searchClear.style.display = v ? 'block' : 'none';
      if (searchTimeout) clearTimeout(searchTimeout);
      if (!v) {
        abortActiveAiSearch();
        resetAiSearchButton();
        lastSearchedQuery = '';
        isAiSearchActive = false;
        pendingRagContext = null;
        lastKeywordResults = [];
        lastRenderedSearchSignature = '';
        if (aiRagContainer) {
          aiRagContainer.style.display = 'none';
          aiRagContainer.innerHTML = '';
        }
        if (searchResults) {
          searchResults.style.display = 'none';
          searchResults.innerHTML = '';
        }
        renderRecentSearchBar(true);
        setHomeListVisible(true);
        return;
      }
      renderRecentSearchBar(false);
      if (v === lastSearchedQuery && ((searchResults && searchResults.style.display !== 'none') || isAiSearchActive)) {
        return;
      }
      searchTimeout = setTimeout(() => {
        deps.ensureSearchIndexReady();
        deps.ensureAllNotesCache();
        doSearch(v);
      }, 220);
    });

    searchInput.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Enter' || e.keyCode === 13) {
        e.preventDefault();
        handleSearchEnterAction();
      }
    });
  }

  if (searchClear) {
    searchClear.addEventListener('click', () => resetSearchUI());
  }

  if (btnOpenAiConfig) {
    btnOpenAiConfig.addEventListener('click', () => openAiConfigModal());
  }
  const aiConfigCancel = $('ai-config-cancel');
  if (aiConfigCancel) {
    aiConfigCancel.addEventListener('click', () => closeAiConfigModal());
  }
  const aiConfigSave = $('ai-config-save') as HTMLButtonElement | null;
  if (aiConfigSave) {
    aiConfigSave.addEventListener('click', async () => {
      const key = aiApiKeyInput ? aiApiKeyInput.value.trim() : '';
      const proxy = aiProxyUrlInput ? aiProxyUrlInput.value.trim() : '';
      const syncCloud = aiSyncCloudCb ? aiSyncCloudCb.checked : false;
      aiConfigSave.disabled = true;
      try {
        const ai = await deps.getAi();
        let pinForEnc: string | null = null;
        if (syncCloud && (key || proxy) && appState.currentUser) {
          closeAiConfigModal();
          pinForEnc = await requestVerifiedPin(
            'AI 설정 암호화 동기화',
            'API 키를 AES-GCM으로 암호화하여 동기화하려면 4자리 암호를 입력해주세요'
          );
          if (!pinForEnc) {
            openDialog(aiConfigModal);
            showToast('암호 확인이 취소되어 클라우드 동기화를 진행하지 않았어요');
            return;
          }
        }
        await ai.saveAiConfig(key, proxy, syncCloud, pinForEnc);
        showToast(
          key || proxy
            ? (syncCloud ? 'API 키가 암호화되어 계정에 동기화되었어요 🔒' : 'AI 설정이 이 기기에 저장되었어요 ✨')
            : 'AI 설정이 초기화되었어요'
        );
        closeAiConfigModal();
      } catch (e: any) {
        showToast('설정 저장 실패: ' + (e?.message || '오류'));
      } finally {
        aiConfigSave.disabled = false;
      }
    });
  }
  if (aiConfigModal) {
    aiConfigModal.addEventListener('click', e => {
      if ((e.target as HTMLElement).id === 'ai-config-modal') closeAiConfigModal();
    });
  }

  if (btnBackfillEmbeddings) {
    btnBackfillEmbeddings.addEventListener('click', async () => {
      if (btnBackfillEmbeddings.disabled) return;
      btnBackfillEmbeddings.disabled = true;
      btnBackfillEmbeddings.textContent = '⏳ 준비 중...';
      try {
        const ai = await deps.getAi();
        if (!ai.hasAiCredentials()) {
          const tempKey = aiApiKeyInput?.value.trim() || '';
          const tempProxy = aiProxyUrlInput?.value.trim() || '';
          if (!tempKey && !tempProxy) {
            showToast('먼저 Gemini API 키를 입력하고 저장해주세요');
            return;
          }
          const wantCloudSync = aiSyncCloudCb ? aiSyncCloudCb.checked : false;
          let pinForEnc: string | null = null;
          if (wantCloudSync && appState.currentUser) {
            closeAiConfigModal();
            pinForEnc = await requestVerifiedPin(
              'AI 설정 암호화 동기화',
              'API 키를 AES-GCM으로 암호화하여 동기화하려면 4자리 암호를 입력해주세요'
            );
            openDialog(aiConfigModal);
            if (!pinForEnc) {
              showToast('암호 확인이 취소되었어요');
              return;
            }
          }
          await ai.saveAiConfig(tempKey, tempProxy, wantCloudSync, pinForEnc);
        }
        btnBackfillEmbeddings.textContent = '⏳ 변환 중...';
        const res = await ai.backfillMissingEmbeddings((done, total, title) => {
          if (aiBackfillStatus) {
            aiBackfillStatus.textContent = `진행 중 (${done}/${total}): "${title}" 임베딩 생성 중...`;
          }
        });
        if (aiBackfillStatus) {
          aiBackfillStatus.textContent = `완료! 신규 변환 ${res.updated}건 · 기존 보유 ${res.skipped}건${res.failed ? ` · 실패 ${res.failed}건` : ''}`;
        }
        showToast(`임베딩 일괄 생성 완료 (${res.updated}건 변환) ✨`);
      } catch (e: any) {
        if (aiBackfillStatus) {
          aiBackfillStatus.textContent = '오류: ' + (e?.message || '일괄 변환 실패');
        }
        showToast('임베딩 변환 실패: ' + (e?.message || '오류'));
      } finally {
        btnBackfillEmbeddings.disabled = false;
        btnBackfillEmbeddings.textContent = '일괄 변환 실행';
      }
    });
  }

  if (aiRagContainer) {
    aiRagContainer.addEventListener('click', (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      const ragTrigger = target.closest('#btn-run-rag-answer') as HTMLButtonElement | null;
      if (ragTrigger && pendingRagContext) {
        e.preventDefault();
        const { queryText, results, token } = pendingRagContext;
        runRagAnswerForContext(queryText, results, token).catch(() => {});
        return;
      }
      const sourceChip = target.closest('.ai-rag-source-chip[data-source-id]') as HTMLElement | null;
      if (sourceChip?.dataset.sourceId) {
        e.preventDefault();
        e.stopPropagation();
        deps.setSavedSearchScrollY(window.scrollY);
        deps.clearDetailHistory();
        deps.setDetailFrom('search');
        deps.openNoteById(sourceChip.dataset.sourceId, 'search', false);
        return;
      }
      const linkEl = target.closest('.note-link') as HTMLElement | null;
      if (linkEl && linkEl.dataset.noteId) {
        e.preventDefault();
        e.stopPropagation();
        deps.setSavedSearchScrollY(window.scrollY);
        deps.clearDetailHistory();
        deps.setDetailFrom('search');
        deps.openNoteById(linkEl.dataset.noteId, 'search', false);
      }
    });

    aiRagContainer.addEventListener('change', (e: Event) => {
      const target = e.target as HTMLInputElement | null;
      if (target && target.id === 'cb-ai-auto-rag') {
        setAutoRagEnabled(target.checked);
        showToast(target.checked ? '앞으로 AI 종합 답변을 자동으로 표시해요 ✨' : '빠른 하이브리드 검색 모드로 전환했어요 ⚡');
        // 사용자가 체크를 켰는데 아직 요약 버튼만 떠 있다면 즉시 요약 실행
        if (target.checked && pendingRagContext && aiRagContainer.querySelector('#btn-run-rag-answer')) {
          const { queryText, results, token } = pendingRagContext;
          runRagAnswerForContext(queryText, results, token).catch(() => {});
        }
      }
    });
  }

  if (btnAiSearch) {
    const lockBeforeAiBtn = () => {
      if (!searchInput) return;
      const raw = isMobileImeTrailingDuplicate(searchInput.value, lastValidSearchInputRaw)
        ? lastValidSearchInputRaw
        : searchInput.value;
      lastValidSearchInputRaw = raw;
      imeEnterLockedRaw = raw;
      imeEnterLockUntil = Date.now() + 600;
    };
    btnAiSearch.addEventListener('touchstart', lockBeforeAiBtn, { passive: true });
    btnAiSearch.addEventListener('mousedown', lockBeforeAiBtn);
    btnAiSearch.addEventListener('click', () => {
      const raw = searchInput
        ? (isMobileImeTrailingDuplicate(searchInput.value, lastValidSearchInputRaw)
            ? lastValidSearchInputRaw
            : searchInput.value)
        : '';
      if (searchInput && raw) lockAndBlurSearchInput(raw);
      runAiSemanticSearch(raw.trim());
    });
  }

  if (searchResults) {
    let startScreenX = 0, startScreenY = 0;
    let startScrollY = 0;
    let isMoving = false;
    let touchStartId: string | null = null;
    let touchStartItem: HTMLElement | null = null;
    let lastHandledTouchAt = 0;

    let mouseDownId: string | null = null;
    let mouseDownItem: HTMLElement | null = null;
    let mouseDownX = 0, mouseDownY = 0;
    let mouseDownScrollY = 0;

    const itemOf = (e: Event) => (e.target as HTMLElement).closest('.search-result-item') as HTMLElement | null;

    searchResults.addEventListener('touchstart', (e: TouchEvent) => {
      if (e.touches.length !== 1) {
        isMoving = true;
        touchStartId = null;
        touchStartItem = null;
        return;
      }
      isPointerDownOnSearchResults = true;
      const touch = e.touches[0];
      startScreenX = touch.screenX;
      startScreenY = touch.screenY;
      startScrollY = window.scrollY;
      isMoving = false;
      touchStartItem = itemOf(e);
      touchStartId = touchStartItem?.dataset.id || null;
    }, { passive: true });

    searchResults.addEventListener('touchmove', (e: TouchEvent) => {
      if (isMoving || !e.touches[0]) return;
      const touch = e.touches[0];
      const dx = Math.abs(touch.screenX - startScreenX);
      const dy = Math.abs(touch.screenY - startScreenY);
      const scrollDiff = Math.abs(window.scrollY - startScrollY);
      if (dx > 14 || dy > 14 || scrollDiff > 10) {
        isMoving = true;
        touchStartId = null;
        touchStartItem = null;
      }
    }, { passive: true });

    searchResults.addEventListener('touchend', (e: TouchEvent) => {
      isPointerDownOnSearchResults = false;

      if (!isMoving && (e.target as HTMLElement).closest('[data-run-ai-search]')) {
        lastHandledTouchAt = Date.now();
        if (e.cancelable) e.preventDefault();
        touchStartId = null;
        touchStartItem = null;
        const q = searchInput ? searchInput.value.trim() : '';
        searchInput?.blur();
        runAiSemanticSearch(q);
        return;
      }

      if (!isMoving && (e.target as HTMLElement).closest('#btn-search-sort-toggle')) {
        lastHandledTouchAt = Date.now();
        if (e.cancelable) e.preventDefault();
        touchStartId = null;
        touchStartItem = null;
        keywordSortMode = keywordSortMode === 'relevance' ? 'latest' : 'relevance';
        if (lastSearchedQuery) doSearch(lastSearchedQuery);
        return;
      }

      if (!isMoving && (e.target as HTMLElement).closest('#btn-search-meta-toggle')) {
        lastHandledTouchAt = Date.now();
        if (e.cancelable) e.preventDefault();
        touchStartId = null;
        touchStartItem = null;
        keywordMetaOnly = !keywordMetaOnly;
        if (lastSearchedQuery) doSearch(lastSearchedQuery);
        return;
      }

      if (!isMoving && (e.target as HTMLElement).closest('#btn-search-more')) {
        lastHandledTouchAt = Date.now();
        if (e.cancelable) e.preventDefault();
        touchStartId = null;
        touchStartItem = null;
        appendMoreKeywordResults();
        return;
      }

      if (!isMoving && (e.target as HTMLElement).closest('#search-home-btn')) {
        lastHandledTouchAt = Date.now();
        if (e.cancelable) e.preventDefault();
        touchStartId = null;
        touchStartItem = null;
        exitSearchAndReturn();
        return;
      }

      const targetId = touchStartId;
      const targetItem = touchStartItem;
      touchStartId = null;
      touchStartItem = null;

      if (!targetId || isMoving) return;
      lastHandledTouchAt = Date.now();
      if (e.cancelable) e.preventDefault();
      goToSearchDetailById(targetId, targetItem);
    }, { passive: false });

    searchResults.addEventListener('touchcancel', () => {
      isPointerDownOnSearchResults = false;
      isMoving = true;
      touchStartId = null;
      touchStartItem = null;
    }, { passive: true });

    searchResults.addEventListener('mousedown', (e: MouseEvent) => {
      if (Date.now() - lastHandledTouchAt < 700) return;
      if (e.button !== 0) return;
      const item = itemOf(e);
      if (!item || !item.dataset.id) {
        mouseDownId = null;
        mouseDownItem = null;
        return;
      }
      e.preventDefault();
      isPointerDownOnSearchResults = true;
      mouseDownItem = item;
      mouseDownId = item.dataset.id;
      mouseDownX = e.clientX;
      mouseDownY = e.clientY;
      mouseDownScrollY = window.scrollY;
    });

    window.addEventListener('mouseup', () => {
      isPointerDownOnSearchResults = false;
    });

    searchResults.addEventListener('click', (e: MouseEvent) => {
      isPointerDownOnSearchResults = false;
      if (Date.now() - lastHandledTouchAt < 700) return;

      if ((e.target as HTMLElement).closest('[data-run-ai-search]')) {
        mouseDownId = null;
        mouseDownItem = null;
        const q = searchInput ? searchInput.value.trim() : '';
        searchInput?.blur();
        runAiSemanticSearch(q);
        return;
      }

      if ((e.target as HTMLElement).closest('#btn-search-sort-toggle')) {
        mouseDownId = null;
        mouseDownItem = null;
        keywordSortMode = keywordSortMode === 'relevance' ? 'latest' : 'relevance';
        if (lastSearchedQuery) doSearch(lastSearchedQuery);
        return;
      }

      if ((e.target as HTMLElement).closest('#btn-search-meta-toggle')) {
        mouseDownId = null;
        mouseDownItem = null;
        keywordMetaOnly = !keywordMetaOnly;
        if (lastSearchedQuery) doSearch(lastSearchedQuery);
        return;
      }

      if ((e.target as HTMLElement).closest('#btn-search-more')) {
        mouseDownId = null;
        mouseDownItem = null;
        appendMoreKeywordResults();
        return;
      }

      if ((e.target as HTMLElement).closest('#search-home-btn')) {
        mouseDownId = null;
        mouseDownItem = null;
        exitSearchAndReturn();
        return;
      }

      const targetId = mouseDownId;
      const targetItem = mouseDownItem;
      mouseDownId = null;
      mouseDownItem = null;

      if (targetId) {
        const moved = Math.abs(e.clientX - mouseDownX) > 20 || Math.abs(e.clientY - mouseDownY) > 20;
        const scrolled = Math.abs(window.scrollY - mouseDownScrollY) > 10;
        if (!moved && !scrolled) {
          goToSearchDetailById(targetId, targetItem);
        }
        return;
      }

      const clickedItem = itemOf(e);
      if (clickedItem?.dataset.id) {
        goToSearchDetailById(clickedItem.dataset.id, clickedItem);
      }
    });

    searchResults.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const item = itemOf(e);
      if (item?.dataset.id) {
        e.preventDefault();
        goToSearchDetailById(item.dataset.id, item);
      }
    });
  }

  return {
    resetSearchUI,
    releaseSearchMemoryCache,
    openAiConfigModal,
    closeAiConfigModal,
    doSearch,
    getCurrentQuery: () => (searchInput ? searchInput.value.trim() : lastSearchedQuery.trim()),
    restoreSearchScreenIfHasContent: () => {
      const hasSearchContent =
        (searchResults && searchResults.innerHTML.trim() !== '') ||
        (aiRagContainer && aiRagContainer.innerHTML.trim() !== '');
      if (!hasSearchContent) return false;
      const targetScreen = appState.searchReturnTarget ? 'list' : 'home';
      mountSearchPanelTo(targetScreen);
      if (searchWrap) searchWrap.style.display = 'block';
      if (searchResults && searchResults.innerHTML.trim() !== '') {
        searchResults.style.display = 'block';
      }
      if (aiRagContainer && aiRagContainer.innerHTML.trim() !== '') {
        aiRagContainer.style.display = 'block';
      }
      setHomeListVisible(false);
      const scrollY = deps.getSavedSearchScrollY();
      showAppScreen(targetScreen, { preserveScroll: scrollY > 0 });
      if (scrollY > 0) {
        window.scrollTo(0, scrollY);
        requestAnimationFrame(() => window.scrollTo(0, scrollY));
      }
      return true;
    },
    isSearchVisibleOnHome: () => Boolean(
      (searchResults && searchResults.style.display !== 'none' && searchResults.innerHTML.trim() !== '') ||
      (aiRagContainer && aiRagContainer.style.display !== 'none' && aiRagContainer.innerHTML.trim() !== '')
    ),
    isSearchWrapOpen: () => Boolean(searchWrap && searchWrap.style.display !== 'none'),
    openSearchWrapAndFocus: (mode: 'home' | 'list' = 'home') => {
      deps.ensureSearchIndexReady();
      deps.ensureAllNotesCache();
      deps.warmFullBodySearchCache?.();
      mountSearchPanelTo(mode);
      syncSearchInputPlaceholder();
      if (searchWrap) searchWrap.style.display = 'block';
      syncNavigationHistory();
      renderRecentSearchBar(true);
      const listSearchBtn = $('btn-list-search');
      if (listSearchBtn) listSearchBtn.classList.toggle('active', mode === 'list');
      if (searchInput) {
        searchInput.focus();
        searchInput.select();
      }
    },
    closeSearchWrap: () => {
      appState.searchReturnTarget = null;
      if (searchWrap) searchWrap.style.display = 'none';
      resetSearchUI();
      deps.releaseSearchMemoryCaches?.();
      syncSearchInputPlaceholder();
      mountSearchPanelTo('home');
      syncNavigationHistory();
    },
    exitSearchAndReturn,
    shouldSyncSearchOnCacheUpdate: () => {
      if (
        searchInput &&
        searchInput.value.trim() &&
        searchWrap &&
        searchWrap.style.display !== 'none' &&
        !isSelectingSearchResult &&
        !isPointerDownOnSearchResults &&
        !isAiSearchActive &&
        (currentScreen() === 'home' || currentScreen() === 'list')
      ) {
        return searchInput.value.trim();
      }
      return null;
    },
    syncSearchResultOnNoteUpdated: (noteId, updated, detailFrom) => {
      if (pendingRagContext) {
        const hit = pendingRagContext.results.find(r => r?.note?.id === noteId);
        if (hit) {
          if (updated.locked !== undefined) {
            hit.note.locked = !!updated.locked;
            if (updated.locked) hit.note.body = '';
          }
          if (updated.title !== undefined) hit.note.title = updated.title;
          if (typeof updated.body === 'string' && !hit.note.locked) hit.note.body = updated.body;
        }
      }
      if (detailFrom !== 'search' || !searchResults) return;
      if (!isAiSearchActive && lastSearchedQuery) {
        doSearch(lastSearchedQuery, true);
        return;
      }
      const card = searchResults.querySelector(`.search-result-item[data-id="${CSS.escape(noteId)}"]`) as HTMLElement | null;
      if (card) {
        const cachedNote = (appState.allNotesCache || []).find(n => n.id === noteId);
        const effectiveLocked = updated.locked !== undefined ? !!updated.locked : !!cachedNote?.locked;
        const effectiveTitle = updated.title !== undefined ? updated.title : cachedNote?.title;
        const titleEl = card.querySelector('.search-result-title');
        if (titleEl && (effectiveTitle !== undefined || updated.locked !== undefined)) {
          const badgeEl = titleEl.querySelector('.ai-sim-badge');
          const badge = badgeEl?.outerHTML || '';
          const fallbackRaw = Array.from(titleEl.childNodes)
            .filter(node => node !== badgeEl)
            .map(node => node.textContent || '')
            .join('')
            .replace(/^\s*🔒\s*/, '')
            .trim();
          const titleText = effectiveTitle !== undefined ? effectiveTitle : (fallbackRaw || '제목 없음');
          titleEl.innerHTML = `${effectiveLocked ? '🔒 ' : ''}${escHtml(titleText || '제목 없음')}${badge}`;
        }
        const bodyEl = card.querySelector('.search-result-body');
        if (bodyEl && (typeof updated.body === 'string' || updated.locked !== undefined)) {
          const snip = typeof updated.body === 'string'
            ? updated.body
                .replace(/!\[[^\]]*\]\([^)]*\)/g, '🖼️ ')
                .replace(/\s+/g, ' ')
                .trim()
                .substring(0, 120)
            : (cachedNote?.snippet || bodyEl.textContent || '');
          bodyEl.textContent = effectiveLocked ? '🔒 잠긴 메모입니다' : snip;
        }
      }
    },
    syncSearchResultOnNoteDeleted: (noteId, detailFrom) => {
      if (pendingRagContext) {
        pendingRagContext.results = pendingRagContext.results.filter(r => r?.note?.id !== noteId);
        const unlockedCount = Math.min(4, pendingRagContext.results.filter(r => !r?.note?.locked).length);
        const triggerBtn = aiRagContainer?.querySelector('#btn-run-rag-answer');
        if (triggerBtn) {
          triggerBtn.innerHTML = `<span>✨</span><span>AI 종합 답변 보기${unlockedCount > 0 ? ` (${unlockedCount}건)` : ''}</span>`;
        }
        if (pendingRagContext.results.length === 0) {
          pendingRagContext = null;
          if (aiRagContainer) {
            aiRagContainer.style.display = 'none';
            aiRagContainer.innerHTML = '';
          }
        }
      }
      if (!searchResults) return;
      if (!isAiSearchActive && lastSearchedQuery && detailFrom === 'search') {
        doSearch(lastSearchedQuery, true);
        return;
      }
      const card = searchResults.querySelector(`.search-result-item[data-id="${CSS.escape(noteId)}"]`);
      if (card) card.remove();
      const remaining = searchResults.querySelectorAll('.search-result-item').length;
      if (remaining === 0 && searchResults.style.display !== 'none') {
        searchResults.innerHTML = `<div class="search-no-result">🔍 남은 검색 결과가 없어요</div>`;
      }
    },
  };
}
