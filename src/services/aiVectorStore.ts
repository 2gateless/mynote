// ── IndexedDB 영구 로컬 벡터 캐시 레이어 ──
import { logIgnoredError } from '../utils/logger';

const IDB_NAME = 'mynote_ai_vector_cache_db';
const IDB_VERSION = 1;
const IDB_STORE = 'note_vectors';

export interface LocalVectorRecord {
  id: string;
  uid: string;
  embedding: number[];
  embeddingUpdatedMs: number;
  model?: string;
  normVec?: Float32Array;
}

let idbPromise: Promise<IDBDatabase | null> | null = null;

export function openVectorIdb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (idbPromise) return idbPromise;

  idbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const dbInst = req.result;
        if (!dbInst.objectStoreNames.contains(IDB_STORE)) {
          dbInst.createObjectStore(IDB_STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => {
        const dbInst = req.result;
        dbInst.onclose = () => {
          idbPromise = null;
        };
        dbInst.onversionchange = () => {
          idbPromise = null;
          try {
            dbInst.close();
          } catch (err) {
            logIgnoredError('vectorIdbClose', err);
          }
        };
        resolve(dbInst);
      };
      req.onerror = () => {
        idbPromise = null;
        resolve(null);
      };
      req.onblocked = () => {
        logIgnoredError('vectorIdbBlocked', new Error('IndexedDB version change blocked'));
        idbPromise = null;
        resolve(null);
      };
    } catch (err) {
      logIgnoredError('vectorIdbOpen', err);
      idbPromise = null;
      resolve(null);
    }
  });
  return idbPromise;
}

export async function clearAllVectorsInIdb(): Promise<void> {
  const idb = await openVectorIdb();
  if (!idb) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = idb.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => {
        logIgnoredError('vectorIdbClearTx', tx.error);
        resolve();
      };
      tx.onabort = () => {
        logIgnoredError('vectorIdbClearAbort', tx.error);
        resolve();
      };
    } catch (err) {
      logIgnoredError('vectorIdbClear', err);
      resolve();
    }
  });
}

export async function loadVectorsFromIdb(
  uid: string,
  embeddingDim: number,
  isCurrentEmbedding: (model: unknown, embedding: unknown) => embedding is number[],
  onAcceptRecord: (map: Map<string, LocalVectorRecord>, rec: LocalVectorRecord) => void,
  isCancelled?: () => boolean
): Promise<Map<string, LocalVectorRecord>> {
  const map = new Map<string, LocalVectorRecord>();
  const idb = await openVectorIdb();
  if (!idb) return map;

  return new Promise((resolve) => {
    try {
      const tx = idb.transaction(IDB_STORE, 'readonly');
      const store = tx.objectStore(IDB_STORE);
      const staleIds: string[] = [];
      const legacyBodyScrubRecords: LocalVectorRecord[] = [];
      const req = store.openCursor();
      req.onsuccess = () => {
        if (isCancelled?.()) {
          resolve(map);
          return;
        }
        const cursor = req.result;
        if (!cursor) {
          if (!isCancelled?.()) {
            if (staleIds.length > 0) {
              deleteVectorsFromIdb(staleIds).catch(() => {});
            }
            if (legacyBodyScrubRecords.length > 0) {
              putVectorsToIdb(legacyBodyScrubRecords, embeddingDim).catch(() => {});
            }
          }
          resolve(map);
          return;
        }
        const r = cursor.value as (LocalVectorRecord & { body?: string }) | undefined;
        if (r) {
          if (r.uid === uid && isCurrentEmbedding(r.model, r.embedding)) {
            if (r.body !== undefined) {
              legacyBodyScrubRecords.push({
                id: r.id,
                uid: r.uid,
                embedding: r.embedding,
                embeddingUpdatedMs: r.embeddingUpdatedMs,
                model: r.model,
              });
            }
            onAcceptRecord(map, r);
          } else if (r.uid === uid) {
            // 구버전 모델(text-embedding-004 등) 벡터는 현재 질문 벡터와 비교할 수 없으므로 폐기
            staleIds.push(r.id);
          }
        }
        cursor.continue();
      };
      req.onerror = () => {
        logIgnoredError('vectorIdbLoadCursor', req.error);
        resolve(map);
      };
      tx.onerror = () => {
        logIgnoredError('vectorIdbLoadTx', tx.error);
        resolve(map);
      };
      tx.onabort = () => {
        logIgnoredError('vectorIdbLoadAbort', tx.error);
        resolve(map);
      };
    } catch (err) {
      logIgnoredError('vectorIdbLoad', err);
      resolve(map);
    }
  });
}

export async function putVectorsToIdb(
  records: LocalVectorRecord[],
  embeddingDim: number
): Promise<void> {
  if (records.length === 0) return;
  const idb = await openVectorIdb();
  if (!idb) return;

  return new Promise((resolve) => {
    try {
      const tx = idb.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      for (const r of records) {
        const embToStore =
          Array.isArray(r.embedding) && r.embedding.length === embeddingDim
            ? r.embedding
            : (r.normVec && r.normVec.length === embeddingDim ? Array.from(r.normVec) : []);
        if (embToStore.length !== embeddingDim) continue;
        // 런타임 전용 캐시(normVec) 및 중복 본문(body)은 제외하고 순수 벡터·메타만 IndexedDB에 저장
        store.put({
          id: r.id,
          uid: r.uid,
          embedding: embToStore,
          embeddingUpdatedMs: r.embeddingUpdatedMs,
          ...(r.model !== undefined ? { model: r.model } : {}),
        });
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => {
        logIgnoredError('vectorIdbPutTx', tx.error);
        resolve();
      };
      tx.onabort = () => {
        logIgnoredError('vectorIdbPutAbort', tx.error);
        resolve();
      };
    } catch (err) {
      logIgnoredError('vectorIdbPut', err);
      resolve();
    }
  });
}

export async function deleteVectorFromIdb(noteId: string): Promise<void> {
  return deleteVectorsFromIdb([noteId]);
}

export async function deleteVectorsFromIdb(noteIds: string[]): Promise<void> {
  if (noteIds.length === 0) return;
  const idb = await openVectorIdb();
  if (!idb) return;

  return new Promise((resolve) => {
    try {
      const tx = idb.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      for (const id of noteIds) store.delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => {
        logIgnoredError('vectorIdbDeleteTx', tx.error);
        resolve();
      };
      tx.onabort = () => {
        logIgnoredError('vectorIdbDeleteAbort', tx.error);
        resolve();
      };
    } catch (err) {
      logIgnoredError('vectorIdbDelete', err);
      resolve();
    }
  });
}
