import {
  collection,
  doc,
  documentId,
  getDoc,
  getDocs,
  query,
  setDoc,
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
  batchUpdateNoteIndexEmbeddingMeta
} from './database';
import { getCachedPlainBodyLower } from './notesCache';
import { yieldToMain } from '../ui/dom';
import { countSearchTokenOccurrences, fmtDate, isAlnumSearchToken, matchesSearchToken, stripMarkupForSearch, toMillis } from '../utils/formatter';
import { Note, NoteIndexItem, EncryptedAiConfigPayload } from '../types';

// ─────────────────────────────────────────────
// 상수 및 스토리지 키 정의
// ─────────────────────────────────────────────
const STORAGE_KEY_API = 'mynote_gemini_api_key';
const STORAGE_KEY_PROXY = 'mynote_ai_proxy_url';
const STORAGE_KEY_CLOUD_SYNC_ENABLED = 'mynote_ai_cloud_sync_enabled';
const STORAGE_KEY_HAS_CLOUD_ENC_CFG = 'mynote_has_cloud_encrypted_ai_cfg';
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
// 레거시 인덱스(embeddingModel 누락) 문서를 1회 확인한 뒤 구버전임이 판명되면 세션 중 반복 getDocs를 방지하는 셋
const checkedNonCurrentIds = new Set<string>();
let idbPromise: Promise<IDBDatabase | null> | null = null;
let syncPromise: Promise<Map<string, LocalVectorRecord>> | null = null;

/**
 * 로그아웃 시 메모리 및 IndexedDB에 저장된 벡터·본문 캐시를 정리합니다.
 */
export async function clearAiLocalCache(clearCredentials = false): Promise<void> {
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
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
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
    } catch {
      resolve();
    }
  });
}

// ─────────────────────────────────────────────
// 1. 안전한 API 키 / 프록시 설정 관리 (PIN 기반 Web Crypto AES-GCM 종단간 암호화 동기화)
// ─────────────────────────────────────────────

const AI_CFG_CRYPTO_VER = 1;
const AI_CFG_PBKDF2_ITERATIONS = 100000;

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  const out = new Uint8Array(Math.floor(clean.length / 2));
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function deriveAiConfigAesKey(pin: string, uid: string, saltBytes: Uint8Array): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    enc.encode(`${uid}:${pin}:mynote_ai_cfg_aes_v1`),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: saltBytes as BufferSource,
      iterations: AI_CFG_PBKDF2_ITERATIONS,
      hash: 'SHA-256'
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * 사용자의 4자리 PIN과 UID로부터 파생된 AES-GCM-256 키로 Gemini API 설정을 암호화합니다.
 * Firestore에는 평문 키 대신 암호문(cipherText), 솔트(salt), 초기화 벡터(iv)만 저장됩니다.
 */
export async function encryptAiConfigWithPin(
  config: { geminiApiKey: string; aiProxyUrl: string },
  pin: string,
  uid: string
): Promise<EncryptedAiConfigPayload> {
  const salt = new Uint8Array(16);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(salt);
  crypto.getRandomValues(iv);
  const aesKey = await deriveAiConfigAesKey(pin, uid, salt);
  const plainBytes = new TextEncoder().encode(JSON.stringify(config));
  const encryptedBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    aesKey,
    plainBytes
  );
  return {
    ver: AI_CFG_CRYPTO_VER,
    salt: bytesToHex(salt),
    iv: bytesToHex(iv),
    cipherText: bytesToBase64(new Uint8Array(encryptedBuf))
  };
}

/**
 * Firestore에 저장된 AES-GCM 암호화 페이로드를 사용자의 4자리 PIN으로 복호화합니다.
 */
export async function decryptAiConfigWithPin(
  payload: EncryptedAiConfigPayload,
  pin: string,
  uid: string
): Promise<{ geminiApiKey: string; aiProxyUrl: string }> {
  if (!payload || !payload.salt || !payload.iv || !payload.cipherText) {
    throw new Error('암호화된 AI 설정 형식이 올바르지 않습니다.');
  }
  const salt = hexToBytes(payload.salt);
  const iv = hexToBytes(payload.iv);
  const cipherBytes = base64ToBytes(payload.cipherText);
  const aesKey = await deriveAiConfigAesKey(pin, uid, salt);
  const plainBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    aesKey,
    cipherBytes as BufferSource
  );
  const parsed = JSON.parse(new TextDecoder().decode(plainBuf));
  return {
    geminiApiKey: typeof parsed?.geminiApiKey === 'string' ? parsed.geminiApiKey.trim() : '',
    aiProxyUrl: typeof parsed?.aiProxyUrl === 'string' ? parsed.aiProxyUrl.trim() : ''
  };
}

export function getGeminiApiKey(): string {
  try {
    const envKey = (import.meta as any).env?.VITE_GEMINI_API_KEY;
    if (envKey && typeof envKey === 'string' && envKey.trim()) {
      return envKey.trim();
    }
    return (localStorage.getItem(STORAGE_KEY_API) || '').trim();
  } catch {
    return '';
  }
}

export function getAiProxyUrl(): string {
  try {
    const envProxy = (import.meta as any).env?.VITE_AI_PROXY_URL;
    if (envProxy && typeof envProxy === 'string' && envProxy.trim()) {
      return envProxy.trim();
    }
    return (localStorage.getItem(STORAGE_KEY_PROXY) || '').trim();
  } catch {
    return '';
  }
}

export function isAiCloudSyncEnabled(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY_CLOUD_SYNC_ENABLED) === '1';
  } catch {
    return false;
  }
}

export function hasPendingCloudEncryptedAiConfig(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY_HAS_CLOUD_ENC_CFG) === '1';
  } catch {
    return false;
  }
}

export function hasAiCredentials(): boolean {
  return Boolean(getAiProxyUrl() || getGeminiApiKey());
}

export async function saveAiConfig(
  apiKey: string,
  proxyUrl = '',
  syncToCloud = false,
  pinForEncryption?: string | null
): Promise<void> {
  const cleanKey = apiKey.trim();
  const cleanProxy = proxyUrl.trim();
  const shouldSync = Boolean(syncToCloud && (cleanKey || cleanProxy));

  try {
    if (cleanKey) localStorage.setItem(STORAGE_KEY_API, cleanKey);
    else localStorage.removeItem(STORAGE_KEY_API);

    if (cleanProxy) localStorage.setItem(STORAGE_KEY_PROXY, cleanProxy);
    else localStorage.removeItem(STORAGE_KEY_PROXY);

    if (shouldSync) {
      localStorage.setItem(STORAGE_KEY_CLOUD_SYNC_ENABLED, '1');
    } else {
      localStorage.removeItem(STORAGE_KEY_CLOUD_SYNC_ENABLED);
      localStorage.removeItem(STORAGE_KEY_HAS_CLOUD_ENC_CFG);
    }
  } catch (e) {
    console.warn('로컬 스토리지 AI 설정 저장 오류:', e);
  }

  if (appState.currentUser) {
    const uid = appState.currentUser.uid;
    try {
      if (shouldSync) {
        if (!pinForEncryption) {
          throw new Error('클라우드 암호화 동기화를 위해 4자리 PIN 확인이 필요합니다.');
        }
        const encryptedPayload = await encryptAiConfigWithPin(
          { geminiApiKey: cleanKey, aiProxyUrl: cleanProxy },
          pinForEncryption,
          uid
        );
        // 보안: 암호화된 페이로드만 저장하고 구버전 평문 API 키 필드는 완전히 삭제(null 처리)
        await setDoc(
          doc(db, 'user_meta', uid),
          {
            encryptedAiConfig: encryptedPayload,
            geminiApiKey: null,
            aiProxyUrl: null
          },
          { merge: true }
        );
        try {
          localStorage.setItem(STORAGE_KEY_HAS_CLOUD_ENC_CFG, '1');
        } catch {}
      } else {
        // 클라우드 동기화를 끈 경우 암호화 페이로드 및 평문 API 키 필드를 모두 파기
        await setDoc(
          doc(db, 'user_meta', uid),
          {
            encryptedAiConfig: null,
            geminiApiKey: null,
            aiProxyUrl: null
          },
          { merge: true }
        );
      }
    } catch (e) {
      console.warn('Firestore AI 설정 암호화 동기화 오류:', e);
      throw e;
    }
  }
}

export async function syncAiConfigFromUserMeta(
  pinProvider?: () => Promise<string | null>
): Promise<boolean> {
  if (!appState.currentUser) return false;
  if (getGeminiApiKey() || getAiProxyUrl()) return true;
  const uid = appState.currentUser.uid;
  try {
    const snap = await getDoc(doc(db, 'user_meta', uid));
    if (!snap.exists()) return false;
    const data = snap.data();

    // 1) AES-GCM 암호화 설정이 존재하는 경우
    if (data.encryptedAiConfig && typeof data.encryptedAiConfig.cipherText === 'string') {
      try {
        localStorage.setItem(STORAGE_KEY_HAS_CLOUD_ENC_CFG, '1');
        localStorage.setItem(STORAGE_KEY_CLOUD_SYNC_ENABLED, '1');
      } catch {}

      if (!pinProvider) {
        // 앱 초기 부팅 시에는 PIN 모달을 강제로 띄우지 않고, 실제 AI 기능 사용 시점에 복호화
        return false;
      }

      const pin = await pinProvider();
      if (!pin) return false;
      const decrypted = await decryptAiConfigWithPin(data.encryptedAiConfig as EncryptedAiConfigPayload, pin, uid);
      if (decrypted.geminiApiKey) localStorage.setItem(STORAGE_KEY_API, decrypted.geminiApiKey);
      if (decrypted.aiProxyUrl) localStorage.setItem(STORAGE_KEY_PROXY, decrypted.aiProxyUrl);
      return Boolean(decrypted.geminiApiKey || decrypted.aiProxyUrl);
    }

    // 2) 레거시 평문 설정 호환 복원 (복원 후 다음 저장 시 AES-GCM 암호화로 전환)
    let restoredLegacy = false;
    if (typeof data.geminiApiKey === 'string' && data.geminiApiKey.trim()) {
      localStorage.setItem(STORAGE_KEY_API, data.geminiApiKey.trim());
      restoredLegacy = true;
    }
    if (typeof data.aiProxyUrl === 'string' && data.aiProxyUrl.trim()) {
      localStorage.setItem(STORAGE_KEY_PROXY, data.aiProxyUrl.trim());
      restoredLegacy = true;
    }
    if (restoredLegacy) {
      localStorage.setItem(STORAGE_KEY_CLOUD_SYNC_ENABLED, '1');
    }
    return restoredLegacy;
  } catch (e) {
    console.warn('AI 설정 복원 실패:', e);
    return false;
  }
}

// ─────────────────────────────────────────────
// 2. 텍스트 전처리 및 Gemini 임베딩 API 호출
// ─────────────────────────────────────────────

// gemini-embedding-001의 입력 한도(2,048 토큰)를 고려하여 4,200자까지 수용하되,
// 긴 메모의 경우 앞부분(75%)과 뒷부분 결론/요약(25%)이 모두 반영되도록 축약
export function cleanTextForEmbedding(raw: string, maxChars = 4200): string {
  if (!raw) return '';
  const cleaned = raw
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  const headLen = Math.floor(maxChars * 0.75);
  const tailLen = maxChars - headLen - 5;
  return `${cleaned.slice(0, headLen)} ... ${cleaned.slice(cleaned.length - tailLen)}`;
}

// 한국어 자연어 질문에서 문장부호를 제거하고 핵심 어근(조사/어미 제거본 포함) 그룹을 추출
const KO_SUFFIX_RE =
  /(?:이라서|이라고|이라는|이라도|이라며|인가요|할까요|일까요|였나요|였는지|인지요|에서부터|으로부터|에게서|한테서|에서는|으로는|에게는|한테는|이라도|이지만|이니까|이므로|이라|이란|이나|이며|이고|이야|이지|인가|인지|였지|였나|는데|은데|던데|나요|가요|까요|어요|아요|해요|세요|줘요|해줘|알려줘|찾아줘|정리해줘|비교해줘|요약해줘|에서|에게|한테|으로|부터|까지|처럼|같이|보다|마다|조차|마저|밖에|대로|만큼|은|는|이|가|을|를|의|에|로|와|과|도|만|란|나|며|고|야|지)$/;

export function extractQueryTermGroups(query: string): string[][] {
  const cleaned = query
    .toLowerCase()
    .replace(/[?!.,;:'"“”‘’()\[\]{}<>~`@#$%^&*+=|/\\]+/g, ' ')
    .trim();
  if (!cleaned) return [];

  const rawWords = cleaned.split(/\s+/).filter(Boolean);
  const groups: string[][] = [];
  const seen = new Set<string>();

  // 불용어(의문사/일반 서술어 등 단독 매칭 가치가 낮은 단어) 제외
  const stopWords = new Set([
    '뭐야', '뭔가', '무엇', '어디', '언제', '어떻게', '얼마', '누구',
    '있나', '있어', '없는', '없어', '알려', '찾아', '정리', '메모', '내용', '관련', '대한', '대해'
  ]);

  for (const word of rawWords) {
    if (word.length < 2) continue;
    const stripped = word.replace(KO_SUFFIX_RE, '');
    const stem = stripped.length >= 2 ? stripped : word;
    if (stopWords.has(word) && stopWords.has(stem)) continue;

    const key = stem;
    if (seen.has(key)) continue;
    seen.add(key);

    const variants = stem !== word ? [stem, word] : [word];
    groups.push(variants);
  }
  return groups;
}

export function buildNoteEmbeddingInput(noteData: Partial<Note>): string {
  const title = (noteData.title || '').trim();
  const cats = getNoteCategories(noteData)
    .map(cid => CATEGORIES[cid]?.name || cid)
    .filter(Boolean)
    .join(', ');
  const tags = getNoteTags(noteData).join(', ');
  const keywords = (noteData.keywords || '').trim();
  // 잠금 메모(locked: true)는 외부 AI API에 본문을 전송하지 않고 제목/카테고리/태그/키워드로만 임베딩 생성 (보안 강화)
  const isLocked = Boolean(noteData.locked);
  const body = isLocked ? '' : cleanTextForEmbedding(noteData.body || '');

  const parts: string[] = [];
  if (title) parts.push(`제목: ${title}`);
  if (cats) parts.push(`카테고리: ${cats}`);
  if (tags) parts.push(`태그: ${tags}`);
  if (keywords) parts.push(`키워드: ${keywords}`);
  if (body) parts.push(`내용: ${body}`);

  return parts.join('\n').trim();
}

type EmbedTaskType = 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

function createAbortError(): Error {
  const err = new Error('요청이 취소되었습니다.');
  err.name = 'AbortError';
  return err;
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

function requireApiKey(): string {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    throw new Error('AI 기능을 사용하려면 먼저 Gemini API 키를 설정해주세요.');
  }
  return apiKey;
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
// 3. 코사인 유사도 (L2 정규화 Float32Array 고속 내적) & 최소 읽기(Delta Sync + 로컬 캐시) 벡터 검색
// ─────────────────────────────────────────────

// 벡터를 단위 벡터(L2 정규화) Float32Array로 변환하여 유사도 계산 시 나눗셈·제곱근 연산 제거 및 메모리 절감
function toNormalizedFloat32(vec: ArrayLike<number>): Float32Array {
  const len = vec.length;
  const out = new Float32Array(len);
  let normSq = 0;
  for (let i = 0; i < len; i++) {
    const v = vec[i];
    normSq += v * v;
  }
  if (normSq === 0) return out;
  const invNorm = 1 / Math.sqrt(normSq);
  for (let i = 0; i < len; i++) {
    out[i] = vec[i] * invNorm;
  }
  return out;
}

function getRecordNormVec(rec: LocalVectorRecord): Float32Array {
  if (!rec.normVec || rec.normVec.length !== EMBEDDING_DIM) {
    rec.normVec = toNormalizedFloat32(rec.embedding);
    // 정규화 완료 후 64비트 원본 배열 참조 해제하여 메모리 50% 절감
    rec.embedding = [];
  }
  return rec.normVec;
}

function dotProductNormalized(vecA: Float32Array, vecB: Float32Array): number {
  const len = vecA.length;
  if (len === 0 || len !== vecB.length) return 0;
  let dot = 0;
  for (let i = 0; i < len; i++) {
    dot += vecA[i] * vecB[i];
  }
  return dot;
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

export function cosineSimilarity(vecA?: number[] | null, vecB?: number[] | null): number {
  if (!Array.isArray(vecA) || !Array.isArray(vecB)) return 0;
  if (vecA.length === 0 || vecA.length !== vecB.length) return 0;

  let dotProduct = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < vecA.length; i++) {
    const a = vecA[i];
    const b = vecB[i];
    dotProduct += a * b;
    normA += a * a;
    normB += b * b;
  }

  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom === 0) return 0;
  return dotProduct / denom;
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

  if (memoryVectorMap && memoryVectorUid === uid) {
    setInMemoryVectorRecord(memoryVectorMap, rec);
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

// AI 검색 미사용 시 힙 메모리를 자동 반납하기 위한 유휴 해제 타이머 (2분)
const VECTOR_EVICT_MS = 120_000;
let vectorEvictTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleVectorMemoryEviction() {
  if (vectorEvictTimer) clearTimeout(vectorEvictTimer);
  vectorEvictTimer = setTimeout(() => {
    vectorEvictTimer = null;
    releaseVectorMemoryCache();
  }, VECTOR_EVICT_MS);
}

/**
 * 메모리에 올려둔 벡터·본문 맵을 즉시 해제하여 모바일 RAM 점유를 최소화합니다.
 * (IndexedDB 영구 캐시는 그대로 유지되므로 다음 AI 검색 시 Firestore 읽기 0회로 즉시 복원)
 */
export function releaseVectorMemoryCache() {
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

  // 인메모리 맵이 비어 있으면 먼저 로컬 IndexedDB에서 복원 (네트워크 읽기 0건)
  if (!memoryVectorMap || memoryVectorUid !== uid) {
    memoryVectorMap = await loadVectorsFromIdb(uid);
    memoryVectorUid = uid;
  }
  scheduleVectorMemoryEviction();

  // 핵심 속도 최적화: 검색 실행 시 로컬 벡터가 이미 있으면 Firestore 증분 동기화를 기다리지 않고 즉시 반환
  if (allowStaleLocal && memoryVectorMap.size > 0) {
    if (!syncPromise) {
      syncPromise = doEnsureLocalVectorsSynced().finally(() => {
        syncPromise = null;
      });
      syncPromise.catch(() => {});
    }
    return memoryVectorMap;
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

  // 1) 인메모리 맵이 비어 있으면 먼저 로컬 IndexedDB에서 복원 (네트워크 읽기 0건)
  if (!memoryVectorMap || memoryVectorUid !== uid) {
    memoryVectorMap = await loadVectorsFromIdb(uid);
    memoryVectorUid = uid;
  }

  const indexItems = (appState.allNotesCache as NoteIndexItem[]) || [];
  const bootstrapKey = `${BOOTSTRAP_FLAG_PREFIX}${uid}`;
  const isBootstrapped = localStorage.getItem(bootstrapKey) === '1';
  // 구버전 모델 타임스탬프 때문에 전체 컬렉션 조회가 매번 반복되지 않도록 현재 모델 버전만 인정
  const hasAnyIndexedEmbedding = indexItems.some(
    item => item.embeddingModel === EMBEDDING_VERSION && Boolean(toMillis(item.embeddingUpdatedAt))
  );

  // 로컬 캐시가 비어 있고 최초 부트스트랩 전이거나 인덱스에 현재 버전 임베딩 메모가 있는 경우에만 전체 1회 조회
  if (memoryVectorMap.size === 0 && (!isBootstrapped || hasAnyIndexedEmbedding)) {
    const q = query(collection(db, 'notes'), where('uid', '==', uid));
    const snap = await getDocs(q);
    const toSave: LocalVectorRecord[] = [];
    snap.docs.forEach(d => {
      const rec = toVectorRecord(d.id, uid, d.data());
      if (rec) {
        toSave.push(rec);
        setInMemoryVectorRecord(memoryVectorMap!, rec);
      }
    });
    if (toSave.length > 0) {
      await putVectorsToIdb(toSave);
    }
    try {
      localStorage.setItem(bootstrapKey, '1');
    } catch {}
    return memoryVectorMap;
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
      const localRec = memoryVectorMap.get(item.id);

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
      for (const cachedId of memoryVectorMap.keys()) {
        if (!validIds.has(cachedId)) {
          orphanIds.push(cachedId);
        }
      }
      if (orphanIds.length > 0) {
        for (const id of orphanIds) memoryVectorMap.delete(id);
        deleteVectorsFromIdb(orphanIds).catch(() => {});
      }
    }
  }

  if (staleNoteIds.length > 0) {
    const fetchedRecords: LocalVectorRecord[] = [];
    // Firestore where(documentId(), 'in', chunk)로 최대 30개 단위 일괄 배치 조회하여 RTT 대폭 절감
    const FETCH_CONCURRENCY = 30;
    for (let i = 0; i < staleNoteIds.length; i += FETCH_CONCURRENCY) {
      const chunk = staleNoteIds.slice(i, i + FETCH_CONCURRENCY);
      try {
        const qDocs = query(
          collection(db, 'notes'),
          where('uid', '==', uid),
          where(documentId(), 'in', chunk)
        );
        const snap = await getDocs(qDocs);
        snap.docs.forEach(d => {
          const rec = toVectorRecord(d.id, uid, d.data());
          if (rec) {
            checkedNonCurrentIds.delete(d.id);
            fetchedRecords.push(rec);
            setInMemoryVectorRecord(memoryVectorMap!, rec);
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
              if (!s.exists()) {
                checkedNonCurrentIds.add(noteId);
                return;
              }
              const r = toVectorRecord(s.id, uid, s.data());
              if (r) {
                checkedNonCurrentIds.delete(s.id);
                fetchedRecords.push(r);
                setInMemoryVectorRecord(memoryVectorMap!, r);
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
    if (fetchedRecords.length > 0) {
      await putVectorsToIdb(fetchedRecords);
    }
  }

  return memoryVectorMap;
}

export interface SemanticSearchOptions {
  skipHydration?: boolean;
  categoryId?: string | null;
  signal?: AbortSignal;
}

/**
 * 상위 일치 메모들 중 아직 로컬 캐시에 전체 본문이 없는 긴 메모만 단건 조회해 채워 넣습니다.
 * (검색 결과 카드 선(先) 렌더링 후 AI 종합 추론 직전에만 호출하여 체감 속도를 최적화합니다.)
 */
export async function hydrateTopSearchResults(
  topResults: SemanticSearchResult[],
  signal?: AbortSignal,
  timeoutMs = 500
): Promise<void> {
  throwIfAborted(signal);
  if (topResults.length === 0) return;

  const vectorMap = memoryVectorMap || (await ensureLocalVectorsSynced(true));
  throwIfAborted(signal);

  const updatedForIdb: LocalVectorRecord[] = [];
  const hydrateAllPromise = Promise.all(
    topResults.slice(0, 4).map(async (resItem) => {
      if (signal?.aborted) return;
      const n = resItem.note;
      if (!n.id || n.locked) return;
      const cachedRagBody = ragTopBodyCache.get(n.id);
      if (cachedRagBody !== undefined) {
        n.body = cachedRagBody;
        return;
      }
      // 인덱스 스니펫이 200자 미만이면 잘린 부분이 없으므로 Firestore 조회 불필요
      if ((n.body || '').length < 200) {
        if (n.body) rememberRagTopBody(n.id, n.body);
        return;
      }
      // 상위 매칭된 긴 메모만 단건 조회 (getSingleNote는 Firestore persistentLocalCache도 활용)
      try {
        const fullNote = await getSingleNote(n.id);
        if (signal?.aborted) return;
        if (fullNote && typeof fullNote.body === 'string') {
          if (fullNote.locked) {
            n.locked = true;
            n.body = '';
            ragTopBodyCache.delete(n.id);
            return;
          }
          n.body = fullNote.body;
          rememberRagTopBody(n.id, fullNote.body);
          if (!vectorMap.has(n.id) && isCurrentEmbedding(fullNote.embeddingModel, fullNote.embedding)) {
            const newRec: LocalVectorRecord = {
              id: n.id,
              uid: fullNote.uid || appState.currentUser?.uid || '',
              embedding: fullNote.embedding,
              embeddingUpdatedMs: toMillis(fullNote.embeddingUpdatedAt) || Date.now(),
              model: EMBEDDING_VERSION,
            };
            updatedForIdb.push(newRec);
            setInMemoryVectorRecord(vectorMap, newRec);
          }
        }
      } catch (e) {
        console.warn(`상위 메모 본문 단건 조회 실패 (${n.id}):`, e);
      }
    })
  );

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
  for (const resItem of topResults.slice(0, 4)) {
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
 * txtai 하이브리드 검색 가이드 기반 동적 가중치 계산 ([denseWeight, sparseWeight]):
 * - 영문·숫자/코드 쿼리: 정확한 토큰 매칭(BM25) 비중을 높여 다국어 임베딩 노이즈 억제 (0.35 / 0.65)
 * - 짧은 키워드형 쿼리(1~2단어): 의미 검색과 BM25 키워드 검색의 균형 유지 (0.52 / 0.48)
 * - 자연어 질문/긴 문장형 쿼리: 유의어·문맥 추론(Dense) 비중 강화 (0.78 / 0.22)
 */
export function computeHybridWeights(
  cleanQuery: string,
  termGroupCount: number,
  isAlnumQuery: boolean
): { denseWeight: number; sparseWeight: number } {
  if (isAlnumQuery) {
    return { denseWeight: 0.35, sparseWeight: 0.65 };
  }
  const isQuestionLike =
    /[?？]$/.test(cleanQuery) ||
    /(?:뭐야|뭔가|무엇|어디|언제|어떻게|왜|얼마|누구|알려|찾아|요약|정리|비교|인가요|할까요|일까요|나요|가요|까요)$/.test(cleanQuery);
  if (isQuestionLike || termGroupCount >= 3) {
    return { denseWeight: 0.78, sparseWeight: 0.22 };
  }
  return { denseWeight: 0.52, sparseWeight: 0.48 };
}

/**
 * Okapi BM25 기반 Sparse 점수 계산 (필드 가중치 + IDF 희귀도 + 문서 길이 정규화).
 */
export function computeBm25Scores(
  docs: Array<{ docLen: number; termTfs: number[] }>,
  docFreqs: number[],
  k1 = 1.2,
  b = 0.75
): { rawScores: number[]; maxScore: number } {
  const N = docs.length;
  if (N === 0 || docFreqs.length === 0) {
    return { rawScores: docs.map(() => 0), maxScore: 0 };
  }
  let totalLen = 0;
  for (const d of docs) totalLen += d.docLen;
  const avgLen = Math.max(1, totalLen / N);

  const idfs = docFreqs.map(df => Math.log(1 + (N - df + 0.5) / (df + 0.5)));
  const rawScores: number[] = new Array(N).fill(0);
  let maxScore = 0;

  for (let i = 0; i < N; i++) {
    const d = docs[i];
    const normFactor = 1 - b + b * (d.docLen / avgLen);
    let sum = 0;
    for (let t = 0; t < docFreqs.length; t++) {
      const tf = d.termTfs[t] || 0;
      if (tf <= 0) continue;
      sum += idfs[t] * ((tf * (k1 + 1)) / (tf + k1 * normFactor));
    }
    rawScores[i] = sum;
    if (sum > maxScore) maxScore = sum;
  }

  return { rawScores, maxScore };
}

/**
 * 긴 메모 본문을 600자 단위(100자 오버랩)로 청킹하여
 * 장문 중간에 포함된 짧은 핵심 문장도 길이 페널티 없이 포착할 수 있게 합니다.
 */
export function splitTextIntoSearchChunks(textLower: string, chunkSize = 600, overlap = 100): string[] {
  if (!textLower) return [];
  if (textLower.length <= chunkSize + 100) return [textLower];
  const chunks: string[] = [];
  const step = Math.max(100, chunkSize - overlap);
  for (let start = 0; start < textLower.length; start += step) {
    chunks.push(textLower.slice(start, start + chunkSize));
    if (start + chunkSize >= textLower.length) break;
  }
  return chunks;
}

/**
 * 최근 수정/작성된 메모에 완만한 시간 감쇠(Time Decay) 보너스를 부여합니다.
 * (최근 7일 이내 최대 +0.045, ~45일 반감기로 자연스럽게 감쇠)
 */
export function computeTimeDecayBonus(latestMs: number, nowMs = Date.now()): number {
  if (!latestMs || latestMs <= 0 || nowMs <= latestMs) {
    return latestMs > 0 ? 0.045 : 0;
  }
  const ageDays = (nowMs - latestMs) / (1000 * 60 * 60 * 24);
  return 0.045 * Math.exp(-ageDays / 45);
}

/**
 * 2단계 로컬 경량 리랭커:
 * 상위 후보에 대해 ① 연속 구문 일치 여부와 ② 동일 청크 내 다중 키워드 근접 동시 출현(Co-occurrence)을
 * 검사하여 1~3위 정밀도를 높입니다 (네트워크 지연 0ms).
 */
export function computeProximityRerankBonus(
  cleanQueryLower: string,
  titleLower: string,
  metaLower: string,
  bestChunkLower: string,
  queryTermGroups: string[][]
): number {
  let bonus = 0;
  if (queryTermGroups.length >= 2 && cleanQueryLower.length >= 3) {
    if (titleLower.includes(cleanQueryLower) || metaLower.includes(cleanQueryLower)) {
      bonus += 0.05;
    } else if (bestChunkLower && bestChunkLower.includes(cleanQueryLower)) {
      bonus += 0.035;
    }
  }
  if (queryTermGroups.length >= 2 && bestChunkLower) {
    let coOccurringGroups = 0;
    for (const variants of queryTermGroups) {
      if (variants.some(v => matchesSearchToken(bestChunkLower, v))) {
        coOccurringGroups++;
      }
    }
    if (coOccurringGroups === queryTermGroups.length) {
      bonus += 0.03;
    }
  }
  return bonus;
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
  const metaDocFreqs = new Array<number>(queryTermGroups.length).fill(0);
  const bodyDocFreqs = new Array<number>(queryTermGroups.length).fill(0);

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
  }> = [];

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

    // ① 제목·태그·키워드 서브인덱스 TF 집계
    const metaTfs = new Array<number>(queryTermGroups.length).fill(0);
    let metaMatchedGroups = 0;
    for (let t = 0; t < queryTermGroups.length; t++) {
      let metaBest = 0;
      for (const v of queryTermGroups[t]) {
        const mc = countSearchTokenOccurrences(metaLower, v, 8);
        if (mc > metaBest) metaBest = mc;
      }
      metaTfs[t] = metaBest;
      if (metaBest > 0) {
        metaDocFreqs[t]++;
        metaMatchedGroups++;
      }
    }

    // ② 본문 서브인덱스: notesCache의 정제 소문자 본문이 있으면 정규식/소문자 재할당 없이 즉시 활용
    let bestChunkText = '';
    let bestChunkTfs = new Array<number>(queryTermGroups.length).fill(0);
    let bestChunkLen = 20;
    const bodyMatchedSet = new Set<number>();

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
        const hasAnyCandidateTerm = queryTermGroups.some(variants =>
          variants.some(v => rawLowerQuick.includes(v))
        );

        if (hasAnyCandidateTerm) {
          const hayBody =
            rawBody === preCleanedLower || rawBody === snippetLower
              ? rawBody
              : stripMarkupForSearch(rawBody).toLowerCase();
          const chunks = hayBody ? splitTextIntoSearchChunks(hayBody) : [];
          let bestChunkScore = -1;

          for (const chunk of chunks) {
            const chunkTfs = new Array<number>(queryTermGroups.length).fill(0);
            let matchedInChunk = 0;
            let totalInChunk = 0;
            for (let t = 0; t < queryTermGroups.length; t++) {
              let best = 0;
              for (const v of queryTermGroups[t]) {
                const bc = countSearchTokenOccurrences(chunk, v, 12);
                if (bc > best) best = bc;
              }
              chunkTfs[t] = best;
              if (best > 0) {
                bodyMatchedSet.add(t);
                matchedInChunk++;
                totalInChunk += Math.min(4, best);
              }
            }
            const chunkRank = matchedInChunk * 10 + totalInChunk;
            if (chunkRank > bestChunkScore) {
              bestChunkScore = chunkRank;
              bestChunkTfs = chunkTfs;
              bestChunkText = chunk;
              bestChunkLen = Math.max(20, chunk.length);
            }
          }
        }
      }
    }

    for (const t of bodyMatchedSet) {
      bodyDocFreqs[t]++;
    }

    const latestMs = Math.max(
      toMillis(idxItem.updatedAt),
      toMillis(idxItem.embeddingUpdatedAt),
      toMillis(idxItem.createdAt)
    );

    prepDocs.push({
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
      matchedGroupCount: new Set([
        ...metaTfs.map((v, i) => (v > 0 ? i : -1)).filter(i => i >= 0),
        ...bodyMatchedSet
      ]).size || (metaMatchedGroups > 0 ? metaMatchedGroups : 0),
      titleExact: titleLower.trim() === cleanQueryLower,
      latestMs
    });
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

    // ③ 시간 감쇠 가중치 반영 (관련도가 일정 기준 이상인 메모에만 최신성 보너스 가산)
    if (score >= 0.35 && docItem.latestMs > 0) {
      score = Math.min(0.999, score + computeTimeDecayBonus(docItem.latestMs, nowMs));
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

  // ④ 2단계 경량 근접도·구문 리랭킹: 1차 정렬 후 상위 15개 후보의 순위를 정밀 보정
  scored.sort((a, b) => b.score - a.score);
  const rerankLimit = Math.min(15, scored.length);
  for (let i = 0; i < rerankLimit; i++) {
    const item = scored[i];
    if (item.score < 0.35 || item.isLocked) continue;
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
  // 최고점 대비 허용 낙폭(0.14)과 최소 하한선(0.45)을 결합하되, 키워드 직접 매칭이 있으면 0.38까지 허용
  const adaptiveMinScore = bestScore >= 0.52 ? Math.max(0.45, bestScore - 0.14) : 0.40;

  const filteredCandidates = scored.filter((item, idx) => {
    if (item.score < 0.35) return false;
    // 최상위 1~2개는 최소 기준(0.38)만 넘으면 우선 포함
    if (idx < 2 && item.score >= 0.38) return true;
    // 직접 키워드 매칭이 있는 경우 포함
    if (item.lexicalMatched > 0 && item.score >= 0.38) return true;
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
    await hydrateTopSearchResults(topResults, signal);
  }

  return {
    results: topResults,
    totalNotesCount: indexItems.length,
    embeddedNotesCount
  };
}

// 긴 메모 본문에서 질문 키워드가 등장하는 구간을 놓치지 않도록 컨텍스트 발췌
function buildRagBodyExcerpt(rawBody: string, queryTermGroups: string[][], maxChars = 3200): string {
  const cleaned = (rawBody || '')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;

  const lower = cleaned.toLowerCase();
  const terms = queryTermGroups.flat();
  let matchIdx = -1;
  for (const t of terms) {
    const pos = lower.indexOf(t);
    if (pos >= Math.floor(maxChars * 0.6)) {
      matchIdx = pos;
      break;
    }
  }

  // 키워드가 본문 중·후반부에 등장하면 앞부분 요약 + 매칭 구간 주변을 결합
  if (matchIdx !== -1) {
    const headLen = Math.floor(maxChars * 0.45);
    const windowLen = maxChars - headLen - 15;
    const start = Math.max(headLen, matchIdx - Math.floor(windowLen * 0.35));
    const end = Math.min(cleaned.length, start + windowLen);
    return `${cleaned.slice(0, headLen)}\n\n...(중략)...\n\n${cleaned.slice(start, end)}`;
  }

  // 기본적으로 앞부분(75%) + 뒷부분 결론(25%) 결합
  const headLen = Math.floor(maxChars * 0.75);
  const tailLen = maxChars - headLen - 15;
  return `${cleaned.slice(0, headLen)}\n\n...(중략)...\n\n${cleaned.slice(cleaned.length - tailLen)}`;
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
      if (e?.message?.includes('인증 오류')) throw e;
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
  skipModels?: Set<string>
): Promise<string> {
  throwIfAborted(signal);
  const payload = buildRagPromptPayload(userQuery, topResults);
  if (payload.earlyReturn) {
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
          contents: [
            {
              role: 'user',
              parts: [{ text: promptText }]
            }
          ],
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
      if (e?.message?.includes('인증 오류')) throw e;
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
        indexMetaUpdates.set(note.id, {
          categories: getNoteCategories(note),
          embeddingModel: EMBEDDING_VERSION,
          embeddingUpdatedAt: now
        });
      }

      await firestoreBatch.commit();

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

/**
 * Gemini JSON 응답에서 허용된 하위 태그 목록과 정제된 검색 키워드 배열을 안전하게 파싱합니다.
 */
export function parseSuggestedMetaJson(
  rawText: string,
  allowedTags: string[]
): { tags: string[]; keywords: string[] } {
  if (!rawText) return { tags: [], keywords: [] };
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  const jsonCandidate = match ? match[0] : cleaned;
  try {
    const parsed = JSON.parse(jsonCandidate);
    const allowedSet = new Set(allowedTags);
    const rawTags: unknown[] = Array.isArray(parsed?.tags) ? parsed.tags : [];
    const tags = Array.from(
      new Set(
        rawTags
          .filter((t): t is string => typeof t === 'string')
          .map(t => t.trim())
          .filter(t => t && allowedSet.has(t))
      )
    ).slice(0, 3);

    const rawKws: unknown[] = Array.isArray(parsed?.keywords) ? parsed.keywords : [];
    const keywords = Array.from(
      new Set(
        rawKws
          .filter((k): k is string => typeof k === 'string')
          .flatMap(k => k.split(','))
          .map(k => k.replace(/^#/, '').trim())
          .filter(k => k.length >= 1 && k.length <= 24)
      )
    ).slice(0, 6);

    return { tags, keywords };
  } catch {
    return { tags: [], keywords: [] };
  }
}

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

  // 상시 RAM 적재 금지 원칙 준수: 이미 열린 캐시가 있으면 재사용하고, 없으면 로컬 스코프에서만 일시 조회 후 즉시 GC 대상화
  const localMap =
    memoryVectorMap && memoryVectorUid === uid
      ? memoryVectorMap
      : await loadVectorsFromIdb(uid);

  let targetVec: number[] | null = localMap.get(noteId)?.embedding || null;
  if (
    !targetVec &&
    appState.currentNote?.id === noteId &&
    isCurrentEmbedding(appState.currentNote.embeddingModel, appState.currentNote.embedding)
  ) {
    targetVec = appState.currentNote.embedding || null;
  }
  if (!targetVec || targetVec.length === 0) return [];

  const allNotes = appState.allNotesCache || [];
  const candidates: { note: NoteIndexItem; similarity: number }[] = [];

  for (let i = 0; i < allNotes.length; i++) {
    if (i > 0 && i % 300 === 0) {
      await yieldToMain();
    }
    const item = allNotes[i];
    if (!item?.id || item.id === noteId || item.locked) continue;
    const rec = localMap.get(item.id);
    if (!rec?.embedding) continue;
    const sim = cosineSimilarity(targetVec, rec.embedding);
    if (sim >= 0.54) {
      candidates.push({ note: item, similarity: sim });
    }
  }

  candidates.sort((a, b) => b.similarity - a.similarity);
  return candidates.slice(0, topK);
}