import {
  collection,
  doc,
  documentId,
  query,
  where,
  onSnapshot,
  getDocs,
  getDoc,
  setDoc,
  runTransaction,
  writeBatch,
  increment,
  Timestamp,
  Transaction
} from 'firebase/firestore';
import { db } from './firebase';
import { appState } from '../state';
import { Note, NoteIndexItem } from '../types';
import {
  extractWikiLinks,
  normalizeWikiLinkKey,
  replaceRenamedWikiLinks,
  toMillis
} from '../utils/formatter';
import {
  getCachedBodyRecord,
  upsertNoteBodiesToLocalDb
} from './notesCache';

export const CATEGORIES: Record<string, { name: string; icon: string }> = {
  memory:         { name: '기억',       icon: '💭' },
  ref_science:    { name: '과학',       icon: '🔬' },
  ref_art:        { name: '예술/종교',       icon: '🎨' },
  nature:         { name: '식물/새/곤충',  icon: '🌿' },
  it_history:     { name: 'IT/역사/문화', icon: '💻' },
  ref_others:     { name: '좋은글/건강/기타',       icon: '📋' },
  finance_realty: { name: '경제/금융/부동산', icon: '💰' },
  office:         { name: '법률/사무실', icon: '💼' },
  family:         { name: '가족/private', icon: '👨‍👩‍👧‍👦' },
};

export const SUB_TAGS: Record<string, string[]> = {
  ref_science: ['물리', '수학', '화학', '생명', '지구/지질', '돌/암석', '과학일반'],
  ref_art: ['문학/철학', '미술', '음악', '종교', '언어/미학/책'],
  nature: ['나무', '풀/꽃', '양치/선태', '균류/지의류', '새', '절지/곤충', '동/식물(포괄)'],
  it_history: ['IT', '국가/역사/문화', '생활/화폐'],
  finance_realty: ['경제', '금융/crypto', '부동산'],
  ref_others: ['좋은글', '건강', '레시피', '여행', '영화', '기타'],
  office: ['법률', '사무실'],
  family: ['가족', 'private']
};

// 구버전 태그명 자동 치환 맵 (전역 고유 태그명)
const LEGACY_TAG_RENAME_MAP: Record<string, string> = {
  문학: '문학/철학',
};

// 카테고리별 구버전 '기타' 태그 치환 맵
const CATEGORY_ETC_RENAME_MAP: Record<string, string> = {
  ref_science: '과학일반',
  ref_art: '언어/미학/책',
  nature: '동/식물(포괄)',
};

// '기타'를 하위 태그로 그대로 유지하는 카테고리 목록 (좋은글/건강/기타)
const CATS_KEEPING_ETC_TAG = new Set(['ref_others']);

/**
 * 메모의 카테고리 구성을 기준으로 구버전 '기타' 태그를 치환할 새 태그명을 반환합니다.
 * 좋은글/건강/기타(ref_others) 전용 메모의 '기타'는 그대로 유지(null 반환)합니다.
 */
function resolveLegacyEtcReplacement(data: any): string | null {
  const cats = getNoteCategories(data);
  if (cats.length === 0) return null;
  const primary =
    typeof data?.category === 'string' && data.category in CATEGORIES ? data.category : cats[0];
  const ordered = [primary, ...cats.filter(c => c !== primary)];
  for (const c of ordered) {
    if (c in CATEGORY_ETC_RENAME_MAP) return CATEGORY_ETC_RENAME_MAP[c];
    if (CATS_KEEPING_ETC_TAG.has(c)) return null;
  }
  return null;
}

function normalizeTagName(raw: string, etcReplacement: string | null): string {
  const trimmed = raw.trim();
  if (trimmed === '기타' && etcReplacement) {
    return etcReplacement;
  }
  return LEGACY_TAG_RENAME_MAP[trimmed] || trimmed;
}

// 메모 객체에서 복수 카테고리 배열을 안전하게 추출 (구버전 단일 category 호환)
export function getNoteCategories(data: any): string[] {
  if (!data) return [];
  if (Array.isArray(data.categories) && data.categories.length > 0) {
    const valid = Array.from(new Set(data.categories.filter((c: any) => typeof c === 'string' && c in CATEGORIES))) as string[];
    if (valid.length > 0) return valid;
  }
  if (typeof data.category === 'string' && data.category) {
    return [data.category];
  }
  return [];
}

// 메모 객체에서 복수 태그 배열을 안전하게 추출 (구버전 단일 tag 및 변경된 레거시 태그명 자동 호환)
export function getNoteTags(data: any): string[] {
  if (!data) return [];
  const etcReplacement = resolveLegacyEtcReplacement(data);
  if (Array.isArray(data.tags)) {
    return Array.from(
      new Set(
        data.tags
          .filter((t: any) => typeof t === 'string' && t.trim() !== '')
          .map((t: string) => normalizeTagName(t, etcReplacement))
      )
    ) as string[];
  }
  if (typeof data.tag === 'string' && data.tag.trim() !== '') {
    return [normalizeTagName(data.tag, etcReplacement)];
  }
  return [];
}

// Firestore 단일 문서 1MiB 제한을 안전하게 회피하기 위한 오버플로우 샤드 임계값
export const MAX_NOTES_PER_INDEX_SHARD = 550;
export const MAX_INDEX_SHARD_BYTES = 700 * 1024; // 약 700KB 단위로 자동 분할

const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function estimateJsonUtf8Bytes(item: unknown): number {
  try {
    const str = JSON.stringify(item);
    if (!str) return 128;
    if (utf8Encoder) return utf8Encoder.encode(str).length;
    let bytes = 0;
    for (let i = 0; i < str.length; i++) {
      bytes += str.charCodeAt(i) > 0x7f ? 3 : 1;
    }
    return bytes;
  } catch {
    return 512;
  }
}

/**
 * 대량 메모 누적 시 Firestore 단일 문서 1MiB 한계를 넘지 않도록 인덱스 배열을 샤드 단위로 분할합니다.
 * - 일반적인 규모에서는 단일 샤드([notes])를 반환하므로 기존 문서 구조와 100% 호환되며 추가 읽기 비용이 없습니다.
 */
export function splitNotesIntoIndexShards(
  notes: NoteIndexItem[],
  maxItemsPerShard = MAX_NOTES_PER_INDEX_SHARD,
  maxBytesPerShard = MAX_INDEX_SHARD_BYTES
): NoteIndexItem[][] {
  if (!Array.isArray(notes) || notes.length === 0) return [[]];

  const shards: NoteIndexItem[][] = [];
  let currentShard: NoteIndexItem[] = [];
  let currentBytes = 0;

  for (const item of notes) {
    const approxBytes = estimateJsonUtf8Bytes(item);

    const exceedsCount = currentShard.length >= maxItemsPerShard;
    const exceedsBytes = currentShard.length > 0 && currentBytes + approxBytes > maxBytesPerShard;

    if (exceedsCount || exceedsBytes) {
      shards.push(currentShard);
      currentShard = [];
      currentBytes = 0;
    }
    currentShard.push(item);
    currentBytes += approxBytes;
  }

  if (currentShard.length > 0 || shards.length === 0) {
    shards.push(currentShard);
  }
  return shards;
}

// 카테고리별 note_index 샤드 문서 참조 헬퍼
// - shardIdx === 0: note_index/{uid}_{category} (기본 샤드, 기존과 동일)
// - shardIdx >= 1: note_index/{uid}_{category}__s{shardIdx} (오버플로우 샤드)
function catIndexRef(uid: string, category: string, shardIdx = 0) {
  const docId = shardIdx === 0 ? `${uid}_${category}` : `${uid}_${category}__s${shardIdx}`;
  return doc(db, 'note_index', docId);
}

interface CategoryShardState {
  notes: NoteIndexItem[];
  prevShardCount: number;
  exists: boolean;
}

function dedupeIndexItems(items: NoteIndexItem[]): NoteIndexItem[] {
  const map = new Map<string, NoteIndexItem>();
  for (const item of items) {
    if (item && item.id) {
      map.set(item.id, item);
    }
  }
  return Array.from(map.values());
}

/**
 * 트랜잭션 내에서 여러 카테고리의 모든 샤드(기본 + 오버플로우)를 모든 쓰기 작업 이전에 일괄 조회합니다.
 */
async function readCategoryShardsInTx(
  t: Transaction,
  uid: string,
  categories: string[]
): Promise<Map<string, CategoryShardState>> {
  const uniqueCats = Array.from(new Set(categories.filter(c => Boolean(c) && c in CATEGORIES)));
  const primarySnaps = await Promise.all(uniqueCats.map(c => t.get(catIndexRef(uid, c, 0))));

  const overflowTasks: Array<{ cat: string; shardIdx: number; promise: Promise<any> }> = [];
  uniqueCats.forEach((c, idx) => {
    const snap = primarySnaps[idx];
    if (!snap.exists()) return;
    const shardCount = Math.max(1, Number(snap.data()?.shardCount) || 1);
    for (let s = 1; s < shardCount; s++) {
      overflowTasks.push({
        cat: c,
        shardIdx: s,
        promise: t.get(catIndexRef(uid, c, s)),
      });
    }
  });

  const overflowSnaps = overflowTasks.length > 0
    ? await Promise.all(overflowTasks.map(task => task.promise))
    : [];

  const overflowByCat = new Map<string, NoteIndexItem[][]>();
  overflowTasks.forEach((task, idx) => {
    const snap = overflowSnaps[idx];
    const list: NoteIndexItem[] = snap.exists() ? (snap.data()?.notes || []) : [];
    if (!overflowByCat.has(task.cat)) overflowByCat.set(task.cat, []);
    overflowByCat.get(task.cat)!.push(list);
  });

  const result = new Map<string, CategoryShardState>();
  uniqueCats.forEach((c, idx) => {
    const snap = primarySnaps[idx];
    if (!snap.exists()) {
      result.set(c, { notes: [], prevShardCount: 1, exists: false });
      return;
    }
    const data = snap.data() || {};
    const prevShardCount = Math.max(1, Number(data.shardCount) || 1);
    const primaryList: NoteIndexItem[] = data.notes || [];
    const extraLists = overflowByCat.get(c) || [];
    const merged = dedupeIndexItems([primaryList, ...extraLists].flat());
    result.set(c, { notes: merged, prevShardCount, exists: true });
  });

  return result;
}

/**
 * 트랜잭션 내에서 카테고리 인덱스 항목들을 샤드 분할하여 저장하고, 줄어든 잉여 오버플로우 샤드는 정리합니다.
 */
function writeCategoryShardsInTx(
  t: Transaction,
  uid: string,
  category: string,
  notes: NoteIndexItem[],
  prevShardCount: number
) {
  const deduped = dedupeIndexItems(notes);
  const shards = splitNotesIntoIndexShards(deduped);
  const nextShardCount = shards.length;

  t.set(
    catIndexRef(uid, category, 0),
    { notes: shards[0], shardCount: nextShardCount }
  );

  for (let s = 1; s < nextShardCount; s++) {
    t.set(catIndexRef(uid, category, s), { notes: shards[s], shardIndex: s });
  }

  for (let s = nextShardCount; s < prevShardCount; s++) {
    t.delete(catIndexRef(uid, category, s));
  }
}

// ─────────────────────────────────────────────
// 인덱스 / 메모 CRUD (복수 카테고리 + 오버플로우 샤딩 + 전체 백링크 추출 지원)
// ─────────────────────────────────────────────

export const SNIPPET_LEN = 200;

function requireUid(): string {
  if (!appState.currentUser) throw new Error('인증 정보가 없습니다.');
  return appState.currentUser.uid;
}

function metaRefOf(uid: string) {
  return doc(db, 'user_meta', uid);
}

// Firestore 보안 규칙(links <= 500개, 각 항목 <= 250자, 잠금 메모는 빈 배열)에 맞춘 위키 링크 배열 생성
function buildSafeNoteLinks(body: unknown, isLocked: boolean): string[] {
  if (isLocked || typeof body !== 'string' || !body) return [];
  return extractWikiLinks(body)
    .map(l => l.slice(0, 250))
    .filter(Boolean)
    .slice(0, 500);
}

// 메모 데이터 → 인덱스 항목 변환 (목록 표시 및 전체 백링크 추적에 필요한 필드 포함)
export function toIndexItem(id: string, data: any, shardCategory?: string): NoteIndexItem {
  const cats = getNoteCategories(data);
  const primaryCat = shardCategory || data.category || cats[0] || '';
  const effectiveCats = cats.length > 0 ? cats : (primaryCat ? [primaryCat] : []);
  const tags = getNoteTags({ ...data, category: primaryCat, categories: effectiveCats });
  const isLocked = !!data.locked;
  const links = isLocked
    ? []
    : typeof data.body === 'string'
      ? extractWikiLinks(data.body)
      : Array.isArray(data.links)
        ? data.links
        : [];

  return {
    id,
    title: data.title || '',
    category: primaryCat,
    categories: cats.length > 0 ? cats : (primaryCat ? [primaryCat] : []),
    tag: tags[0] || '',
    tags,
    // 잠금 메모는 본문 미리보기와 링크 목록을 인덱스에 남기지 않음
    snippet: isLocked ? '' : (typeof data.body === 'string' ? data.body.substring(0, SNIPPET_LEN) : (data.snippet || '')),
    keywords: data.keywords || '',
    links,
    createdAt: data.createdAt || null,
    updatedAt: data.updatedAt || null,
    pinned: !!data.pinned,
    pinnedAt: data.pinnedAt || null,
    locked: isLocked,
    embeddingUpdatedAt: data.embeddingUpdatedAt || null,
    embeddingModel: data.embeddingModel || null,
  };
}

// 오프라인 저장 시 추후 재빌드해야 할 더티 카테고리 기록 헬퍼
const OFFLINE_DIRTY_CATS_KEY_PREFIX = 'mynote_offline_dirty_cats_v1_';

function isOfflineWriteError(err: any): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  const code = String(err?.code || '');
  const msg = String(err?.message || '');
  return code === 'unavailable' || /offline|unavailable|network error|failed to get document/i.test(msg);
}

function markOfflineDirtyCategories(uid: string, categories: string[]) {
  if (!uid || categories.length === 0) return;
  try {
    const key = `${OFFLINE_DIRTY_CATS_KEY_PREFIX}${uid}`;
    const prevRaw = localStorage.getItem(key);
    const prev: string[] = prevRaw ? JSON.parse(prevRaw) : [];
    const merged = Array.from(new Set([...prev, ...categories.filter(c => c in CATEGORIES)]));
    localStorage.setItem(key, JSON.stringify(merged));
  } catch {}
}

/**
 * 오프라인 상태에서 작성·수정·삭제된 메모가 있을 경우 온라인 복귀 시 해당 카테고리의 샤드 인덱스와 카운트를 자동 동기화합니다.
 */
let offlineFlushPromise: Promise<void> | null = null;
export async function flushOfflineCategoryIndexes(): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  const uid = appState.currentUser?.uid;
  if (!uid) return;
  if (offlineFlushPromise) return offlineFlushPromise;

  const key = `${OFFLINE_DIRTY_CATS_KEY_PREFIX}${uid}`;
  let dirtyCats: string[] = [];
  try {
    const raw = localStorage.getItem(key);
    if (raw) dirtyCats = JSON.parse(raw);
  } catch {}
  if (!Array.isArray(dirtyCats) || dirtyCats.length === 0) return;

  offlineFlushPromise = (async () => {
    try {
      const validCats = dirtyCats.filter(c => typeof c === 'string' && c in CATEGORIES);
      const processedSet = new Set(validCats);
      for (const catId of validCats) {
        await rebuildCategoryIndex(catId);
      }
      try {
        const latestRaw = localStorage.getItem(key);
        if (latestRaw) {
          const latestArr = JSON.parse(latestRaw);
          if (Array.isArray(latestArr)) {
            const remaining = latestArr.filter(
              (c: any) => typeof c === 'string' && c in CATEGORIES && !processedSet.has(c)
            );
            if (remaining.length > 0) {
              localStorage.setItem(key, JSON.stringify(Array.from(new Set(remaining))));
            } else {
              localStorage.removeItem(key);
            }
          } else {
            localStorage.removeItem(key);
          }
        } else {
          localStorage.removeItem(key);
        }
      } catch {}
    } catch (e) {
      console.warn('오프라인 인덱스 지연 동기화 보류:', e);
    } finally {
      offlineFlushPromise = null;
    }
  })();

  return offlineFlushPromise;
}

// 새 메모 생성: 메모 문서 + 선택된 모든 카테고리 샤드 인덱스 + 카운트를 하나의 트랜잭션으로 처리 (오프라인 시 로컬 캐시 배치 폴백)
export async function createNoteWithIndex(noteData: Partial<Note>): Promise<string> {
  const uid = requireUid();
  const cats = getNoteCategories(noteData);
  const primaryCat = cats[0] || noteData.category || '';
  const targetCats = (cats.length > 0 ? cats : (primaryCat ? [primaryCat] : []))
    .filter(c => c in CATEGORIES);
  const noteRef = doc(collection(db, 'notes'));
  const nowTs = Timestamp.now();
  const isLocked = !!noteData.locked;
  const fullData = {
    ...noteData,
    uid,
    createdAt: nowTs,
    category: primaryCat,
    categories: targetCats,
    tag: getNoteTags(noteData)[0] || null,
    tags: getNoteTags(noteData),
    links: buildSafeNoteLinks(noteData.body, isLocked),
  };

  const applyOfflineCreateFallback = () => {
    const batch = writeBatch(db);
    batch.set(noteRef, fullData);
    batch.set(metaRefOf(uid), { totalNotesCount: increment(1) }, { merge: true });
    // persistentLocalCache에 즉시 기록하고 네트워크 복구 시 서버로 자동 전송
    batch.commit().catch(err => console.warn('오프라인 새 메모 배치 동기화 오류:', err));
    markOfflineDirtyCategories(uid, targetCats);
    if (Array.isArray(appState.allNotesCache)) {
      const idxItem = toIndexItem(noteRef.id, fullData, primaryCat);
      appState.allNotesCache = [idxItem, ...appState.allNotesCache.filter(n => n.id !== noteRef.id)];
    }
  };

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    applyOfflineCreateFallback();
  } else {
    try {
      await runTransaction(db, async (t) => {
        const shardStates = await readCategoryShardsInTx(t, uid, targetCats);
        t.set(noteRef, fullData);
        const countUpdates: Record<string, any> = {};

        targetCats.forEach((c) => {
          const state = shardStates.get(c) || { notes: [], prevShardCount: 1, exists: false };
          const notesIndex = state.notes.filter(n => n.id !== noteRef.id);
          notesIndex.push(toIndexItem(noteRef.id, fullData, c));
          writeCategoryShardsInTx(t, uid, c, notesIndex, state.prevShardCount);
          countUpdates[c] = notesIndex.length;
        });

        const metaPayload: Record<string, any> = { totalNotesCount: increment(1) };
        if (Object.keys(countUpdates).length > 0) {
          metaPayload.categoryCount = countUpdates;
        }
        t.set(metaRefOf(uid), metaPayload, { merge: true });
      });
    } catch (err) {
      if (!isOfflineWriteError(err)) throw err;
      applyOfflineCreateFallback();
    }
  }

  upsertNoteBodiesToLocalDb(uid, [
    {
      id: noteRef.id,
      body: fullData.body || '',
      locked: !!fullData.locked,
      updatedMs: nowTs.toMillis(),
    },
  ]).catch(() => {});

  return noteRef.id;
}

// 다른 기기 동시 수정 충돌 감지용 전용 에러
export class NoteConflictError extends Error {
  serverNote: Partial<Note>;
  serverUpdatedMs: number;

  constructor(serverNote: Partial<Note>, serverUpdatedMs: number) {
    super('다른 기기에서 더 최근에 수정된 메모입니다.');
    this.name = 'NoteConflictError';
    this.serverNote = serverNote;
    this.serverUpdatedMs = serverUpdatedMs;
  }
}

export interface UpdateNoteOptions {
  expectedUpdatedMs?: number;
  forceOverwrite?: boolean;
}

// 메모 수정: 메모 문서 + 샤드 인덱스(복수 카테고리 추가·유지·제거 반영) + 카운트를 하나의 트랜잭션으로 처리 (오프라인 시 로컬 캐시 배치 폴백)
export async function updateNoteWithIndex(
  noteId: string,
  updateData: Partial<Note>,
  oldNote: Partial<Note>,
  options?: UpdateNoteOptions
): Promise<{ updatedAt: Timestamp }> {
  const uid = requireUid();
  const noteRef = doc(db, 'notes', noteId);
  const nowTs = Timestamp.now();
  let finalMerged: Record<string, any> = {};

  const applyOfflineUpdateFallback = () => {
    const oldCats = getNoteCategories(oldNote);
    const newCatsRaw = getNoteCategories(updateData);
    const newCats = newCatsRaw.length > 0 ? newCatsRaw : oldCats;
    const primaryCat = newCats[0] || updateData.category || oldNote.category || '';
    const newTags = updateData.tags !== undefined || updateData.tag !== undefined
      ? getNoteTags({ ...oldNote, ...updateData, category: primaryCat, categories: newCats })
      : getNoteTags({ ...oldNote, category: primaryCat, categories: newCats });
    const effectiveLocked = updateData.locked !== undefined ? !!updateData.locked : !!oldNote.locked;
    const effectiveBody = updateData.body !== undefined ? updateData.body : oldNote.body;
    const shouldSyncLinks = updateData.body !== undefined || updateData.locked !== undefined;
    const data = {
      ...updateData,
      category: primaryCat,
      categories: newCats,
      tag: newTags[0] || null,
      tags: newTags,
      ...(shouldSyncLinks ? { links: buildSafeNoteLinks(effectiveBody, effectiveLocked) } : {}),
      updatedAt: nowTs
    };
    finalMerged = { ...oldNote, ...data };
    const allCats = Array.from(new Set([...oldCats, ...newCats])).filter(c => c in CATEGORIES);
    const batch = writeBatch(db);
    batch.update(noteRef, data);
    batch.commit().catch(err => console.warn('오프라인 메모 수정 배치 동기화 오류:', err));
    markOfflineDirtyCategories(uid, allCats);
  };

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    applyOfflineUpdateFallback();
  } else {
    try {
      await runTransaction(db, async (t) => {
        // 1) 트랜잭션 내에서 실제 최신 메모 문서를 선행 조회하여 타 기기 카테고리 변경 등 동시성 정합성 보장
        const noteSnap = await t.get(noteRef);
        const serverOld = noteSnap.exists() ? (noteSnap.data() as Partial<Note>) : oldNote;
        if (
          noteSnap.exists() &&
          !options?.forceOverwrite &&
          typeof options?.expectedUpdatedMs === 'number' &&
          options.expectedUpdatedMs > 0
        ) {
          const serverUpdatedMs = toMillis(serverOld.updatedAt);
          if (serverUpdatedMs > options.expectedUpdatedMs + 1000) {
            throw new NoteConflictError({ id: noteId, ...serverOld }, serverUpdatedMs);
          }
        }
        const baseOld = { ...oldNote, ...serverOld };

        const oldCats = getNoteCategories(baseOld);
        const newCatsRaw = getNoteCategories(updateData);
        const newCats = newCatsRaw.length > 0 ? newCatsRaw : oldCats;
        const primaryCat = newCats[0] || updateData.category || baseOld.category || '';
        const newTags = updateData.tags !== undefined || updateData.tag !== undefined
          ? getNoteTags({ ...baseOld, ...updateData, category: primaryCat, categories: newCats })
          : getNoteTags({ ...baseOld, category: primaryCat, categories: newCats });

        const effectiveLocked = updateData.locked !== undefined ? !!updateData.locked : !!baseOld.locked;
        const effectiveBody = updateData.body !== undefined ? updateData.body : baseOld.body;
        const shouldSyncLinks = updateData.body !== undefined || updateData.locked !== undefined;

        const data = {
          ...updateData,
          category: primaryCat,
          categories: newCats,
          tag: newTags[0] || null,
          tags: newTags,
          ...(shouldSyncLinks ? { links: buildSafeNoteLinks(effectiveBody, effectiveLocked) } : {}),
          updatedAt: nowTs
        };
        const merged = { ...baseOld, ...data };
        finalMerged = merged;
        const allCats = Array.from(new Set([...oldCats, ...newCats])).filter(c => c in CATEGORIES);

        // 2) 모든 관련 카테고리 샤드 선행 조회 (모든 읽기를 쓰기 이전에 완료)
        const shardStates = await readCategoryShardsInTx(t, uid, allCats);

        if (noteSnap.exists()) {
          t.update(noteRef, data);
        } else {
          t.set(noteRef, { ...merged, uid, createdAt: baseOld.createdAt || nowTs });
        }
        const countUpdates: Record<string, any> = {};

        allCats.forEach((c) => {
          const state = shardStates.get(c) || { notes: [], prevShardCount: 1, exists: false };
          const existingList = [...state.notes];
          const isInCat = newCats.includes(c);

          if (isInCat) {
            const item = toIndexItem(noteId, merged, c);
            const pos = existingList.findIndex(n => n.id === noteId);
            if (pos !== -1) existingList[pos] = item;
            else existingList.push(item);
            writeCategoryShardsInTx(t, uid, c, existingList, state.prevShardCount);
            countUpdates[c] = existingList.length;
          } else {
            const filtered = existingList.filter(n => n.id !== noteId);
            writeCategoryShardsInTx(t, uid, c, filtered, state.prevShardCount);
            countUpdates[c] = filtered.length;
          }
        });

        if (Object.keys(countUpdates).length > 0) {
          t.set(metaRefOf(uid), { categoryCount: countUpdates }, { merge: true });
        }
      });
    } catch (err) {
      if (err instanceof NoteConflictError) throw err;
      if (!isOfflineWriteError(err)) throw err;
      applyOfflineUpdateFallback();
    }
  }

  if (typeof finalMerged.body === 'string' || finalMerged.locked !== undefined) {
    upsertNoteBodiesToLocalDb(uid, [
      {
        id: noteId,
        body: typeof finalMerged.body === 'string' ? finalMerged.body : undefined,
        locked: !!finalMerged.locked,
        updatedMs: nowTs.toMillis(),
      },
    ]).catch(() => {});
  }

  return { updatedAt: nowTs };
}

// 백그라운드 임베딩 생성/무효화 완료 시 카테고리 샤드 인덱스 내 해당 메모의 임베딩 메타데이터 동기화
export async function updateNoteIndexEmbeddingMeta(
  noteId: string,
  categories: string[],
  embeddingModel: string | null,
  embeddingUpdatedAt: Timestamp | null
) {
  if (!appState.currentUser || !noteId) return;
  const uid = appState.currentUser.uid;
  const targetCats = Array.from(new Set(categories.filter(c => c && c in CATEGORIES)));
  if (targetCats.length === 0) return;

  await runTransaction(db, async (t) => {
    const shardStates = await readCategoryShardsInTx(t, uid, targetCats);
    targetCats.forEach((c) => {
      const state = shardStates.get(c);
      if (!state || !state.exists) return;
      let changed = false;
      const updatedList = state.notes.map(item => {
        if (item.id !== noteId) return item;
        changed = true;
        return {
          ...item,
          embeddingModel,
          embeddingUpdatedAt
        };
      });
      if (changed) {
        writeCategoryShardsInTx(t, uid, c, updatedList, state.prevShardCount);
      }
    });
  });
}

/**
 * 일괄 임베딩 완료 후 notes 전체 컬렉션을 다시 읽지 않고(추가 읽기 0건),
 * 변경된 카테고리 인덱스 샤드들의 임베딩 메타데이터만 한 번에 일괄 갱신합니다.
 */
export async function batchUpdateNoteIndexEmbeddingMeta(
  updatesByNoteId: Map<string, { categories: string[]; embeddingModel: string | null; embeddingUpdatedAt: Timestamp | null }>
) {
  if (!appState.currentUser || updatesByNoteId.size === 0) return;
  const uid = appState.currentUser.uid;
  const touchedCatsSet = new Set<string>();
  for (const info of updatesByNoteId.values()) {
    for (const c of info.categories) {
      if (c && c in CATEGORIES) touchedCatsSet.add(c);
    }
  }
  const targetCats = Array.from(touchedCatsSet);
  if (targetCats.length === 0) return;

  await runTransaction(db, async (t) => {
    const shardStates = await readCategoryShardsInTx(t, uid, targetCats);
    for (const c of targetCats) {
      const state = shardStates.get(c);
      if (!state || !state.exists) continue;
      let changed = false;
      const updatedList = state.notes.map(item => {
        const upd = updatesByNoteId.get(item.id);
        if (!upd) return item;
        changed = true;
        return {
          ...item,
          embeddingModel: upd.embeddingModel,
          embeddingUpdatedAt: upd.embeddingUpdatedAt
        };
      });
      if (changed) {
        writeCategoryShardsInTx(t, uid, c, updatedList, state.prevShardCount);
      }
    }
  });
}

// 메모 삭제: 메모 문서 + 속해 있던 모든 카테고리 샤드 인덱스 + 카운트를 하나의 트랜잭션으로 처리 (오프라인 시 로컬 캐시 배치 폴백)
export async function deleteNoteWithIndex(noteId: string, oldNote: Partial<Note>) {
  const uid = requireUid();
  const noteRef = doc(db, 'notes', noteId);

  const applyOfflineDeleteFallback = () => {
    const allOldCats = getNoteCategories(oldNote).filter(c => c in CATEGORIES);
    const batch = writeBatch(db);
    batch.delete(noteRef);
    batch.set(metaRefOf(uid), { totalNotesCount: increment(-1) }, { merge: true });
    batch.commit().catch(err => console.warn('오프라인 메모 삭제 배치 동기화 오류:', err));
    markOfflineDirtyCategories(uid, allOldCats);
  };

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    applyOfflineDeleteFallback();
    return;
  }

  try {
    await runTransaction(db, async (t) => {
      const noteSnap = await t.get(noteRef);
      const serverOld = noteSnap.exists() ? (noteSnap.data() as Partial<Note>) : {};
      const allOldCats = Array.from(new Set([...getNoteCategories(oldNote), ...getNoteCategories(serverOld)]))
        .filter(c => c in CATEGORIES);
      const shardStates = await readCategoryShardsInTx(t, uid, allOldCats);

      if (noteSnap.exists()) {
        t.delete(noteRef);
      }
      const countUpdates: Record<string, any> = {};
      let wasRemovedFromAny = false;

      allOldCats.forEach((c) => {
        const state = shardStates.get(c) || { notes: [], prevShardCount: 1, exists: false };
        const filtered = state.notes.filter(n => n.id !== noteId);
        writeCategoryShardsInTx(t, uid, c, filtered, state.prevShardCount);
        countUpdates[c] = filtered.length;
        if (filtered.length !== state.notes.length) {
          wasRemovedFromAny = true;
        }
      });

      const metaPayload: Record<string, any> = {};
      if (Object.keys(countUpdates).length > 0) {
        metaPayload.categoryCount = countUpdates;
      }
      if (wasRemovedFromAny || noteSnap.exists()) {
        metaPayload.totalNotesCount = increment(-1);
      }
      if (Object.keys(metaPayload).length > 0) {
        t.set(metaRefOf(uid), metaPayload, { merge: true });
      }
    });
  } catch (err) {
    if (!isOfflineWriteError(err)) throw err;
    applyOfflineDeleteFallback();
  }
}

/**
 * 인앱 로컬 내보내기(JSON / Markdown 백업)를 위해 현재 사용자의 전체 메모 원본을 최신순으로 조회합니다.
 */
export async function fetchAllUserNotesForExport(includeLocked: boolean): Promise<Note[]> {
  const uid = requireUid();
  const q = query(collection(db, 'notes'), where('uid', '==', uid));
  const snap = await getDocs(q);
  const notes: Note[] = [];
  for (const d of snap.docs) {
    const data = d.data() as Partial<Note>;
    if (!includeLocked && data.locked) continue;
    notes.push({
      id: d.id,
      uid,
      title: data.title || '',
      category: data.category || '',
      categories: getNoteCategories(data),
      tag: data.tag || null,
      tags: getNoteTags(data),
      body: data.body || '',
      images: Array.isArray(data.images) ? data.images : [],
      keywords: data.keywords || '',
      pinned: !!data.pinned,
      pinnedAt: data.pinnedAt || null,
      locked: !!data.locked,
      createdAt: data.createdAt || null,
      updatedAt: data.updatedAt || null,
    });
  }
  notes.sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
  return notes;
}

// 카테고리 인덱스를 notes 컬렉션 기준으로 재구성 (단일 category + 복수 categories + 샤딩 모두 포함)
export async function rebuildCategoryIndex(catId: string) {
  const uid = requireUid();
  const qSingle = query(collection(db, 'notes'),
    where('uid', '==', uid),
    where('category', '==', catId));
  const qMulti = query(collection(db, 'notes'),
    where('uid', '==', uid),
    where('categories', 'array-contains', catId));
  const [snapSingle, snapMulti] = await Promise.all([getDocs(qSingle), getDocs(qMulti)]);
  const map = new Map<string, NoteIndexItem>();
  const bodyUpdates: Array<{ id: string; body?: string; locked?: boolean; updatedMs?: number }> = [];

  for (const d of [...snapSingle.docs, ...snapMulti.docs]) {
    const data = d.data();
    map.set(d.id, toIndexItem(d.id, data, catId));
    bodyUpdates.push({
      id: d.id,
      body: typeof data.body === 'string' ? data.body : '',
      locked: !!data.locked,
      updatedMs: toMillis(data.updatedAt) || toMillis(data.createdAt) || Date.now(),
    });
  }
  const notesIndex = Array.from(map.values());

  await runTransaction(db, async (t) => {
    const stateMap = await readCategoryShardsInTx(t, uid, [catId]);
    const prevShardCount = stateMap.get(catId)?.prevShardCount || 1;
    writeCategoryShardsInTx(t, uid, catId, notesIndex, prevShardCount);
    t.set(metaRefOf(uid), { categoryCount: { [catId]: notesIndex.length } }, { merge: true });
  });

  if (bodyUpdates.length > 0) {
    upsertNoteBodiesToLocalDb(uid, bodyUpdates).catch(() => {});
  }
}

/**
 * 메모 제목이 변경되었을 때 기존 제목을 [[이전 제목]]으로 참조하던 다른 메모들의 본문과 인덱스를 자동으로 일괄 갱신합니다.
 */
export async function propagateNoteTitleRename(
  renamedNoteId: string,
  oldTitle: string,
  newTitle: string
): Promise<number> {
  if (!appState.currentUser) return 0;
  const normOld = normalizeWikiLinkKey(oldTitle);
  const normNew = normalizeWikiLinkKey(newTitle);
  if (!normOld || !normNew || normOld === normNew) return 0;

  const idKey = `id:${renamedNoteId}`;
  const candidates = (appState.allNotesCache || []).filter(item => {
    if (!item?.id || item.id === renamedNoteId) return false;
    if (Array.isArray(item.links)) {
      return item.links.includes(normOld) || item.links.includes(idKey);
    }
    return (item.snippet || '').toLowerCase().includes(`[[${normOld}`);
  });

  if (candidates.length === 0) return 0;

  let updatedCount = 0;
  for (const cand of candidates) {
    try {
      const full = await getSingleNote(cand.id);
      if (!full || typeof full.body !== 'string') continue;
      const replaced = replaceRenamedWikiLinks(full.body, oldTitle, newTitle, renamedNoteId);
      if (!replaced.changed) continue;
      await updateNoteWithIndex(cand.id, { body: replaced.body }, full);
      updatedCount++;
    } catch (e) {
      console.warn(`위키 링크 제목 자동 갱신 실패 (${cand.id}):`, e);
    }
  }
  return updatedCount;
}

const TAG_MIGRATION_FLAG_PREFIX = 'mynote_tag_mig_v4_';
let legacyTagMigrationPromise: Promise<number> | null = null;

function hasRawLegacyTag(data: any): boolean {
  if (!data) return false;
  const rawList: string[] = [];
  if (typeof data.tag === 'string' && data.tag.trim()) rawList.push(data.tag.trim());
  if (Array.isArray(data.tags)) {
    for (const t of data.tags) {
      if (typeof t === 'string' && t.trim()) rawList.push(t.trim());
    }
  }
  if (rawList.includes('문학')) return true;
  if (rawList.includes('기타') && resolveLegacyEtcReplacement(data) !== null) return true;
  return false;
}

/**
 * 구버전 태그(과학: '기타' → '과학일반' / 예술·종교: '문학' → '문학/철학', '기타' → '언어/미학/책' / 식물·새·곤충: '기타' → '동/식물(포괄)')가
 * 남아 있는 기존 메모 문서(notes)와 카테고리 샤드 인덱스(note_index)를 영구 일괄 마이그레이션합니다.
 * (좋은글/건강/기타 카테고리의 '기타'는 유지하며, 최초 1회 완료 후 추가 네트워크 조회 0회)
 */
export function migrateLegacyTagsOnce(currentIndexNotes?: NoteIndexItem[]): Promise<number> {
  if (legacyTagMigrationPromise) return legacyTagMigrationPromise;
  const uid = appState.currentUser?.uid;
  if (!uid || isEditorModalCurrentlyOpen()) return Promise.resolve(0);

  const flagKey = `${TAG_MIGRATION_FLAG_PREFIX}${uid}`;
  const hasAnyInIndex = Array.isArray(currentIndexNotes) && currentIndexNotes.some(hasRawLegacyTag);
  try {
    if (localStorage.getItem(flagKey) === '1' && !hasAnyInIndex) {
      return Promise.resolve(0);
    }
  } catch {}

  legacyTagMigrationPromise = (async () => {
    try {
      const [snapLitSingle, snapLitMulti, snapEtcSingle, snapEtcMulti] = await Promise.all([
        getDocs(query(collection(db, 'notes'), where('uid', '==', uid), where('tag', '==', '문학'))),
        getDocs(query(collection(db, 'notes'), where('uid', '==', uid), where('tags', 'array-contains', '문학'))),
        getDocs(query(collection(db, 'notes'), where('uid', '==', uid), where('tag', '==', '기타'))),
        getDocs(query(collection(db, 'notes'), where('uid', '==', uid), where('tags', 'array-contains', '기타'))),
      ]);

      const docMap = new Map<string, { category?: any; categories?: any; tag?: any; tags?: any }>();
      for (const d of [...snapLitSingle.docs, ...snapLitMulti.docs, ...snapEtcSingle.docs, ...snapEtcMulti.docs]) {
        if (docMap.has(d.id)) continue;
        const data = d.data();
        if (hasRawLegacyTag(data)) {
          docMap.set(d.id, {
            category: data.category,
            categories: data.categories,
            tag: data.tag,
            tags: data.tags,
          });
        }
      }

      const touchedCats = new Set<string>(['ref_science', 'ref_art', 'nature']);
      if (Array.isArray(currentIndexNotes)) {
        for (const item of currentIndexNotes) {
          if (hasRawLegacyTag(item)) {
            getNoteCategories(item).forEach(c => touchedCats.add(c));
          }
        }
      }

      const entries = Array.from(docMap.entries());
      const BATCH_LIMIT = 400;
      for (let i = 0; i < entries.length; i += BATCH_LIMIT) {
        const slice = entries.slice(i, i + BATCH_LIMIT);
        const batch = writeBatch(db);
        for (const [noteId, meta] of slice) {
          getNoteCategories(meta).forEach(c => touchedCats.add(c));
          const nextTags = getNoteTags(meta);
          batch.update(doc(db, 'notes', noteId), {
            tag: nextTags[0] || null,
            tags: nextTags,
          });
        }
        await batch.commit();
      }

      if (entries.length > 0 || hasAnyInIndex) {
        const targetCats = Array.from(touchedCats).filter(c => c in CATEGORIES);
        if (targetCats.length > 0) {
          await runTransaction(db, async (t) => {
            const shardStates = await readCategoryShardsInTx(t, uid, targetCats);
            for (const c of targetCats) {
              const state = shardStates.get(c);
              if (!state || !state.exists) continue;
              if (!state.notes.some(hasRawLegacyTag)) continue;
              const updatedNotes = state.notes.map(item => {
                if (!hasRawLegacyTag(item)) return item;
                const normalizedTags = getNoteTags(item);
                return {
                  ...item,
                  tag: normalizedTags[0] || '',
                  tags: normalizedTags,
                };
              });
              writeCategoryShardsInTx(t, uid, c, updatedNotes, state.prevShardCount);
            }
          });
        }
      }

      try {
        localStorage.setItem(flagKey, '1');
      } catch {}
      return entries.length;
    } catch (e) {
      console.warn('레거시 태그 마이그레이션 오류:', e);
      return 0;
    } finally {
      legacyTagMigrationPromise = null;
    }
  })();

  return legacyTagMigrationPromise;
}

/**
 * 비잠금 긴 메모(snippet >= 200자) 중 아직 로컬 전체 본문 검색 캐시가 없거나 구버전인 메모를 배치로 조회해 채웁니다.
 * 최초 1회 동기화 후에는 IndexedDB에 영구 유지되어 이후 추가 네트워크 읽기가 발생하지 않습니다.
 */
function isEditorModalCurrentlyOpen(): boolean {
  if (typeof document === 'undefined') return false;
  const el = document.getElementById('note-modal') as HTMLDialogElement | null;
  if (!el) return false;
  return Boolean(el.open || (el.style && el.style.display && el.style.display !== 'none'));
}

let bodySyncPromise: Promise<boolean> | null = null;
export function syncMissingNoteBodiesForSearch(): Promise<boolean> {
  if (bodySyncPromise) return bodySyncPromise;
  const uid = appState.currentUser?.uid;
  if (!uid || isEditorModalCurrentlyOpen()) return Promise.resolve(false);

  bodySyncPromise = (async () => {
    try {
      const allItems = appState.allNotesCache || [];
      if (allItems.length === 0) return false;

      const missingIds: string[] = [];
      const shortItemsToSeed: Array<{ id: string; body: string; locked: boolean; updatedMs: number }> = [];

      for (const item of allItems) {
        if (!item?.id) continue;
        if (item.locked) continue;
        const itemUpdatedMs = toMillis(item.updatedAt) || toMillis(item.createdAt) || 1;
        const cached = getCachedBodyRecord(item.id);
        if (cached && cached.updatedMs >= itemUpdatedMs) continue;

        const snip = item.snippet || '';
        // 200자 미만 메모는 snippet 자체가 곧 전체 본문이므로 네트워크 조회 없이 즉시 시드
        if (snip.length < SNIPPET_LEN) {
          shortItemsToSeed.push({
            id: item.id,
            body: snip,
            locked: false,
            updatedMs: itemUpdatedMs,
          });
        } else {
          missingIds.push(item.id);
        }
      }

      let updatedAny = false;
      if (shortItemsToSeed.length > 0) {
        if (appState.currentUser?.uid !== uid || isEditorModalCurrentlyOpen()) return false;
        await upsertNoteBodiesToLocalDb(uid, shortItemsToSeed);
        updatedAny = true;
      }

      const CHUNK_SIZE = 20;
      for (let i = 0; i < missingIds.length; i += CHUNK_SIZE) {
        // 메모 작성·수정 모달이 열리거나 로그아웃하면 즉시 백그라운드 본문 동기화를 중단하여 편집 반응성 및 계정 분리 보호
        if (isEditorModalCurrentlyOpen() || appState.currentUser?.uid !== uid) break;
        const chunk = missingIds.slice(i, i + CHUNK_SIZE);
        try {
          const qDocs = query(
            collection(db, 'notes'),
            where('uid', '==', uid),
            where(documentId(), 'in', chunk)
          );
          const snap = await getDocs(qDocs);
          if (isEditorModalCurrentlyOpen() || appState.currentUser?.uid !== uid) break;
          const fetched = snap.docs.map(d => {
            const data = d.data();
            return {
              id: d.id,
              body: typeof data.body === 'string' ? data.body : '',
              locked: !!data.locked,
              updatedMs: toMillis(data.updatedAt) || toMillis(data.createdAt) || Date.now(),
            };
          });
          if (fetched.length > 0 && appState.currentUser?.uid === uid && !isEditorModalCurrentlyOpen()) {
            await upsertNoteBodiesToLocalDb(uid, fetched);
            updatedAny = true;
          }
          // 청크 사이마다 메인 스레드에 제어권을 양보하여 입력/스크롤 프리징 방지
          await new Promise(resolve => setTimeout(resolve, 16));
        } catch (e) {
          console.warn('본문 검색 캐시 배치 동기화 오류:', e);
        }
      }
      return updatedAny;
    } finally {
      bodySyncPromise = null;
    }
  })();

  return bodySyncPromise;
}

export function subscribeUserMeta(
  onMetaChange: (categoryCount: Record<string, number>, rawData?: Record<string, any>) => void,
  onError?: (err: Error) => void
) {
  if (!appState.currentUser) return () => {};
  return onSnapshot(
    metaRefOf(appState.currentUser.uid),
    snap => {
      if (!snap.exists()) {
        onMetaChange({}, {});
        return;
      }
      const data = snap.data();
      const categoryCount: Record<string, number> = { ...(data.categoryCount || {}) };
      if (typeof data.totalNotesCount === 'number' && data.totalNotesCount >= 0) {
        categoryCount._total = data.totalNotesCount;
      }
      onMetaChange(categoryCount, data);
    },
    err => {
      console.warn('user_meta 구독 오류:', err);
      onError?.(err);
    }
  );
}

// 실제 전체 인덱스 기준의 카테고리별 카운트 및 전체 고유 메모 수를 user_meta에 동기화 (오차 자동 보정용)
export async function syncUserMetaCounts(categoryCount: Record<string, number>, totalNotesCount: number) {
  if (!appState.currentUser) return;
  const cleanCategoryCount: Record<string, number> = {};
  for (const catId of Object.keys(CATEGORIES)) {
    cleanCategoryCount[catId] = Math.max(0, categoryCount[catId] || 0);
  }
  await setDoc(
    metaRefOf(appState.currentUser.uid),
    { categoryCount: cleanCategoryCount, totalNotesCount: Math.max(0, totalNotesCount) },
    { merge: true }
  );
}

/**
 * 단일 카테고리의 기본 샤드 및(존재하는 경우) 오버플로우 샤드들을 동적으로 구독하여 병합 전달합니다.
 */
function subscribeCategoryShardsInternal(
  uid: string,
  catId: string,
  onChange: (notes: NoteIndexItem[]) => void,
  onError?: (err: Error) => void
): () => void {
  let activeShardCount = 1;
  const shardNotes = new Map<number, NoteIndexItem[]>();
  const loadedShards = new Set<number>();
  const overflowUnsubs = new Map<number, () => void>();
  let isDisposed = false;

  const emitIfReady = () => {
    if (isDisposed) return;
    for (let s = 0; s < activeShardCount; s++) {
      if (!loadedShards.has(s)) return;
    }
    const mergedLists: NoteIndexItem[][] = [];
    for (let s = 0; s < activeShardCount; s++) {
      mergedLists.push(shardNotes.get(s) || []);
    }
    onChange(dedupeIndexItems(mergedLists.flat()));
  };

  const syncOverflowListeners = (nextShardCount: number) => {
    // 줄어든 샤드 구독 해제
    for (const [s, unsub] of Array.from(overflowUnsubs.entries())) {
      if (s >= nextShardCount) {
        unsub();
        overflowUnsubs.delete(s);
        shardNotes.delete(s);
        loadedShards.delete(s);
      }
    }
    // 새로 늘어난 오버플로우 샤드 구독 추가
    for (let s = 1; s < nextShardCount; s++) {
      if (overflowUnsubs.has(s)) continue;
      const shardIdx = s;
      const unsub = onSnapshot(
        catIndexRef(uid, catId, shardIdx),
        snap => {
          shardNotes.set(shardIdx, snap.exists() ? (snap.data()?.notes || []) : []);
          loadedShards.add(shardIdx);
          emitIfReady();
        },
        err => {
          console.warn(`오버플로우 샤드 구독 오류 (${catId}__s${shardIdx}):`, err);
          overflowUnsubs.delete(shardIdx);
          onError?.(err);
        }
      );
      overflowUnsubs.set(shardIdx, unsub);
    }
  };

  const primaryUnsub = onSnapshot(
    catIndexRef(uid, catId, 0),
    snap => {
      if (!snap.exists()) {
        activeShardCount = 1;
        syncOverflowListeners(1);
        shardNotes.set(0, []);
        loadedShards.add(0);
        emitIfReady();
        return;
      }
      const data = snap.data() || {};
      const nextShardCount = Math.max(1, Number(data.shardCount) || 1);
      activeShardCount = nextShardCount;
      shardNotes.set(0, data.notes || []);
      loadedShards.add(0);
      syncOverflowListeners(nextShardCount);
      emitIfReady();
    },
    err => {
      onError?.(err);
    }
  );

  return () => {
    isDisposed = true;
    primaryUnsub();
    overflowUnsubs.forEach(u => u());
    overflowUnsubs.clear();
  };
}

// 9개 카테고리 인덱스를 모두 구독하여 병합 (복수 카테고리 메모는 ID 기준으로 중복 제거 후 병합)
// isComplete: 9개 카테고리 모두 에러 없이 로드 완료되었는지 여부
export function subscribeAllNotes(
  onIndexChange: (notes: NoteIndexItem[], isComplete: boolean, actualCatCounts?: Record<string, number>) => void
) {
  if (!appState.currentUser) return () => {};
  const uid = appState.currentUser.uid;
  const categoryKeys = Object.keys(CATEGORIES);
  const perCategory: Record<string, NoteIndexItem[]> = {};
  const initialLoaded = new Set<string>();
  const erroredCats = new Set<string>();
  let updateTimer: any = null;

  for (const cat of categoryKeys) {
    perCategory[cat] = [];
  }
  if (Array.isArray(appState.allNotesCache) && appState.allNotesCache.length > 0) {
    for (const n of appState.allNotesCache as NoteIndexItem[]) {
      for (const cat of getNoteCategories(n)) {
        if (perCategory[cat]) {
          perCategory[cat].push(n);
        }
      }
    }
  }

  const notifyMerged = () => {
    const byId = new Map<string, NoteIndexItem>();
    const actualCatCounts: Record<string, number> = {};
    for (const c of categoryKeys) {
      const seenInCat = new Set<string>();
      for (const item of perCategory[c] || []) {
        if (!item?.id) continue;
        seenInCat.add(item.id);
        const existing = byId.get(item.id);
        if (!existing) {
          const cats = getNoteCategories(item);
          // 단일 카테고리 항목이 이미 해당 카테고리를 포함하고 있으면 불필요한 객체 복제 생략 (GC 부하 절감)
          if (cats.includes(c) && Array.isArray(item.categories) && item.categories.length === cats.length) {
            byId.set(item.id, item);
          } else {
            byId.set(item.id, {
              ...item,
              categories: cats.includes(c) ? cats : [...cats, c],
            });
          }
        } else {
          const mergedCats = Array.from(new Set([...getNoteCategories(existing), ...getNoteCategories(item), c]));
          const cloned = byId.get(item.id) === item ? { ...existing } : { ...existing };
          cloned.categories = mergedCats;
          if ((!cloned.links || cloned.links.length === 0) && Array.isArray(item.links) && item.links.length > 0) {
            cloned.links = item.links;
          }
          if (!cloned.embeddingUpdatedAt && item.embeddingUpdatedAt) {
            cloned.embeddingUpdatedAt = item.embeddingUpdatedAt;
            cloned.embeddingModel = item.embeddingModel || cloned.embeddingModel;
          }
          byId.set(item.id, cloned);
        }
      }
      actualCatCounts[c] = seenInCat.size;
    }
    const isComplete = initialLoaded.size === categoryKeys.length && erroredCats.size === 0;
    onIndexChange(Array.from(byId.values()), isComplete, actualCatCounts);
  };

  const scheduleNotifyIfReady = () => {
    if (initialLoaded.size < categoryKeys.length) return;
    if (updateTimer) clearTimeout(updateTimer);
    updateTimer = setTimeout(notifyMerged, 20);
  };

  const unsubs = categoryKeys.map(cat =>
    subscribeCategoryShardsInternal(
      uid,
      cat,
      notes => {
        perCategory[cat] = notes;
        erroredCats.delete(cat);
        initialLoaded.add(cat);
        scheduleNotifyIfReady();
      },
      err => {
        console.warn(`카테고리 인덱스 구독 오류 (${cat}):`, err);
        erroredCats.add(cat);
        initialLoaded.add(cat);
        scheduleNotifyIfReady();
      }
    )
  );

  return () => {
    if (updateTimer) clearTimeout(updateTimer);
    unsubs.forEach(u => u());
  };
}

// 단일 카테고리 인덱스 구독 (목록 화면용 — 오버플로우 샤드 자동 병합)
export function subscribeCategoryIndex(catId: string, onChange: (notes: NoteIndexItem[]) => void, onError: (err: Error) => void) {
  if (!appState.currentUser) {
    console.warn(`subscribeCategoryIndex: 사용자 인증 완료 전 호출됨 (catId: ${catId})`);
    return () => {};
  }
  return subscribeCategoryShardsInternal(appState.currentUser.uid, catId, onChange, onError);
}

export async function getSingleNote(noteId: string) {
  const docSnap = await getDoc(doc(db, 'notes', noteId));
  if (docSnap.exists()) {
    const note = { id: docSnap.id, ...docSnap.data() } as Note;
    if (appState.currentUser?.uid) {
      upsertNoteBodiesToLocalDb(appState.currentUser.uid, [
        {
          id: note.id!,
          body: note.body || '',
          locked: !!note.locked,
          updatedMs: toMillis(note.updatedAt) || toMillis(note.createdAt) || Date.now(),
        },
      ]).catch(() => {});
    }
    return note;
  }
  return null;
}

export interface ParsedBackupNoteEntry {
  id: string;
  title: string;
  category: string;
  categories: string[];
  tag: string | null;
  tags: string[];
  keywords: string;
  body: string;
  pinned: boolean;
  pinnedAtMs: number | null;
  locked: boolean;
  createdAtMs: number | null;
  updatedAtMs: number | null;
  images: { url: string; path?: string }[];
}

function extractBackupMillis(raw: any): number | null {
  if (!raw) return null;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  const sec = typeof raw._seconds === 'number' ? raw._seconds : typeof raw.seconds === 'number' ? raw.seconds : null;
  if (sec !== null && sec > 0) {
    const nsec = typeof raw._nanoseconds === 'number' ? raw._nanoseconds : typeof raw.nanoseconds === 'number' ? raw.nanoseconds : 0;
    return Math.floor(sec * 1000 + nsec / 1e6);
  }
  return null;
}

/**
 * 인앱 백업 JSON({ app: 'MyNote', notes: [...] })과
 * 서버 관리자 백업 JSON({ notes: { [docId]: {...} } }) 두 형식을 모두 파싱·정규화합니다.
 */
export function parseBackupNotesJson(rawJsonText: string): ParsedBackupNoteEntry[] {
  const parsed = JSON.parse(rawJsonText);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('올바른 백업 JSON 형식이 아닙니다.');
  }

  let rawItems: any[] = [];
  if (Array.isArray(parsed.notes)) {
    rawItems = parsed.notes;
  } else if (Array.isArray(parsed)) {
    rawItems = parsed;
  } else if (parsed.notes && typeof parsed.notes === 'object') {
    rawItems = Object.entries(parsed.notes).map(([docId, val]) =>
      val && typeof val === 'object' ? { id: docId, ...(val as Record<string, any>) } : null
    );
  } else {
    throw new Error('백업 파일에서 notes 목록을 찾을 수 없습니다.');
  }

  const fallbackCat = 'ref_others' in CATEGORIES ? 'ref_others' : Object.keys(CATEGORIES)[0];
  const entries: ParsedBackupNoteEntry[] = [];

  for (const item of rawItems) {
    if (!item || typeof item !== 'object') continue;
    // firestore.rules 스키마 상한(title <= 200자, categories <= 20개, tag/tags 항목 <= 100자·최대 50개) 준수
    const title = String(item.title ?? '').trim().slice(0, 200) || '제목 없음';
    const body = typeof item.body === 'string' ? item.body.slice(0, 500000) : '';
    const validCats = getNoteCategories(item).filter(c => c in CATEGORIES);
    const categories = (validCats.length > 0 ? validCats : [fallbackCat]).slice(0, 20);
    const category = categories[0];
    const tags = getNoteTags({ ...item, category, categories })
      .map(t => t.slice(0, 100))
      .filter(Boolean)
      .slice(0, 50);
    const tag = tags[0] || null;
    const keywords = typeof item.keywords === 'string' ? item.keywords.slice(0, 500) : '';
    const images = Array.isArray(item.images)
      ? item.images
          .filter((img: any) => img && typeof img.url === 'string' && img.url.trim().length > 0)
          .slice(0, 200)
          .map((img: any) => (typeof img.path === 'string' ? { url: img.url, path: img.path } : { url: img.url }))
      : [];

    entries.push({
      id: typeof item.id === 'string' ? item.id.trim() : '',
      title,
      category,
      categories,
      tag,
      tags,
      keywords,
      body,
      pinned: Boolean(item.pinned),
      pinnedAtMs: extractBackupMillis(item.pinnedAtMs ?? item.pinnedAt),
      locked: Boolean(item.locked),
      createdAtMs: extractBackupMillis(item.createdAtMs ?? item.createdAt),
      updatedAtMs: extractBackupMillis(item.updatedAtMs ?? item.updatedAt),
      images,
    });
  }

  return entries;
}

/**
 * 백업 JSON에서 현재 계정에 없는(삭제·누락된) 메모들을 안전하게 복원하고 카테고리 인덱스와 카운트를 재구성합니다.
 */
export async function importNotesFromBackupJson(rawJsonText: string): Promise<{
  totalInFile: number;
  importedCount: number;
  skippedExistingCount: number;
}> {
  const uid = requireUid();
  const entries = parseBackupNotesJson(rawJsonText);
  if (entries.length === 0) {
    return { totalInFile: 0, importedCount: 0, skippedExistingCount: 0 };
  }

  const existingNotes = await fetchAllUserNotesForExport(true);
  const existingIds = new Set(existingNotes.map(n => n.id).filter(Boolean));

  const toImport: ParsedBackupNoteEntry[] = [];
  let skippedExistingCount = 0;
  for (const entry of entries) {
    if (entry.id && existingIds.has(entry.id)) {
      skippedExistingCount++;
      continue;
    }
    toImport.push(entry);
  }

  if (toImport.length === 0) {
    return {
      totalInFile: entries.length,
      importedCount: 0,
      skippedExistingCount,
    };
  }

  const affectedCats = new Set<string>();
  const localBodyRows: { id: string; body: string; locked: boolean; updatedMs: number }[] = [];
  const CHUNK_SIZE = 200;

  for (let offset = 0; offset < toImport.length; offset += CHUNK_SIZE) {
    const slice = toImport.slice(offset, offset + CHUNK_SIZE);
    const batch = writeBatch(db);
    const nowTs = Timestamp.now();

    for (const entry of slice) {
      const safeId =
        entry.id && /^[A-Za-z0-9_-]{4,128}$/.test(entry.id) && !existingIds.has(entry.id)
          ? entry.id
          : '';
      const noteRef = safeId ? doc(db, 'notes', safeId) : doc(collection(db, 'notes'));
      existingIds.add(noteRef.id);

      const createdAt = entry.createdAtMs ? Timestamp.fromMillis(entry.createdAtMs) : nowTs;
      const updatedAt = entry.updatedAtMs ? Timestamp.fromMillis(entry.updatedAtMs) : createdAt;
      const pinnedAt = entry.pinned
        ? (entry.pinnedAtMs ? Timestamp.fromMillis(entry.pinnedAtMs) : createdAt)
        : null;

      const safeLinks = entry.locked
        ? []
        : extractWikiLinks(entry.body)
            .map(l => l.slice(0, 250))
            .filter(Boolean)
            .slice(0, 500);

      batch.set(noteRef, {
        uid,
        title: entry.title,
        category: entry.category,
        categories: entry.categories,
        tag: entry.tag,
        tags: entry.tags,
        keywords: entry.keywords,
        body: entry.body,
        images: entry.images,
        pinned: entry.pinned,
        pinnedAt,
        locked: entry.locked,
        links: safeLinks,
        createdAt,
        updatedAt,
      });

      entry.categories.forEach(c => affectedCats.add(c));
      localBodyRows.push({
        id: noteRef.id,
        body: entry.body,
        locked: entry.locked,
        updatedMs: updatedAt.toMillis(),
      });
    }

    await batch.commit();
    await new Promise(resolve => setTimeout(resolve, 0));
  }

  if (localBodyRows.length > 0) {
    upsertNoteBodiesToLocalDb(uid, localBodyRows).catch(() => {});
  }

  for (const catId of affectedCats) {
    await rebuildCategoryIndex(catId);
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  await setDoc(metaRefOf(uid), { totalNotesCount: existingIds.size }, { merge: true });

  return {
    totalInFile: entries.length,
    importedCount: toImport.length,
    skippedExistingCount,
  };
}
