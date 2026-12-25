// ── IndexedDB 기반 메모 인덱스 및 전체 본문 검색 색인 영구 로컬 캐시 레이어
// localStorage(5MB 한계 및 동기 블로킹)를 대체하여 수천 건의 메모도 0초대로 고속 로드하고,
// Firestore 인덱스의 200자 snippet 한계를 넘어 비잠금 메모 전체 본문에 대한 실시간 키워드 검색을 지원합니다.
import { NoteIndexItem } from '../types';
import { stripMarkupForSearch } from '../utils/formatter';

const DB_NAME = 'mynote_cache_db';
const DB_VERSION = 2;
const STORE_NAME = 'note_index';
const BODY_STORE_NAME = 'note_bodies';
const CACHE_KEY = 'all_notes_index';

export interface LocalNoteBodyRecord {
  id: string;
  uid: string;
  plainLower: string;
  updatedMs: number;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;
const memoryBodyMap = new Map<string, LocalNoteBodyRecord>();
let isMemoryBodyHydrated = false;
let bodyCacheEpoch = 0;

// 검색·챗봇 미사용 시 전체 본문 힙 메모리를 자동 반납하기 위한 적응형 유휴 타이머 (모바일/저사양 45초, 데스크톱 90초)
function getAdaptiveBodyEvictMs(): number {
  if (typeof navigator !== 'undefined') {
    const devMem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
    if (typeof devMem === 'number' && devMem <= 4) return 45_000;
  }
  if (typeof window !== 'undefined' && window.innerWidth < 768) {
    return 45_000;
  }
  return 90_000;
}
let bodyEvictTimer: ReturnType<typeof setTimeout> | null = null;
let lastBodyEvictScheduledAt = 0;

function scheduleBodyMemoryEviction(force = false) {
  const now = Date.now();
  // 검색 루프에서 수천 건을 순회할 때마다 clearTimeout/setTimeout을 반복하지 않도록 1초 쓰로틀링
  if (!force && bodyEvictTimer && now - lastBodyEvictScheduledAt < 1000) return;
  lastBodyEvictScheduledAt = now;
  if (bodyEvictTimer) clearTimeout(bodyEvictTimer);
  bodyEvictTimer = setTimeout(() => {
    bodyEvictTimer = null;
    lastBodyEvictScheduledAt = 0;
    releaseNoteBodiesMemoryCache();
  }, getAdaptiveBodyEvictMs());
}

/**
 * 메모리에 적재된 전체 본문 검색 맵을 즉시 비워 모바일 RAM을 확보합니다.
 * (IndexedDB 영구 캐시는 유지되므로 다음 검색 시 네트워크 읽기 없이 복원)
 */
export function releaseNoteBodiesMemoryCache() {
  bodyCacheEpoch++;
  if (bodyEvictTimer) {
    clearTimeout(bodyEvictTimer);
    bodyEvictTimer = null;
  }
  lastBodyEvictScheduledAt = 0;
  memoryBodyMap.clear();
  isMemoryBodyHydrated = false;
}

function getDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
        if (!db.objectStoreNames.contains(BODY_STORE_NAME)) {
          db.createObjectStore(BODY_STORE_NAME, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onclose = () => {
          dbPromise = null;
        };
        db.onversionchange = () => {
          dbPromise = null;
          try {
            db.close();
          } catch {}
        };
        resolve(db);
      };
      req.onerror = () => {
        dbPromise = null;
        resolve(null);
      };
    } catch {
      dbPromise = null;
      resolve(null);
    }
  });

  return dbPromise;
}

/**
 * IndexedDB에 메모 인덱스 목록 영구 저장 (비동기)
 */
export async function saveNotesToLocalDb(notes: NoteIndexItem[], uid?: string): Promise<void> {
  if (!Array.isArray(notes)) return;
  const db = await getDb();
  if (!db) return;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(uid ? { uid, notes } : notes, CACHE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

/**
 * IndexedDB에서 캐시된 메모 인덱스 목록 읽기 (비동기)
 */
export async function loadNotesFromLocalDb(expectedUid?: string): Promise<NoteIndexItem[] | null> {
  const db = await getDb();
  if (!db) return null;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(CACHE_KEY);
      req.onsuccess = () => {
        const res = req.result;
        if (Array.isArray(res) && res.length > 0) {
          resolve(res);
        } else if (res && typeof res === 'object' && Array.isArray(res.notes) && res.notes.length > 0) {
          if (expectedUid && res.uid && res.uid !== expectedUid) {
            resolve(null);
          } else {
            resolve(res.notes);
          }
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
      tx.onabort = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

/**
 * 메모의 정제된 전체 본문 검색 텍스트를 동기적으로 반환합니다 (인메모리 히트 시 0ms).
 */
export function getCachedPlainBodyLower(noteId: string): string | undefined {
  if (memoryBodyMap.size > 0) {
    scheduleBodyMemoryEviction();
  }
  return memoryBodyMap.get(noteId)?.plainLower;
}

export function isNoteBodiesMemoryHydrated(): boolean {
  return isMemoryBodyHydrated;
}

export function getCachedBodyRecord(noteId: string): LocalNoteBodyRecord | undefined {
  return memoryBodyMap.get(noteId);
}

let hydratePromise: { uid: string; epoch: number; promise: Promise<boolean> } | null = null;
/**
 * IndexedDB에 저장된 전체 본문 검색 캐시를 메모리 맵으로 1회 복원합니다.
 */
export async function hydrateNoteBodiesFromLocalDb(uid: string): Promise<boolean> {
  if (!uid) return false;
  if (isMemoryBodyHydrated) {
    if (memoryBodyMap.size > 0) scheduleBodyMemoryEviction();
    return memoryBodyMap.size > 0;
  }
  const epoch = bodyCacheEpoch;
  if (hydratePromise && hydratePromise.uid === uid && hydratePromise.epoch === epoch) {
    return hydratePromise.promise;
  }
  const p = (async () => {
    const db = await getDb();
    if (!db || !db.objectStoreNames.contains(BODY_STORE_NAME) || epoch !== bodyCacheEpoch) return false;

    return new Promise<boolean>((resolve) => {
      try {
        const tx = db.transaction(BODY_STORE_NAME, 'readonly');
        const store = tx.objectStore(BODY_STORE_NAME);
        const req = store.getAll();
        req.onsuccess = () => {
          if (epoch !== bodyCacheEpoch) {
            resolve(false);
            return;
          }
          const rows = (req.result || []) as LocalNoteBodyRecord[];
          let loadedAny = false;
          for (const r of rows) {
            if (r && r.id && r.uid === uid && typeof r.plainLower === 'string') {
              memoryBodyMap.set(r.id, r);
              loadedAny = true;
            }
          }
          isMemoryBodyHydrated = true;
          if (loadedAny) scheduleBodyMemoryEviction();
          resolve(loadedAny);
        };
        req.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
  })().finally(() => {
    if (hydratePromise?.promise === p) hydratePromise = null;
  });
  hydratePromise = { uid, epoch, promise: p };
  return p;
}

/**
 * 단일 또는 복수 메모의 전체 본문을 정제하여 검색 캐시(메모리 + IndexedDB)에 반영합니다.
 * 잠금 메모(locked: true)는 즉시 캐시에서 파기합니다.
 */
export async function upsertNoteBodiesToLocalDb(
  uid: string,
  items: Array<{ id: string; body?: string; locked?: boolean; updatedMs?: number }>
): Promise<void> {
  if (!uid || items.length === 0) return;
  const toPut: LocalNoteBodyRecord[] = [];
  const toDelete: string[] = [];

  for (const item of items) {
    if (!item.id) continue;
    if (item.locked) {
      memoryBodyMap.delete(item.id);
      toDelete.push(item.id);
      continue;
    }
    if (typeof item.body === 'string') {
      const rec: LocalNoteBodyRecord = {
        id: item.id,
        uid,
        plainLower: stripMarkupForSearch(item.body).toLowerCase(),
        updatedMs: item.updatedMs || Date.now(),
      };
      // 검색 세션이 활성화된 상태(isMemoryBodyHydrated)일 때만 인메모리 맵에 유지하여 상시 RAM 폭주 방지
      if (isMemoryBodyHydrated) {
        memoryBodyMap.set(item.id, rec);
        scheduleBodyMemoryEviction();
      }
      toPut.push(rec);
    }
  }

  const epoch = bodyCacheEpoch;
  const db = await getDb();
  if (!db || !db.objectStoreNames.contains(BODY_STORE_NAME) || epoch !== bodyCacheEpoch) return;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(BODY_STORE_NAME, 'readwrite');
      const store = tx.objectStore(BODY_STORE_NAME);
      for (const id of toDelete) store.delete(id);
      for (const r of toPut) store.put(r);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function removeNoteBodiesFromLocalDb(noteIds: string[]): Promise<void> {
  if (noteIds.length === 0) return;
  for (const id of noteIds) memoryBodyMap.delete(id);
  const epoch = bodyCacheEpoch;
  const db = await getDb();
  if (!db || !db.objectStoreNames.contains(BODY_STORE_NAME) || epoch !== bodyCacheEpoch) return;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(BODY_STORE_NAME, 'readwrite');
      const store = tx.objectStore(BODY_STORE_NAME);
      for (const id of noteIds) store.delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

/**
 * 전체 메모 인덱스가 온전히 동기화된 뒤, 삭제되었거나 잠금 전환된 고아 본문 캐시를
 * 메모리와 IndexedDB 양쪽에서 정리하여 장기 사용 시에도 스토리지·RAM 누수를 방지합니다.
 */
export async function pruneOrphanNoteBodies(
  uid: string,
  validUnlockedIds: Set<string>
): Promise<number> {
  if (!uid) return 0;

  for (const [cachedId, rec] of Array.from(memoryBodyMap.entries())) {
    if (rec.uid === uid && !validUnlockedIds.has(cachedId)) {
      memoryBodyMap.delete(cachedId);
    }
  }

  const db = await getDb();
  if (!db || !db.objectStoreNames.contains(BODY_STORE_NAME)) return 0;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(BODY_STORE_NAME, 'readwrite');
      const store = tx.objectStore(BODY_STORE_NAME);
      const req = store.openCursor();
      let deletedCount = 0;

      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        const val = cursor.value as Partial<LocalNoteBodyRecord> | undefined;
        if (val && val.uid === uid && typeof val.id === 'string' && !validUnlockedIds.has(val.id)) {
          cursor.delete();
          deletedCount++;
        }
        cursor.continue();
      };
      tx.oncomplete = () => resolve(deletedCount);
      tx.onerror = () => resolve(0);
      tx.onabort = () => resolve(0);
    } catch {
      resolve(0);
    }
  });
}

/**
 * 로그아웃 시 로컬 인덱스 및 전체 본문 캐시 모두 삭제
 */
export async function clearNotesLocalDb(): Promise<void> {
  releaseNoteBodiesMemoryCache();
  const db = await getDb();
  if (!db) return;

  return new Promise((resolve) => {
    try {
      const storeNames = [STORE_NAME];
      if (db.objectStoreNames.contains(BODY_STORE_NAME)) {
        storeNames.push(BODY_STORE_NAME);
      }
      const tx = db.transaction(storeNames, 'readwrite');
      tx.objectStore(STORE_NAME).delete(CACHE_KEY);
      if (storeNames.includes(BODY_STORE_NAME)) {
        tx.objectStore(BODY_STORE_NAME).clear();
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}
