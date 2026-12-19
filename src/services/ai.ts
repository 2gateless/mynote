import {
  collection,
  doc,
  documentId,
  getDoc,
  getDocs,
  query,
  updateDoc,
  where,
  writeBatch,
  Timestamp
} from 'firebase/firestore';
import { auth, db } from './firebase';
import { appState } from '../state';
import {
  CATEGORIES,
  getNoteCategories,
  getNoteTags,
  getSingleNote,
  batchUpdateNoteIndexEmbeddingMeta,
  syncMissingNoteBodiesForSearch
} from './database';
import {
  getCachedPlainBodyLower,
  hydrateNoteBodiesFromLocalDb,
  upsertNoteBodiesToLocalDb
} from './notesCache';
import { yieldToMain } from '../ui/dom';
import { countSearchTokenOccurrences, fmtDate, isAlnumSearchToken, stripMarkupForSearch, toMillis } from '../utils/formatter';
import { Note, NoteIndexItem } from '../types';
import {
  STORAGE_KEY_API,
  STORAGE_KEY_PROXY,
  STORAGE_KEY_CLOUD_SYNC_ENABLED,
  STORAGE_KEY_HAS_CLOUD_ENC_CFG,
  bytesToBase64,
  encryptAiConfigWithPin,
  decryptAiConfigWithPin,
  getGeminiApiKey,
  getAiProxyUrl,
  isAiCloudSyncEnabled,
  hasPendingCloudEncryptedAiConfig,
  hasAiCredentials,
  requireApiKey,
  saveAiConfig,
  syncAiConfigFromUserMeta
} from './aiConfig';
import {
  cleanTextForEmbedding,
  extractQueryTermGroups,
  buildNoteEmbeddingInput,
  toNormalizedFloat32,
  dotProductNormalized,
  cosineSimilarity,
  computeHybridWeights,
  computeBm25Scores,
  splitTextIntoSearchChunks,
  computeTimeDecayBonus,
  computeProximityRerankBonus,
  buildRagBodyExcerpt,
  parseSuggestedMetaJson,
  isBroadSynthesisQuery,
  buildContextualSearchQuery,
  extractTemporalFilterHint,
  TemporalFilterHint
} from './aiScoring';

export {
  encryptAiConfigWithPin,
  decryptAiConfigWithPin,
  getGeminiApiKey,
  getAiProxyUrl,
  isAiCloudSyncEnabled,
  hasPendingCloudEncryptedAiConfig,
  hasAiCredentials,
  saveAiConfig,
  syncAiConfigFromUserMeta,
  cleanTextForEmbedding,
  extractQueryTermGroups,
  buildNoteEmbeddingInput,
  cosineSimilarity,
  computeHybridWeights,
  computeBm25Scores,
  splitTextIntoSearchChunks,
  computeTimeDecayBonus,
  computeProximityRerankBonus,
  parseSuggestedMetaJson,
  isBroadSynthesisQuery,
  buildContextualSearchQuery,
  extractTemporalFilterHint
};
export type { TemporalFilterHint };

// ─────────────────────────────────────────────
// 상수 및 스토리지 키 정의
// ─────────────────────────────────────────────
// v2: 임베딩 모델 교체(gemini-embedding-001@768)에 따라 기기별 초기 동기화를 1회 다시 수행
const BOOTSTRAP_FLAG_PREFIX = 'mynote_ai_vec_init_v2_';

// IndexedDB 설정 (영구 로컬 벡터 & 본문 캐시 — 새로고침/재실행 시에도 Firestore 재조회 0회 보장)
const IDB_NAME = 'mynote_ai_vector_cache_db';
const IDB_VERSION = 1;
const IDB_STORE = 'note_vectors';

// 임베딩 모델: text-embedding-004는 2026-01-14 서비스 종료되어 gemini-embedding-001로 교체.
// gemini-embedding-001의 기본 차원은 3072이므로 outputDimensionality로 768차원에 고정한다.
// ※ 모델이 다르면 차원이 같아도 벡터 공간이 달라 서로 비교할 수 없으므로,
//    메모마다 embeddingModel(= EMBEDDING_VERSION)을 저장하고 버전이 다른 벡터는 검색에서 제외한다.
export const EMBEDDING_MODEL = 'gemini-embedding-001';
export const EMBEDDING_DIM = 768;
export const EMBEDDING_VERSION = `${EMBEDDING_MODEL}@${EMBEDDING_DIM}`;

// 일괄 변환 시 한 번의 batchEmbedContents 요청에 담을 메모 수 (무료 등급 TPM 한도를 고려해 작게 유지)
const EMBED_BATCH_SIZE = 10;
// 429(할당량 초과) 응답 시 재시도 횟수
const EMBED_MAX_RETRIES = 4;

/** 현재 앱이 사용하는 모델·차원으로 생성된 벡터인지 확인 */
export function isCurrentEmbedding(model: unknown, embedding: unknown): embedding is number[] {
  return model === EMBEDDING_VERSION && Array.isArray(embedding) && embedding.length === EMBEDDING_DIM;
}

// 요구사항 3: 응답 속도(TTFT)가 가장 빠른 Flash-Lite 계열을 최우선으로 시도하고, 실패 시 상위 Flash 모델로 폴백
const STORAGE_KEY_FLASH_MODEL = 'mynote_ai_working_flash_model_v1';
const SESSION_KEY_QUERY_EMBED = 'mynote_query_embed_cache_v1';
const FLASH_MODELS = [
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash',
  'gemini-flash-latest'
];

// 성공한 생성 모델을 localStorage에 영속 캐시하여 재접속 시에도 폴백 지연 없이 즉시 사용
function loadCachedFlashModel(): string | null {
  try {
    const saved = localStorage.getItem(STORAGE_KEY_FLASH_MODEL);
    return saved && FLASH_MODELS.includes(saved) ? saved : null;
  } catch {
    return null;
  }
}

function saveCachedFlashModel(model: string) {
  cachedWorkingFlashModel = model;
  try {
    localStorage.setItem(STORAGE_KEY_FLASH_MODEL, model);
  } catch {}
}

let cachedWorkingFlashModel: string | null = loadCachedFlashModel();

// 동일 질문 재검색 시 API 호출 및 지연을 0ms로 줄이기 위한 LRU 캐시 (최대 30개, sessionStorage 영속화)
const QUERY_EMBED_CACHE_MAX = 30;
const queryEmbeddingCache = new Map<string, number[]>();

function hydrateQueryEmbedCacheFromSession() {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY_QUERY_EMBED);
    if (!raw) return;
    const entries = JSON.parse(raw);
    if (!Array.isArray(entries)) return;
    for (const [k, v] of entries) {
      if (typeof k === 'string' && Array.isArray(v) && v.length === EMBEDDING_DIM) {
        queryEmbeddingCache.set(k, v);
      }
    }
  } catch {}
}

function persistQueryEmbedCacheToSession() {
  try {
    // 소수점 5자리로 반올림해 sessionStorage 용량을 절반으로 줄이면서 코사인 유사도 정밀도 유지
    const compact = Array.from(queryEmbeddingCache.entries()).map(([k, vec]) => [
      k,
      vec.map(n => Math.round(n * 1e5) / 1e5)
    ]);
    sessionStorage.setItem(SESSION_KEY_QUERY_EMBED, JSON.stringify(compact));
  } catch {}
}

hydrateQueryEmbedCacheFromSession();

export interface SemanticSearchResult {
  note: Note;
  score: number; // 하이브리드 관련도 점수 (0.0 ~ 1.0)
  hasEmbedding: boolean;
  bestChunkText?: string;
}

interface LocalVectorRecord {
  id: string;
  uid: string;
  embedding: number[];
  embeddingUpdatedMs: number;
  model?: string; // EMBEDDING_VERSION (구버전 레코드에는 없음 → 로드 시 폐기)
  normVec?: Float32Array; // 런타임 코사인 유사도 고속 계산용 단위 벡터 (IndexedDB 미저장)
}

// 상위 매칭된 메모의 RAG 원문 컨텍스트용 경량 LRU 캐시 (최대 12건 · 전체 본문을 벡터 DB에 중복 저장하지 않음)
const RAG_TOP_BODY_CACHE_MAX = 12;
const ragTopBodyCache = new Map<string, string>();

function rememberRagTopBody(noteId: string, body: string) {
  if (!noteId || !body) return;
  if (ragTopBodyCache.has(noteId)) ragTopBodyCache.delete(noteId);
  ragTopBodyCache.set(noteId, body);
  if (ragTopBodyCache.size > RAG_TOP_BODY_CACHE_MAX) {
    const oldest = ragTopBodyCache.keys().next().value;
    if (oldest) ragTopBodyCache.delete(oldest);
  }
}

// Firestore 메모 데이터 → 로컬 벡터 레코드 (현재 버전 임베딩이 아니면 null, 본문은 중복 보관하지 않음)
function toVectorRecord(id: string, uid: string, data: any): LocalVectorRecord | null {
  if (!isCurrentEmbedding(data?.embeddingModel, data?.embedding)) return null;
  if (!data.locked && typeof data.body === 'string' && data.body) {
    rememberRagTopBody(id, data.body);
  }
  return {
    id,
    uid,
    embedding: data.embedding,
    embeddingUpdatedMs: toMillis(data.embeddingUpdatedAt) || toMillis(data.updatedAt) || Date.now(),
    model: EMBEDDING_VERSION,
  };
}

function setInMemoryVectorRecord(map: Map<string, LocalVectorRecord>, rec: LocalVectorRecord) {
  const norm =
    rec.normVec && rec.normVec.length === EMBEDDING_DIM
      ? rec.normVec
      : toNormalizedFloat32(rec.embedding);
  map.set(rec.id, {
    id: rec.id,
    uid: rec.uid,
    embedding: [],
    embeddingUpdatedMs: rec.embeddingUpdatedMs,
    model: rec.model,
    normVec: norm,
  });
}

export function getCachedNoteBody(noteId: string): string | undefined {
  return ragTopBodyCache.get(noteId);
}
let memoryVectorMap: Map<string, LocalVectorRecord> | null = null;
let memoryVectorUid: string | null = null;
let vectorCacheEpoch = 0;
// 레거시 인덱스(embeddingModel 누락) 문서를 1회 확인한 뒤 구버전임이 판명되면 세션 중 반복 getDocs를 방지하는 셋
const checkedNonCurrentIds = new Set<string>();
let idbPromise: Promise<IDBDatabase | null> | null = null;
let syncPromise: Promise<Map<string, LocalVectorRecord>> | null = null;

function isEditorModalOpenInDom(): boolean {
  if (typeof document === 'undefined') return false;
  const el = document.getElementById('note-modal') as (HTMLElement & { open?: boolean }) | null;
  if (!el) return false;
  return Boolean(el.open || (el.style && el.style.display && el.style.display !== 'none'));
}

/**
 * 로그아웃 시 메모리 및 IndexedDB에 저장된 벡터·본문 캐시를 정리합니다.
 */
export async function clearAiLocalCache(clearCredentials = false): Promise<void> {
  vectorCacheEpoch++;
  if (vectorEvictTimer) {
    clearTimeout(vectorEvictTimer);
    vectorEvictTimer = null;
  }
  memoryVectorMap = null;
  memoryVectorUid = null;
  ragTopBodyCache.clear();
  checkedNonCurrentIds.clear();
  queryEmbeddingCache.clear();
  cachedWorkingFlashModel = null;
  syncPromise = null;

  try {
    const idb = await openVectorIdb();
    if (idb) {
      await new Promise<void>((resolve) => {
        try {
          const tx = idb.transaction(IDB_STORE, 'readwrite');
          tx.objectStore(IDB_STORE).clear();
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch {
          resolve();
        }
      });
    }
  } catch (e) {
    console.warn('IndexedDB 벡터 캐시 초기화 실패:', e);
  }

  try {
    localStorage.removeItem(STORAGE_KEY_FLASH_MODEL);
    sessionStorage.removeItem(SESSION_KEY_QUERY_EMBED);
    Object.keys(localStorage).forEach(key => {
      if (key.startsWith(BOOTSTRAP_FLAG_PREFIX)) {
        localStorage.removeItem(key);
      }
    });
    if (clearCredentials) {
      localStorage.removeItem(STORAGE_KEY_API);
      localStorage.removeItem(STORAGE_KEY_PROXY);
      localStorage.removeItem(STORAGE_KEY_CLOUD_SYNC_ENABLED);
      localStorage.removeItem(STORAGE_KEY_HAS_CLOUD_ENC_CFG);
    }
  } catch (e) {}
}

// ─────────────────────────────────────────────
// 0. IndexedDB 영구 로컬 벡터 캐시 레이어
// ─────────────────────────────────────────────

function openVectorIdb(): Promise<IDBDatabase | null> {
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
          } catch {}
        };
        resolve(dbInst);
      };
      req.onerror = () => {
        idbPromise = null;
        resolve(null);
      };
    } catch {
      idbPromise = null;
      resolve(null);
    }
  });
  return idbPromise;
}

async function loadVectorsFromIdb(uid: string): Promise<Map<string, LocalVectorRecord>> {
  const map = new Map<string, LocalVectorRecord>();
  const idb = await openVectorIdb();
  if (!idb) return map;

  return new Promise((resolve) => {
    try {
      const tx = idb.transaction(IDB_STORE, 'readonly');
      const store = tx.objectStore(IDB_STORE);
      const req = store.getAll();
      req.onsuccess = () => {
        const rows = (req.result || []) as (LocalVectorRecord & { body?: string })[];
        const staleIds: string[] = [];
        const legacyBodyScrubRecords: LocalVectorRecord[] = [];
        for (const r of rows) {
          if (!r) continue;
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
            setInMemoryVectorRecord(map, r);
          } else if (r.uid === uid) {
            // 구버전 모델(text-embedding-004 등) 벡터는 현재 질문 벡터와 비교할 수 없으므로 폐기
            staleIds.push(r.id);
          }
        }
        if (staleIds.length > 0) {
          deleteVectorsFromIdb(staleIds).catch(() => {});
        }
        if (legacyBodyScrubRecords.length > 0) {
          putVectorsToIdb(legacyBodyScrubRecords).catch(() => {});
        }
        resolve(map);
      };
      req.onerror = () => resolve(map);
      tx.onabort = () => resolve(map);
    } catch {
      resolve(map);
    }
  });
}

async function putVectorsToIdb(records: LocalVectorRecord[]): Promise<void> {
  if (records.length === 0) return;
  const idb = await openVectorIdb();
  if (!idb) return;

  return new Promise((resolve) => {
    try {
      const tx = idb.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      for (const r of records) {
        const embToStore =
          Array.isArray(r.embedding) && r.embedding.length === EMBEDDING_DIM
            ? r.embedding
            : (r.normVec && r.normVec.length === EMBEDDING_DIM ? Array.from(r.normVec) : []);
        if (embToStore.length !== EMBEDDING_DIM) continue;
        // 런타임 전용 캐시(normVec) 및 중복 본문(body)은 제외하고 순수 벡터·메타만 IndexedDB에 저장
        store.put({
          id: r.id,
          uid: r.uid,
          embedding: embToStore,
          embeddingUpdatedMs: r.embeddingUpdatedMs,
          ...(r.model !== undefined ? { model: r.model } : {})
        });
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function deleteVectorFromIdb(noteId: string): Promise<void> {
  return deleteVectorsFromIdb([noteId]);
}

async function deleteVectorsFromIdb(noteIds: string[]): Promise<void> {
  if (noteIds.length === 0) return;
  const idb = await openVectorIdb();
  if (!idb) return;

  return new Promise((resolve) => {
    try {
      const tx = idb.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      for (const id of noteIds) store.delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

// ─────────────────────────────────────────────
// 2. Gemini 임베딩 API 호출 (텍스트 전처리 및 설정 관리는 aiScoring.ts / aiConfig.ts로 분리)
// ─────────────────────────────────────────────

type EmbedTaskType = 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

function createAbortError(): Error {
  const err = new Error('요청이 취소되었습니다.');
  err.name = 'AbortError';
  return err;
}

const SPENDING_CAP_USER_MSG =
  'Google AI Studio 월간 사용 한도(spending cap)를 초과했습니다. https://aistudio.google.com/spend 에서 프로젝트 한도를 조정하거나 결제 설정을 확인해 주세요.';

function isSpendingCapErrorMessage(msg: string): boolean {
  return /monthly spending cap|project spend cap|spending cap/i.test(msg || '');
}

export function isAbortError(err: any, signal?: AbortSignal): boolean {
  return err?.name === 'AbortError' || Boolean(signal?.aborted);
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// 429 응답의 RetryInfo(예: "retryDelay": "23s")에서 대기 시간을 읽어옴 (없으면 null)
function parseRetryDelayMs(errJson: any): number | null {
  const details = errJson?.error?.details;
  if (!Array.isArray(details)) return null;
  for (const d of details) {
    const raw = d?.retryDelay;
    if (typeof raw === 'string') {
      const sec = parseFloat(raw);
      if (!Number.isNaN(sec)) return Math.ceil(sec * 1000);
    }
  }
  return null;
}

// 429(할당량 초과)/503(일시 과부하)에 한해 지수 백오프로 재시도. 취소 및 그 외 오류는 즉시 throw
async function postGeminiWithRetry(url: string, body: unknown, apiKey: string, signal?: AbortSignal): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    throwIfAborted(signal);
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
      signal
    });
    if (res.ok) return res.json();

    const errJson = await res.json().catch(() => ({}));
    const errMsg = errJson?.error?.message || `HTTP ${res.status}`;
    const retryable = res.status === 429 || res.status === 503;
    if (!retryable || attempt >= EMBED_MAX_RETRIES) {
      const err: any = new Error(`Gemini 임베딩 오류 (${res.status}): ${errMsg}`);
      err.status = res.status;
      throw err;
    }
    const waitMs = parseRetryDelayMs(errJson) ?? Math.min(60000, 5000 * 2 ** attempt);
    console.warn(`임베딩 API ${res.status} — ${Math.round(waitMs / 1000)}초 후 재시도 (${attempt + 1}/${EMBED_MAX_RETRIES})`);
    await sleep(waitMs, signal);
  }
}

function assertEmbeddingValues(values: unknown): number[] {
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error('임베딩 결과가 비어 있습니다.');
  }
  if (values.length !== EMBEDDING_DIM) {
    throw new Error(`임베딩 차원이 예상(${EMBEDDING_DIM})과 다릅니다: ${values.length}`);
  }
  return values as number[];
}

async function embedViaProxy(cleaned: string, taskType: EmbedTaskType, title?: string, signal?: AbortSignal): Promise<number[]> {
  throwIfAborted(signal);
  const proxyUrl = getAiProxyUrl();
  const idToken = await auth.currentUser?.getIdToken();
  throwIfAborted(signal);
  const res = await fetch(`${proxyUrl.replace(/\/$/, '')}/embed`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(idToken ? { Authorization: `Bearer ${idToken}` } : {})
    },
    body: JSON.stringify({
      model: EMBEDDING_MODEL,
      outputDimensionality: EMBEDDING_DIM,
      text: cleaned,
      taskType,
      ...(taskType === 'RETRIEVAL_DOCUMENT' && title ? { title } : {})
    }),
    signal
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`임베딩 프록시 오류 (${res.status}): ${errText}`);
  }
  const data = await res.json();
  return assertEmbeddingValues(data?.embedding?.values || data?.values);
}

// 질문 LRU 캐시 적중률 향상을 위해 대소문자, 문장 끝 문장부호, 중복 공백을 정규화
function normalizeQueryCacheKey(cleaned: string): string {
  const normalized = cleaned
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[?!.,;:'"“”‘’~…]+$/g, '')
    .trim();
  return normalized || cleaned.toLowerCase();
}

export async function generateTextEmbedding(
  text: string,
  taskType: EmbedTaskType = 'RETRIEVAL_DOCUMENT',
  title?: string,
  signal?: AbortSignal
): Promise<number[]> {
  throwIfAborted(signal);
  const cleaned = cleanTextForEmbedding(text);
  if (!cleaned) {
    throw new Error('임베딩할 텍스트가 비어 있습니다.');
  }

  // 질문(RETRIEVAL_QUERY) 임베딩은 정규화된 키로 LRU 캐시에서 먼저 확인하여 중복 호출 차단
  const cacheKey = taskType === 'RETRIEVAL_QUERY' ? normalizeQueryCacheKey(cleaned) : '';
  if (taskType === 'RETRIEVAL_QUERY') {
    const cached = queryEmbeddingCache.get(cacheKey);
    if (cached) {
      // 최근 사용 순으로 갱신
      queryEmbeddingCache.delete(cacheKey);
      queryEmbeddingCache.set(cacheKey, cached);
      return cached;
    }
  }

  let values: number[];
  if (getAiProxyUrl()) {
    values = await embedViaProxy(cleaned, taskType, title, signal);
  } else {
    const apiKey = requireApiKey();
    const cleanTitle = title?.trim();
    const json = await postGeminiWithRetry(
      `${GEMINI_API_BASE}/models/${EMBEDDING_MODEL}:embedContent`,
      {
        model: `models/${EMBEDDING_MODEL}`,
        content: { parts: [{ text: cleaned }] },
        taskType,
        ...(taskType === 'RETRIEVAL_DOCUMENT' && cleanTitle ? { title: cleanTitle } : {}),
        outputDimensionality: EMBEDDING_DIM
      },
      apiKey,
      signal
    );
    values = assertEmbeddingValues(json?.embedding?.values);
  }

  if (taskType === 'RETRIEVAL_QUERY') {
    if (queryEmbeddingCache.size >= QUERY_EMBED_CACHE_MAX) {
      const oldestKey = queryEmbeddingCache.keys().next().value;
      if (oldestKey !== undefined) queryEmbeddingCache.delete(oldestKey);
    }
    queryEmbeddingCache.set(cacheKey, values);
    persistQueryEmbedCacheToSession();
  }

  return values;
}

/**
 * 여러 문서를 한 번의 batchEmbedContents 요청으로 임베딩 (일괄 변환용).
 * 프록시 사용 시에는 프록시가 배치를 지원하지 않을 수 있으므로 단건 호출을 순차 수행.
 */
export async function generateTextEmbeddingsBatch(
  texts: string[],
  titles?: (string | undefined)[]
): Promise<number[][]> {
  const cleanedList = texts.map(t => cleanTextForEmbedding(t));
  if (cleanedList.some(t => !t)) {
    throw new Error('임베딩할 텍스트가 비어 있는 항목이 있습니다.');
  }

  if (getAiProxyUrl()) {
    const out: number[][] = [];
    for (let i = 0; i < cleanedList.length; i++) {
      out.push(await embedViaProxy(cleanedList[i], 'RETRIEVAL_DOCUMENT', titles?.[i]));
    }
    return out;
  }

  const apiKey = requireApiKey();
  const json = await postGeminiWithRetry(
    `${GEMINI_API_BASE}/models/${EMBEDDING_MODEL}:batchEmbedContents`,
    {
      requests: cleanedList.map((t, idx) => {
        const cleanTitle = titles?.[idx]?.trim();
        return {
          model: `models/${EMBEDDING_MODEL}`,
          content: { parts: [{ text: t }] },
          taskType: 'RETRIEVAL_DOCUMENT',
          ...(cleanTitle ? { title: cleanTitle } : {}),
          outputDimensionality: EMBEDDING_DIM
        };
      })
    },
    apiKey
  );
  const embeddings = json?.embeddings;
  if (!Array.isArray(embeddings) || embeddings.length !== cleanedList.length) {
    throw new Error('일괄 임베딩 응답 개수가 요청과 다릅니다.');
  }
  return embeddings.map((e: any) => assertEmbeddingValues(e?.values));
}


export async function tryGenerateNoteEmbedding(noteData: Partial<Note>): Promise<number[] | null> {
  if (!hasAiCredentials()) return null;
  try {
    const input = buildNoteEmbeddingInput(noteData);
    if (!input) return null;
    return await generateTextEmbedding(input, 'RETRIEVAL_DOCUMENT', noteData.title);
  } catch (e) {
    console.warn('메모 저장 중 임베딩 생성 건너뜀 (메모 본문은 정상 저장됩니다):', e);
    return null;
  }
}

// ─────────────────────────────────────────────
// 3. 최소 읽기(Delta Sync + 로컬 캐시) 하이브리드 벡터 검색
// ─────────────────────────────────────────────

function getRecordNormVec(rec: LocalVectorRecord): Float32Array {
  if (!rec.normVec || rec.normVec.length !== EMBEDDING_DIM) {
    rec.normVec = toNormalizedFloat32(rec.embedding);
    // 정규화 완료 후 64비트 원본 배열 참조 해제하여 메모리 50% 절감
    rec.embedding = [];
  }
  return rec.normVec;
}

// 하이브리드 어근 매칭용 소문자 캐시 (인덱스 항목 객체 참조가 바뀌면 자동 GC 및 갱신)
const indexLexicalCache = new WeakMap<NoteIndexItem, { titleLower: string; metaLower: string; snippetLower: string }>();

function getIndexLexicalEntry(item: NoteIndexItem): { titleLower: string; metaLower: string; snippetLower: string } {
  let cached = indexLexicalCache.get(item);
  if (!cached) {
    cached = {
      titleLower: (item.title || '').toLowerCase(),
      metaLower: `${item.title || ''} ${getNoteTags(item).join(' ')} ${item.keywords || ''}`.toLowerCase(),
      snippetLower: item.locked ? '' : stripMarkupForSearch(item.snippet || '').toLowerCase()
    };
    indexLexicalCache.set(item, cached);
  }
  return cached;
}

/**
 * 메모 생성/수정 시 로컬 메모리 + IndexedDB 영구 캐시에 즉시 반영합니다.
 * (다음 검색 시 Firestore를 다시 읽지 않도록 비용 절감)
 */
export function upsertVectorNoteCache(note: Note) {
  const uid = appState.currentUser?.uid || note.uid;
  if (!note.id || !uid) return;
  const modelVer = note.embeddingModel || EMBEDDING_VERSION;
  if (!isCurrentEmbedding(modelVer, note.embedding)) return;

  if (note.locked) {
    ragTopBodyCache.delete(note.id);
  } else if (typeof note.body === 'string' && note.body) {
    rememberRagTopBody(note.id, note.body);
  }

  const rec: LocalVectorRecord = {
    id: note.id,
    uid,
    embedding: note.embedding,
    embeddingUpdatedMs: toMillis(note.embeddingUpdatedAt) || Date.now(),
    model: EMBEDDING_VERSION,
  };

  if (!memoryVectorMap && typeof indexedDB === 'undefined') {
    memoryVectorMap = new Map();
    memoryVectorUid = uid;
  }
  if (memoryVectorMap && memoryVectorUid === uid) {
    setInMemoryVectorRecord(memoryVectorMap, rec);
    scheduleVectorMemoryEviction();
  }
  checkedNonCurrentIds.delete(note.id);
  putVectorsToIdb([rec]).catch(() => {});
}

/**
 * 메모 삭제 시 로컬 메모리 + IndexedDB 캐시에서 제거합니다.
 */
export function removeVectorNoteCache(noteId: string) {
  ragTopBodyCache.delete(noteId);
  if (memoryVectorMap) {
    memoryVectorMap.delete(noteId);
  }
  deleteVectorFromIdb(noteId).catch(() => {});
}

// AI 검색·챗봇 미사용 시 힙 메모리를 자동 반납하기 위한 적응형 유휴 해제 타이머 (모바일/저사양 45초, 데스크톱 90초)
function getAdaptiveVectorEvictMs(): number {
  if (typeof navigator !== 'undefined') {
    const devMem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
    if (typeof devMem === 'number' && devMem <= 4) return 45_000;
  }
  if (typeof window !== 'undefined' && window.innerWidth < 768) {
    return 45_000;
  }
  return 90_000;
}
let vectorEvictTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleVectorMemoryEviction() {
  if (vectorEvictTimer) clearTimeout(vectorEvictTimer);
  vectorEvictTimer = setTimeout(() => {
    vectorEvictTimer = null;
    releaseVectorMemoryCache();
  }, getAdaptiveVectorEvictMs());
}

/**
 * 메모리에 올려둔 벡터·본문 맵을 즉시 해제하여 모바일 RAM 점유를 최소화합니다.
 * (IndexedDB 영구 캐시는 그대로 유지되므로 다음 AI 검색 시 Firestore 읽기 0회로 즉시 복원)
 */
export function releaseVectorMemoryCache() {
  vectorCacheEpoch++;
  if (vectorEvictTimer) {
    clearTimeout(vectorEvictTimer);
    vectorEvictTimer = null;
  }
  memoryVectorMap = null;
  memoryVectorUid = null;
  ragTopBodyCache.clear();
}

/**
 * 검색창을 열 때 IndexedDB 핸들만 가볍게 열어둡니다.
 * (기존의 전체 벡터·본문 메모리 선적재 및 16ms 강제 정규식 루프가 모바일 UI 프리징을 유발해 제거)
 */
export function preloadVectorCache(): Promise<void> {
  return openVectorIdb().then(() => {}).catch(() => {});
}

/**
 * 전체 문서를 매번 Firestore에서 반복 조회하지 않도록:
 * 1) IndexedDB에 영구 저장된 로컬 벡터 맵을 먼저 불러오고 (Firestore 읽기 0건),
 * 2) allowStaleLocal=true(검색 실행 시)이고 로컬 캐시에 이미 벡터가 존재하면
 *    Firestore 네트워크 대기를 건너뛰고 즉시(0ms) 로컬 맵을 반환한 뒤 증분 동기화는 백그라운드로 실행합니다.
 */
async function ensureLocalVectorsSynced(allowStaleLocal = false): Promise<Map<string, LocalVectorRecord>> {
  const uid = appState.currentUser?.uid;
  if (!uid) throw new Error('로그인이 필요합니다.');

  const epoch = vectorCacheEpoch;
  // 인메모리 맵이 비어 있으면 먼저 로컬 IndexedDB에서 복원 (네트워크 읽기 0건)
  let activeMap = memoryVectorMap && memoryVectorUid === uid ? memoryVectorMap : null;
  if (!activeMap) {
    activeMap = await loadVectorsFromIdb(uid);
    if (epoch === vectorCacheEpoch && appState.currentUser?.uid === uid && !isEditorModalOpenInDom()) {
      memoryVectorMap = activeMap;
      memoryVectorUid = uid;
      scheduleVectorMemoryEviction();
    }
  } else {
    scheduleVectorMemoryEviction();
  }

  // 핵심 속도 최적화: 검색 실행 시 로컬 벡터가 이미 있으면 Firestore 증분 동기화를 기다리지 않고 즉시 반환
  if (allowStaleLocal && activeMap.size > 0) {
    if (!syncPromise) {
      syncPromise = doEnsureLocalVectorsSynced().finally(() => {
        syncPromise = null;
      });
      syncPromise.catch(() => {});
    }
    return activeMap;
  }

  if (syncPromise) return syncPromise;
  syncPromise = doEnsureLocalVectorsSynced().finally(() => {
    syncPromise = null;
  });
  return syncPromise;
}

async function doEnsureLocalVectorsSynced(): Promise<Map<string, LocalVectorRecord>> {
  const uid = appState.currentUser?.uid;
  if (!uid) throw new Error('로그인이 필요합니다.');

  const epoch = vectorCacheEpoch;
  // 1) 인메모리 맵이 비어 있으면 먼저 로컬 IndexedDB에서 복원 (네트워크 읽기 0건)
  let activeMap = memoryVectorMap && memoryVectorUid === uid ? memoryVectorMap : null;
  if (!activeMap) {
    activeMap = await loadVectorsFromIdb(uid);
    if (epoch === vectorCacheEpoch && appState.currentUser?.uid === uid && !isEditorModalOpenInDom()) {
      memoryVectorMap = activeMap;
      memoryVectorUid = uid;
      scheduleVectorMemoryEviction();
    }
  }

  const indexItems = (appState.allNotesCache as NoteIndexItem[]) || [];
  const bootstrapKey = `${BOOTSTRAP_FLAG_PREFIX}${uid}`;
  const isBootstrapped = localStorage.getItem(bootstrapKey) === '1';
  // 구버전 모델 타임스탬프 때문에 전체 컬렉션 조회가 매번 반복되지 않도록 현재 모델 버전만 인정
  const hasAnyIndexedEmbedding = indexItems.some(
    item => item.embeddingModel === EMBEDDING_VERSION && Boolean(toMillis(item.embeddingUpdatedAt))
  );

  // 로컬 캐시가 비어 있고 최초 부트스트랩 전이거나 인덱스에 현재 버전 임베딩 메모가 있는 경우에만 전체 1회 조회
  if (activeMap.size === 0 && (!isBootstrapped || hasAnyIndexedEmbedding)) {
    const q = query(collection(db, 'notes'), where('uid', '==', uid));
    const snap = await getDocs(q);
    if (appState.currentUser?.uid !== uid || epoch !== vectorCacheEpoch) {
      return activeMap;
    }
    const toSave: LocalVectorRecord[] = [];
    snap.docs.forEach(d => {
      const rec = toVectorRecord(d.id, uid, d.data());
      if (rec) {
        toSave.push(rec);
        setInMemoryVectorRecord(activeMap, rec);
      }
    });
    if (toSave.length > 0 && appState.currentUser?.uid === uid && epoch === vectorCacheEpoch) {
      await putVectorsToIdb(toSave);
    }
    if (appState.currentUser?.uid === uid && epoch === vectorCacheEpoch) {
      try {
        localStorage.setItem(bootstrapKey, '1');
      } catch {}
      if (!isEditorModalOpenInDom()) {
        memoryVectorMap = activeMap;
        memoryVectorUid = uid;
        scheduleVectorMemoryEviction();
      }
    }
    return activeMap;
  }

  // 2) 증분 동기화(Delta Sync) 및 고아/잠금 레코드 정리:
  //    - 다른 기기에서 삭제된 메모의 로컬 벡터 캐시 제거 (단, 9개 카테고리 전체가 온전히 로드된 경우에만 고아 제거)
  //    - 다른 기기에서 잠금(locked) 처리된 메모의 로컬 평문 본문 즉시 파기
  //    - 현재 모델 버전(EMBEDDING_VERSION)의 임베딩이 새로 갱신된 문서만 선별 조회 (구버전 모델 문서는 재조회 제외)
  const staleNoteIds: string[] = [];
  const isIndexFullyLoaded = Boolean(appState.isAllNotesComplete);

  if (indexItems.length > 0) {
    const validIds = new Set<string>();
    for (const item of indexItems) {
      validIds.add(item.id);
      const localRec = activeMap.get(item.id);

      if (item.locked) {
        ragTopBodyCache.delete(item.id);
      }

      const idxEmbMs = toMillis(item.embeddingUpdatedAt);
      if (!idxEmbMs) continue; // 인덱스에 임베딩 타임스탬프가 없으면 불필요한 조회 생략
      // 인덱스에 구버전 모델이 명시되어 있으면(일괄 변환 전) 매 검색마다 반복 조회하지 않도록 스킵
      if (item.embeddingModel && item.embeddingModel !== EMBEDDING_VERSION) continue;
      if (!localRec || localRec.embeddingUpdatedMs < idxEmbMs || localRec.model !== EMBEDDING_VERSION) {
        if (!checkedNonCurrentIds.has(item.id)) {
          staleNoteIds.push(item.id);
        }
      }
    }

    // 인덱스가 모든 카테고리에서 온전히 로드되었을 때만 고아 벡터 정리 (일부 카테고리 로딩 실패 시 정상 벡터 오삭제 방지)
    if (isIndexFullyLoaded) {
      const orphanIds: string[] = [];
      for (const cachedId of activeMap.keys()) {
        if (!validIds.has(cachedId)) {
          orphanIds.push(cachedId);
        }
      }
      if (orphanIds.length > 0) {
        for (const id of orphanIds) activeMap.delete(id);
        if (appState.currentUser?.uid === uid && epoch === vectorCacheEpoch) {
          deleteVectorsFromIdb(orphanIds).catch(() => {});
        }
      }
    }
  }

  if (staleNoteIds.length > 0) {
    const fetchedRecords: LocalVectorRecord[] = [];
    // Firestore where(documentId(), 'in', chunk)로 최대 30개 단위 일괄 배치 조회하여 RTT 대폭 절감
    const FETCH_CONCURRENCY = 30;
    for (let i = 0; i < staleNoteIds.length; i += FETCH_CONCURRENCY) {
      if (appState.currentUser?.uid !== uid || epoch !== vectorCacheEpoch) break;
      const chunk = staleNoteIds.slice(i, i + FETCH_CONCURRENCY);
      try {
        const qDocs = query(
          collection(db, 'notes'),
          where('uid', '==', uid),
          where(documentId(), 'in', chunk)
        );
        const snap = await getDocs(qDocs);
        if (appState.currentUser?.uid !== uid || epoch !== vectorCacheEpoch) break;
        snap.docs.forEach(d => {
          const rec = toVectorRecord(d.id, uid, d.data());
          if (rec) {
            checkedNonCurrentIds.delete(d.id);
            fetchedRecords.push(rec);
            setInMemoryVectorRecord(activeMap, rec);
          } else {
            checkedNonCurrentIds.add(d.id);
          }
        });
      } catch (e) {
        console.warn('배치 벡터 증분 동기화 실패, 단건으로 폴백:', e);
        await Promise.all(
          chunk.map(async (noteId) => {
            try {
              const s = await getDoc(doc(db, 'notes', noteId));
              if (appState.currentUser?.uid !== uid || epoch !== vectorCacheEpoch) return;
              if (!s.exists()) {
                checkedNonCurrentIds.add(noteId);
                return;
              }
              const r = toVectorRecord(s.id, uid, s.data());
              if (r) {
                checkedNonCurrentIds.delete(s.id);
                fetchedRecords.push(r);
                setInMemoryVectorRecord(activeMap, r);
              } else {
                checkedNonCurrentIds.add(s.id);
              }
            } catch (singleErr) {
              console.warn(`벡터 단건 동기화 실패 (${noteId}):`, singleErr);
            }
          })
        );
      }
    }
    if (fetchedRecords.length > 0 && appState.currentUser?.uid === uid && epoch === vectorCacheEpoch) {
      await putVectorsToIdb(fetchedRecords);
    }
  }

  return activeMap;
}

export interface SemanticSearchOptions {
  skipHydration?: boolean;
  categoryId?: string | null;
  signal?: AbortSignal;
  broadMode?: boolean;
  boostNoteIds?: Set<string>;
  temporalHint?: TemporalFilterHint | null;
  hydrateLimit?: number;
}

/**
 * 상위 일치 메모들 중 아직 로컬 캐시에 전체 본문이 없는 긴 메모만 선별 조회해 채워 넣습니다.
 * - 다수(4건 이상) 미스 시 Firestore 배치(`in` 쿼리)로 단일 RTT에 조회하고 로컬 본문 캐시에도 영속화합니다.
 */
export async function hydrateTopSearchResults(
  topResults: SemanticSearchResult[],
  signal?: AbortSignal,
  timeoutMs = 500,
  maxHydrateCount = 4
): Promise<void> {
  throwIfAborted(signal);
  if (topResults.length === 0) return;

  const sliceTargets = topResults.slice(0, Math.max(1, maxHydrateCount));
  const vectorMap = memoryVectorMap || (await ensureLocalVectorsSynced(true));
  throwIfAborted(signal);

  const updatedForIdb: LocalVectorRecord[] = [];
  const uid = appState.currentUser?.uid || '';
  const needFetchItems: SemanticSearchResult[] = [];

  for (const resItem of sliceTargets) {
    const n = resItem.note;
    if (!n.id || n.locked) continue;
    const cachedRagBody = ragTopBodyCache.get(n.id);
    if (cachedRagBody !== undefined) {
      n.body = cachedRagBody;
      continue;
    }
    // 인덱스 스니펫이 200자 미만이면 잘린 부분이 없으므로 Firestore 조회 불필요
    if ((n.body || '').length < 200) {
      if (n.body) rememberRagTopBody(n.id, n.body);
      continue;
    }
    needFetchItems.push(resItem);
  }

  const applyFetchedNote = (targetNote: Note, fullNote: Partial<Note> & { id: string }) => {
    if (typeof fullNote.body !== 'string') return;
    if (fullNote.locked) {
      targetNote.locked = true;
      targetNote.body = '';
      ragTopBodyCache.delete(targetNote.id!);
      return;
    }
    targetNote.body = fullNote.body;
    rememberRagTopBody(targetNote.id!, fullNote.body);
    if (!vectorMap.has(targetNote.id!) && isCurrentEmbedding(fullNote.embeddingModel, fullNote.embedding)) {
      const newRec: LocalVectorRecord = {
        id: targetNote.id!,
        uid: fullNote.uid || uid,
        embedding: fullNote.embedding,
        embeddingUpdatedMs: toMillis(fullNote.embeddingUpdatedAt) || Date.now(),
        model: EMBEDDING_VERSION,
      };
      updatedForIdb.push(newRec);
      setInMemoryVectorRecord(vectorMap, newRec);
    }
  };

  const hydrateAllPromise = (async () => {
    if (needFetchItems.length === 0 || signal?.aborted) return;

    // 4건 이상이고 로그인 UID가 있으면 단일 배치 쿼리로 RTT 최소화, 실패 시 단건 폴백
    if (needFetchItems.length >= 4 && uid) {
      try {
        const idToTarget = new Map<string, Note>();
        for (const item of needFetchItems) {
          if (item.note.id) idToTarget.set(item.note.id, item.note);
        }
        const ids = Array.from(idToTarget.keys()).slice(0, 30);
        const qDocs = query(
          collection(db, 'notes'),
          where('uid', '==', uid),
          where(documentId(), 'in', ids)
        );
        const snap = await getDocs(qDocs);
        if (signal?.aborted) return;
        const bodyCacheUpdates: Array<{ id: string; body: string; locked: boolean; updatedMs: number }> = [];
        snap.docs.forEach(d => {
          const target = idToTarget.get(d.id);
          const data = d.data() as Partial<Note>;
          if (target) {
            applyFetchedNote(target, { id: d.id, ...data });
          }
          bodyCacheUpdates.push({
            id: d.id,
            body: typeof data.body === 'string' ? data.body : '',
            locked: !!data.locked,
            updatedMs: toMillis(data.updatedAt) || toMillis(data.createdAt) || Date.now(),
          });
        });
        if (bodyCacheUpdates.length > 0) {
          upsertNoteBodiesToLocalDb(uid, bodyCacheUpdates).catch(() => {});
        }
        return;
      } catch {
        // 배치 조회 실패 시 아래 단건 getSingleNote로 안전하게 폴백
      }
    }

    await Promise.all(
      needFetchItems.map(async (resItem) => {
        if (signal?.aborted) return;
        const n = resItem.note;
        if (!n.id) return;
        try {
          const fullNote = await getSingleNote(n.id);
          if (signal?.aborted || !fullNote) return;
          applyFetchedNote(n, { ...fullNote, id: n.id });
        } catch (e) {
          console.warn(`상위 메모 본문 단건 조회 실패 (${n.id}):`, e);
        }
      })
    );
  })();

  // 느린 네트워크/오프라인 환경에서 RAG 시작이 오래 지연되지 않도록 최대 timeoutMs까지만 대기
  if (timeoutMs > 0) {
    await Promise.race([
      hydrateAllPromise,
      sleep(timeoutMs, signal).catch(() => {})
    ]);
  } else {
    await hydrateAllPromise;
  }

  // 타임아웃 또는 오프라인으로 200자 스니펫만 남은 경우 로컬 IndexedDB 본문 캐시(notesCache)로 즉시 보강
  for (const resItem of sliceTargets) {
    const n = resItem.note;
    if (!n.id || n.locked) continue;
    if ((n.body || '').length <= 210) {
      const cachedPlain = getCachedPlainBodyLower(n.id);
      if (cachedPlain && cachedPlain.length > (n.body || '').length) {
        n.body = cachedPlain;
      }
    }
  }

  hydrateAllPromise
    .then(() => {
      if (updatedForIdb.length > 0) {
        putVectorsToIdb(updatedForIdb).catch(() => {});
      }
    })
    .catch(() => {});
  throwIfAborted(signal);
}

/**
 * 요구사항 2 (읽기 비용 극대화 절감 + txtai 기반 BM25 하이브리드 융합 + 적응형 커트라인):
 * - 전체 문서를 Firestore에서 읽지 않고 로컬 캐시(allNotesCache + IndexedDB 벡터)만으로
 *   100% 로컬에서 L2 정규화 Float32Array Dense 내적 + Okapi BM25 Sparse 점수를 동적 가중 결합합니다.
 * - 잠금 메모가 상위권에 포함된 경우에도 RAG 추론에 사용할 일반(비잠금) 메모가 부족하지 않도록
 *   후보를 보충하고, 잠금 메모의 본문은 절대 로컬 캐시나 스니펫에 노출하지 않습니다.
 */
export async function semanticSearchNotes(
  queryText: string,
  topK = 5,
  options?: SemanticSearchOptions
): Promise<{
  results: SemanticSearchResult[];
  totalNotesCount: number;
  embeddedNotesCount: number;
}> {
  const signal = options?.signal;
  throwIfAborted(signal);

  const cleanQuery = queryText.trim();
  if (!cleanQuery) {
    return { results: [], totalNotesCount: 0, embeddedNotesCount: 0 };
  }

  // 1) 질문 임베딩 생성 + 로컬 벡터 즉시 로드 (로컬 캐시가 있으면 Firestore 대기 0ms, 증분 동기화는 백그라운드 실행)
  const [queryVector, vectorMap] = await Promise.all([
    generateTextEmbedding(cleanQuery, 'RETRIEVAL_QUERY', undefined, signal),
    ensureLocalVectorsSynced(true)
  ]);
  throwIfAborted(signal);

  const queryNormVec = toNormalizedFloat32(queryVector);
  const allIndexItems = (appState.allNotesCache as NoteIndexItem[]) || [];
  const scopeCatId = options?.categoryId || null;
  const indexItems = scopeCatId
    ? allIndexItems.filter(item => getNoteCategories(item).includes(scopeCatId))
    : allIndexItems;
  const cleanQueryLower = cleanQuery.toLowerCase();
  let queryTermGroups = extractQueryTermGroups(cleanQuery);
  if (queryTermGroups.length === 0 && cleanQueryLower.length >= 1) {
    queryTermGroups = [[cleanQueryLower]];
  }
  // 영문/숫자 중심 쿼리(예: a4, api, usb c) 여부: 짧은 영문 토큰의 임베딩 왜곡 보정용
  const isAlnumQuery =
    isAlnumSearchToken(cleanQuery) ||
    (queryTermGroups.length > 0 && queryTermGroups.every(g => g.some(v => isAlnumSearchToken(v))));

  const { denseWeight, sparseWeight } = computeHybridWeights(cleanQuery, queryTermGroups.length, isAlnumQuery);

  let embeddedNotesCount = 0;
  const termGroupCount = queryTermGroups.length;
  const metaDocFreqs = new Array<number>(termGroupCount).fill(0);
  const bodyDocFreqs = new Array<number>(termGroupCount).fill(0);
  // 1,400+ 메모 순회 중 매 문서마다 new Set()을 할당하지 않기 위한 재사용 플래그 버퍼 (GC 스파이크 제거)
  const bodyTermMatchedBuf = new Uint8Array(termGroupCount);
  const EMPTY_TFS: number[] = new Array<number>(termGroupCount).fill(0);

  // 2) Pass 1: 서브인덱스 분리(① 제목·태그·키워드 vs ② 본문 청킹 Max-Sim) 및 DF 수집
  // 대량 메모에서도 메인 스레드가 멈추지 않도록 250건마다 yieldToMain() 양보 및 notesCache 정제 본문 재사용
  const prepDocs: Array<{
    idxItem: NoteIndexItem;
    vecRec: LocalVectorRecord | undefined;
    isLocked: boolean;
    hasEmb: boolean;
    denseScore: number;
    titleLower: string;
    metaLower: string;
    metaDocLen: number;
    metaTfs: number[];
    bodyDocLen: number;
    bodyTfs: number[];
    bestChunkText: string;
    matchedGroupCount: number;
    titleExact: boolean;
    latestMs: number;
  }> = new Array(indexItems.length);

  for (let docIdx = 0; docIdx < indexItems.length; docIdx++) {
    if (docIdx > 0 && docIdx % 250 === 0) {
      await yieldToMain();
      throwIfAborted(signal);
    }
    const idxItem = indexItems[docIdx];
    const vecRec = vectorMap.get(idxItem.id);
    const isLocked = !!idxItem.locked;
    if (isLocked) {
      ragTopBodyCache.delete(idxItem.id);
    }

    const hasEmb = Boolean(
      vecRec && (vecRec.normVec?.length === queryNormVec.length || vecRec.embedding.length === queryNormVec.length)
    );
    if (hasEmb) embeddedNotesCount++;

    const denseScore = hasEmb ? Math.max(0, dotProductNormalized(queryNormVec, getRecordNormVec(vecRec!))) : 0;
    const { titleLower, metaLower, snippetLower } = getIndexLexicalEntry(idxItem);

    // ① 제목·태그·키워드 서브인덱스 TF 집계 (매칭이 0건이면 공유 EMPTY_TFS 재사용해 배열 할당 절약)
    let metaTfs = EMPTY_TFS;
    let metaMatchedGroups = 0;
    for (let t = 0; t < termGroupCount; t++) {
      let metaBest = 0;
      const variants = queryTermGroups[t];
      for (let vIdx = 0; vIdx < variants.length; vIdx++) {
        const mc = countSearchTokenOccurrences(metaLower, variants[vIdx], 8);
        if (mc > metaBest) metaBest = mc;
      }
      if (metaBest > 0) {
        if (metaTfs === EMPTY_TFS) metaTfs = new Array<number>(termGroupCount).fill(0);
        metaTfs[t] = metaBest;
        metaDocFreqs[t]++;
        metaMatchedGroups++;
      }
    }

    // ② 본문 서브인덱스: notesCache의 정제 소문자 본문이 있으면 정규식/소문자 재할당 없이 즉시 활용
    let bestChunkText = '';
    let bestChunkTfs = EMPTY_TFS;
    let bestChunkLen = 20;
    let hasAnyBodyMatch = false;
    bodyTermMatchedBuf.fill(0);

    if (!isLocked) {
      const preCleanedLower = getCachedPlainBodyLower(idxItem.id);
      const cachedRag = ragTopBodyCache.get(idxItem.id);
      const rawBody = preCleanedLower !== undefined
        ? preCleanedLower
        : (cachedRag !== undefined ? cachedRag : snippetLower);
      if (rawBody) {
        bestChunkLen = Math.min(600, Math.max(20, rawBody.length));
        const rawLowerQuick =
          rawBody === preCleanedLower || rawBody === snippetLower ? rawBody : rawBody.toLowerCase();
        let hasAnyCandidateTerm = false;
        for (let t = 0; t < termGroupCount && !hasAnyCandidateTerm; t++) {
          const variants = queryTermGroups[t];
          for (let vIdx = 0; vIdx < variants.length; vIdx++) {
            if (rawLowerQuick.includes(variants[vIdx])) {
              hasAnyCandidateTerm = true;
              break;
            }
          }
        }

        if (hasAnyCandidateTerm) {
          const hayBody =
            rawBody === preCleanedLower || rawBody === snippetLower
              ? rawBody
              : stripMarkupForSearch(rawBody).toLowerCase();
          const chunks = hayBody ? splitTextIntoSearchChunks(hayBody) : [];
          let bestChunkScore = -1;

          for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
            const chunk = chunks[cIdx];
            let chunkTfs: number[] | null = null;
            let matchedInChunk = 0;
            let totalInChunk = 0;
            for (let t = 0; t < termGroupCount; t++) {
              let best = 0;
              const variants = queryTermGroups[t];
              for (let vIdx = 0; vIdx < variants.length; vIdx++) {
                const bc = countSearchTokenOccurrences(chunk, variants[vIdx], 12);
                if (bc > best) best = bc;
              }
              if (best > 0) {
                if (!chunkTfs) chunkTfs = new Array<number>(termGroupCount).fill(0);
                chunkTfs[t] = best;
                bodyTermMatchedBuf[t] = 1;
                hasAnyBodyMatch = true;
                matchedInChunk++;
                totalInChunk += Math.min(4, best);
              }
            }
            const chunkRank = matchedInChunk * 10 + totalInChunk;
            if (chunkRank > bestChunkScore) {
              bestChunkScore = chunkRank;
              bestChunkTfs = chunkTfs || EMPTY_TFS;
              bestChunkText = chunk;
              bestChunkLen = Math.max(20, chunk.length);
            }
          }
        }
      }
    }

    let unionMatchedCount = 0;
    if (hasAnyBodyMatch || metaMatchedGroups > 0) {
      for (let t = 0; t < termGroupCount; t++) {
        if (bodyTermMatchedBuf[t] === 1) {
          bodyDocFreqs[t]++;
          unionMatchedCount++;
        } else if (metaTfs[t] > 0) {
          unionMatchedCount++;
        }
      }
    }

    const latestMs = Math.max(
      toMillis(idxItem.updatedAt),
      toMillis(idxItem.embeddingUpdatedAt),
      toMillis(idxItem.createdAt)
    );

    prepDocs[docIdx] = {
      idxItem,
      vecRec,
      isLocked,
      hasEmb,
      denseScore,
      titleLower,
      metaLower,
      metaDocLen: Math.max(10, metaLower.length),
      metaTfs,
      bodyDocLen: bestChunkLen,
      bodyTfs: bestChunkTfs,
      bestChunkText,
      matchedGroupCount: unionMatchedCount,
      titleExact: titleLower.trim() === cleanQueryLower,
      latestMs
    };
  }

  // Pass 2: 제목·태그 서브인덱스 BM25 + 본문 Max-Sim 청크 BM25 독립 산출 후 가중 결합
  const metaBm25Res = computeBm25Scores(
    prepDocs.map(d => ({ docLen: d.metaDocLen, termTfs: d.metaTfs })),
    metaDocFreqs
  );
  const bodyBm25Res = computeBm25Scores(
    prepDocs.map(d => ({ docLen: d.bodyDocLen, termTfs: d.bodyTfs })),
    bodyDocFreqs
  );
  const nowMs = Date.now();

  const normalizeBm25 = (raw: number, maxVal: number) => {
    if (raw <= 0) return 0;
    const rel = maxVal > 0 ? raw / maxVal : 0;
    const sat = raw / (raw + 2.0);
    return Math.min(1, rel * 0.6 + sat * 0.4);
  };

  const scored = prepDocs.map((docItem, idx) => {
    const normMeta = normalizeBm25(metaBm25Res.rawScores[idx], metaBm25Res.maxScore);
    const normBody = normalizeBm25(bodyBm25Res.rawScores[idx], bodyBm25Res.maxScore);
    // 서브인덱스 가중 결합 (제목·태그 0.60 + 본문 0.40), 단일 영역만 정확히 일치한 경우도 손실 최소화
    const sparseScore =
      normMeta > 0 || normBody > 0
        ? Math.min(1, Math.max(normMeta * 0.6 + normBody * 0.4, normMeta * 0.85, normBody * 0.65))
        : 0;
    const titleExactBonus = docItem.titleExact ? 0.12 : 0;

    let score = 0;
    if (docItem.hasEmb) {
      if (sparseScore > 0) {
        score = Math.min(
          0.999,
          denseWeight * docItem.denseScore + sparseWeight * sparseScore + titleExactBonus
        );
      } else if (isAlnumQuery) {
        // 영문/숫자 토큰이 전혀 포함되지 않은 한글 문서의 의미적 노이즈 점수 억제
        score = docItem.denseScore * 0.62;
      } else {
        // 일반 질문형/문장형에서 유의어 의미 유사도가 높은 메모는 자연스럽게 유지
        score = docItem.denseScore >= 0.58
          ? docItem.denseScore * 0.94
          : docItem.denseScore * denseWeight;
      }
    } else if (sparseScore > 0) {
      // 아직 임베딩이 없는 새 메모도 BM25 일치도가 높으면 공정하게 상위권 진입
      score = Math.min(0.88, sparseScore * 0.82 + titleExactBonus);
    }

    // ③ 시간 감쇠 및 기간 힌트·대화 맥락 연속성 가중치 반영
    if (score >= 0.32 && docItem.latestMs > 0) {
      const decayBonus = computeTimeDecayBonus(docItem.latestMs, nowMs);
      score = Math.min(0.999, score + (options?.temporalHint?.preferRecent ? decayBonus * 1.5 : decayBonus));
    }
    if (options?.temporalHint && docItem.latestMs > 0 && score >= 0.30) {
      const { afterMs, beforeMs } = options.temporalHint;
      const inAfter = afterMs === undefined || docItem.latestMs >= afterMs;
      const inBefore = beforeMs === undefined || docItem.latestMs <= beforeMs;
      if (inAfter && inBefore && (afterMs !== undefined || beforeMs !== undefined)) {
        score = Math.min(0.999, score + 0.055);
      }
    }
    if (options?.boostNoteIds?.has(docItem.idxItem.id) && score >= 0.30) {
      score = Math.min(0.999, score + 0.045);
    }

    return {
      idxItem: docItem.idxItem,
      vecRec: docItem.vecRec,
      isLocked: docItem.isLocked,
      score,
      hasEmbedding: docItem.hasEmb,
      lexicalMatched: docItem.matchedGroupCount,
      titleLower: docItem.titleLower,
      metaLower: docItem.metaLower,
      bestChunkText: docItem.bestChunkText
    };
  });

  // ④ 2단계 경량 근접도·구문 리랭킹: 1차 정렬 후 상위 후보의 순위를 정밀 보정
  scored.sort((a, b) => b.score - a.score);
  const rerankLimit = Math.min(options?.broadMode ? 24 : 15, scored.length);
  for (let i = 0; i < rerankLimit; i++) {
    const item = scored[i];
    if (item.score < 0.33 || item.isLocked) continue;
    const proxBonus = computeProximityRerankBonus(
      cleanQueryLower,
      item.titleLower,
      item.metaLower,
      item.bestChunkText,
      queryTermGroups
    );
    if (proxBonus > 0) {
      item.score = Math.min(0.999, item.score + proxBonus);
    }
  }
  scored.sort((a, b) => b.score - a.score);

  const bestScore = scored[0]?.score || 0;
  const isBroad = Boolean(options?.broadMode);
  // 광범위 종합 질문("그동안 운동 루틴 요약해 줘" 등)일 때는 허용 낙폭을 넓혀 여러 메모를 폭넓게 포집
  const dropMargin = isBroad ? 0.22 : 0.14;
  const floorScore = isBroad ? 0.39 : 0.45;
  const adaptiveMinScore = bestScore >= 0.52 ? Math.max(floorScore, bestScore - dropMargin) : (isBroad ? 0.36 : 0.40);
  const hardMinScore = isBroad ? 0.33 : 0.35;

  const filteredCandidates = scored.filter((item, idx) => {
    if (item.score < hardMinScore) return false;
    // 최상위 후보군은 최소 기준만 넘으면 우선 포함
    if (idx < (isBroad ? 4 : 2) && item.score >= (isBroad ? 0.36 : 0.38)) return true;
    // 직접 키워드 매칭이 있는 경우 포함
    if (item.lexicalMatched > 0 && item.score >= (isBroad ? 0.35 : 0.38)) return true;
    return item.score >= adaptiveMinScore;
  });

  const topResults: SemanticSearchResult[] = [];
  let unlockedCount = 0;
  const maxTotalResults = topK + 3;
  const currentUid = appState.currentUser?.uid || '';

  for (const item of filteredCandidates) {
    if (topResults.length >= maxTotalResults) break;
    if (topResults.length >= topK && unlockedCount >= topK) break;
    const { idxItem, isLocked } = item;
    const candidateNote: Note = {
      id: idxItem.id,
      uid: currentUid,
      title: idxItem.title || '',
      category: idxItem.category || '',
      categories: getNoteCategories(idxItem),
      tag: idxItem.tag || '',
      tags: getNoteTags(idxItem),
      // 잠금 메모는 본문을 비워 두고, 일반 메모는 로컬 RAG 캐시 본문 우선 → 없으면 인덱스 snippet(200자) 사용
      body: isLocked ? '' : (ragTopBodyCache.get(idxItem.id) ?? (idxItem.snippet || '')),
      keywords: idxItem.keywords || '',
      locked: isLocked,
      pinned: !!idxItem.pinned,
      createdAt: idxItem.createdAt || undefined,
      updatedAt: idxItem.updatedAt || undefined
    };
    topResults.push({
      note: candidateNote,
      score: item.score,
      hasEmbedding: item.hasEmbedding,
      bestChunkText: isLocked ? undefined : (item.bestChunkText || undefined)
    });
    if (!isLocked) unlockedCount++;
  }

  // 4) 상위 일치 문서만 본문 최소 조회 (skipHydration=true인 경우 호출측에서 카드 선 렌더링 후 별도 호출)
  if (!options?.skipHydration) {
    await hydrateTopSearchResults(topResults, signal, 500, options?.hydrateLimit ?? 4);
  }

  return {
    results: topResults,
    totalNotesCount: indexItems.length,
    embeddedNotesCount
  };
}

// ─────────────────────────────────────────────
// 4. 요구사항 3: AI 종합 및 추론 모드 (RAG — Gemini Flash)
// ─────────────────────────────────────────────

function buildRagPromptPayload(
  userQuery: string,
  topResults: SemanticSearchResult[]
): {
  earlyReturn?: string;
  systemInstruction?: string;
  promptText?: string;
} {
  if (topResults.length === 0) {
    return { earlyReturn: '연관된 메모를 찾지 못해 종합 답변을 생성할 수 없습니다.' };
  }

  const allUnlocked = topResults.filter(r => !r.note.locked);
  const lockedCount = topResults.length - allUnlocked.length;
  // 상위 4개 메모만 핵심 발췌하여 입력 토큰 및 TTFT(첫 글자 응답 지연)를 대폭 단축
  const unlockedResults = allUnlocked.slice(0, 4);

  if (unlockedResults.length === 0 && lockedCount > 0) {
    return {
      earlyReturn: '검색된 상위 메모가 모두 🔒 잠금 상태입니다. 아래 검색 결과에서 메모를 눌러 잠금을 해제한 뒤 확인해 주세요.'
    };
  }

  const queryTermGroups = extractQueryTermGroups(userQuery);
  const todayStr = new Date().toLocaleDateString('ko-KR', {
    year: 'numeric',
    month: 'long',
    day: 'numeric'
  });

  const contextBlocks = unlockedResults.map((item, idx) => {
    const n = item.note;
    const cats = getNoteCategories(n)
      .map(cid => CATEGORIES[cid]?.name || cid)
      .filter(Boolean)
      .join(', ');
    const tags = getNoteTags(n).map(t => `#${t}`).join(' ');
    const simPct = Math.round(item.score * 100);
    const createdStr = fmtDate(n.createdAt) || '날짜 정보 없음';
    const updatedStr = fmtDate(n.updatedAt);
    const dateStr = updatedStr && updatedStr !== createdStr ? `${createdStr} (최근 수정: ${updatedStr})` : createdStr;
    // 질문 키워드 중심 1,100자 발췌로 입력 토큰을 최적화하여 TTFT 및 생성 속도 대폭 단축
    const bodyText = buildRagBodyExcerpt(n.body || '', queryTermGroups, 1100);
    return [
      `[메모 ${idx + 1}] (관련도: ${simPct}%)`,
      `- 제목: ${n.title || '제목 없음'}`,
      `- 작성·수정일: ${dateStr}`,
      `- 카테고리: ${cats || '미분류'}${tags ? ` | 태그: ${tags}` : ''}`,
      `- 키워드: ${n.keywords || '없음'}`,
      `- 본문:\n${bodyText}`
    ].join('\n');
  }).join('\n\n────────────────────────\n\n');

  const systemInstruction = [
    '당신은 사용자의 개인 메모장(MyNote)을 기반으로 핵심만 간명하게 요약·추론해 주는 AI 비서입니다.',
    '반드시 한국어로 한눈에 들어오도록 간결하게 작성하세요.',
    '규칙:',
    '1. 인사말이나 서론 없이 곧바로 핵심 결론과 요점(3~5개 이내의 짧은 글머리 기호 `-`)만 간명하게 제시하세요.',
    '2. 답변에서 참조한 메모는 반드시 원문 제목 그대로 문장 끝에 [[메모 제목]] 형식으로 표기하세요. (클릭 가능한 링크로 변환됩니다)',
    '3. 제공된 메모 중 질문과 직접적인 관련이 없는 메모는 억지로 답변에 포함하지 말고 무시하세요.',
    '4. 큰 제목(#, ##)이나 이미지 태그(![...](...)), 긴 URL은 절대 포함하지 마세요.',
    '5. 모바일 작은 화면에서도 스크롤 없이 한눈에 읽히도록 문장을 짧고 명확하게 다듬으세요.'
  ].join('\n');

  const promptText = [
    `[현재 기준일]\n${todayStr}`,
    `\n[사용자 질문 / 검색 의도]\n${userQuery}`,
    lockedCount > 0 ? `\n(참고: 검색된 상위 메모 중 ${lockedCount}건은 잠금 상태여서 컨텍스트에서 제외되었습니다.)` : '',
    `\n[참고 메모 컨텍스트 (상위 ${unlockedResults.length}개 메모)]\n${contextBlocks}`,
    '\n위 메모들 중 질문과 실제로 연관된 내용만을 바탕으로 요약·비교·추론한 답변을 작성해 주세요.'
  ].join('\n');

  return { systemInstruction, promptText };
}

function buildRagGenerationConfig(cleanModel: string, disableThinking = true): Record<string, any> {
  const cfg: Record<string, any> = {
    temperature: 0.25,
    maxOutputTokens: 4096
  };
  // Gemini 2.5 Flash 계열은 기본 thinking 모드가 켜져 있어 수 초 이상 지연되므로 thinkingBudget=0으로 즉시 응답 유도
  if (disableThinking && cleanModel.includes('2.5')) {
    cfg.thinkingConfig = { thinkingBudget: 0 };
  }
  return cfg;
}

function extractVisibleTextFromParts(parts: any[]): string {
  // 내부 추론(thought: true) 토큰은 절대 화면 답변에 노출하지 않고 실제 출력 텍스트만 추출
  return parts
    .filter((p: any) => !p?.thought && typeof p?.text === 'string')
    .map((p: any) => p.text)
    .join('');
}

export async function generateRagAnswerStream(
  userQuery: string,
  topResults: SemanticSearchResult[],
  onChunk?: (accumulatedText: string) => void,
  signal?: AbortSignal
): Promise<string> {
  throwIfAborted(signal);
  const payload = buildRagPromptPayload(userQuery, topResults);
  if (payload.earlyReturn) {
    onChunk?.(payload.earlyReturn);
    return payload.earlyReturn;
  }

  const systemInstruction = payload.systemInstruction!;
  const promptText = payload.promptText!;

  const proxyUrl = getAiProxyUrl();
  if (proxyUrl) {
    const idToken = await auth.currentUser?.getIdToken();
    throwIfAborted(signal);
    const res = await fetch(`${proxyUrl.replace(/\/$/, '')}/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(idToken ? { Authorization: `Bearer ${idToken}` } : {})
      },
      body: JSON.stringify({ systemInstruction, prompt: promptText }),
      signal
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`AI 추론 프록시 오류 (${res.status}): ${errText}`);
    }
    const data = await res.json();
    const answer = data?.text || data?.answer || '답변을 생성하지 못했습니다.';
    throwIfAborted(signal);
    onChunk?.(answer);
    return answer;
  }

  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    throw new Error('Gemini API 키가 설정되지 않았습니다.');
  }

  const tryStreamWithModel = async (
    modelName: string
  ): Promise<{ ok: boolean; status: number; answer?: string; errorMsg?: string; fatal?: boolean }> => {
    const cleanModel = modelName.replace(/^models\//, '');
    const url = `${GEMINI_API_BASE}/models/${cleanModel}:streamGenerateContent?alt=sse`;

    let useThinkingDisabled = true;
    for (let attempt = 0; attempt < 2; attempt++) {
      throwIfAborted(signal);
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemInstruction }] },
          contents: [{ role: 'user', parts: [{ text: promptText }] }],
          generationConfig: buildRagGenerationConfig(cleanModel, useThinkingDisabled)
        }),
        signal
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        const errorMsg = errJson?.error?.message || `HTTP ${res.status}`;
        if (res.status === 400 && useThinkingDisabled && /thinking/i.test(errorMsg)) {
          useThinkingDisabled = false;
          continue;
        }
        if (isSpendingCapErrorMessage(errorMsg)) {
          throw new Error(SPENDING_CAP_USER_MSG);
        }
        if ((res.status === 429 || res.status === 503) && attempt === 0) {
          await sleep(1200, signal);
          continue;
        }
        const fatal = res.status === 401 || res.status === 403;
        return { ok: false, status: res.status, errorMsg, fatal };
      }

      if (!res.body) {
        return { ok: false, status: 500, errorMsg: '스트리밍 응답 본문이 없습니다.' };
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let accumulated = '';

      const consumeSseLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) return;
        const jsonStr = trimmed.slice(5).trim();
        if (!jsonStr || jsonStr === '[DONE]') return;
        try {
          const chunkJson = JSON.parse(jsonStr);
          const parts = chunkJson?.candidates?.[0]?.content?.parts || [];
          const delta = extractVisibleTextFromParts(parts);
          if (delta) {
            accumulated += delta;
            onChunk?.(accumulated);
          }
        } catch {
          // 불완전 청크는 무시
        }
      };

      try {
        while (true) {
          if (signal?.aborted) {
            await reader.cancel().catch(() => {});
            throw createAbortError();
          }
          const { value, done } = await reader.read();
          if (done) {
            buffer += decoder.decode();
            if (buffer.trim()) {
              for (const tailLine of buffer.split(/\r?\n/)) {
                consumeSseLine(tailLine);
              }
            }
            break;
          }
          if (signal?.aborted) {
            await reader.cancel().catch(() => {});
            throw createAbortError();
          }
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';

          for (const line of lines) {
            consumeSseLine(line);
          }
        }
      } catch (readErr) {
        await reader.cancel().catch(() => {});
        throw readErr;
      }

      const finalAnswer = accumulated.trim();
      if (!finalAnswer) {
        return {
          ok: false,
          status: 200,
          errorMsg: `모델(${cleanModel})이 빈 응답을 반환했습니다.`
        };
      }
      return { ok: true, status: 200, answer: finalAnswer };
    }

    return { ok: false, status: 503, errorMsg: `${cleanModel} 재시도 초과` };
  };

  const candidateModels = cachedWorkingFlashModel
    ? [cachedWorkingFlashModel, ...FLASH_MODELS.filter(m => m !== cachedWorkingFlashModel)]
    : [...FLASH_MODELS];

  const errors: string[] = [];

  for (const model of candidateModels) {
    throwIfAborted(signal);
    try {
      const result = await tryStreamWithModel(model);
      if (result.ok && result.answer) {
        saveCachedFlashModel(model.replace(/^models\//, ''));
        return result.answer;
      }
      if (result.errorMsg) {
        errors.push(`${model}: ${result.errorMsg}`);
      }
      if (result.fatal) {
        throw new Error(`Gemini API 인증 오류: ${result.errorMsg}`);
      }
    } catch (e: any) {
      if (isAbortError(e, signal)) throw e;
      if (e?.message?.includes('인증 오류') || e?.message === SPENDING_CAP_USER_MSG) throw e;
      errors.push(`${model}: ${e?.message || String(e)}`);
    }
  }

  // 정적 후보 모델들이 모두 실패한 경우 이미 실패한 정적 모델은 건너뛰고 동적 Flash 모델만 탐색하여 폴백
  throwIfAborted(signal);
  return generateRagAnswer(userQuery, topResults, signal, new Set(candidateModels));
}

export async function generateRagAnswer(
  userQuery: string,
  topResults: SemanticSearchResult[],
  signal?: AbortSignal,
  skipModels?: Set<string>,
  promptOverride?: {
    systemInstruction: string;
    contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }>;
    maxOutputTokens?: number;
  }
): Promise<string> {
  throwIfAborted(signal);
  let systemInstruction: string;
  let promptText = '';
  if (promptOverride) {
    systemInstruction = promptOverride.systemInstruction;
    promptText = promptOverride.contents
      .map(c => c.parts.map(p => p.text).join('\n'))
      .join('\n\n');
  } else {
    const payload = buildRagPromptPayload(userQuery, topResults);
    if (payload.earlyReturn) {
      return payload.earlyReturn;
    }
    systemInstruction = payload.systemInstruction!;
    promptText = payload.promptText!;
  }

  const proxyUrl = getAiProxyUrl();
  if (proxyUrl) {
    const idToken = await auth.currentUser?.getIdToken();
    throwIfAborted(signal);
    const res = await fetch(`${proxyUrl.replace(/\/$/, '')}/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(idToken ? { Authorization: `Bearer ${idToken}` } : {})
      },
      body: JSON.stringify({
        systemInstruction,
        prompt: promptText
      }),
      signal
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`AI 추론 프록시 오류 (${res.status}): ${errText}`);
    }
    const data = await res.json();
    return data?.text || data?.answer || '답변을 생성하지 못했습니다.';
  }

  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    throw new Error('Gemini API 키가 설정되지 않았습니다.');
  }

  // 단일 모델로 generateContent 호출하는 내부 헬퍼 (일시적 429/503 시 1회 짧은 재시도 포함)
  const tryGenerateWithModel = async (
    modelName: string
  ): Promise<{ ok: boolean; status: number; answer?: string; errorMsg?: string; fatal?: boolean }> => {
    const cleanModel = modelName.replace(/^models\//, '');
    const url = `${GEMINI_API_BASE}/models/${cleanModel}:generateContent`;

    let useThinkingDisabled = true;
    for (let attempt = 0; attempt < 2; attempt++) {
      throwIfAborted(signal);
      const genCfg = buildRagGenerationConfig(cleanModel, useThinkingDisabled);
      if (promptOverride?.maxOutputTokens) {
        genCfg.maxOutputTokens = promptOverride.maxOutputTokens;
      }
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: systemInstruction }]
          },
          contents: promptOverride
            ? promptOverride.contents
            : [
                {
                  role: 'user',
                  parts: [{ text: promptText }]
                }
              ],
          generationConfig: genCfg
        }),
        signal
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        const errorMsg = errJson?.error?.message || `HTTP ${res.status}`;
        if (res.status === 400 && useThinkingDisabled && /thinking/i.test(errorMsg)) {
          useThinkingDisabled = false;
          continue;
        }
        if (isSpendingCapErrorMessage(errorMsg)) {
          throw new Error(SPENDING_CAP_USER_MSG);
        }
        if ((res.status === 429 || res.status === 503) && attempt === 0) {
          await sleep(1500, signal);
          continue;
        }
        // 401(잘못된 키) 또는 403(권한 없음)은 다른 모델을 시도해도 해결되지 않으므로 치명적 오류로 즉시 중단
        const fatal = res.status === 401 || res.status === 403;
        return {
          ok: false,
          status: res.status,
          errorMsg,
          fatal
        };
      }

      const json = await res.json();
      const parts = json?.candidates?.[0]?.content?.parts || [];
      const answer = extractVisibleTextFromParts(parts).trim();

      if (!answer) {
        return {
          ok: false,
          status: 200,
          errorMsg: `모델(${cleanModel})이 빈 응답을 반환했습니다.`
        };
      }

      return { ok: true, status: 200, answer };
    }

    return { ok: false, status: 503, errorMsg: `${cleanModel} 재시도 초과` };
  };

  // 이전에 성공했던 모델이 있으면 최우선으로 시도
  const candidateModels = cachedWorkingFlashModel
    ? [cachedWorkingFlashModel, ...FLASH_MODELS.filter(m => m !== cachedWorkingFlashModel)]
    : [...FLASH_MODELS];

  const errors: string[] = [];

  for (const model of candidateModels) {
    if (skipModels?.has(model)) continue;
    throwIfAborted(signal);
    try {
      const result = await tryGenerateWithModel(model);
      if (result.ok && result.answer) {
        saveCachedFlashModel(model.replace(/^models\//, ''));
        return result.answer;
      }
      if (result.errorMsg) {
        errors.push(`${model}: ${result.errorMsg}`);
      }
      if (result.fatal) {
        throw new Error(`Gemini API 인증 오류: ${result.errorMsg}`);
      }
    } catch (e: any) {
      if (isAbortError(e, signal)) throw e;
      if (e?.message?.includes('인증 오류') || e?.message === SPENDING_CAP_USER_MSG) throw e;
      errors.push(`${model}: ${e?.message || String(e)}`);
    }
  }

  // 정적 후보 모델들이 모두 실패한 경우: Google API의 ListModels를 직접 호출하여
  // 현재 API 키에서 사용 가능한 generateContent 지원 모델을 동적으로 찾아 재시도
  try {
    throwIfAborted(signal);
    const listUrl = `${GEMINI_API_BASE}/models`;
    const listRes = await fetch(listUrl, {
      headers: { 'x-goog-api-key': apiKey },
      signal
    });
    if (listRes.ok) {
      const listJson = await listRes.json();
      // 고단가 Pro 모델을 배제하고 경량·저비용 Flash 계열 모델만 동적 폴백 허용
      const availableModels: string[] = (listJson?.models || [])
        .filter((m: any) =>
          Array.isArray(m?.supportedGenerationMethods) &&
          m.supportedGenerationMethods.includes('generateContent') &&
          typeof m?.name === 'string' &&
          m.name.toLowerCase().includes('flash') &&
          !m.name.includes('embedding') &&
          !m.name.includes('imagen') &&
          !m.name.includes('veo') &&
          !m.name.includes('tts') &&
          !m.name.includes('audio')
        )
        .map((m: any) => (m.name as string).replace(/^models\//, ''));

      // flash 모델을 우선 정렬
      availableModels.sort((a, b) => {
        const aFlash = a.includes('flash') ? 0 : 1;
        const bFlash = b.includes('flash') ? 0 : 1;
        return aFlash - bFlash;
      });

      for (const dynModel of availableModels) {
        throwIfAborted(signal);
        if (candidateModels.includes(dynModel)) continue;
        const result = await tryGenerateWithModel(dynModel);
        if (result.ok && result.answer) {
          saveCachedFlashModel(dynModel);
          return result.answer;
        }
        if (result.fatal) {
          throw new Error(`Gemini API 인증 오류: ${result.errorMsg}`);
        }
      }
    }
  } catch (e: any) {
    if (isAbortError(e, signal)) throw e;
    if (e?.message?.includes('인증 오류')) throw e;
    console.warn('동적 모델 목록 조회(ListModels) 실패:', e);
  }

  throw new Error(`AI 종합 답변 생성 실패: ${errors[0] || '사용 가능한 Gemini 모델을 찾지 못했습니다.'}`);
}

// ─────────────────────────────────────────────
// 5. 기존 메모 일괄 임베딩 생성 (로컬 캐시 활용으로 불필요한 조회 최소화)
// ─────────────────────────────────────────────

export async function backfillMissingEmbeddings(
  onProgress?: (done: number, total: number, currentTitle: string) => void
): Promise<{ updated: number; skipped: number; failed: number }> {
  const uid = appState.currentUser?.uid;
  if (!uid) throw new Error('로그인이 필요합니다.');

  const vectorMap = await ensureLocalVectorsSynced();
  const indexItems = (appState.allNotesCache as NoteIndexItem[]) || [];

  let targets: Note[] = [];
  let totalCount = 0;

  if (appState.isAllNotesComplete && indexItems.length > 0) {
    // 인덱스가 온전히 로드된 경우 전체 컬렉션 조회 없이 미변환·구버전 문서 ID만 선별하여 단건 조회
    totalCount = indexItems.length;
    const missingIds = indexItems
      .filter(item => item.embeddingModel !== EMBEDDING_VERSION || !vectorMap.has(item.id))
      .map(item => item.id);

    const FETCH_CONCURRENCY = 30;
    for (let i = 0; i < missingIds.length; i += FETCH_CONCURRENCY) {
      const chunk = missingIds.slice(i, i + FETCH_CONCURRENCY);
      let docs: (Note | null)[] = [];
      try {
        const qDocs = query(
          collection(db, 'notes'),
          where('uid', '==', uid),
          where(documentId(), 'in', chunk)
        );
        const snap = await getDocs(qDocs);
        docs = snap.docs.map(d => ({ id: d.id, ...(d.data() as any) } as Note));
      } catch (e) {
        docs = await Promise.all(
          chunk.map(async (id) => {
            try {
              const snap = await getDoc(doc(db, 'notes', id));
              return snap.exists() ? ({ id: snap.id, ...(snap.data() as any) } as Note) : null;
            } catch {
              return null;
            }
          })
        );
      }
      for (const n of docs) {
        if (!n) continue;
        if (!isCurrentEmbedding(n.embeddingModel, n.embedding)) {
          targets.push(n);
        } else if (n.id && !vectorMap.has(n.id)) {
          const rec = toVectorRecord(n.id, uid, n);
          if (rec) {
            await putVectorsToIdb([rec]);
            setInMemoryVectorRecord(vectorMap, rec);
          }
        }
      }
    }
  } else {
    // 초기 캐시가 없는 경우 전체 컬렉션 조회로 폴백
    const q = query(collection(db, 'notes'), where('uid', '==', uid));
    const snap = await getDocs(q);
    const allDocs = snap.docs.map(d => ({ id: d.id, ...(d.data() as any) } as Note));
    totalCount = allDocs.length;
    targets = allDocs.filter(n => !isCurrentEmbedding(n.embeddingModel, n.embedding));

    // 이미 현재 모델 임베딩을 보유한 문서는 로컬 IndexedDB에 채워 넣음
    const existingVecRecords: LocalVectorRecord[] = [];
    for (const n of allDocs) {
      if (n.id && isCurrentEmbedding(n.embeddingModel, n.embedding) && !vectorMap.has(n.id)) {
        const rec = toVectorRecord(n.id, uid, n);
        if (rec) {
          existingVecRecords.push(rec);
          setInMemoryVectorRecord(vectorMap, rec);
        }
      }
    }
    if (existingVecRecords.length > 0) {
      await putVectorsToIdb(existingVecRecords);
    }
  }

  let updated = 0;
  let failed = 0;
  const skipped = Math.max(0, totalCount - targets.length);
  const indexMetaUpdates = new Map<
    string,
    { categories: string[]; embeddingModel: string | null; embeddingUpdatedAt: Timestamp | null }
  >();

  // 배치 단위로 묶어서 일괄 임베딩 (API 왕복 횟수 및 소요 시간 1/10 절감)
  for (let i = 0; i < targets.length; i += EMBED_BATCH_SIZE) {
    const batch = targets.slice(i, i + EMBED_BATCH_SIZE);
    const prepared: { note: Note; text: string }[] = [];
    for (const note of batch) {
      const text = buildNoteEmbeddingInput(note);
      if (text) prepared.push({ note, text });
      else failed++;
    }
    if (prepared.length === 0) continue;

    onProgress?.(
      Math.min(i + prepared.length, targets.length),
      targets.length,
      prepared[0].note.title || '제목 없음'
    );

    try {
      const embeddings = await generateTextEmbeddingsBatch(
        prepared.map(p => p.text),
        prepared.map(p => p.note.title)
      );
      const now = Timestamp.now();
      const firestoreBatch = writeBatch(db);
      const batchIndexMeta = new Map<
        string,
        { categories: string[]; embeddingModel: string; embeddingUpdatedAt: Timestamp }
      >();

      for (let j = 0; j < prepared.length; j++) {
        const { note } = prepared[j];
        const embedding = embeddings[j];
        if (!note.id || !embedding) continue;
        firestoreBatch.update(doc(db, 'notes', note.id), {
          embedding,
          embeddingModel: EMBEDDING_VERSION,
          embeddingUpdatedAt: now
        });
        note.embedding = embedding;
        note.embeddingModel = EMBEDDING_VERSION;
        note.embeddingUpdatedAt = now;
        batchIndexMeta.set(note.id, {
          categories: getNoteCategories(note),
          embeddingModel: EMBEDDING_VERSION,
          embeddingUpdatedAt: now
        });
      }

      await firestoreBatch.commit();

      for (const [id, meta] of batchIndexMeta.entries()) {
        indexMetaUpdates.set(id, meta);
      }

      for (let j = 0; j < prepared.length; j++) {
        const { note } = prepared[j];
        if (note.id && note.embedding) {
          upsertVectorNoteCache(note);
          updated++;
        }
      }

      // 할당량(TPM/RPM) 초과 방지를 위한 짧은 휴식
      await sleep(350);
    } catch (e: any) {
      const errMsg = String(e?.message || e || '');
      // API 키 오류(401/403)나 재시도 소진 후 할당량 초과(429)는 단건 폴백 폭주 없이 즉시 루프 중단
      if (/\b(401|403|429)\b|API key|quota|RESOURCE_EXHAUSTED/i.test(errMsg)) {
        failed += targets.length - i;
        console.warn('치명적 API 오류 또는 할당량 소진으로 일괄 임베딩을 조기 중단합니다:', e);
        break;
      }
      console.warn('배치 임베딩 실패, 단건으로 폴백 시도:', e);
      // 배치가 실패하면 각 메모별로 단건 재시도
      for (const { note, text } of prepared) {
        if (!note.id) continue;
        try {
          const embedding = await generateTextEmbedding(text, 'RETRIEVAL_DOCUMENT', note.title);
          const now = Timestamp.now();
          await updateDoc(doc(db, 'notes', note.id), {
            embedding,
            embeddingModel: EMBEDDING_VERSION,
            embeddingUpdatedAt: now
          });
          note.embedding = embedding;
          note.embeddingModel = EMBEDDING_VERSION;
          note.embeddingUpdatedAt = now;
          upsertVectorNoteCache(note);
          indexMetaUpdates.set(note.id, {
            categories: getNoteCategories(note),
            embeddingModel: EMBEDDING_VERSION,
            embeddingUpdatedAt: now
          });
          updated++;
          await sleep(250);
        } catch (singleErr) {
          console.warn(`메모 임베딩 생성 실패 (${note.id}):`, singleErr);
          failed++;
        }
      }
    }
  }

  // notes 컬렉션 전체 재읽기(rebuildCategoryIndex) 없이 note_index 샤드만 일괄 갱신 (추가 notes 읽기 0건)
  if (indexMetaUpdates.size > 0) {
    try {
      await batchUpdateNoteIndexEmbeddingMeta(indexMetaUpdates);
    } catch (e) {
      console.warn('카테고리 인덱스 임베딩 메타 일괄 갱신 실패:', e);
    }
  }

  try {
    localStorage.setItem(`${BOOTSTRAP_FLAG_PREFIX}${uid}`, '1');
  } catch {}

  return { updated, skipped, failed };
}

// ─────────────────────────────────────────────
// 6. AI 작성 보조: 자동 하위 태그·검색용 키워드 추천 & 문서 사진 OCR 텍스트 추출
// ─────────────────────────────────────────────

async function callFastFlashText(
  systemInstruction: string,
  userParts: any[],
  wantJson = false,
  signal?: AbortSignal,
  extraOptions?: { maxOutputTokens?: number; onTruncated?: () => void }
): Promise<string> {
  throwIfAborted(signal);
  const proxyUrl = getAiProxyUrl();
  const hasInlineMedia = userParts.some(p => Boolean(p?.inline_data));
  if (proxyUrl && !hasInlineMedia) {
    const idToken = await auth.currentUser?.getIdToken();
    throwIfAborted(signal);
    const res = await fetch(`${proxyUrl.replace(/\/$/, '')}/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
      },
      body: JSON.stringify({
        systemInstruction,
        prompt: userParts.map(p => p.text).join('\n'),
      }),
      signal,
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`AI 프록시 오류 (${res.status}): ${errText}`);
    }
    const data = await res.json();
    return String(data?.text || data?.answer || '').trim();
  }

  if (hasInlineMedia && proxyUrl && !getGeminiApiKey()) {
    throw new Error('현재 보안 프록시 전용 모드에서는 사진 OCR을 사용할 수 없습니다. ⚙️ AI 설정에서 Gemini API 키를 등록해주세요.');
  }

  const apiKey = requireApiKey();
  const candidateModels = cachedWorkingFlashModel
    ? [cachedWorkingFlashModel, ...FLASH_MODELS.filter(m => m !== cachedWorkingFlashModel)]
    : [...FLASH_MODELS];

  const maxOut = extraOptions?.maxOutputTokens ?? 2048;
  const errors: string[] = [];
  for (const modelName of candidateModels) {
    throwIfAborted(signal);
    const cleanModel = modelName.replace(/^models\//, '');
    const url = `${GEMINI_API_BASE}/models/${cleanModel}:generateContent`;
    let useThinkingDisabled = true;

    for (let attempt = 0; attempt < 2; attempt++) {
      throwIfAborted(signal);
      const genCfg: Record<string, any> = {
        ...buildRagGenerationConfig(cleanModel, useThinkingDisabled),
        temperature: 0.2,
        maxOutputTokens: maxOut,
      };
      if (wantJson) {
        genCfg.responseMimeType = 'application/json';
      }

      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemInstruction }] },
          contents: [{ role: 'user', parts: userParts }],
          generationConfig: genCfg,
        }),
        signal,
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        const errorMsg = errJson?.error?.message || `HTTP ${res.status}`;
        if (res.status === 400 && useThinkingDisabled && /thinking/i.test(errorMsg)) {
          useThinkingDisabled = false;
          continue;
        }
        if (isSpendingCapErrorMessage(errorMsg)) {
          throw new Error(SPENDING_CAP_USER_MSG);
        }
        if ((res.status === 429 || res.status === 503) && attempt === 0) {
          await sleep(1200, signal);
          continue;
        }
        if (res.status === 401 || res.status === 403) {
          throw new Error(`Gemini API 인증 오류: ${errorMsg}`);
        }
        errors.push(`${cleanModel}: ${errorMsg}`);
        break;
      }

      const json = await res.json();
      const candidate = json?.candidates?.[0];
      const parts = candidate?.content?.parts || [];
      const text = extractVisibleTextFromParts(parts).trim();
      if (text) {
        if (candidate?.finishReason === 'MAX_TOKENS') {
          extraOptions?.onTruncated?.();
        }
        saveCachedFlashModel(cleanModel);
        return text;
      }
      errors.push(`${cleanModel}: 빈 응답`);
      break;
    }
  }

  throw new Error(errors[0] || 'AI 응답을 생성하지 못했습니다.');
}

/**
 * 현재 작성 중인 메모의 제목·본문을 분석하여 선택된 카테고리의 하위 태그(1~2개)와 검색용 핵심 키워드(4~6개)를 추천합니다.
 */
export async function suggestNoteTagsAndKeywords(params: {
  title: string;
  body: string;
  allowedTags: string[];
  signal?: AbortSignal;
}): Promise<{ tags: string[]; keywords: string[] }> {
  const cleanTitle = (params.title || '').trim();
  const cleanBody = cleanTextForEmbedding(params.body || '', 2200);
  if (!cleanTitle && !cleanBody) {
    throw new Error('추천을 받으려면 먼저 제목이나 내용을 입력해주세요.');
  }

  const systemInstruction = [
    '당신은 개인 메모장(MyNote)의 분류 및 검색 키워드 추출 도우미입니다.',
    '반드시 아래 JSON 스키마만 출력하세요: {"tags": ["태그1"], "keywords": ["키워드1", "키워드2"]}',
    '규칙:',
    '1. tags: 제공된 [허용 하위 태그 목록] 중에서만 가장 적합한 것을 최대 2개 고르세요. 목록이 비어 있거나 적합한 것이 없으면 빈 배열 []을 반환하세요.',
    '2. keywords: 나중에 이 메모를 검색할 때 유용한 핵심 명사·주제어·동의어를 한국어(또는 고유 영문 약어)로 4~6개 추출하세요.',
  ].join('\n');

  const prompt = [
    `[허용 하위 태그 목록]\n${params.allowedTags.length > 0 ? params.allowedTags.join(', ') : '(없음)'}`,
    `\n[메모 제목]\n${cleanTitle || '(미입력)'}`,
    `\n[메모 본문]\n${cleanBody || '(미입력)'}`,
  ].join('\n');

  const raw = await callFastFlashText(systemInstruction, [{ text: prompt }], true, params.signal);
  return parseSuggestedMetaJson(raw, params.allowedTags);
}

/**
 * 촬영하거나 선택한 문서·영수증·책 사진(Blob)에서 글자(OCR)를 읽어 깔끔한 마크다운 텍스트로 추출합니다.
 */
export async function extractTextFromImageBlob(
  imageBlob: Blob,
  signal?: AbortSignal
): Promise<string> {
  throwIfAborted(signal);
  if (!imageBlob || imageBlob.size === 0) {
    throw new Error('추출할 이미지 데이터가 비어 있습니다.');
  }
  const mimeType = imageBlob.type || 'image/jpeg';
  const buf = await imageBlob.arrayBuffer();
  throwIfAborted(signal);
  const b64 = bytesToBase64(new Uint8Array(buf));

  const systemInstruction = [
    '당신은 고정밀 한국어·다국어 문서 OCR 추출기입니다.',
    '이미지 속의 모든 텍스트(문서, 영수증, 책, 메모, 표, 손글씨 등)를 누락 없이 정확하게 읽어 출력하세요.',
    '규칙:',
    '1. 인사말, 부연 설명, 코드펜스(```) 없이 추출된 본문 텍스트만 바로 출력하세요.',
    '2. 문단 줄바꿈, 번호 매기기, 글머리 기호, 표 구조가 있다면 읽기 좋은 마크다운 형식으로 깔끔하게 유지하세요.',
    '3. 이미지에서 읽을 수 있는 글자가 전혀 없으면 정확히 "추출할 글자를 찾지 못했습니다."라고만 답하세요.',
  ].join('\n');

  let wasTruncated = false;
  const text = await callFastFlashText(
    systemInstruction,
    [
      { text: '이 이미지의 글자를 정확하게 추출해 주세요.' },
      { inline_data: { mime_type: mimeType, data: b64 } },
    ],
    false,
    signal,
    {
      maxOutputTokens: 8192,
      onTruncated: () => {
        wasTruncated = true;
      },
    }
  );
  const trimmed = text.trim();
  if (wasTruncated && trimmed) {
    return `${trimmed}\n\n*(⚠️ 문서 분량이 많아 일부까지만 추출되었습니다)*`;
  }
  return trimmed;
}

/**
 * 로컬 IndexedDB에 저장된 임베딩 벡터만을 사용하여(외부 API 호출 0회, 상시 RAM 적재 없음)
 * 현재 메모와 의미적으로 가장 유사한 비잠금 메모 상위 topK건을 온디맨드로 계산해 반환합니다.
 */
export async function findRelatedNotesByLocalVector(
  noteId: string,
  topK = 5
): Promise<{ note: NoteIndexItem; similarity: number }[]> {
  const uid = appState.currentUser?.uid;
  if (!uid || !noteId) return [];

  // 상시 RAM 적재 금지 원칙 준수: 이미 열린 캐시가 있으면 재사용하고, 없으면 로컬 IndexedDB에서 일시 조회
  // (새 기기 등 로컬 벡터 DB가 아직 비어 있는 경우에만 1회 증분/부트스트랩 동기화 폴백)
  let localMap =
    memoryVectorMap && memoryVectorUid === uid
      ? memoryVectorMap
      : await loadVectorsFromIdb(uid);
  if (localMap.size === 0) {
    try {
      localMap = await ensureLocalVectorsSynced(true);
    } catch {}
  }

  // 인메모리 레코드는 메모리 절감을 위해 embedding=[] 대신 정규화 Float32Array(normVec)에 벡터를 보관하므로 normVec 우선 사용
  let targetNormVec: Float32Array | null = null;
  const targetRec = localMap.get(noteId);
  if (
    targetRec &&
    ((targetRec.normVec && targetRec.normVec.length === EMBEDDING_DIM) ||
      targetRec.embedding.length === EMBEDDING_DIM)
  ) {
    targetNormVec = getRecordNormVec(targetRec);
  } else if (
    appState.currentNote?.id === noteId &&
    isCurrentEmbedding(appState.currentNote.embeddingModel, appState.currentNote.embedding)
  ) {
    targetNormVec = toNormalizedFloat32(appState.currentNote.embedding);
  }
  if (!targetNormVec || targetNormVec.length !== EMBEDDING_DIM) return [];

  const allNotes = appState.allNotesCache || [];
  const candidates: { note: NoteIndexItem; similarity: number }[] = [];

  for (let i = 0; i < allNotes.length; i++) {
    if (i > 0 && i % 300 === 0) {
      await yieldToMain();
    }
    const item = allNotes[i];
    if (!item?.id || item.id === noteId || item.locked) continue;
    const rec = localMap.get(item.id);
    if (!rec) continue;
    const hasValidVec =
      (rec.normVec && rec.normVec.length === EMBEDDING_DIM) ||
      rec.embedding.length === EMBEDDING_DIM;
    if (!hasValidVec) continue;
    const sim = dotProductNormalized(targetNormVec, getRecordNormVec(rec));
    if (sim >= 0.54) {
      candidates.push({ note: item, similarity: sim });
    }
  }

  candidates.sort((a, b) => b.similarity - a.similarity);
  return candidates.slice(0, topK);
}

// ─────────────────────────────────────────────
// 7. 내 메모 기반 멀티턴 챗봇 (Personal RAG — 1,400+ 전체 메모 대상)
// ─────────────────────────────────────────────

export interface PersonalRagChatSource {
  id: string;
  title: string;
  category: string;
  score: number;
  dateStr: string;
}

export interface PersonalRagChatTurn {
  role: 'user' | 'assistant';
  content: string;
  sources?: PersonalRagChatSource[];
}

export interface PersonalRagStageInfo {
  phase: 'searching' | 'reading' | 'generating';
  totalScanned: number;
  matchedCount: number;
}

export function getNotesRagCoverageStats(categoryId?: string | null): {
  totalNotesCount: number;
  indexedEmbeddedCount: number;
} {
  const allItems = (appState.allNotesCache as NoteIndexItem[]) || [];
  let totalNotesCount = 0;
  let indexedEmbeddedCount = 0;
  for (let i = 0; i < allItems.length; i++) {
    const item = allItems[i];
    if (!item?.id) continue;
    if (categoryId && !getNoteCategories(item).includes(categoryId)) continue;
    totalNotesCount++;
    if (item.embeddingModel === EMBEDDING_VERSION && Boolean(toMillis(item.embeddingUpdatedAt))) {
      indexedEmbeddedCount++;
    }
  }
  return { totalNotesCount, indexedEmbeddedCount };
}

function buildMultiTurnGeminiContents(
  history: PersonalRagChatTurn[],
  finalUserPrompt: string
): Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> {
  // 메모리 및 토큰 절약을 위해 직전 최대 6개 메시지(3왕복)만 슬라이딩 윈도우로 반영
  const recent = history.slice(-6);
  const contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> = [];

  for (const turn of recent) {
    const text = (turn.content || '').trim().slice(0, 1400);
    if (!text) continue;
    const geminiRole: 'user' | 'model' = turn.role === 'assistant' ? 'model' : 'user';
    const prev = contents[contents.length - 1];
    if (prev && prev.role === geminiRole) {
      prev.parts[0].text += `\n\n${text}`;
    } else {
      contents.push({ role: geminiRole, parts: [{ text }] });
    }
  }

  // Gemini API 멀티턴 규격: 첫 메시지는 반드시 'user'여야 함
  while (contents.length > 0 && contents[0].role !== 'user') {
    contents.shift();
  }

  const last = contents[contents.length - 1];
  if (last && last.role === 'user') {
    last.parts[0].text += `\n\n${finalUserPrompt}`;
  } else {
    contents.push({ role: 'user', parts: [{ text: finalUserPrompt }] });
  }

  return contents;
}

/**
 * 1,400개 이상의 전체 메모(로컬 벡터 + 전체 본문 색인 + 기간/맥락 보강)를 탐색하여
 * 사용자의 자연어 질문과 후속 대화에 스트리밍으로 답변하는 Personal RAG 챗봇 엔진입니다.
 */
export async function askPersonalRagChatbotStream(params: {
  userQuery: string;
  history?: PersonalRagChatTurn[];
  categoryId?: string | null;
  onStage?: (info: PersonalRagStageInfo) => void;
  onChunk?: (accumulatedText: string) => void;
  signal?: AbortSignal;
}): Promise<{
  answer: string;
  sources: PersonalRagChatSource[];
  totalNotesCount: number;
  embeddedNotesCount: number;
}> {
  const { userQuery, history = [], categoryId = null, onStage, onChunk, signal } = params;
  throwIfAborted(signal);

  const cleanQuery = userQuery.trim();
  if (!cleanQuery) {
    throw new Error('질문 내용을 입력해 주세요.');
  }

  const uid = appState.currentUser?.uid || '';
  if (uid) {
    // 로컬 IndexedDB에 캐시된 전체 본문 검색 색인을 즉시 활성화하고 미동기화 본문은 백그라운드로 보충
    await hydrateNoteBodiesFromLocalDb(uid).catch(() => false);
    syncMissingNoteBodiesForSearch().catch(() => {});
  }
  throwIfAborted(signal);

  // 직전 대화에서 사용자 질문들과 참조 메모 ID들을 추출해 후속 질문("그중에서...", "더 자세히...") 맥락 유지
  const recentUserQueries = history
    .filter(t => t.role === 'user' && t.content.trim().length > 0)
    .map(t => t.content.trim());
  const boostNoteIds = new Set<string>();
  for (let i = history.length - 1; i >= 0 && boostNoteIds.size < 8; i--) {
    const turn = history[i];
    if (turn.role === 'assistant' && Array.isArray(turn.sources)) {
      for (const s of turn.sources) {
        if (s?.id) boostNoteIds.add(s.id);
      }
      break;
    }
  }

  const effectiveSearchQuery = buildContextualSearchQuery(cleanQuery, recentUserQueries);
  const isBroad = isBroadSynthesisQuery(cleanQuery) || isBroadSynthesisQuery(effectiveSearchQuery);
  const temporalHint = extractTemporalFilterHint(cleanQuery);
  const targetTopK = isBroad ? 10 : 6;

  const allIndexItems = (appState.allNotesCache as NoteIndexItem[]) || [];
  const scopedTotal = categoryId
    ? allIndexItems.filter(n => getNoteCategories(n).includes(categoryId)).length
    : allIndexItems.length;

  onStage?.({ phase: 'searching', totalScanned: scopedTotal, matchedCount: 0 });

  const searchRes = await semanticSearchNotes(effectiveSearchQuery, targetTopK, {
    skipHydration: true,
    categoryId,
    broadMode: isBroad,
    boostNoteIds: boostNoteIds.size > 0 ? boostNoteIds : undefined,
    temporalHint,
    signal,
  });
  throwIfAborted(signal);

  const candidates: SemanticSearchResult[] = [...searchRes.results];
  const existingIds = new Set(candidates.map(c => c.note.id).filter(Boolean) as string[]);

  // 기간 전체 요약 질문("최근 한 달 메모 정리해 줘" 등)이나 직전 참조 메모 재가공("방금 내용 표로 정리해 줘") 보충
  const scopedItems = categoryId
    ? allIndexItems.filter(n => getNoteCategories(n).includes(categoryId))
    : allIndexItems;

  if (candidates.filter(c => !c.note.locked).length < 3 && boostNoteIds.size > 0) {
    let unlockedCount = candidates.filter(c => !c.note.locked).length;
    for (const item of scopedItems) {
      if (unlockedCount >= targetTopK) break;
      if (!item?.id || item.locked || existingIds.has(item.id)) continue;
      if (!boostNoteIds.has(item.id)) continue;
      existingIds.add(item.id);
      candidates.push({
        note: {
          id: item.id,
          uid,
          title: item.title || '',
          category: item.category || '',
          categories: getNoteCategories(item),
          tag: item.tag || '',
          tags: getNoteTags(item),
          body: ragTopBodyCache.get(item.id) ?? (item.snippet || ''),
          keywords: item.keywords || '',
          locked: false,
          pinned: !!item.pinned,
          createdAt: item.createdAt || undefined,
          updatedAt: item.updatedAt || undefined,
        },
        score: 0.55,
        hasEmbedding: Boolean(item.embeddingModel === EMBEDDING_VERSION),
      });
      unlockedCount++;
    }
  }

  const currentUnlockedCount = candidates.filter(c => !c.note.locked).length;
  const remainingSlots = Math.max(0, targetTopK - currentUnlockedCount);
  if (temporalHint && remainingSlots > 0 && currentUnlockedCount < (isBroad ? 5 : 3)) {
    const timeMatched = scopedItems
      .filter(item => {
        if (!item?.id || item.locked || existingIds.has(item.id)) return false;
        const ms = Math.max(toMillis(item.updatedAt), toMillis(item.createdAt));
        if (!ms) return false;
        if (temporalHint.afterMs !== undefined && ms < temporalHint.afterMs) return false;
        if (temporalHint.beforeMs !== undefined && ms > temporalHint.beforeMs) return false;
        return true;
      })
      .sort((a, b) => {
        const bMs = Math.max(toMillis(b.updatedAt), toMillis(b.createdAt));
        const aMs = Math.max(toMillis(a.updatedAt), toMillis(a.createdAt));
        return bMs - aMs;
      })
      .slice(0, remainingSlots);

    for (const item of timeMatched) {
      existingIds.add(item.id);
      candidates.push({
        note: {
          id: item.id,
          uid,
          title: item.title || '',
          category: item.category || '',
          categories: getNoteCategories(item),
          tag: item.tag || '',
          tags: getNoteTags(item),
          body: ragTopBodyCache.get(item.id) ?? (item.snippet || ''),
          keywords: item.keywords || '',
          locked: false,
          pinned: !!item.pinned,
          createdAt: item.createdAt || undefined,
          updatedAt: item.updatedAt || undefined,
        },
        score: 0.5,
        hasEmbedding: Boolean(item.embeddingModel === EMBEDDING_VERSION),
      });
    }
  }

  const unlockedCandidates = candidates.filter(r => !r.note.locked).slice(0, targetTopK);
  const lockedHitCount = candidates.filter(r => r.note.locked).length;

  if (unlockedCandidates.length === 0) {
    const emptyMsg =
      lockedHitCount > 0
        ? `전체 ${searchRes.totalNotesCount.toLocaleString()}개 메모를 탐색한 결과 관련 메모 ${lockedHitCount}건이 발견되었으나 모두 🔒 **잠금 상태**입니다. 잠금 메모는 보안상 AI에게 본문이 전송되지 않으므로 해당 메모를 직접 열어 확인해 주세요.`
        : searchRes.totalNotesCount === 0
          ? '아직 저장된 메모가 없어 답변을 드릴 수 없습니다. 먼저 메모를 작성해 주세요!'
          : `전체 ${searchRes.totalNotesCount.toLocaleString()}개 메모를 모두 탐색했지만 **"${cleanQuery}"**와 직접 관련된 기록을 찾지 못했습니다. 다른 키워드나 표현으로 질문해 보시거나, ⚙️ AI 설정에서 **기존 메모 일괄 임베딩 생성**을 실행하면 의미 기반 탐색 정확도가 더욱 높아집니다.`;
    onChunk?.(emptyMsg);
    return {
      answer: emptyMsg,
      sources: [],
      totalNotesCount: searchRes.totalNotesCount,
      embeddedNotesCount: searchRes.embeddedNotesCount,
    };
  }

  onStage?.({
    phase: 'reading',
    totalScanned: searchRes.totalNotesCount,
    matchedCount: unlockedCandidates.length,
  });

  await hydrateTopSearchResults(unlockedCandidates, signal, 1200, unlockedCandidates.length);
  throwIfAborted(signal);

  // 다시 잠금 여부 재확인(단건 조회 중 잠금 전환 감지 반영)
  const finalUnlocked = unlockedCandidates.filter(r => !r.note.locked && r.note.id);
  if (finalUnlocked.length === 0) {
    const lockMsg = `관련 메모 ${unlockedCandidates.length}건이 모두 🔒 **잠금 상태**로 전환되어 보안상 AI에게 본문을 전송할 수 없습니다. 해당 메모를 직접 열어 확인해 주세요.`;
    onChunk?.(lockMsg);
    return {
      answer: lockMsg,
      sources: [],
      totalNotesCount: searchRes.totalNotesCount,
      embeddedNotesCount: searchRes.embeddedNotesCount,
    };
  }
  const TOTAL_CONTEXT_CHAR_BUDGET = 11500;
  const perNoteBudget = Math.max(
    1050,
    Math.min(2400, Math.floor(TOTAL_CONTEXT_CHAR_BUDGET / Math.max(1, finalUnlocked.length)))
  );
  const queryTermGroups = extractQueryTermGroups(effectiveSearchQuery);

  const todayStr = new Date().toLocaleDateString('ko-KR', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
  const scopeName = categoryId && CATEGORIES[categoryId]
    ? `${CATEGORIES[categoryId].name} 폴더`
    : '전체 메모';

  const sources: PersonalRagChatSource[] = [];
  const contextBlocks = finalUnlocked
    .map((item, idx) => {
      const n = item.note;
      const cats = getNoteCategories(n)
        .map(cid => CATEGORIES[cid]?.name || cid)
        .filter(Boolean)
        .join(', ');
      const tags = getNoteTags(n).map(t => `#${t}`).join(' ');
      const simPct = Math.round(item.score * 100);
      const createdStr = fmtDate(n.createdAt) || '날짜 미상';
      const updatedStr = fmtDate(n.updatedAt);
      const dateStr = updatedStr && updatedStr !== createdStr ? `${createdStr} (수정: ${updatedStr})` : createdStr;
      const excerpt = buildRagBodyExcerpt(n.body || '', queryTermGroups, perNoteBudget);

      sources.push({
        id: n.id!,
        title: n.title || '제목 없음',
        category: n.category || getNoteCategories(n)[0] || '',
        score: item.score,
        dateStr: updatedStr || createdStr,
      });

      return [
        `[참고 메모 ${idx + 1}] (관련도 ${simPct}%)`,
        `- 정확한 제목: ${n.title || '제목 없음'}`,
        `- 기록일: ${dateStr}`,
        `- 분류: ${cats || '미분류'}${tags ? ` | 태그: ${tags}` : ''}${n.keywords ? ` | 키워드: ${n.keywords}` : ''}`,
        `- 내용:\n${excerpt}`,
      ].join('\n');
    })
    .join('\n\n────────────────────────\n\n');

  const systemInstruction = [
    '당신은 사용자의 개인 메모장(MyNote) 전체를 깊이 이해하고 질문에 답하는 전용 Personal RAG AI 챗봇입니다.',
    '반드시 한국어로 친절하고 명확하며 가독성 높은 마크다운(소제목 `###`, 글머리 기호 `-`, 굵은 글씨 `**`)으로 답변하세요.',
    '핵심 규칙:',
    '1. 오직 제공된 [참고 메모 컨텍스트]와 이전 대화 맥락에 근거하여 사실대로 답변하고, 메모에 없는 내용을 임의로 지어내지 마세요.',
    '2. 답변에서 특정 메모의 내용을 인용하거나 요약할 때는 반드시 원문 제목 그대로 `[[정확한 메모 제목]]` 형식으로 표기하세요. (앱에서 클릭 가능한 위키 링크 버튼으로 자동 변환됩니다)',
    '3. "그동안 적어둔 내용 요약해 줘" 같은 종합 질문에는 시기별·주제별·세부 항목별로 빠짐없이 체계적으로 구조화해 정리해 주세요.',
    '4. 제공된 후보 메모 중 질문 주제와 무관한 메모가 섞여 있다면 억지로 언급하지 말고 자연스럽게 제외하세요.',
    '5. 이미지 마크다운(`![...](...)`)이나 긴 파일 URL은 답변에 포함하지 마세요.',
  ].join('\n');

  const userPromptWithContext = [
    `[현재 기준일: ${todayStr} | 탐색 범위: ${scopeName} 총 ${searchRes.totalNotesCount.toLocaleString()}건 스캔 → 상위 연관 ${finalUnlocked.length}건 발췌]`,
    lockedHitCount > 0 ? `(참고: 잠금 상태인 연관 메모 ${lockedHitCount}건은 보안 정책상 제외되었습니다.)` : '',
    `\n[참고 메모 컨텍스트]\n${contextBlocks}`,
    `\n[사용자 질문]\n${cleanQuery}`,
  ]
    .filter(Boolean)
    .join('\n');

  onStage?.({
    phase: 'generating',
    totalScanned: searchRes.totalNotesCount,
    matchedCount: finalUnlocked.length,
  });

  const proxyUrl = getAiProxyUrl();
  if (proxyUrl) {
    const historyTranscript = history
      .slice(-6)
      .map(t => `${t.role === 'user' ? '사용자' : 'AI'}: ${t.content.slice(0, 1000)}`)
      .join('\n\n');
    const mergedPrompt = historyTranscript
      ? `[이전 대화 맥락]\n${historyTranscript}\n\n${userPromptWithContext}`
      : userPromptWithContext;
    const idToken = await auth.currentUser?.getIdToken();
    throwIfAborted(signal);
    const res = await fetch(`${proxyUrl.replace(/\/$/, '')}/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
      },
      body: JSON.stringify({ systemInstruction, prompt: mergedPrompt }),
      signal,
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`AI 챗봇 프록시 오류 (${res.status}): ${errText}`);
    }
    const data = await res.json();
    const answer = String(data?.text || data?.answer || '답변을 생성하지 못했습니다.').trim();
    throwIfAborted(signal);
    onChunk?.(answer);
    return {
      answer,
      sources,
      totalNotesCount: searchRes.totalNotesCount,
      embeddedNotesCount: searchRes.embeddedNotesCount,
    };
  }

  const apiKey = requireApiKey();
  const multiTurnContents = buildMultiTurnGeminiContents(history, userPromptWithContext);

  const tryChatStreamWithModel = async (
    modelName: string
  ): Promise<{ ok: boolean; status: number; answer?: string; errorMsg?: string; fatal?: boolean }> => {
    const cleanModel = modelName.replace(/^models\//, '');
    const url = `${GEMINI_API_BASE}/models/${cleanModel}:streamGenerateContent?alt=sse`;

    let useThinkingDisabled = true;
    for (let attempt = 0; attempt < 2; attempt++) {
      throwIfAborted(signal);
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemInstruction }] },
          contents: multiTurnContents,
          generationConfig: {
            ...buildRagGenerationConfig(cleanModel, useThinkingDisabled),
            maxOutputTokens: 4096,
          },
        }),
        signal,
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        const errorMsg = errJson?.error?.message || `HTTP ${res.status}`;
        if (res.status === 400 && useThinkingDisabled && /thinking/i.test(errorMsg)) {
          useThinkingDisabled = false;
          continue;
        }
        if (isSpendingCapErrorMessage(errorMsg)) {
          throw new Error(SPENDING_CAP_USER_MSG);
        }
        if ((res.status === 429 || res.status === 503) && attempt === 0) {
          await sleep(1200, signal);
          continue;
        }
        const fatal = res.status === 401 || res.status === 403;
        return { ok: false, status: res.status, errorMsg, fatal };
      }

      if (!res.body) {
        return { ok: false, status: 500, errorMsg: '스트리밍 응답 본문이 없습니다.' };
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let accumulated = '';

      const consumeLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) return;
        const jsonStr = trimmed.slice(5).trim();
        if (!jsonStr || jsonStr === '[DONE]') return;
        try {
          const chunkJson = JSON.parse(jsonStr);
          const parts = chunkJson?.candidates?.[0]?.content?.parts || [];
          const delta = extractVisibleTextFromParts(parts);
          if (delta) {
            accumulated += delta;
            onChunk?.(accumulated);
          }
        } catch {}
      };

      try {
        while (true) {
          if (signal?.aborted) {
            await reader.cancel().catch(() => {});
            throw createAbortError();
          }
          const { value, done } = await reader.read();
          if (done) {
            buffer += decoder.decode();
            if (buffer.trim()) {
              for (const tail of buffer.split(/\r?\n/)) consumeLine(tail);
            }
            break;
          }
          if (signal?.aborted) {
            await reader.cancel().catch(() => {});
            throw createAbortError();
          }
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          for (const line of lines) consumeLine(line);
        }
      } catch (readErr) {
        await reader.cancel().catch(() => {});
        throw readErr;
      }

      const finalAnswer = accumulated.trim();
      if (!finalAnswer) {
        return { ok: false, status: 200, errorMsg: `모델(${cleanModel})이 빈 응답을 반환했습니다.` };
      }
      return { ok: true, status: 200, answer: finalAnswer };
    }

    return { ok: false, status: 503, errorMsg: `${cleanModel} 재시도 초과` };
  };

  const candidateModels = cachedWorkingFlashModel
    ? [cachedWorkingFlashModel, ...FLASH_MODELS.filter(m => m !== cachedWorkingFlashModel)]
    : [...FLASH_MODELS];

  const errors: string[] = [];
  for (const model of candidateModels) {
    throwIfAborted(signal);
    try {
      const res = await tryChatStreamWithModel(model);
      if (res.ok && res.answer) {
        saveCachedFlashModel(model.replace(/^models\//, ''));
        return {
          answer: res.answer,
          sources,
          totalNotesCount: searchRes.totalNotesCount,
          embeddedNotesCount: searchRes.embeddedNotesCount,
        };
      }
      if (res.errorMsg) errors.push(`${model}: ${res.errorMsg}`);
      if (res.fatal) throw new Error(`Gemini API 인증 오류: ${res.errorMsg}`);
    } catch (e: any) {
      if (isAbortError(e, signal)) throw e;
      if (e?.message?.includes('인증 오류') || e?.message === SPENDING_CAP_USER_MSG) throw e;
      errors.push(`${model}: ${e?.message || String(e)}`);
    }
  }

  // 모든 정적 후보가 실패한 경우 이미 실패한 정적 모델은 건너뛰고 동적 Flash 모델만 탐색하여 폴백
  throwIfAborted(signal);
  const fallbackAnswer = await generateRagAnswer(
    cleanQuery,
    finalUnlocked,
    signal,
    new Set(candidateModels),
    {
      systemInstruction,
      contents: multiTurnContents,
      maxOutputTokens: 4096,
    }
  );
  onChunk?.(fallbackAnswer);
  return {
    answer: fallbackAnswer,
    sources,
    totalNotesCount: searchRes.totalNotesCount,
    embeddedNotesCount: searchRes.embeddedNotesCount,
  };
}