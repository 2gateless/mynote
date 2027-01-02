import { doc, updateDoc, Timestamp } from 'firebase/firestore';
import { db } from '../services/firebase';
import { appState } from '../state';
import {
  CATEGORIES,
  SUB_TAGS,
  getNoteCategories,
  getNoteTags,
  subscribeCategoryIndex,
  rebuildCategoryIndex,
  getSingleNote,
  getSingleNoteFromCache,
  deleteNoteWithIndex,
  updateNoteWithIndex,
  updateNoteIndexSummaryMeta,
  toIndexItem,
  NoteConflictError
} from '../services/database';
import {
  escHtml,
  fmtDate,
  toMillis,
  parseMarkdownBody,
  warmupMarkdownModules,
  toggleMarkdownTaskAtIndex,
  extractWikiLinkContextSnippet,
  linkFirstUnlinkedMention,
  buildPdfPreviewUrls
} from '../utils/formatter';
import {
  getBacklinksForNote,
  getBacklinkCountForNote,
  getOutboundLinksForBody,
  findUnlinkedMentionsForNote
} from '../services/backlinks';
import {
  getCachedPlainBodyLower,
  hydrateNoteBodiesFromLocalDb
} from '../services/notesCache';
import { syncMissingNoteBodiesForSearch } from '../services/database';
import { collectImagePaths } from '../utils/imagePaths';
import { showToast } from '../utils/toast';
import { requestVerifiedPin } from './pinModal';
import { verifyLockPinForNote } from './pinModal';
import { currentScreen, showAppScreen, syncNavigationHistory } from '../pwa';
import { Note, NoteIndexItem } from '../types';
import { $, tagChipHtml, handleTagLink, openDialog, closeDialog, yieldToMain, copyTextToClipboard } from './dom';

export interface ListDetailDeps {
  getAi: () => Promise<typeof import('../services/ai')>;
  getImage: () => Promise<typeof import('../utils/image')>;
  ensureSearchIndexReady: () => boolean;
  ensureAllNotesCache: () => void;
  getLastCounts: () => Record<string, number>;
  openEditModal: (note: Note) => void;
  openAddModal?: (preferredCatId?: string | null, prefillTitle?: string) => void;
  reopenChatbotModal?: () => void | Promise<void>;
  openSearchFromList: () => void;
  closeSearchWrapIfOpen?: () => void;
  restoreSearchScreenIfHasContent: () => boolean;
  resetSearchUI: () => void;
  onCacheNoteDeleted: (noteId: string, detailFrom: string) => void;
  onCacheNoteRestored?: (restoredIndexItem: NoteIndexItem, restoredFullNote: Note) => void;
  onCacheNoteUpdated?: (noteId: string, updated: Partial<Omit<NoteIndexItem, 'tag'>> & { tag?: string | null; body?: string; locked?: boolean; title?: string }, detailFrom: string) => void;
  onInvalidateEmbeddingPipeline: (noteId: string) => void;
}

export interface ListDetailApi {
  openList: (catId: string, tag?: string | null) => void;
  loadList: (catId: string, force?: boolean) => void;
  renderList: () => void;
  stopListSubscription: () => void;
  openNoteById: (
    noteId: string,
    from: string,
    pushCurrentToHistory?: boolean
  ) => Promise<void>;
  openDetail: (note: Note, from?: string, existingToken?: number) => Promise<void>;
  goBackFromDetail: () => Promise<void>;
  getListCatId: () => string | null;
  getListNotesCache: () => NoteIndexItem[];
  setListNotesCache: (notes: NoteIndexItem[]) => void;
  getPendingListCat: () => string | null;
  clearPendingListCat: () => void;
  getDetailFrom: () => string;
  setDetailFrom: (from: string) => void;
  getDetailHistoryDepth: () => number;
  clearDetailHistory: () => void;
  setSavedSearchScrollY: (y: number) => void;
  getSavedSearchScrollY: () => number;
  hasActiveListSubscription: () => boolean;
  releaseDetailMemoryCache: () => void;
  evictDetailCache: (noteId: string) => void;
  closePdfViewerModal: () => void;
  protectLockedDetailOnBackground: () => void;
  flushPendingDeleteImmediate: () => Promise<void>;
  resumeInterruptedDeletes: () => Promise<void>;
  syncListFromAllNotesCache: (notes: NoteIndexItem[], forceSync?: boolean) => void;
}

const PENDING_DELETE_STORAGE_KEY = 'mynote_pending_delete_v1';

interface PersistedPendingDelete {
  uid: string;
  id: string;
  category: string;
  categories: string[];
  imagePaths: string[];
  savedAt: number;
}

export function initListDetailModule(deps: ListDetailDeps): ListDetailApi {
  const koCollator = new Intl.Collator('ko');
  const LIST_SORT_STORAGE_KEY = 'mynote_list_sort';
  const savedListSort = localStorage.getItem(LIST_SORT_STORAGE_KEY);
  let listSortMode: 'date' | 'updated' | 'title' =
    savedListSort === 'title' ? 'title' : savedListSort === 'updated' ? 'updated' : 'date';

  const LIST_RENDER_CHUNK = 80;
  let renderedListEntries: Array<{ note: NoteIndexItem; tags: string[] }> = [];
  let renderedListShownCount = 0;

  let listUnsubscribe: (() => void) | null = null;
  let listCatId: string | null = null;
  let listNotesCache: NoteIndexItem[] = [];
  let pendingListCat: string | null = null;
  let listLoadTimer: ReturnType<typeof setTimeout> | null = null;
  const rebuiltCats = new Set<string>();

  let detailFrom = 'list';
  let savedSearchScrollY = 0;
  let savedListScrollY = 0;
  let detailHistoryStack: { noteId: string; from: string }[] = [];
  let detailRenderToken = 0;
  let inFlightNoteId: string | null = null;
  let isCurrentNotePartial = false;
  let lastRenderedListSignature = '';
  let isPointerDownOnList = false;
  let pendingListRender = false;
  const hiddenPendingDeleteIds = new Set<string>();
  let pendingDeleteTask: {
    id: string;
    target: Note;
    indexBackup: NoteIndexItem;
    detailFrom: string;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;

  function setDetailActionButtonsDisabled(disabled: boolean) {
    (['btn-edit-detail', 'btn-copy-detail', 'btn-pin-detail'] as const).forEach(id => {
      const btn = $(id) as HTMLButtonElement | null;
      if (btn) btn.disabled = disabled;
    });
  }

  async function ensureFullCurrentNote(): Promise<Note | null> {
    const cur = appState.currentNote;
    if (!cur?.id) return null;
    if (!isCurrentNotePartial) return cur;
    try {
      const full = await getSingleNote(cur.id);
      if (!full) return null;
      isCurrentNotePartial = false;
      setDetailActionButtonsDisabled(false);
      appState.currentNote = full;
      if (!full.locked) rememberDetailCache(full);
      return full;
    } catch {
      showToast('전체 메모 내용을 아직 불러오지 못했어요. 네트워크를 확인해주세요');
      return null;
    }
  }

  // 최근 열어본 비잠금 메모의 경량 LRU 상세 캐시 (최대 12건 · 백그라운드/편집/로그아웃 시 즉시 반납)
  const MAX_DETAIL_CACHE = 12;
  const noteDetailCache = new Map<string, Note>();
  // 최근 조회한 유사 메모 결과 경량 LRU 캐시 (최대 20건 · 같은 메모 재열람 시 IndexedDB 재스캔 0회)
  const MAX_RELATED_CACHE = 20;
  const relatedNotesCache = new Map<string, Array<{ note: NoteIndexItem; similarity: number }>>();
  // 현재 상세 메모에서 스캔된 숨은 언급 목록 유지 (1건 연결 후 나머지 재검색 불편 해소)
  let activeUnlinkedState: {
    noteId: string;
    title: string;
    mentions: Array<{ note: NoteIndexItem; snippet: string }>;
  } | null = null;

  function rememberRelatedCache(noteId: string, items: Array<{ note: NoteIndexItem; similarity: number }>) {
    if (!noteId) return;
    if (relatedNotesCache.has(noteId)) relatedNotesCache.delete(noteId);
    relatedNotesCache.set(noteId, items);
    if (relatedNotesCache.size > MAX_RELATED_CACHE) {
      const oldest = relatedNotesCache.keys().next().value;
      if (oldest) relatedNotesCache.delete(oldest);
    }
  }

  function rememberDetailCache(note: Note) {
    if (!note?.id) return;
    if (note.locked) {
      noteDetailCache.delete(note.id);
      return;
    }
    if (noteDetailCache.has(note.id)) noteDetailCache.delete(note.id);
    noteDetailCache.set(note.id, note);
    if (noteDetailCache.size > MAX_DETAIL_CACHE) {
      const oldestKey = noteDetailCache.keys().next().value;
      if (oldestKey) noteDetailCache.delete(oldestKey);
    }
  }

  function clearInactiveDetailDom() {
    if (currentScreen() === 'detail') return;
    const detailContent = $('detail-content');
    if (!detailContent || detailContent.childNodes.length === 0) return;
    detailContent.querySelectorAll('img').forEach(img => img.removeAttribute('src'));
    detailContent.replaceChildren();
  }

  function releaseDetailMemoryCache() {
    noteDetailCache.clear();
    relatedNotesCache.clear();
    activeUnlinkedState = null;
    clearInactiveDetailDom();
    if (currentScreen() !== 'list') {
      renderedListEntries = [];
      renderedListShownCount = 0;
    }
  }

  /**
   * 상세 화면의 일반 이미지(.video-drive-card 제외)에 명시적 [🔍 확대] 버튼을 부착하여
   * 모바일 스크롤 중 이미지에 살짝 닿아도 확대되지 않고 의도적으로 선택했을 때만 열리도록 합니다.
   */
  /**
   * 상세 화면을 화면에 그리기 전 상단 이미지(최대 2장)를 오프스크린에서 먼저 디코딩합니다.
   * - 캐시 히트(~5~20ms)나 빠른 네트워크에서는 텍스트와 이미지가 첫 프레임에 동시에 나타나
   *   0px 테두리 선이 갑자기 커지는 현상을 원천 차단합니다.
   */
  function waitForInitialDetailImages(container: HTMLElement, maxCount = 2, timeoutMs = 380): Promise<void> {
    const imgs = Array.from(container.querySelectorAll<HTMLImageElement>('img'))
      .filter(img => !img.closest('.video-drive-card') && Boolean(img.getAttribute('src')))
      .slice(0, maxCount);
    if (imgs.length === 0) return Promise.resolve();

    const pending = imgs.filter(img => !(img.complete && img.naturalWidth > 0));
    if (pending.length === 0) return Promise.resolve();

    const waitOne = (img: HTMLImageElement) => {
      img.loading = 'eager';
      img.decoding = 'sync';
      if (typeof img.decode === 'function') {
        return img.decode().catch(() => {});
      }
      return new Promise<void>(resolve => {
        if (img.complete) {
          resolve();
          return;
        }
        img.addEventListener('load', () => resolve(), { once: true });
        img.addEventListener('error', () => resolve(), { once: true });
      });
    };

    return new Promise<void>(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      Promise.all(pending.map(waitOne)).then(finish, finish);
    });
  }

  /**
   * 제한 시간 내에 아직 로딩 중인 이미지는 0px 테두리 선이 확장되는 대신
   * 깔끔한 플레이스홀더로 표시하고, 디코딩이 완료되는 즉시 부드럽게 전환합니다.
   */
  function applyPendingImagePlaceholders(container: HTMLElement) {
    const frames = Array.from(container.querySelectorAll<HTMLElement>('.detail-img-frame'));
    for (const frame of frames) {
      const img = frame.querySelector('img') as HTMLImageElement | null;
      if (!img) continue;
      if (img.complete) continue;
      frame.classList.add('img-loading');
      let revealed = false;
      const reveal = (animate: boolean) => {
        if (revealed) return;
        revealed = true;
        frame.classList.remove('img-loading');
        if (animate) frame.classList.add('img-revealed');
      };
      img.addEventListener(
        'load',
        () => {
          if (typeof img.decode === 'function') {
            img.decode().catch(() => {}).finally(() => reveal(true));
          } else {
            reveal(true);
          }
        },
        { once: true }
      );
      img.addEventListener('error', () => reveal(false), { once: true });
    }
  }

  function decorateDetailImages(container: HTMLElement) {
    const imgs = Array.from(container.querySelectorAll<HTMLImageElement>('img'))
      .filter(img => !img.closest('.video-drive-card') && !img.closest('.detail-img-frame') && !img.closest('a'));
    for (const img of imgs) {
      const parent = img.parentNode;
      if (!parent) continue;
      const frame = document.createElement('span');
      frame.className = 'detail-img-frame';
      parent.insertBefore(frame, img);
      frame.appendChild(img);

      const zoomBtn = document.createElement('button');
      zoomBtn.type = 'button';
      zoomBtn.className = 'detail-img-zoom-btn';
      zoomBtn.setAttribute('aria-label', '이미지 크게 보기');
      zoomBtn.title = '이미지 크게 보기';
      zoomBtn.textContent = '🔍 확대';
      frame.appendChild(zoomBtn);
    }
  }

  function syncSortButtonUI() {
    const btn = $('btn-sort-list');
    if (!btn) return;
    if (listSortMode === 'title') {
      btn.textContent = '가나다순';
      btn.title = '현재 가나다순 (클릭 시 최신순으로 전환)';
    } else if (listSortMode === 'updated') {
      btn.textContent = '수정일순';
      btn.title = '현재 최근 수정일순 (클릭 시 가나다순으로 전환)';
    } else {
      btn.textContent = '최신순';
      btn.title = '현재 작성일 최신순 (클릭 시 최근 수정일순으로 전환)';
    }
    btn.classList.toggle('active', listSortMode !== 'date');
  }

  function syncPinButtonUI(isPinned: boolean) {
    const btn = $('btn-pin-detail');
    if (!btn) return;
    btn.classList.toggle('active', isPinned);
    btn.title = isPinned ? '핀 고정 해제' : '핀 고정';
  }

  function renderListTagFilter(catId: string, activeTag: string | null) {
    const filterBar = $('list-tag-filter');
    if (!filterBar) return;
    const tags = SUB_TAGS[catId];
    filterBar.style.display = 'flex';
    const tagsHtml = tags && tags.length > 0
      ? `<button type="button" class="tag-filter-btn ${!activeTag ? 'active' : ''}" data-filter-tag="" aria-pressed="${!activeTag}">전체</button>` +
        tags.map(t =>
          `<button type="button" class="tag-filter-btn ${t === activeTag ? 'active' : ''}" data-filter-tag="${escHtml(t)}" aria-pressed="${t === activeTag}">#${escHtml(t)}</button>`
        ).join('')
      : '';
    filterBar.innerHTML =
      tagsHtml +
      `<button type="button" class="list-search-btn" id="btn-list-search" title="메모 검색" aria-label="이 폴더에서 메모 검색">🔍</button>`;
  }

  function stopListSubscription() {
    if (listLoadTimer) { clearTimeout(listLoadTimer); listLoadTimer = null; }
    if (listUnsubscribe) { listUnsubscribe(); listUnsubscribe = null; }
    listCatId = null;
    listNotesCache = [];
    renderedListEntries = [];
    renderedListShownCount = 0;
    lastRenderedListSignature = '';
    isPointerDownOnList = false;
    pendingListRender = false;
  }

  function resolveCategoryForTag(note: Pick<NoteIndexItem, 'category' | 'categories'>, tag: string, fallbackCat: string): string {
    for (const cid of getNoteCategories(note)) {
      if (SUB_TAGS[cid]?.includes(tag)) return cid;
    }
    return fallbackCat;
  }

  function renderListItemHtml({ note, tags, blCount }: { note: NoteIndexItem; tags: string[]; blCount: number }): string {
    const blBadgeHtml = blCount > 0
      ? `<span class="note-backlink-badge" title="이 메모를 [[위키 링크]]로 언급한 메모 ${blCount}건">🔗 ${blCount}</span>`
      : '';
    const dateVal = listSortMode === 'updated' ? (note.updatedAt || note.createdAt) : note.createdAt;
    return `
      <div class="note-list-item${note.pinned ? ' pinned' : ''}" data-id="${escHtml(note.id)}" role="button" tabindex="0">
        <div class="note-list-bullet" aria-hidden="true"></div>
        <div class="note-list-info">
          <div class="note-list-title">${note.locked ? '🔒 ' : ''}${escHtml(note.title || '제목 없음')}</div>
          <div class="note-list-date">${tags.map(t => `<span class="note-list-tag">#${escHtml(t)}</span>`).join('')}${blBadgeHtml}${fmtDate(dateVal)}</div>
        </div>
        ${note.pinned ? '<span class="pin-badge" title="핀 고정">📌</span>' : (note.locked ? '<span class="pin-badge" title="잠금">🔒</span>' : '<span class="note-list-arrow" aria-hidden="true">›</span>')}
      </div>`;
  }

  function renderList(force = false) {
    if (listLoadTimer) { clearTimeout(listLoadTimer); listLoadTimer = null; }
    const content = $('list-content');
    if (!content) return;
    // 사용자가 목록 항목을 누르는 중(touchstart/mousedown ~ click)에 실시간 스냅샷이 도착해
    // DOM을 덮어쓰면 클릭이 증발(두 번 클릭 필요)하므로 포인터가 떼어질 때까지 렌더링을 보류합니다.
    if (!force && isPointerDownOnList) {
      pendingListRender = true;
      return;
    }
    pendingListRender = false;

    const visibleBase = hiddenPendingDeleteIds.size > 0
      ? listNotesCache.filter(n => !hiddenPendingDeleteIds.has(n.id))
      : listNotesCache;
    const notes = appState.currentTag
      ? visibleBase.filter(n => getNoteTags(n).includes(appState.currentTag!))
      : visibleBase;

    if (notes.length === 0) {
      const emptySig = `EMPTY::${appState.currentCat || ''}::${appState.currentTag || ''}`;
      if (!force && lastRenderedListSignature === emptySig && content.querySelector('.empty-list')) return;
      lastRenderedListSignature = emptySig;
      content.innerHTML = `<div class="empty-list">
        <div class="ei">${(appState.currentCat && CATEGORIES[appState.currentCat]?.icon) || '📝'}</div>
        <p>아직 메모가 없어요.<br>첫 번째 메모를 추가해보세요!</p>
      </div>`;
      return;
    }
    const pinned = notes.filter(n => n.pinned).sort((a, b) => toMillis(b.pinnedAt) - toMillis(a.pinnedAt));
    const unpinned = notes.filter(n => !n.pinned).sort((a, b) => {
      if (listSortMode === 'title') {
        const cmp = koCollator.compare((a.title || '').trim(), (b.title || '').trim());
        if (cmp !== 0) return cmp;
      } else if (listSortMode === 'updated') {
        const bMod = Math.max(toMillis(b.updatedAt), toMillis(b.createdAt));
        const aMod = Math.max(toMillis(a.updatedAt), toMillis(a.createdAt));
        if (bMod !== aMod) return bMod - aMod;
      }
      return toMillis(b.createdAt) - toMillis(a.createdAt);
    });

    const allForBacklinks = Array.isArray(appState.allNotesCache) ? appState.allNotesCache : [];
    const hasAllForBacklinks = allForBacklinks.length > 0;
    const ordered = [...pinned, ...unpinned];
    const entries = ordered.map(note => ({
      note,
      tags: getNoteTags(note),
    }));

    const initialCount = Math.min(entries.length, Math.max(LIST_RENDER_CHUNK, renderedListShownCount || LIST_RENDER_CHUNK));
    // 백링크 집계는 화면에 실제로 그릴 상위 슬라이스에만 계산해 대규모 폴더 스크롤·렌더 비용 절감
    const visibleWithBl = entries.slice(0, initialCount).map(entry => ({
      ...entry,
      blCount: hasAllForBacklinks ? getBacklinkCountForNote(entry.note, allForBacklinks) : 0,
    }));

    const sig = `${appState.currentCat || ''}::${appState.currentTag || ''}::${listSortMode}::${entries.length}::${visibleWithBl
      .map(({ note: n, tags, blCount }) => `${n.id}|${n.title || ''}|${n.pinned ? 1 : 0}|${n.locked ? 1 : 0}|${tags.join(',')}|${toMillis(n.createdAt)}|${toMillis(n.updatedAt)}|${blCount}`)
      .join(';;')}`;
    if (!force && sig === lastRenderedListSignature && content.querySelector('.note-list-item')) {
      return;
    }
    lastRenderedListSignature = sig;
    renderedListEntries = entries;
    renderedListShownCount = initialCount;
    const remaining = entries.length - initialCount;
    const moreBtnHtml = remaining > 0
      ? `<button type="button" id="btn-list-more" style="width:100%;margin:8px 0 12px;padding:11px;border-radius:10px;border:1.5px solid var(--border-color);background:var(--white);color:var(--text);font-size:13px;font-weight:600;cursor:pointer">더 보기 (남은 ${remaining}건)</button>`
      : '';

    content.innerHTML = visibleWithBl.map(renderListItemHtml).join('') + moreBtnHtml;
  }

  function appendMoreListItems() {
    const content = $('list-content');
    if (!content || renderedListShownCount >= renderedListEntries.length) return;
    const allForBacklinks = Array.isArray(appState.allNotesCache) ? appState.allNotesCache : [];
    const hasAllForBacklinks = allForBacklinks.length > 0;
    const nextEnd = Math.min(renderedListEntries.length, renderedListShownCount + LIST_RENDER_CHUNK);
    const sliceHtml = renderedListEntries
      .slice(renderedListShownCount, nextEnd)
      .map(entry =>
        renderListItemHtml({
          ...entry,
          blCount: hasAllForBacklinks ? getBacklinkCountForNote(entry.note, allForBacklinks) : 0,
        })
      )
      .join('');
    renderedListShownCount = nextEnd;
    const moreBtn = content.querySelector('#btn-list-more') as HTMLButtonElement | null;
    if (moreBtn) {
      moreBtn.insertAdjacentHTML('beforebegin', sliceHtml);
      const remaining = renderedListEntries.length - renderedListShownCount;
      if (remaining > 0) {
        moreBtn.textContent = `더 보기 (남은 ${remaining}건)`;
      } else {
        moreBtn.remove();
      }
    } else {
      content.insertAdjacentHTML('beforeend', sliceHtml);
    }
  }

  function loadList(catId: string, force = false) {
    if (!force && listUnsubscribe && listCatId === catId) {
      renderList();
      return;
    }
    stopListSubscription();
    listCatId = catId;

    deps.ensureSearchIndexReady();
    const cachedForCat = (appState.allNotesCache || []).filter(n => getNoteCategories(n).includes(catId));
    const content = $('list-content');
    const lastCounts = deps.getLastCounts();

    if (cachedForCat.length > 0) {
      listNotesCache = cachedForCat;
      renderList();
    } else if ((lastCounts[catId] || 0) === 0) {
      listNotesCache = [];
      renderList();
    } else if (content) {
      content.innerHTML = `<div style="display:flex;align-items:center;justify-content:center;gap:8px;color:var(--text-light);font-size:14px;padding:24px 0">
        <div class="spinner" style="width:18px;height:18px;border-width:2px;margin:0"></div>
        <span>불러오는 중...</span>
      </div>`;
    }

    if (!appState.currentUser) {
      pendingListCat = catId;
      if (listLoadTimer) clearTimeout(listLoadTimer);
      listLoadTimer = setTimeout(() => {
        if (listCatId === catId && listNotesCache.length === 0 && content) {
          content.innerHTML = `
            <div style="padding:32px 16px;text-align:center">
              <div style="font-size:28px;margin-bottom:8px">⏳</div>
              <div style="font-size:14px;color:var(--text-light);margin-bottom:14px;line-height:1.5">
                로그인 상태를 확인하는 중입니다.<br>잠시만 기다리시거나 다시 시도해주세요.
              </div>
              <button id="btn-retry-list" style="padding:9px 18px;border-radius:10px;border:1.5px solid var(--sky-dark);background:white;color:var(--sky-dark);font-weight:600;font-size:13px;cursor:pointer">🔄 다시 불러오기</button>
            </div>`;
          const retryBtn = $('btn-retry-list');
          if (retryBtn) retryBtn.onclick = () => loadList(catId, true);
        }
      }, 4000);
      return;
    }

    if (listLoadTimer) clearTimeout(listLoadTimer);
    listLoadTimer = setTimeout(() => {
      if (listCatId === catId && listNotesCache.length === 0 && content && content.innerHTML.includes('불러오는 중')) {
        content.innerHTML = `
          <div style="padding:32px 16px;text-align:center">
            <div style="font-size:28px;margin-bottom:8px">📡</div>
            <div style="font-size:14px;color:var(--text-light);margin-bottom:14px;line-height:1.5">
              메모를 불러오는 데 지연되고 있어요.<br>네트워크 연결을 확인하거나 다시 시도해주세요.
            </div>
            <button id="btn-retry-list" style="padding:9px 18px;border-radius:10px;border:1.5px solid var(--sky-dark);background:white;color:var(--sky-dark);font-weight:600;font-size:13px;cursor:pointer">🔄 다시 불러오기</button>
          </div>`;
        const retryBtn = $('btn-retry-list');
        if (retryBtn) retryBtn.onclick = () => loadList(catId, true);
      }
    }, 4500);

    // 전역 subscribeAllNotes가 이미 9개 카테고리를 모두 실시간 구독 중이면 중복 subscribeCategoryIndex 생성을 생략해 RAM·CPU 절감
    if (!force && appState.isAllNotesComplete && Array.isArray(appState.allNotesCache)) {
      if (listLoadTimer) { clearTimeout(listLoadTimer); listLoadTimer = null; }
      listNotesCache = cachedForCat;
      renderList();
      return;
    }

    listUnsubscribe = subscribeCategoryIndex(catId, (notes) => {
      if (listLoadTimer) { clearTimeout(listLoadTimer); listLoadTimer = null; }
      listNotesCache = notes;
      renderList();

      const needsRebuild =
        notes.some(
          n =>
            n.createdAt === undefined ||
            n.pinned === undefined ||
            (!n.locked && n.links === undefined && (n.snippet || '').length >= 200)
        ) ||
        (notes.length === 0 && (deps.getLastCounts()[catId] || 0) > 0);
      if (needsRebuild && !rebuiltCats.has(catId)) {
        rebuiltCats.add(catId);
        rebuildCategoryIndex(catId).catch(err => console.error('인덱스 보정 오류:', err));
      }
    }, (err) => {
      if (listLoadTimer) { clearTimeout(listLoadTimer); listLoadTimer = null; }
      if (content) {
        content.innerHTML = `
          <div style="padding:24px 16px;text-align:center">
            <div style="color:var(--danger);font-size:13px;margin-bottom:12px">${escHtml(err.message)}</div>
            <button id="btn-retry-list" style="padding:8px 16px;border-radius:8px;border:1px solid var(--sky-dark);background:white;color:var(--sky-dark);font-weight:600;font-size:12px;cursor:pointer">🔄 다시 시도</button>
          </div>`;
        const retryBtn = $('btn-retry-list');
        if (retryBtn) retryBtn.onclick = () => loadList(catId, true);
      }
    });
  }

  function openList(catId: string, tag: string | null = null) {
    const cat = CATEGORIES[catId];
    if (!cat) return;
    detailRenderToken++;
    inFlightNoteId = null;
    detailHistoryStack = [];
    deps.closeSearchWrapIfOpen?.();
    savedListScrollY = 0;
    appState.currentCat = catId;
    appState.currentTag = tag;
    const listTitle = $('list-title');
    if (listTitle) listTitle.textContent = cat.icon + ' ' + cat.name;

    renderListTagFilter(catId, tag);
    syncSortButtonUI();
    showAppScreen('list');
    loadList(catId);
    // 첫 메모 열람 지연을 줄이기 위해 목록 진입 유휴 시점에 마크다운 파서 모듈 사전 로드
    if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
      (window as Window & { requestIdleCallback: (cb: () => void, opts?: { timeout?: number }) => number })
        .requestIdleCallback(() => warmupMarkdownModules(), { timeout: 1500 });
    } else {
      setTimeout(() => warmupMarkdownModules(), 120);
    }
  }
  appState.openList = openList;

  function isNoteLockedInCache(noteId: string): boolean {
    const inList = listNotesCache.find(n => n.id === noteId);
    if (inList && inList.locked !== undefined) return !!inList.locked;
    const inAll = (appState.allNotesCache || []).find(n => n.id === noteId);
    if (inAll && inAll.locked !== undefined) return !!inAll.locked;
    return false;
  }

  async function openDetail(note: Note, from?: string, existingToken?: number, isPartialPreview = false) {
    deps.ensureAllNotesCache();
    const token = existingToken !== undefined ? existingToken : ++detailRenderToken;
    appState.currentNote = note;
    isCurrentNotePartial = isPartialPreview;
    setDetailActionButtonsDisabled(isPartialPreview);
    if (!isPartialPreview) {
      rememberDetailCache(note);
    }
    detailFrom = from || 'list';
    const detailHeaderTitle = $('detail-header-title');

    const backBtn = $('detail-back');
    if (backBtn) {
      backBtn.textContent = '←';
      backBtn.title =
        detailFrom === 'chatbot'
          ? 'AI 챗봇 대화로 돌아가기'
          : detailFrom === 'search'
            ? '검색 결과로 돌아가기'
            : detailFrom === 'home'
              ? '홈으로 돌아가기'
              : '목록으로';
    }

    const content = $('detail-content');
    if (!content) return;
    const rawBodyText = note.body || '';
    const hasInlineImgInBody = /!\[[^\]]*\]\(|<img\b/i.test(rawBodyText);
    const imgs = (note.images || []).filter(i => i?.url && !rawBodyText.includes(i.url));
    const imgHtml = imgs.length > 0
      ? `<div class="detail-images">${imgs.map((i, idx) => {
          const eager = !hasInlineImgInBody && idx < 2;
          return `<img class="detail-img" src="${escHtml(i.url)}" alt="이미지" loading="${eager ? 'eager' : 'lazy'}" decoding="${eager ? 'sync' : 'async'}">`;
        }).join('')}</div>`
      : '';

    const parsedBody = await parseMarkdownBody(note.body || '', { interactiveTasks: true });
    if (token !== detailRenderToken) return;

    const noteCats = getNoteCategories(note);
    const catBadgesHtml = noteCats.map(cid => {
      const c = CATEGORIES[cid];
      return c ? `<span class="detail-cat-badge">${c.icon} ${escHtml(c.name)}</span>` : '';
    }).join('');
    const tagTargetCat = appState.currentCat && noteCats.includes(appState.currentCat) ? appState.currentCat : (noteCats[0] || note.category);
    const createdStr = fmtDate(note.createdAt);
    const updatedStr = fmtDate(note.updatedAt);
    const dateDisplay = updatedStr && updatedStr !== createdStr
      ? `${createdStr} · 수정 ${updatedStr}`
      : createdStr;

    syncPinButtonUI(!!note.pinned);
    const loadingMoreHtml = isPartialPreview
      ? `<div style="display:flex;align-items:center;gap:8px;color:var(--text-light);font-size:13px;margin-top:12px;padding-top:10px;border-top:1px dashed var(--sky-mid)"><div class="spinner" style="width:15px;height:15px;border-width:2px;margin:0"></div><span>전체 내용을 불러오는 중...</span></div>`
      : '';
    const relatedSlotHtml = !isPartialPreview && !note.locked && note.id
      ? `<div id="detail-related-slot"><div class="detail-related-section"><button type="button" class="btn-find-related" id="btn-find-related-notes"><span>✨</span><span>이 메모와 비슷한 메모 보기</span></button></div></div>`
      : '';
    const hasChatbotOrigin = detailFrom === 'chatbot' || detailHistoryStack.some(h => h.from === 'chatbot');
    const chatbotBannerHtml = hasChatbotOrigin
      ? `<div class="chatbot-return-banner"><span>💬 AI 챗봇에서 열어본 메모입니다</span><button type="button" class="btn-return-chatbot" id="btn-return-to-chatbot">챗봇으로 복귀 ↗</button></div>`
      : '';
    const summaryText = !note.locked && typeof note.summary === 'string' ? note.summary.trim() : '';
    const canGenerateSummary = !isPartialPreview && !note.locked && !summaryText && !!note.id && rawBodyText.trim().length >= 200;
    const summarySlotHtml = summaryText
      ? `<div id="detail-summary-slot">${renderAiSummaryCardHtml(summaryText)}</div>`
      : canGenerateSummary
        ? `<div id="detail-summary-slot" style="margin:0 0 10px;"><button type="button" id="btn-generate-note-summary" style="font-size:12px;font-weight:700;padding:5px 11px;border-radius:9px;border:1px solid #C7D2FE;background:#EEF2FF;color:#4338CA;cursor:pointer;display:inline-flex;align-items:center;gap:4px;"><span>✨</span><span>AI 요약 만들기</span></button></div>`
        : '<div id="detail-summary-slot"></div>';
    const tmpRoot = document.createElement('div');
    tmpRoot.innerHTML = `
      ${chatbotBannerHtml}
      <div class="detail-meta">
        ${catBadgesHtml}
        ${getNoteTags(note).map(t => tagChipHtml(resolveCategoryForTag(note, t, tagTargetCat), t, 'detail-tag-badge')).join('')}
        ${note.locked ? '<span class="detail-lock-badge">🔒 잠금</span>' : ''}
        <span class="detail-date">${dateDisplay}</span>
      </div>
      ${summarySlotHtml}
      <div class="detail-body" style="background: ${note.pinned ? '#F2EFE6' : 'var(--white)'}">${parsedBody}${loadingMoreHtml}</div>
      ${imgHtml}
      <div id="detail-backlinks-slot"></div>
      ${relatedSlotHtml}`;
    decorateDetailImages(tmpRoot);

    // 상단 이미지(최대 2장)를 오프스크린에서 먼저 디코딩(최대 380ms)한 뒤 한 프레임에 화면 전환·마운트
    await waitForInitialDetailImages(tmpRoot, 2, 380);
    if (token !== detailRenderToken) {
      tmpRoot.querySelectorAll('img').forEach(img => img.removeAttribute('src'));
      return;
    }

    applyPendingImagePlaceholders(tmpRoot);
    if (detailHeaderTitle) detailHeaderTitle.textContent = note.title || '제목 없음';
    content.replaceChildren(...Array.from(tmpRoot.childNodes));
    showAppScreen('detail');

    // ⑤ 역방향 링크(Backlinks): scheduler.yield로 메인 스레드를 양보하며 비동기 스캔 (Long Task 방지)
    renderBacklinksForCurrentNote(note, token);

    // ⑥ 유사 메모 자동 추천(상위 3건): 외부 API 호출 0회, 로컬 벡터 코사인 유사도 기반 유휴 시점 자동 표시
    if (!isPartialPreview && !note.locked && note.id) {
      scheduleAutoRelatedNotes(note, token);
    }
  }

  function renderAiSummaryCardHtml(summaryText: string): string {
    return (
      `<div class="detail-ai-summary" style="margin:0 0 12px;padding:10px 13px;border-radius:12px;border:1px solid #C7D2FE;background:#EEF2FF;color:#312E81;font-size:13px;line-height:1.55;">` +
      `<div style="font-size:11.5px;font-weight:800;color:#4338CA;margin-bottom:4px;display:flex;align-items:center;gap:4px;"><span>📝</span><span>AI 요약</span></div>` +
      `<div>${escHtml(summaryText)}</div></div>`
    );
  }

  function renderRelatedNotesChipsHtml(
    related: Array<{ note: NoteIndexItem; similarity: number }>,
    headingLabel: string
  ): string {
    return `
      <div class="detail-related-section">
        <div style="font-size:12.5px;font-weight:700;color:var(--sky-deep);margin-bottom:8px;display:flex;align-items:center;gap:5px;">
          <span>✨</span><span>${escHtml(headingLabel)} (${related.length})</span>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:6px;">
          ${related
            .map(({ note: rn, similarity }) => {
              const cat = CATEGORIES[rn.category];
              const icon = cat ? cat.icon : '📝';
              const pct = Math.round(similarity * 100);
              return `<button type="button" class="backlink-chip" data-backlink-id="${escHtml(rn.id)}" style="display:inline-flex;align-items:center;gap:4px;padding:5px 10px;border-radius:8px;border:1px solid var(--border-color);background:var(--white);color:var(--text);font-size:12px;font-weight:600;cursor:pointer;">
                <span>${icon}</span><span>${escHtml(rn.title || '제목 없음')}</span><span style="font-size:11px;color:var(--text-light)">${pct}%</span>
              </button>`;
            })
            .join('')}
        </div>
      </div>
    `;
  }

  function scheduleAutoRelatedNotes(note: Note, token: number) {
    const noteId = note.id;
    if (!noteId || note.locked) return;
    const cached = relatedNotesCache.get(noteId);
    if (cached) {
      const slot = $('detail-related-slot');
      if (slot && cached.length > 0 && token === detailRenderToken && appState.currentNote?.id === noteId) {
        slot.innerHTML = renderRelatedNotesChipsHtml(cached, '이 메모와 관련된 다른 메모');
      }
      return;
    }
    const run = async () => {
      if (token !== detailRenderToken || appState.currentNote?.id !== noteId) return;
      try {
        const ai = await deps.getAi();
        if (token !== detailRenderToken || appState.currentNote?.id !== noteId) return;
        // 자동 추천 경로에서는 네트워크 1,400건 동기화를 차단하고 로컬 IndexedDB/메모리 벡터만 사용
        const related = await ai.findRelatedNotesByLocalVector(noteId, 3, { allowNetworkSync: false });
        if (token !== detailRenderToken || appState.currentNote?.id !== noteId) return;
        rememberRelatedCache(noteId, related);
        const slot = $('detail-related-slot');
        if (!slot) return;
        if (related.length > 0) {
          slot.innerHTML = renderRelatedNotesChipsHtml(related, '이 메모와 관련된 다른 메모');
        }
      } catch {
        // 자동 추천 실패 시 기존 수동 버튼을 조용히 유지
      }
    };
    const w = typeof window !== 'undefined'
      ? (window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number })
      : null;
    if (w && typeof w.requestIdleCallback === 'function') {
      w.requestIdleCallback(() => { run(); }, { timeout: 900 });
    } else {
      setTimeout(() => { run(); }, 180);
    }
  }

  function renderActiveUnlinkedMentionsSlot() {
    const unlinkedSlot = $('detail-unlinked-slot');
    if (!unlinkedSlot || !activeUnlinkedState) return;
    const { title: curTitle, mentions } = activeUnlinkedState;
    if (mentions.length === 0) {
      activeUnlinkedState = null;
      unlinkedSlot.innerHTML = `<div style="font-size:12px;color:var(--text-light);padding-top:4px">✅ 발견된 모든 "${escHtml(curTitle)}" 언급을 링크로 연결했어요!</div>`;
      return;
    }
    const allBtnHtml = mentions.length > 1
      ? `<button type="button" class="btn-convert-wikilink" id="btn-convert-all-mentions" style="margin-left:auto" title="발견된 ${mentions.length}건 모두 [[${escHtml(curTitle)}]] 링크로 연결">🔗 모두 연결 (${mentions.length})</button>`
      : '';
    unlinkedSlot.innerHTML = `
      <div class="detail-backlinks-title" style="font-size:12.5px;margin-top:4px;margin-bottom:6px;display:flex;align-items:center;gap:6px">
        <span>🔍</span><span>링크되지 않은 언급 발견 (${mentions.length}건)</span>${allBtnHtml}
      </div>
      ${mentions.map(({ note: mn, snippet }) => {
        const cat = CATEGORIES[mn.category];
        const icon = cat ? cat.icon : '📝';
        return `
          <div class="unlinked-mention-card" data-unlinked-card="${escHtml(mn.id)}">
            <div class="unlinked-mention-body" data-backlink-id="${escHtml(mn.id)}" title="탭하여 해당 메모 열기">
              <div class="backlink-card-title" style="margin-bottom:3px">${icon} ${escHtml(mn.title || '제목 없음')}</div>
              <div class="backlink-card-snippet">${highlightTargetMentionHtml(snippet, curTitle)}</div>
            </div>
            <button type="button" class="btn-convert-wikilink" data-convert-mention-id="${escHtml(mn.id)}" title="해당 메모의 텍스트 언급을 [[${escHtml(curTitle)}]] 링크로 자동 연결">🔗 [[연결]]</button>
          </div>
        `;
      }).join('')}
    `;
  }

  function highlightTargetMentionHtml(snippetText: string, targetTitle: string): string {
    if (!snippetText) return '';
    const cleanTarget = targetTitle.trim();
    if (!cleanTarget) return escHtml(snippetText);
    const escaped = cleanTarget.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(\\[\\[(?:[^\\]|]+\\|)?${escaped}\\]\\]|${escaped})`, 'gi');
    const parts = snippetText.split(re);
    return parts
      .map((part, idx) => (idx % 2 === 1 ? `<mark class="search-hl">${escHtml(part)}</mark>` : escHtml(part)))
      .join('');
  }

  function renderBacklinksForCurrentNote(note: Note, token: number) {
    const noteTitleTrimmed = (note.title || '').trim();
    if (!noteTitleTrimmed && !note.body) return;
    (async () => {
      await yieldToMain();
      if (token !== detailRenderToken) return;
      const slot = $('detail-backlinks-slot');
      if (!slot) return;

      const allNotes = appState.allNotesCache || [];
      const referencingNotes = noteTitleTrimmed ? getBacklinksForNote(note, allNotes) : [];
      const titleMap = typeof appState.getNotesByTitle === 'function' ? appState.getNotesByTitle() : appState.notesByTitle;
      const outboundLinks = !note.locked && note.body
        ? getOutboundLinksForBody(note.body, note.id, allNotes, titleMap)
        : [];

      const canScanUnlinked = !note.locked && noteTitleTrimmed.length >= 2 && allNotes.length > 1;
      if (referencingNotes.length === 0 && outboundLinks.length === 0 && !canScanUnlinked) {
        slot.innerHTML = '';
        return;
      }

      // 역참조 메모 중 본문 앞 200자(snippet) 이후에 링크가 위치해 문맥 보강이 필요한 상위 후보 수집
      const deferredContextIds: string[] = [];

      const backlinksHtml = referencingNotes.length > 0
        ? `
          <div class="detail-backlinks-head">
            <div class="detail-backlinks-title">
              <span>🔗</span><span>이 메모를 언급한 메모 (역방향 링크 · ${referencingNotes.length})</span>
            </div>
          </div>
          <div class="backlink-cards-list">
            ${referencingNotes.map(rn => {
              const cat = CATEGORIES[rn.category];
              const catBadge = cat ? `${cat.icon} ${escHtml(cat.name)}` : '📝 메모';
              const dateStr = fmtDate(rn.updatedAt || rn.createdAt);
              const cachedFull = noteDetailCache.get(rn.id)?.body;
              const cachedPlain = getCachedPlainBodyLower(rn.id);
              const rawSource = cachedFull || rn.snippet || cachedPlain || '';
              const hasDirectHitInSnip =
                Boolean(cachedFull) ||
                (rn.snippet || '').toLowerCase().includes(noteTitleTrimmed.toLowerCase()) ||
                Boolean(cachedPlain && cachedPlain.includes(noteTitleTrimmed.toLowerCase()));

              if (!hasDirectHitInSnip && (rn.snippet || '').length >= 200 && deferredContextIds.length < 4) {
                deferredContextIds.push(rn.id);
              }

              const ctxSource = cachedFull
                ? cachedFull
                : (rn.snippet || '').toLowerCase().includes(noteTitleTrimmed.toLowerCase())
                  ? rn.snippet
                  : (cachedPlain || rawSource);
              const snippet = extractWikiLinkContextSnippet(ctxSource, noteTitleTrimmed, note.id, 135);
              const snippetHtml = snippet
                ? highlightTargetMentionHtml(snippet, noteTitleTrimmed)
                : '<span style="opacity:0.75">본문 하단에서 이 메모를 참조하고 있습니다 (탭하여 이동)</span>';

              return `<button type="button" class="backlink-card" data-backlink-id="${escHtml(rn.id)}">
                <div class="backlink-card-top">
                  <span class="backlink-card-title">${cat ? cat.icon + ' ' : '📝 '}${escHtml(rn.title || '제목 없음')}</span>
                  <span class="backlink-card-meta">${catBadge}${dateStr ? ` · ${escHtml(dateStr)}` : ''}</span>
                </div>
                <div class="backlink-card-snippet" data-ctx-for="${escHtml(rn.id)}">${snippetHtml}</div>
              </button>`;
            }).join('')}
          </div>
        `
        : '';

      const outboundHtml = outboundLinks.length > 0
        ? `
          <div class="outbound-links-block" style="${referencingNotes.length > 0 ? 'margin-top:14px;padding-top:12px;border-top:1px dashed rgba(106,158,186,0.4)' : ''}">
            <div class="detail-backlinks-title" style="font-size:12.5px;margin-bottom:6px">
              <span>↗️</span><span>이 메모에서 연결한 메모 (${outboundLinks.length})</span>
            </div>
            <div class="outbound-links-chips">
              ${outboundLinks.map(out => {
                if (out.resolvedNote) {
                  const rn = out.resolvedNote;
                  return `<button type="button" class="note-link" data-note-id="${escHtml(rn.id)}" title="메모로 이동: ${escHtml(rn.title)}"><span class="note-link-icon" aria-hidden="true">📝</span>${escHtml(rn.title || out.label)}</button>`;
                }
                return `<button type="button" class="note-link broken" data-broken-title="${escHtml(out.label)}" title="아직 작성되지 않은 메모 — 탭하여 '${escHtml(out.label)}' 새 메모 작성"><span class="note-link-icon" aria-hidden="true">➕</span>${escHtml(out.label)}</button>`;
              }).join('')}
            </div>
          </div>
        `
        : '';

      if (activeUnlinkedState && activeUnlinkedState.noteId !== note.id) {
        activeUnlinkedState = null;
      }
      const hasActiveUnlinkedForNote = Boolean(
        activeUnlinkedState && activeUnlinkedState.noteId === note.id
      );
      const unlinkedTriggerHtml = hasActiveUnlinkedForNote
        ? `<div class="unlinked-mentions-wrap" id="detail-unlinked-slot"></div>`
        : canScanUnlinked
          ? `
          <div class="unlinked-mentions-wrap" id="detail-unlinked-slot">
            <button type="button" class="btn-scan-unlinked" id="btn-scan-unlinked-mentions">
              <span>🔍</span><span>링크되지 않은 "${escHtml(noteTitleTrimmed.slice(0, 24))}${noteTitleTrimmed.length > 24 ? '…' : ''}" 언급 역추적</span>
            </button>
          </div>
        `
          : '';

      slot.innerHTML = `
        <div class="detail-backlinks-section">
          ${backlinksHtml}
          ${outboundHtml}
          ${unlinkedTriggerHtml}
        </div>
      `;
      if (hasActiveUnlinkedForNote) {
        renderActiveUnlinkedMentionsSlot();
      }

      // 본문 200자 뒤에 위키 링크가 있어 스니펫에 언급 문장이 안 보였던 상위 카드만 비동기로 문맥 보강
      if (deferredContextIds.length > 0) {
        for (const refId of deferredContextIds) {
          if (token !== detailRenderToken) return;
          try {
            const fullRef = await getSingleNote(refId);
            if (token !== detailRenderToken || !fullRef || fullRef.locked || !fullRef.body) continue;
            rememberDetailCache(fullRef);
            const richSnip = extractWikiLinkContextSnippet(fullRef.body, noteTitleTrimmed, note.id, 135);
            if (!richSnip) continue;
            const targetEl = slot.querySelector(`.backlink-card-snippet[data-ctx-for="${CSS.escape(refId)}"]`);
            if (targetEl) {
              targetEl.innerHTML = highlightTargetMentionHtml(richSnip, noteTitleTrimmed);
            }
          } catch {}
        }
      }
    })();
  }

  function syncActiveCategoryForNote(note: Pick<Note, 'category' | 'categories'>) {
    const noteCats = getNoteCategories(note);
    if (!appState.currentCat || !noteCats.includes(appState.currentCat)) {
      appState.currentCat = noteCats[0] || note.category;
    }
    const listTitle = $('list-title');
    if (listTitle && appState.currentCat) {
      listTitle.textContent = (CATEGORIES[appState.currentCat]?.icon || '') + ' ' + (CATEGORIES[appState.currentCat]?.name || '');
    }
  }

  async function openNoteById(
    noteId: string,
    from: string,
    pushCurrentToHistory = false
  ) {
    if (!noteId) return;
    // 동일한 메모를 이미 불러오는 중일 때 중복 클릭이 들어오면 기존 요청을 취소하지 않고 유지
    if (inFlightNoteId === noteId) return;

    if (from === 'list' && currentScreen() === 'list') {
      savedListScrollY = window.scrollY;
    }

    const prevNoteId = currentScreen() === 'detail' && appState.currentNote?.id ? appState.currentNote.id : null;
    const prevFrom = detailFrom || 'list';
    let verified = false;
    if (isNoteLockedInCache(noteId)) {
      const ok = await verifyLockPinForNote();
      if (!ok) {
        document.querySelectorAll('.note-list-item.opening').forEach(el => el.classList.remove('opening'));
        return;
      }
      verified = true;
    }
    const reqToken = ++detailRenderToken;
    inFlightNoteId = noteId;

    // 1) 최근 열어본 LRU 상세 캐시 히트 시 네트워크 대기 없이 0ms 즉시 표시 후 백그라운드 최신화
    let fastRendered = false;
    let fastRenderedIsPartial = false;
    let fastRenderedBody = '';
    let fastRenderedTitle = '';
    let fastRenderedImagesCount = 0;
    let fastRenderedPinned = false;
    let fastRenderedSummary = '';
    let fastRenderedTags = '';
    let fastRenderedCats = '';

    const cachedDetail = noteDetailCache.get(noteId);
    const cachedItem =
      listNotesCache.find(n => n.id === noteId) ||
      (appState.allNotesCache || []).find(n => n.id === noteId);

    const recordFastRenderedMeta = (n: Note) => {
      fastRendered = true;
      fastRenderedIsPartial = false;
      fastRenderedBody = n.body || '';
      fastRenderedTitle = n.title || '';
      fastRenderedImagesCount = n.images?.length || 0;
      fastRenderedPinned = !!n.pinned;
      fastRenderedSummary = n.summary || '';
      fastRenderedTags = getNoteTags(n).join(',');
      fastRenderedCats = getNoteCategories(n).join(',');
    };

    // 로컬 캐시(LRU / IndexedDB) 히트 시 스피너 화면을 먼저 띄우지 않고
    // 본문 파싱·상단 이미지 디코딩 완료 후 1회 전환하여 선 확장/번쩍임 제거
    // (로컬 캐시가 없어 서버 조회가 220ms 이상 지연될 때만 로딩 화면 표시 — 5초 userActivation 범위 내)
    let deferredLoadingTimer: ReturnType<typeof setTimeout> | null = null;
    const cancelDeferredLoading = () => {
      if (deferredLoadingTimer) {
        clearTimeout(deferredLoadingTimer);
        deferredLoadingTimer = null;
      }
    };

    if (cachedDetail && !cachedDetail.locked) {
      if (pushCurrentToHistory && prevNoteId && prevNoteId !== noteId) {
        detailHistoryStack.push({ noteId: prevNoteId, from: prevFrom });
        pushCurrentToHistory = false;
      }
      detailFrom = from || 'list';
      syncActiveCategoryForNote(cachedDetail);
      recordFastRenderedMeta(cachedDetail);
      await openDetail(cachedDetail, from, reqToken, false);
      if (reqToken !== detailRenderToken) return;
    } else {
      if (currentScreen() !== 'detail') {
        deferredLoadingTimer = setTimeout(() => {
          deferredLoadingTimer = null;
          if (reqToken !== detailRenderToken || fastRendered || currentScreen() === 'detail') return;
          detailFrom = from || 'list';
          appState.currentNote = null;
          isCurrentNotePartial = true;
          setDetailActionButtonsDisabled(true);
          const detailHeaderTitle = $('detail-header-title');
          if (detailHeaderTitle) detailHeaderTitle.textContent = cachedItem?.title || '불러오는 중...';
          const content = $('detail-content');
          if (content) {
            content.innerHTML = `<div style="display:flex;align-items:center;justify-content:center;gap:8px;padding:48px 16px;color:var(--text-light);font-size:14px"><div class="spinner" style="width:18px;height:18px;border-width:2px;margin:0"></div><span>메모를 불러오는 중...</span></div>`;
          }
          showAppScreen('detail');
        }, 220);
      }

      if (reqToken === detailRenderToken) {
        // 1-b) 메모리 LRU 미스 시 Firestore IndexedDB 영속 캐시에서 전체 본문(이미지·링크 포함)을 ~5ms 만에 먼저 로드
        const idbNote = await getSingleNoteFromCache(noteId);
        if (reqToken !== detailRenderToken) {
          cancelDeferredLoading();
          return;
        }
        if (idbNote && !idbNote.locked) {
          cancelDeferredLoading();
          rememberDetailCache(idbNote);
          if (pushCurrentToHistory && prevNoteId && prevNoteId !== noteId) {
            detailHistoryStack.push({ noteId: prevNoteId, from: prevFrom });
            pushCurrentToHistory = false;
          }
          syncActiveCategoryForNote(idbNote);
          recordFastRenderedMeta(idbNote);
          await openDetail(idbNote, from, reqToken, false);
          if (reqToken !== detailRenderToken) return;
        } else if (!idbNote && cachedItem && !cachedItem.locked) {
          // 2) IndexedDB 캐시도 없는 최초 열람: 200자 미만 완전한 짧은 텍스트 메모만 즉시 표시
          const snip = cachedItem.snippet || '';
          const hasTruncatedOrRichSyntax =
            snip.length >= 200 ||
            snip.length === 0 ||
            /!\[|\[\[|\]\(|https?:\/\//i.test(snip);
          if (!hasTruncatedOrRichSyntax) {
            cancelDeferredLoading();
            const optimisticNote: Note = {
              id: cachedItem.id,
              uid: appState.currentUser?.uid || '',
              title: cachedItem.title || '',
              category: cachedItem.category || '',
              categories: getNoteCategories(cachedItem),
              tag: cachedItem.tag || '',
              tags: getNoteTags(cachedItem),
              body: snip,
              keywords: cachedItem.keywords || '',
              summary: cachedItem.summary || '',
              locked: false,
              pinned: !!cachedItem.pinned,
              pinnedAt: cachedItem.pinnedAt || undefined,
              createdAt: cachedItem.createdAt || undefined,
              updatedAt: cachedItem.updatedAt || undefined,
              embeddingUpdatedAt: cachedItem.embeddingUpdatedAt instanceof Timestamp ? cachedItem.embeddingUpdatedAt : undefined,
              embeddingModel: cachedItem.embeddingModel || undefined,
            };
            if (pushCurrentToHistory && prevNoteId && prevNoteId !== noteId) {
              detailHistoryStack.push({ noteId: prevNoteId, from: prevFrom });
              pushCurrentToHistory = false;
            }
            syncActiveCategoryForNote(optimisticNote);
            recordFastRenderedMeta(optimisticNote);
            await openDetail(optimisticNote, from, reqToken, false);
          }
        }
      }
    }

    try {
      const note = await getSingleNote(noteId);
      cancelDeferredLoading();
      if (reqToken !== detailRenderToken) return;
      if (!note) {
        noteDetailCache.delete(noteId);
        showToast('해당 메모를 찾을 수 없어요');
        if (fastRendered || currentScreen() === 'detail') goBackFromDetail();
        return;
      }
      if (note.locked && !verified) {
        // 다른 기기에서 잠금 전환된 메모의 캐시 평문이 PIN 모달 뒤에 노출되지 않도록 즉시 DOM/캐시 제거
        noteDetailCache.delete(noteId);
        if (fastRendered) {
          const content = $('detail-content');
          if (content) content.innerHTML = '';
        }
        const ok = await verifyLockPinForNote();
        if (reqToken !== detailRenderToken) return;
        if (!ok) {
          if (fastRendered || currentScreen() === 'detail') {
            goBackFromDetail();
          }
          return;
        }
      }
      if (!note.locked) {
        rememberDetailCache(note);
      } else {
        noteDetailCache.delete(noteId);
      }
      if (pushCurrentToHistory && prevNoteId && prevNoteId !== noteId) {
        detailHistoryStack.push({ noteId: prevNoteId, from: prevFrom });
      }
      syncActiveCategoryForNote(note);
      // 이미 1차 렌더링한 내용·메타와 완전히 동일하고 부분 미리보기가 아니면 중복 2차 렌더링 생략
      if (
        fastRendered &&
        !fastRenderedIsPartial &&
        !note.locked &&
        (note.body || '') === fastRenderedBody &&
        (note.title || '') === fastRenderedTitle &&
        (note.images?.length || 0) === fastRenderedImagesCount &&
        !!note.pinned === fastRenderedPinned &&
        (note.summary || '') === fastRenderedSummary &&
        getNoteTags(note).join(',') === fastRenderedTags &&
        getNoteCategories(note).join(',') === fastRenderedCats
      ) {
        appState.currentNote = note;
        isCurrentNotePartial = false;
        setDetailActionButtonsDisabled(false);
        return;
      }
      await openDetail(note, from, reqToken, false);
    } catch {
      if (reqToken === detailRenderToken) {
        if (!fastRendered) {
          showToast('메모를 불러오는 중 오류가 발생했어요');
          if (currentScreen() === 'detail') goBackFromDetail();
        } else if (fastRenderedIsPartial) {
          showToast('전체 내용을 불러오지 못했어요. 네트워크를 확인 후 다시 열어주세요');
        }
      }
    } finally {
      cancelDeferredLoading();
      if (inFlightNoteId === noteId) {
        inFlightNoteId = null;
      }
      document.querySelectorAll('.note-list-item.opening').forEach(el => el.classList.remove('opening'));
    }
  }

  appState.handleNoteLinkClick = function(el: HTMLElement) {
    const noteId = el.dataset.noteId;
    if (noteId) {
      const shouldPushHistory = Boolean(
        currentScreen() === 'detail' && appState.currentNote && appState.currentNote.id && appState.currentNote.id !== noteId
      );
      openNoteById(noteId, detailFrom || 'list', shouldPushHistory);
    }
  };

  function goBackToList() {
    if (appState.currentCat && listCatId !== appState.currentCat) {
      openList(appState.currentCat, null);
    } else if (appState.currentCat) {
      const targetScrollY = savedListScrollY;
      showAppScreen('list', { preserveScroll: true });
      window.scrollTo(0, targetScrollY);
      requestAnimationFrame(() => {
        if (currentScreen() === 'list') {
          window.scrollTo(0, targetScrollY);
        }
      });
    } else {
      appState.currentTag = null;
      showAppScreen('home');
    }
  }

  async function goBackFromDetail() {
    if (detailHistoryStack.length > 0) {
      const prev = detailHistoryStack.pop()!;
      await openNoteById(prev.noteId, prev.from);
      syncNavigationHistory();
      return;
    }
    // 상세 화면 이탈 시 지연 도착한 비동기 getSingleNote가 화면을 덮어쓰지 않도록 렌더 토큰 무효화
    detailRenderToken++;
    inFlightNoteId = null;
    if (detailFrom === 'chatbot') {
      if (appState.currentCat && listCatId === appState.currentCat) {
        showAppScreen('list', { preserveScroll: true });
      } else {
        appState.currentCat = null;
        appState.currentTag = null;
        showAppScreen('home');
      }
      clearInactiveDetailDom();
      await deps.reopenChatbotModal?.();
      return;
    }
    if (detailFrom === 'home') {
      appState.currentCat = null;
      appState.currentTag = null;
      showAppScreen('home');
      clearInactiveDetailDom();
      return;
    }
    if (detailFrom === 'search') {
      if (deps.restoreSearchScreenIfHasContent()) {
        clearInactiveDetailDom();
        return;
      }
      deps.resetSearchUI();
      appState.currentCat = null;
      appState.currentTag = null;
      showAppScreen('home');
      clearInactiveDetailDom();
    } else {
      goBackToList();
      clearInactiveDetailDom();
    }
  }

  // 이벤트 바인딩
  const listTagFilter = $('list-tag-filter');
  if (listTagFilter) {
    listTagFilter.addEventListener('click', e => {
      const target = e.target as HTMLElement;
      const searchBtn = target.closest('#btn-list-search');
      if (searchBtn) {
        appState.searchReturnTarget = appState.currentCat
          ? { catId: appState.currentCat, tag: appState.currentTag }
          : null;
        deps.openSearchFromList();
        return;
      }
      const btn = target.closest('[data-filter-tag]') as HTMLElement | null;
      if (!btn || !appState.currentCat) return;
      openList(appState.currentCat, btn.dataset.filterTag || null);
    });
  }

  const listContent = $('list-content');
  if (listContent) {
    const releaseListPointerLock = () => {
      if (!isPointerDownOnList) return;
      isPointerDownOnList = false;
      if (pendingListRender) {
        pendingListRender = false;
        setTimeout(() => renderList(), 0);
      }
    };
    listContent.addEventListener('pointerdown', () => {
      isPointerDownOnList = true;
    }, { passive: true });
    listContent.addEventListener('pointerup', releaseListPointerLock, { passive: true });
    listContent.addEventListener('pointercancel', releaseListPointerLock, { passive: true });
    window.addEventListener('pointerup', releaseListPointerLock, { passive: true });

    listContent.addEventListener('click', e => {
      isPointerDownOnList = false;
      const targetEl = e.target as HTMLElement;
      if (targetEl.closest('#btn-list-more')) {
        appendMoreListItems();
        return;
      }
      const item = targetEl.closest('.note-list-item') as HTMLElement | null;
      if (item?.dataset.id) {
        item.classList.add('opening');
        openNoteById(item.dataset.id, 'list');
      }
    });
    listContent.addEventListener('keydown', e => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const target = e.target as HTMLElement;
      const item = target.closest('.note-list-item') as HTMLElement | null;
      if (item?.dataset.id) {
        e.preventDefault();
        openNoteById(item.dataset.id, 'list');
      }
    });
  }

  const listBack = $('list-back');
  if (listBack) {
    listBack.onclick = () => {
      detailRenderToken++;
      inFlightNoteId = null;
      detailHistoryStack = [];
      deps.closeSearchWrapIfOpen?.();
      appState.searchReturnTarget = null;
      appState.currentCat = null;
      appState.currentTag = null;
      stopListSubscription();
      showAppScreen('home');
    };
  }

  const detailContentEl = $('detail-content');
  const pdfViewerModal = $('pdf-viewer-modal') as HTMLElement | null;
  const pdfViewerTitle = $('pdf-viewer-title') as HTMLElement | null;
  const pdfViewerExternal = $('pdf-viewer-external') as HTMLAnchorElement | null;
  const pdfViewerFrame = $('pdf-viewer-frame') as HTMLIFrameElement | null;
  const pdfViewerClose = $('pdf-viewer-close') as HTMLButtonElement | null;

  function closePdfViewerModal() {
    if (pdfViewerFrame) pdfViewerFrame.src = 'about:blank';
    if (pdfViewerModal) closeDialog(pdfViewerModal);
  }
  if (pdfViewerClose) pdfViewerClose.onclick = () => closePdfViewerModal();
  if (pdfViewerModal) {
    pdfViewerModal.addEventListener('close', () => {
      if (pdfViewerFrame) pdfViewerFrame.src = 'about:blank';
    });
  }

  if (detailContentEl) {
    detailContentEl.addEventListener('click', async e => {
      const targetEl = e.target as HTMLElement;
      const pdfCard = targetEl.closest('.pdf-drive-card[data-pdf-file-id]') as HTMLAnchorElement | null;
      if (pdfCard && pdfViewerModal && pdfViewerFrame) {
        const urls = buildPdfPreviewUrls(pdfCard.dataset.pdfFileId || '', appState.currentUser?.email);
        if (urls) {
          e.preventDefault();
          const titleText = pdfCard.dataset.pdfTitle || '참조 PDF 보기';
          if (pdfViewerTitle) pdfViewerTitle.textContent = `📄 ${titleText}`;
          if (pdfViewerExternal) pdfViewerExternal.href = urls.viewUrl;
          pdfViewerFrame.src = urls.previewUrl;
          openDialog(pdfViewerModal);
          return;
        }
      }
      if (targetEl.closest('input.detail-task-cb')) return;

      // 기존 메모 상세 화면 1클릭 AI 요약 생성 (요약 필드만 저장, 기존 키워드·태그 보존)
      const genSummaryBtn = targetEl.closest('#btn-generate-note-summary') as HTMLButtonElement | null;
      if (genSummaryBtn) {
        const curNote = appState.currentNote;
        if (!curNote?.id || curNote.locked) return;
        const noteId = curNote.id;
        const checkToken = detailRenderToken;
        genSummaryBtn.disabled = true;
        genSummaryBtn.textContent = '⏳ 요약 생성 중...';
        try {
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
            showToast('먼저 AI 설정에서 Gemini API 키를 등록해주세요 ✨');
            genSummaryBtn.disabled = false;
            genSummaryBtn.innerHTML = '<span>✨</span><span>AI 요약 만들기</span>';
            return;
          }
          const suggested = await ai.suggestNoteTagsAndKeywords({
            title: curNote.title || '',
            body: curNote.body || '',
            allowedTags: [],
          });
          if (checkToken !== detailRenderToken || appState.currentNote?.id !== noteId) return;
          if (!suggested.summary) {
            showToast('요약을 만들 만큼 본문이 충분하지 않아요');
            genSummaryBtn.disabled = false;
            genSummaryBtn.innerHTML = '<span>✨</span><span>AI 요약 만들기</span>';
            return;
          }
          await updateDoc(doc(db, 'notes', noteId), { summary: suggested.summary });
          // 새로고침·다른 기기에서도 검색 및 검색 카드에 AI 요약이 바로 반영되도록 인덱스 샤드에도 동기화
          updateNoteIndexSummaryMeta(noteId, getNoteCategories(curNote), suggested.summary).catch(err =>
            console.warn('카테고리 인덱스 AI 요약 동기화 오류:', err)
          );
          if (appState.currentNote?.id === noteId) {
            appState.currentNote.summary = suggested.summary;
            rememberDetailCache(appState.currentNote);
          }
          const idxItem = Array.isArray(appState.allNotesCache)
            ? appState.allNotesCache.find(n => n.id === noteId)
            : null;
          if (idxItem) idxItem.summary = suggested.summary;
          deps.onCacheNoteUpdated?.(noteId, { summary: suggested.summary }, 'detail');
          const slot = $('detail-summary-slot');
          if (slot && checkToken === detailRenderToken && appState.currentNote?.id === noteId) {
            slot.innerHTML = renderAiSummaryCardHtml(suggested.summary);
          }
          showToast('✨ AI 요약을 저장했어요');
        } catch (err: any) {
          if (genSummaryBtn.isConnected) {
            genSummaryBtn.disabled = false;
            genSummaryBtn.innerHTML = '<span>✨</span><span>AI 요약 만들기</span>';
          }
          showToast('AI 요약 생성 실패: ' + (err?.message || '오류'));
        }
        return;
      }
      if (handleTagLink(e, openList)) return;

      if (targetEl.closest('#btn-return-to-chatbot')) {
        detailHistoryStack = [];
        detailFrom = 'chatbot';
        await goBackFromDetail();
        return;
      }

      // 온디맨드 '링크되지 않은 언급(숨은 백링크) 역추적' 스캔
      const scanUnlinkedBtn = targetEl.closest('#btn-scan-unlinked-mentions') as HTMLButtonElement | null;
      if (scanUnlinkedBtn) {
        const curNote = appState.currentNote;
        const curTitle = (curNote?.title || '').trim();
        if (!curNote?.id || curTitle.length < 2) return;
        const checkToken = detailRenderToken;
        scanUnlinkedBtn.disabled = true;
        scanUnlinkedBtn.innerHTML = '<span>⏳</span><span>전체 메모에서 언급 위치를 역추적 중...</span>';
        try {
          const uid = appState.currentUser?.uid || '';
          if (uid) {
            await hydrateNoteBodiesFromLocalDb(uid).catch(() => false);
            await syncMissingNoteBodiesForSearch().catch(() => false);
          }
          if (checkToken !== detailRenderToken || appState.currentNote?.id !== curNote.id) return;
          const allNotes = appState.allNotesCache || [];
          const alreadyLinked = new Set(getBacklinksForNote(curNote, allNotes).map(n => n.id));
          const mentions = await findUnlinkedMentionsForNote({
            targetId: curNote.id,
            targetTitle: curTitle,
            allNotes,
            alreadyLinkedIds: alreadyLinked,
            getBodyOrSnippet: (item) => {
              const cachedDetail = noteDetailCache.get(item.id)?.body || '';
              const cachedPlain = getCachedPlainBodyLower(item.id) || '';
              const snip = item.snippet || '';
              // 캐시 타이밍 차이로 예전 본문만 있는 경우를 대비해 snippet도 함께 검사
              return cachedDetail || (cachedPlain && snip && !cachedPlain.includes(snip.slice(0, 40).toLowerCase()) ? `${snip}\n${cachedPlain}` : (cachedPlain || snip));
            },
            isCancelled: () => checkToken !== detailRenderToken || appState.currentNote?.id !== curNote.id,
          });
          const unlinkedSlot = $('detail-unlinked-slot');
          if (!unlinkedSlot || checkToken !== detailRenderToken) return;
          if (mentions.length === 0) {
            activeUnlinkedState = null;
            unlinkedSlot.innerHTML = `<div style="font-size:12px;color:var(--text-light);padding-top:4px">✨ 전체 ${allNotes.length.toLocaleString()}개 메모를 확인한 결과, 링크되지 않은 "${escHtml(curTitle)}" 텍스트 언급이 없습니다.</div>`;
            return;
          }
          activeUnlinkedState = { noteId: curNote.id, title: curTitle, mentions };
          renderActiveUnlinkedMentionsSlot();
        } catch (err: any) {
          scanUnlinkedBtn.disabled = false;
          scanUnlinkedBtn.innerHTML = `<span>🔍</span><span>링크되지 않은 "${escHtml(curTitle.slice(0, 24))}" 언급 역추적</span>`;
          showToast('언급 역추적 실패: ' + (err?.message || '오류'));
        }
        return;
      }

      // 숨은 언급 카드 [🔗 모두 연결] 일괄 변환
      const convertAllBtn = targetEl.closest('#btn-convert-all-mentions') as HTMLButtonElement | null;
      if (convertAllBtn && activeUnlinkedState && activeUnlinkedState.mentions.length > 0) {
        const curNote = appState.currentNote;
        const { noteId: targetNoteId, title: curTitle, mentions: pendingMentions } = activeUnlinkedState;
        if (!curNote?.id || curNote.id !== targetNoteId) return;
        const targets = [...pendingMentions];
        convertAllBtn.disabled = true;
        convertAllBtn.textContent = '연결 중...';
        const unlinkedSlotEl = $('detail-unlinked-slot');
        unlinkedSlotEl?.querySelectorAll<HTMLButtonElement>('[data-convert-mention-id]').forEach(b => {
          b.disabled = true;
        });
        let linkedCount = 0;
        let failedCount = 0;
        const processedIds = new Set<string>();
        for (const m of targets) {
          try {
            const sourceFull = await getSingleNote(m.note.id);
            if (!sourceFull || sourceFull.locked || typeof sourceFull.body !== 'string') continue;
            const converted = linkFirstUnlinkedMention(sourceFull.body, curTitle);
            if (!converted.changed) {
              processedIds.add(m.note.id);
              continue;
            }
            const saved = await updateNoteWithIndex(m.note.id, { body: converted.body }, sourceFull);
            processedIds.add(m.note.id);
            const updatedSource: Note = { ...sourceFull, body: converted.body, updatedAt: saved.updatedAt };
            if (!updatedSource.locked) rememberDetailCache(updatedSource);
            deps.onCacheNoteUpdated?.(m.note.id, { body: converted.body, updatedAt: saved.updatedAt }, detailFrom);
            linkedCount++;
          } catch {
            // 개별 메모 실패는 목록에 남겨 재시도할 수 있도록 processedIds에 추가하지 않음
            failedCount++;
          }
        }
        if (activeUnlinkedState && activeUnlinkedState.noteId === targetNoteId) {
          activeUnlinkedState.mentions = activeUnlinkedState.mentions.filter(x => !processedIds.has(x.note.id));
        }
        if (appState.currentNote?.id === targetNoteId) {
          renderBacklinksForCurrentNote(curNote, detailRenderToken);
        }
        if (linkedCount > 0 && failedCount > 0) {
          showToast(`🔗 ${linkedCount}건 연결 완료 (실패 ${failedCount}건은 목록에 남아 있어요)`);
        } else if (linkedCount > 0) {
          showToast(`🔗 ${linkedCount}건의 메모에 [[${curTitle}]] 링크를 연결했어요`);
        } else if (failedCount > 0) {
          showToast(`링크 연결에 실패했어요 (${failedCount}건). 잠시 후 다시 시도해주세요`);
        } else {
          showToast('연결할 수 있는 언급이 없었어요');
        }
        return;
      }

      // 숨은 언급 카드에서 [🔗 [[연결]]] 원탭 위키 링크 변환
      const convertBtn = targetEl.closest('[data-convert-mention-id]') as HTMLButtonElement | null;
      if (convertBtn?.dataset.convertMentionId) {
        const sourceNoteId = convertBtn.dataset.convertMentionId;
        const curNote = appState.currentNote;
        const curTitle = (curNote?.title || '').trim();
        if (!curNote?.id || !curTitle) return;
        convertBtn.disabled = true;
        convertBtn.textContent = '연결 중...';
        let convertedAndDone = false;
        try {
          const sourceFull = await getSingleNote(sourceNoteId);
          if (!sourceFull || typeof sourceFull.body !== 'string') {
            showToast('대상 메모를 불러오지 못했어요');
            return;
          }
          if (sourceFull.locked) {
            showToast('잠긴 메모에는 자동 링크를 연결할 수 없어요');
            return;
          }
          const converted = linkFirstUnlinkedMention(sourceFull.body, curTitle);
          if (!converted.changed) {
            showToast('이미 링크로 연결되었거나 원문 형식이 달라 직접 편집이 필요해요');
            if (activeUnlinkedState && activeUnlinkedState.noteId === curNote.id) {
              activeUnlinkedState.mentions = activeUnlinkedState.mentions.filter(x => x.note.id !== sourceNoteId);
              renderActiveUnlinkedMentionsSlot();
            } else {
              convertBtn.remove();
            }
            convertedAndDone = true;
            return;
          }
          const saved = await updateNoteWithIndex(sourceNoteId, { body: converted.body }, sourceFull);
          const updatedSource: Note = { ...sourceFull, body: converted.body, updatedAt: saved.updatedAt };
          if (!updatedSource.locked) rememberDetailCache(updatedSource);
          if (activeUnlinkedState && activeUnlinkedState.noteId === curNote.id) {
            activeUnlinkedState.mentions = activeUnlinkedState.mentions.filter(x => x.note.id !== sourceNoteId);
          }
          deps.onCacheNoteUpdated?.(sourceNoteId, { body: converted.body, updatedAt: saved.updatedAt }, detailFrom);
          showToast(`"${sourceFull.title}" 메모에 [[${curTitle}]] 링크를 연결했어요 🔗`);
          convertedAndDone = true;
          if (appState.currentNote?.id === curNote.id) {
            renderBacklinksForCurrentNote(curNote, detailRenderToken);
          }
        } catch (err: any) {
          showToast('링크 연결 실패: ' + (err?.message || '오류'));
        } finally {
          if (!convertedAndDone && convertBtn.isConnected) {
            convertBtn.disabled = false;
            convertBtn.textContent = '🔗 [[연결]]';
          }
        }
        return;
      }

      // 온디맨드 '비슷한 메모 보기' (로컬 벡터 코사인 유사도 계산 · 외부 API 호출 0회)
      const findRelatedBtn = targetEl.closest('#btn-find-related-notes') as HTMLButtonElement | null;
      if (findRelatedBtn) {
        const curNote = appState.currentNote;
        if (!curNote?.id) return;
        findRelatedBtn.disabled = true;
        findRelatedBtn.innerHTML = '<span>⏳</span><span>비슷한 메모를 찾는 중...</span>';
        try {
          const ai = await deps.getAi();
          const related = await ai.findRelatedNotesByLocalVector(curNote.id, 5);
          const slot = $('detail-related-slot');
          if (!slot || appState.currentNote?.id !== curNote.id) return;
          if (related.length === 0) {
            slot.innerHTML = `<div class="detail-related-section" style="font-size:12px;color:var(--text-light)">✨ 로컬 임베딩 기준으로 연관도가 높은 다른 메모가 아직 없어요 (⚙️ AI 설정에서 일괄 임베딩을 실행하면 정확도가 높아집니다).</div>`;
            return;
          }
          slot.innerHTML = renderRelatedNotesChipsHtml(related, '내용이 비슷한 관련 메모');
        } catch (err: any) {
          findRelatedBtn.disabled = false;
          findRelatedBtn.innerHTML = '<span>✨</span><span>이 메모와 비슷한 메모 보기</span>';
          showToast('관련 메모 조회 실패: ' + (err?.message || '오류'));
        }
        return;
      }

      const backlinkBtn = targetEl.closest('[data-backlink-id]') as HTMLElement | null;
      if (backlinkBtn?.dataset.backlinkId) {
        openNoteById(backlinkBtn.dataset.backlinkId, detailFrom || 'list', true);
        return;
      }
      const brokenLink = targetEl.closest('.note-link.broken[data-broken-title]') as HTMLElement | null;
      if (brokenLink?.dataset.brokenTitle) {
        deps.openAddModal?.(appState.currentCat, brokenLink.dataset.brokenTitle);
        return;
      }
      const link = targetEl.closest('.note-link[data-note-id]') as HTMLElement | null;
      if (link) appState.handleNoteLinkClick?.(link);
    });

    // 상세 화면 체크리스트(- [ ] / - [x]) 원탭 완료 토글 저장 (최신 updatedAt 반영 및 타 기기 충돌 시 자동 재병합)
    detailContentEl.addEventListener('change', async e => {
      const cb = (e.target as HTMLElement).closest('input.detail-task-cb') as HTMLInputElement | null;
      if (!cb) return;
      const taskIdx = Number(cb.dataset.taskIdx);
      if (!Number.isInteger(taskIdx) || taskIdx < 0) return;
      const desiredChecked = cb.checked;
      cb.disabled = true;
      try {
        let note = await ensureFullCurrentNote();
        if (!note?.id) {
          cb.checked = !desiredChecked;
          return;
        }
        let toggled = toggleMarkdownTaskAtIndex(note.body || '', taskIdx, desiredChecked);
        if (!toggled.changed) return;
        const oldNote = { ...note };
        let savedRes: { updatedAt: Timestamp };
        try {
          savedRes = await updateNoteWithIndex(
            note.id,
            { body: toggled.body },
            oldNote,
            { expectedUpdatedMs: toMillis(oldNote.updatedAt) || 0 }
          );
        } catch (conflictErr) {
          if (conflictErr instanceof NoteConflictError) {
            const latest = await getSingleNote(note.id);
            if (!latest?.id) throw conflictErr;
            if (appState.currentNote?.id === latest.id && currentScreen() === 'detail') {
              await openDetail(latest, detailFrom);
            }
            showToast('다른 기기에서 수정된 메모예요. 최신 내용을 반영했으니 다시 체크해주세요');
            return;
          } else {
            throw conflictErr;
          }
        }
        note.body = toggled.body;
        note.updatedAt = savedRes.updatedAt;
        if (appState.currentNote?.id === note.id) {
          appState.currentNote = note;
        }
        if (!note.locked) rememberDetailCache(note);
        if (note.id) {
          deps.onCacheNoteUpdated?.(note.id, { body: toggled.body, updatedAt: savedRes.updatedAt }, detailFrom);
        }
        showToast(toggled.checked ? '할 일을 완료했어요 ☑️' : '할 일 체크를 해제했어요 ☐');
      } catch (err: any) {
        cb.checked = !desiredChecked;
        showToast('체크 저장 실패: ' + (err?.message || '오류'));
      } finally {
        cb.disabled = false;
      }
    });
  }

  const detailBack = $('detail-back');
  if (detailBack) detailBack.onclick = () => goBackFromDetail();

  // ⑥ 복사 및 빠른 핀 토글
  const btnCopyDetail = $('btn-copy-detail');
  if (btnCopyDetail) {
    btnCopyDetail.onclick = async () => {
      const note = await ensureFullCurrentNote();
      if (!note) return;

      const title = (note.title || '').trim();
      const rawBodyText = note.body || '';

      // 1) 순수 텍스트(플레인 텍스트): 마크다운 이미지 문법 및 긴 URL 제거
      const cleanBody = rawBodyText
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
      const textToCopy = `${title}\n\n${cleanBody}`.trim();

      // 2) 리치 텍스트(HTML): Safari/iOS User Activation 유지를 위해 클릭 제스처 안에서 Promise<Blob> 기반 ClipboardItem으로 즉시 기록
      let copiedRich = false;
      try {
        if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
          const htmlBlobPromise = (async () => {
            const bodyHtml = await parseMarkdownBody(rawBodyText);
            const imgs = (note.images || []).filter(i => i?.url && !rawBodyText.includes(i.url));
            const extraImgHtml = imgs.length > 0
              ? `<div style="margin-top:16px;">${imgs.map(i => `<div><img src="${escHtml(i.url)}" style="max-width:100%;height:auto;margin:6px 0;" alt="이미지"></div>`).join('')}</div>`
              : '';
            const fullHtml = `<div>${title ? `<h2 style="margin:0 0 12px 0;">${escHtml(title)}</h2>` : ''}${bodyHtml}${extraImgHtml}</div>`;
            return new Blob([fullHtml], { type: 'text/html' });
          })();
          htmlBlobPromise.catch(() => {});
          const textBlob = new Blob([textToCopy], { type: 'text/plain' });
          await navigator.clipboard.write([
            new ClipboardItem({
              'text/html': htmlBlobPromise,
              'text/plain': textBlob,
            }),
          ]);
          copiedRich = true;
        }
      } catch (e) {
        console.warn('HTML clipboard write failed, falling back to plain text', e);
      }

      // 3) 폴백: HTML 복사 미지원 또는 실패 시 순수 텍스트 복사
      if (!copiedRich) {
        const ok = await copyTextToClipboard(textToCopy);
        if (!ok) {
          showToast('클립보드 복사에 실패했어요');
          return;
        }
      }

      showToast(copiedRich ? '메모 내용(그림 포함)이 복사되었어요 📋' : '메모 텍스트가 복사되었어요 📋');
    };
  }

  const btnPinDetail = $('btn-pin-detail');
  if (btnPinDetail) {
    btnPinDetail.onclick = async () => {
      if (btnPinDetail.dataset.busy === '1') return;
      btnPinDetail.dataset.busy = '1';
      btnPinDetail.style.pointerEvents = 'none';
      try {
        const note = await ensureFullCurrentNote();
        if (!note?.id) return;
        const oldNote = { ...note };
        const nextPinned = !note.pinned;
        const nextPinnedAt = nextPinned ? (note.pinnedAt || Timestamp.now()) : null;
        const updatePayload: Partial<Note> = {
          pinned: nextPinned,
          pinnedAt: nextPinnedAt
        };
        const savedRes = await updateNoteWithIndex(note.id, updatePayload, oldNote);
        note.pinned = nextPinned;
        note.pinnedAt = nextPinnedAt;
        note.updatedAt = savedRes.updatedAt;
        if (!note.locked) rememberDetailCache(note);
        if (appState.currentNote?.id === note.id) {
          syncPinButtonUI(nextPinned);
          const detailBodyEl = document.querySelector('.detail-body') as HTMLElement | null;
          if (detailBodyEl) {
            detailBodyEl.style.background = nextPinned ? '#F2EFE6' : 'var(--white)';
          }
        }
        deps.onCacheNoteUpdated?.(note.id, { ...updatePayload, updatedAt: savedRes.updatedAt }, detailFrom);
        showToast(nextPinned ? '상단에 핀 고정되었어요 📌' : '핀 고정이 해제되었어요');
      } catch (e: any) {
        showToast('핀 설정 변경 실패: ' + e.message);
      } finally {
        btnPinDetail.dataset.busy = '';
        btnPinDetail.style.pointerEvents = '';
      }
    };
  }

  const btnEditDetail = $('btn-edit-detail');
  if (btnEditDetail) {
    btnEditDetail.onclick = async () => {
      const note = await ensureFullCurrentNote();
      if (note) deps.openEditModal(note);
    };
  }

  const btnDelDetail = $('btn-del-detail');
  if (btnDelDetail) {
    btnDelDetail.onclick = () => {
      if (appState.currentNote?.id) {
        appState.deleteTargetId = appState.currentNote.id;
        openDialog('del-modal');
      }
    };
  }

  const delCancel = $('del-cancel');
  if (delCancel) delCancel.onclick = () => closeDialog('del-modal');

  function readPersistedPendingDeletes(): PersistedPendingDelete[] {
    try {
      const raw = localStorage.getItem(PENDING_DELETE_STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is PersistedPendingDelete => Boolean(item?.id && item?.uid));
      }
      if (parsed && typeof parsed === 'object' && parsed.id && parsed.uid) {
        return [parsed as PersistedPendingDelete];
      }
    } catch {}
    return [];
  }

  function writePersistedPendingDeletes(list: PersistedPendingDelete[]) {
    try {
      if (list.length === 0) {
        localStorage.removeItem(PENDING_DELETE_STORAGE_KEY);
      } else {
        localStorage.setItem(PENDING_DELETE_STORAGE_KEY, JSON.stringify(list));
      }
    } catch {}
  }

  function savePersistedPendingDelete(id: string, target: Note) {
    const uid = appState.currentUser?.uid || target.uid || '';
    if (!uid || !id) return;
    const payload: PersistedPendingDelete = {
      uid,
      id,
      category: target.category || '',
      categories: getNoteCategories(target),
      // 잠금 메모 본문 평문은 localStorage에 남기지 않고 삭제할 Storage 경로 목록만 보관
      imagePaths: collectImagePaths(target),
      savedAt: Date.now(),
    };
    const next = readPersistedPendingDeletes().filter(item => item.id !== id);
    next.push(payload);
    writePersistedPendingDeletes(next);
  }

  function clearPersistedPendingDelete(expectedId?: string) {
    if (!expectedId) {
      writePersistedPendingDeletes([]);
      return;
    }
    const next = readPersistedPendingDeletes().filter(item => item.id !== expectedId);
    writePersistedPendingDeletes(next);
  }

  async function resumeInterruptedDeletes() {
    const uid = appState.currentUser?.uid;
    if (!uid) return;
    const persistedList = readPersistedPendingDeletes().filter(
      item => item.uid === uid && pendingDeleteTask?.id !== item.id
    );
    if (persistedList.length === 0) return;

    for (const persisted of persistedList) {
      hiddenPendingDeleteIds.add(persisted.id);
      noteDetailCache.delete(persisted.id);
      listNotesCache = listNotesCache.filter(n => n.id !== persisted.id);
      deps.onCacheNoteDeleted(persisted.id, 'list');
      try {
        deps.onInvalidateEmbeddingPipeline(persisted.id);
        await deleteNoteWithIndex(persisted.id, {
          id: persisted.id,
          uid: persisted.uid,
          category: persisted.category,
          categories: persisted.categories,
        });
        clearPersistedPendingDelete(persisted.id);
        deps.getAi().then(ai => ai.removeVectorNoteCache(persisted.id)).catch(() => {});
        if (Array.isArray(persisted.imagePaths) && persisted.imagePaths.length > 0) {
          deps.getImage().then(m => m.deleteImagesFromStorage(persisted.imagePaths)).catch(console.error);
        }
      } catch (err) {
        console.warn('이전 세션 미완료 삭제 재실행 보류:', err);
      } finally {
        hiddenPendingDeleteIds.delete(persisted.id);
      }
    }
  }

  async function commitPendingDeleteNow() {
    if (!pendingDeleteTask) return;
    const task = pendingDeleteTask;
    pendingDeleteTask = null;
    clearTimeout(task.timer);
    try {
      deps.onInvalidateEmbeddingPipeline(task.id);
      await deleteNoteWithIndex(task.id, task.target);
      clearPersistedPendingDelete(task.id);
      deps.getAi().then(ai => ai.removeVectorNoteCache(task.id)).catch(() => {});
      const paths = collectImagePaths(task.target);
      if (paths.length) {
        deps.getImage().then(m => m.deleteImagesFromStorage(paths)).catch(console.error);
      }
    } catch (err) {
      console.error('지연 삭제 영구 커밋 실패:', err);
    } finally {
      hiddenPendingDeleteIds.delete(task.id);
    }
  }

  function undoPendingDelete() {
    if (!pendingDeleteTask) return;
    const task = pendingDeleteTask;
    pendingDeleteTask = null;
    clearTimeout(task.timer);
    clearPersistedPendingDelete(task.id);
    hiddenPendingDeleteIds.delete(task.id);
    if (!task.target.locked) {
      rememberDetailCache(task.target);
    }
    if (listCatId && getNoteCategories(task.indexBackup).includes(listCatId)) {
      listNotesCache = [task.indexBackup, ...listNotesCache.filter(n => n.id !== task.id)];
      renderList(true);
    }
    deps.onCacheNoteRestored?.(task.indexBackup, task.target);
    showToast('삭제가 취소되어 메모를 복구했어요 ↩');
  }

  window.addEventListener('pagehide', () => {
    if (pendingDeleteTask) {
      commitPendingDeleteNow();
    }
  });

  const delConfirm = $('del-confirm') as HTMLButtonElement | null;
  if (delConfirm) {
    delConfirm.onclick = async () => {
      const id = appState.deleteTargetId;
      if (!id || delConfirm.disabled) return;
      delConfirm.disabled = true;
      try {
        // 직전에 대기 중이던 삭제가 있으면 먼저 즉시 영구 반영
        if (pendingDeleteTask) {
          await commitPendingDeleteNow();
        }
        const target =
          !isCurrentNotePartial && appState.currentNote?.id === id
            ? appState.currentNote
            : await getSingleNote(id);
        if (!target) {
          showToast('이미 삭제된 메모예요');
        } else {
          const existingIdxItem =
            (appState.allNotesCache || []).find(n => n.id === id) ||
            listNotesCache.find(n => n.id === id) ||
            toIndexItem(id, target);
          hiddenPendingDeleteIds.add(id);
          noteDetailCache.delete(id);
          listNotesCache = listNotesCache.filter(n => n.id !== id);
          detailHistoryStack = detailHistoryStack.filter(item => item.noteId !== id);
          const originFrom = detailFrom;
          deps.onCacheNoteDeleted(id, originFrom);

          const timer = setTimeout(() => {
            commitPendingDeleteNow();
          }, 5200);
          savePersistedPendingDelete(id, target);
          pendingDeleteTask = {
            id,
            target,
            indexBackup: existingIdxItem,
            detailFrom: originFrom,
            timer,
          };

          showToast('메모가 삭제되었어요 🗑️', {
            actionLabel: '↩ 실행 취소',
            durationMs: 5000,
            onAction: () => undoPendingDelete(),
          });
        }
        closeDialog('del-modal');
        appState.deleteTargetId = null;
        goBackFromDetail();
        renderList(true);
      } catch (e: any) {
        showToast('삭제 실패: ' + e.message);
      } finally {
        delConfirm.disabled = false;
      }
    };
  }

  // 목록 정렬 전환 버튼 (작성 최신순 → 최근 수정일순 → 가나다순)
  const btnSortList = $('btn-sort-list');
  if (btnSortList) {
    syncSortButtonUI();
    btnSortList.onclick = () => {
      listSortMode = listSortMode === 'date' ? 'updated' : listSortMode === 'updated' ? 'title' : 'date';
      try {
        localStorage.setItem(LIST_SORT_STORAGE_KEY, listSortMode);
      } catch {}
      renderedListShownCount = 0;
      syncSortButtonUI();
      renderList();
      const toastMsg =
        listSortMode === 'title'
          ? '가나다순으로 정렬했어요'
          : listSortMode === 'updated'
            ? '최근 수정일순으로 정렬했어요'
            : '작성 최신순으로 정렬했어요';
      showToast(toastMsg);
    };
  }

  const delModal = $('del-modal');
  if (delModal) {
    delModal.addEventListener('click', e => {
      if ((e.target as HTMLElement).id === 'del-modal') closeDialog(delModal);
    });
    delModal.addEventListener('close', () => {
      appState.deleteTargetId = null;
    });
  }

  return {
    openList,
    loadList,
    renderList,
    stopListSubscription,
    openNoteById,
    openDetail,
    goBackFromDetail,
    getListCatId: () => listCatId,
    getListNotesCache: () => listNotesCache,
    setListNotesCache: (notes) => { listNotesCache = notes; },
    getPendingListCat: () => pendingListCat,
    clearPendingListCat: () => { pendingListCat = null; },
    getDetailFrom: () => detailFrom,
    setDetailFrom: (from) => { detailFrom = from; },
    getDetailHistoryDepth: () => detailHistoryStack.length,
    clearDetailHistory: () => { detailHistoryStack = []; },
    setSavedSearchScrollY: (y) => { savedSearchScrollY = y; },
    getSavedSearchScrollY: () => savedSearchScrollY,
    hasActiveListSubscription: () => Boolean(listUnsubscribe || appState.isAllNotesComplete),
    releaseDetailMemoryCache,
    evictDetailCache: (noteId: string) => {
      if (!noteId) return;
      noteDetailCache.delete(noteId);
      relatedNotesCache.delete(noteId);
    },
    closePdfViewerModal,
    protectLockedDetailOnBackground: () => {
      if (currentScreen() === 'detail' && appState.currentNote?.locked) {
        detailRenderToken++;
        inFlightNoteId = null;
        appState.currentNote = null;
        isCurrentNotePartial = false;
        detailHistoryStack = [];
        const detailEl = $('detail-content');
        if (detailEl) detailEl.innerHTML = '';
        if (detailFrom === 'home' || !appState.currentCat) {
          appState.currentCat = null;
          appState.currentTag = null;
          showAppScreen('home');
        } else if (detailFrom === 'search' && deps.restoreSearchScreenIfHasContent()) {
          // 검색 결과 화면으로 복귀 완료
        } else {
          goBackToList();
        }
      }
    },
    flushPendingDeleteImmediate: commitPendingDeleteNow,
    resumeInterruptedDeletes,
    syncListFromAllNotesCache: (notes: NoteIndexItem[], forceSync = false) => {
      if (currentScreen() === 'detail' && appState.currentNote) {
        const slot = $('detail-backlinks-slot');
        if (slot && slot.childElementCount === 0) {
          renderBacklinksForCurrentNote(appState.currentNote, detailRenderToken);
        }
      }
      if (!listCatId || (listUnsubscribe && !forceSync)) return;
      listNotesCache = notes.filter(n => !hiddenPendingDeleteIds.has(n.id) && getNoteCategories(n).includes(listCatId!));
      if (currentScreen() === 'list') {
        renderList();
      } else {
        lastRenderedListSignature = '';
      }
    },
  };
}
