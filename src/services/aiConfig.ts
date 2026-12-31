// ── AI API 키 / 프록시 설정 관리 및 PIN 기반 Web Crypto(PBKDF2 + AES-GCM) 종단간 암호화 동기화 모듈
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { db } from './firebase';
import { appState } from '../state';
import { EncryptedAiConfigPayload } from '../types';

export const STORAGE_KEY_API = 'mynote_gemini_api_key';
export const STORAGE_KEY_PROXY = 'mynote_ai_proxy_url';
export const STORAGE_KEY_CLOUD_SYNC_ENABLED = 'mynote_ai_cloud_sync_enabled';
export const STORAGE_KEY_HAS_CLOUD_ENC_CFG = 'mynote_has_cloud_encrypted_ai_cfg';

const AI_CFG_CRYPTO_VER = 1;
const AI_CFG_PBKDF2_ITERATIONS = 100000;

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  if (!clean || clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) {
    throw new Error('암호화 메타데이터(hex) 형식이 올바르지 않습니다.');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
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

export function isEnvGeminiApiKey(): boolean {
  try {
    const envKey = (import.meta as any).env?.VITE_GEMINI_API_KEY;
    return Boolean(envKey && typeof envKey === 'string' && envKey.trim());
  } catch {
    return false;
  }
}

export function isEnvAiProxyUrl(): boolean {
  try {
    const envProxy = (import.meta as any).env?.VITE_AI_PROXY_URL;
    return Boolean(envProxy && typeof envProxy === 'string' && envProxy.trim());
  } catch {
    return false;
  }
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

export function requireApiKey(): string {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    throw new Error('AI 기능을 사용하려면 먼저 Gemini API 키를 설정해주세요.');
  }
  return apiKey;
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
  let syncedCloudEncrypted = false;

  if (shouldSync && appState.currentUser) {
    const uid = appState.currentUser.uid;
    try {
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
      syncedCloudEncrypted = true;
    } catch (e) {
      console.warn('Firestore AI 설정 암호화 동기화 오류:', e);
      throw e;
    }
  }

  try {
    if (cleanKey) localStorage.setItem(STORAGE_KEY_API, cleanKey);
    else localStorage.removeItem(STORAGE_KEY_API);

    if (cleanProxy) localStorage.setItem(STORAGE_KEY_PROXY, cleanProxy);
    else localStorage.removeItem(STORAGE_KEY_PROXY);

    if (shouldSync) {
      localStorage.setItem(STORAGE_KEY_CLOUD_SYNC_ENABLED, '1');
      if (syncedCloudEncrypted) {
        localStorage.setItem(STORAGE_KEY_HAS_CLOUD_ENC_CFG, '1');
      }
    } else {
      localStorage.removeItem(STORAGE_KEY_CLOUD_SYNC_ENABLED);
      localStorage.removeItem(STORAGE_KEY_HAS_CLOUD_ENC_CFG);
    }
  } catch (e) {
    console.warn('로컬 스토리지 AI 설정 저장 오류:', e);
  }

  // 클라우드 동기화를 끈 경우에는 로컬 저장 완료 후 원격 파기 시도 (오프라인에서도 로컬 저장/초기화 동작 보장)
  if (!shouldSync && appState.currentUser) {
    const uid = appState.currentUser.uid;
    setDoc(
      doc(db, 'user_meta', uid),
      {
        encryptedAiConfig: null,
        geminiApiKey: null,
        aiProxyUrl: null
      },
      { merge: true }
    ).catch(e => {
      console.warn('Firestore AI 설정 원격 파기 오류:', e);
    });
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
    return await applyAiConfigFromMeta(snap.data(), uid, pinProvider);
  } catch (e) {
    console.warn('AI 설정 복원 실패:', e);
    return false;
  }
}

export function syncAiMetaFlagsToLocal(rawMeta: Record<string, any> | null | undefined): void {
  if (!rawMeta) return;
  try {
    if (rawMeta.encryptedAiConfig && typeof rawMeta.encryptedAiConfig.cipherText === 'string') {
      localStorage.setItem(STORAGE_KEY_HAS_CLOUD_ENC_CFG, '1');
      localStorage.setItem(STORAGE_KEY_CLOUD_SYNC_ENABLED, '1');
      return;
    }
    if (rawMeta.encryptedAiConfig === null) {
      localStorage.removeItem(STORAGE_KEY_HAS_CLOUD_ENC_CFG);
      localStorage.removeItem(STORAGE_KEY_CLOUD_SYNC_ENABLED);
    }
    if (typeof rawMeta.geminiApiKey === 'string' && rawMeta.geminiApiKey.trim() && !localStorage.getItem(STORAGE_KEY_API)) {
      localStorage.setItem(STORAGE_KEY_API, rawMeta.geminiApiKey.trim());
      localStorage.setItem(STORAGE_KEY_CLOUD_SYNC_ENABLED, '1');
    }
    if (typeof rawMeta.aiProxyUrl === 'string' && rawMeta.aiProxyUrl.trim() && !localStorage.getItem(STORAGE_KEY_PROXY)) {
      localStorage.setItem(STORAGE_KEY_PROXY, rawMeta.aiProxyUrl.trim());
      localStorage.setItem(STORAGE_KEY_CLOUD_SYNC_ENABLED, '1');
    }
  } catch {}
}

export function clearAiConfigLocalStorage(): void {
  try {
    localStorage.removeItem(STORAGE_KEY_API);
    localStorage.removeItem(STORAGE_KEY_PROXY);
    localStorage.removeItem(STORAGE_KEY_CLOUD_SYNC_ENABLED);
    localStorage.removeItem(STORAGE_KEY_HAS_CLOUD_ENC_CFG);
  } catch {}
}

export async function applyAiConfigFromMeta(
  data: Record<string, any> | null | undefined,
  uid: string,
  pinProvider?: () => Promise<string | null>
): Promise<boolean> {
  if (!data) return false;
  try {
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

    // 타 기기에서 클라우드 동기화를 해제(null)한 경우 로컬 동기화 플래그 정리
    if (data.encryptedAiConfig === null) {
      try {
        localStorage.removeItem(STORAGE_KEY_HAS_CLOUD_ENC_CFG);
        localStorage.removeItem(STORAGE_KEY_CLOUD_SYNC_ENABLED);
      } catch {}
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
  } catch (e: any) {
    console.warn('AI 설정 복호화/복원 실패:', e);
    if (e?.name === 'OperationError') {
      throw new Error('클라우드에 저장된 AI 설정을 현재 PIN으로 복호화할 수 없어요. ⚙️ AI 설정에서 API 키를 다시 등록해 주세요.');
    }
    return false;
  }
}
