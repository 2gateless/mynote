// ── 4자리 숫자 Lock 암호 설정(최초 1회 입력 + 1회 확인) 및 잠금 메모 열람 인증 모달 모듈
// ※ 보안 범위: PIN 잠금은 기기 공유·타인 화면 노출을 막기 위한 인앱 열람 보호 및 인덱스 스니펫·외부 AI 전송 제외 장치입니다
//   (서버 저장 데이터 접근 제어는 Google OAuth 및 Firestore Security Rules가 담당하며, AI API 키 동기화는 PIN 기반 AES-GCM으로 종단간 암호화됩니다).
// ※ 암호(PIN)는 평문으로 저장하거나 메모리에 상시 보관하지 않으며, Web Crypto PBKDF2(100,000회) + 솔트 해시로만 검증합니다.
// ※ Brute-force 방어: 5회 이상 연속 오류 시 24시간 동안 입력이 차단되며 지정된 알림 이메일로 보안 경고가 기록·통지됩니다.
import { doc, getDoc, setDoc, collection, addDoc, Timestamp } from 'firebase/firestore';
import { db } from '../services/firebase';
import { appState } from '../state';
import { showToast } from '../utils/toast';
import { logIgnoredError } from '../utils/logger';
import { escHtml } from '../utils/formatter';
import { openDialog, closeDialog } from './dom';

const LEGACY_LOCK_PIN_STORAGE_KEY = 'mynote_lock_pin';
const LOCK_PIN_HASH_KEY = 'mynote_lock_pin_hash_v1';
const LOCK_PIN_HASH_VER_KEY = 'mynote_lock_pin_hash_ver';
const LOCK_PIN_SALT_KEY = 'mynote_lock_pin_salt_v1';
const LOCK_PIN_FAIL_COUNT_KEY = 'mynote_lock_pin_fail_count';
const LOCK_PIN_LOCKOUT_UNTIL_KEY = 'mynote_lock_pin_lockout_until';

const PIN_HASH_VER_PBKDF2 = '2';
const PBKDF2_ITERATIONS = 100000;

const MAX_FAIL_COUNT = 5;
const LOCKOUT_DURATION_MS = 24 * 60 * 60 * 1000; // 24시간 잠금
const ALERT_EMAIL = ((import.meta as any).env?.VITE_ALERT_EMAIL as string | undefined)?.trim() || '2gateless@gmail.com';
const ALERT_WEBHOOK_URL = ((import.meta as any).env?.VITE_ALERT_WEBHOOK_URL as string | undefined)?.trim() || '';

type PinModalMode = 'setup' | 'verify';

let isOpen = false;
let pinSessionToken = 0;
let currentMode: PinModalMode = 'verify';
let allowCancel = true;
let setupStep: 1 | 2 = 1;
let firstPin = '';
let currentInput = '';
let isProcessingStep = false;
let pendingResolve: ((ok: boolean) => void) | null = null;
let lastVerifiedPinOnce: string | null = null;
let customVerifyTitle: string | null = null;
let customVerifyDesc: string | null = null;
let hasTriggeredInitialSetup = false;
let lockoutTimerInterval: any = null;
let pinMetaSyncedUid: string | null = null;
let pinMetaSyncPromise: Promise<void> | null = null;

// 동일 포그라운드 세션 내 잠금 메모 연속 열람 시 5분간 재입력을 생략하고, 백그라운드 전환 시 즉시 만료
const PIN_SESSION_GRACE_MS = 5 * 60 * 1000;
let pinVerifiedSessionUntil = 0;
let pinVerifiedSessionUid: string | null = null;

export function clearPinVerifiedSession() {
  pinVerifiedSessionUntil = 0;
  pinVerifiedSessionUid = null;
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      clearPinVerifiedSession();
    }
  });
}

const $ = (id: string) => document.getElementById(id);

// ─────────────────────────────────────────────
// 잠금 및 대기시간 연장(24시간) 관리 헬퍼
// ─────────────────────────────────────────────

function getLockoutRemainingMs(): number {
  try {
    const until = Number(localStorage.getItem(LOCK_PIN_LOCKOUT_UNTIL_KEY) || 0);
    const now = Date.now();
    if (until > now) {
      return until - now;
    }
    // 24시간이 경과한 경우 잠금 및 오류 횟수 초기화
    if (until > 0) {
      localStorage.removeItem(LOCK_PIN_LOCKOUT_UNTIL_KEY);
      localStorage.removeItem(LOCK_PIN_FAIL_COUNT_KEY);
    }
  } catch { }
  return 0;
}

export function isCurrentlyLockedOut(): boolean {
  return getLockoutRemainingMs() > 0;
}

function formatRemainingTime(ms: number): string {
  const totalSec = Math.ceil(ms / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (hours > 0) {
    return `${hours}시간 ${minutes}분 ${seconds}초`;
  }
  if (minutes > 0) {
    return `${minutes}분 ${seconds}초`;
  }
  return `${seconds}초`;
}

// 5회 실패 시 2gateless@gmail.com으로 긴급 보안 경고 이메일 발송 및 Firestore 기록
async function sendLockoutEmailNotification(attempts: number, lockedUntilMs: number) {
  const lockedDate = new Date(lockedUntilMs).toLocaleString('ko-KR', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
  const nowStr = new Date().toLocaleString('ko-KR');

  const subject = `🚨 [MyNote 보안 경고] 4자리 암호 ${attempts}회 연속 오류로 인한 24시간 입력 잠금`;
  const messageBody = `
[MyNote 보안 경고]
귀하의 MyNote 계정에서 잠긴 메모의 4자리 암호(PIN)가 ${attempts}회 연속으로 잘못 입력되었습니다.

무차별 대입 공격(Brute-force)을 방지하기 위해 해당 기기에서의 메모 암호 입력이 24시간 동안 완전히 차단되었습니다.

- 잠금 발생 시각: ${nowStr}
- 잠금 해제 예정 시각: ${lockedDate}
- 사용자 이메일: ${ALERT_EMAIL}
- 접속 기기 및 환경: ${navigator.userAgent}

본인이 시도한 것이 아니라면 다른 사람이 회원님의 메모 열람을 시도했을 가능성이 있으니 계정 보안 상태를 점검하시기 바랍니다.
`.trim();

  // 1) 명시적으로 구성된 자체 보안 웹훅(Cloud Functions 등)이 있는 경우에만 백그라운드 발송
  //    (미인증 외부 서드파티 서비스로 기기 메타데이터가 전송되지 않도록 보호)
  if (ALERT_WEBHOOK_URL) {
    try {
      fetch(ALERT_WEBHOOK_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json'
        },
        body: JSON.stringify({
          _subject: subject,
          email: ALERT_EMAIL,
          message: messageBody,
          timestamp: nowStr,
          unlockTime: lockedDate,
          userAgent: navigator.userAgent
        })
      }).catch(err => console.warn('보안 웹훅 통지 오류:', err));
    } catch (e) {
      console.warn('보안 웹훅 통지 실패:', e);
    }
  }

  // 2) Firestore에 보안 경고 로그(security_alerts 컬렉션 및 user_meta) 영구 보존
  try {
    const user = appState.currentUser;
    if (user) {
      // 정적 임포트된 Firestore 모듈 사용 (불필요한 동적 import 경고 제거)


      await setDoc(doc(db, 'user_meta', user.uid), {
        pinLockoutUntil: Timestamp.fromMillis(lockedUntilMs),
        pinFailCount: attempts,
        lastSecurityAlertAt: Timestamp.now()
      }, { merge: true });

      await addDoc(collection(db, 'security_alerts'), {
        uid: user.uid,
        email: ALERT_EMAIL,
        type: 'PIN_LOCKOUT_24H',
        attempts,
        lockedUntil: Timestamp.fromMillis(lockedUntilMs),
        createdAt: Timestamp.now(),
        userAgent: navigator.userAgent
      });
    }
  } catch (e) {
    console.warn('Firestore 보안 경고 기록 오류:', e);
  }
}

// ─────────────────────────────────────────────
// Web Crypto PBKDF2(100,000회) + 솔트 해시 계산 헬퍼 (구버전 SHA-256 호환 포함)
// ─────────────────────────────────────────────
async function hashPinLegacySha256(pin: string, salt: string): Promise<string> {
  const enc = new TextEncoder();
  const data = enc.encode(`${salt}:${pin}:mynote_secure_lock`);
  const buf = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function hashPin(pin: string, salt: string): Promise<string> {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    enc.encode(`${pin}:mynote_secure_lock`),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const derived = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: enc.encode(salt),
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256'
    },
    keyMaterial,
    256
  );
  return Array.from(new Uint8Array(derived)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function getOrCreateSalt(): string {
  try {
    let salt = localStorage.getItem(LOCK_PIN_SALT_KEY);
    if (!salt) {
      const arr = new Uint8Array(16);
      crypto.getRandomValues(arr);
      salt = Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
      localStorage.setItem(LOCK_PIN_SALT_KEY, salt);
    }
    return salt;
  } catch {
    return 'mynote_fallback_salt_seed';
  }
}

/** 이 기기에 PIN 암호가 설정되어 있는지 여부 확인 */
export function hasStoredLockPin(): boolean {
  try {
    if (localStorage.getItem(LOCK_PIN_HASH_KEY)) return true;
    const legacy = localStorage.getItem(LEGACY_LOCK_PIN_STORAGE_KEY);
    if (legacy && /^\d{4}$/.test(legacy)) return true;
  } catch { }
  return false;
}

/**
 * 기존 호출부와의 호환을 위한 헬퍼.
 * 보안을 위해 실제 4자리 평문 암호 대신 설정 여부(불리언 판별 가능한 마스킹 문자열 또는 null)만 반환합니다.
 */
export function getStoredLockPin(): string | null {
  return hasStoredLockPin() ? '****' : null;
}

export function clearPinMetaSyncState(clearLocalStorageKeys = false) {
  pinMetaSyncedUid = null;
  pinMetaSyncPromise = null;
  hasTriggeredInitialSetup = false;
  if (clearLocalStorageKeys) {
    try {
      localStorage.removeItem(LEGACY_LOCK_PIN_STORAGE_KEY);
      localStorage.removeItem(LOCK_PIN_HASH_KEY);
      localStorage.removeItem(LOCK_PIN_HASH_VER_KEY);
      localStorage.removeItem(LOCK_PIN_SALT_KEY);
      localStorage.removeItem(LOCK_PIN_FAIL_COUNT_KEY);
      localStorage.removeItem(LOCK_PIN_LOCKOUT_UNTIL_KEY);
      localStorage.removeItem('mynote_seen_sec_alert_ms');
    } catch {}
  }
}

/**
 * 원격 user_meta의 실패 횟수(pinFailCount)를 로컬에 복원해야 하는지 판별합니다.
 * - 원격 24시간 잠금이 이미 만료된 경우(remoteUntil > 0 && remoteUntil <= nowMs)에는
 *   만료된 과거 실패 횟수(5회)가 로컬에 복원되어 첫 1회 오입력에 즉시 재잠금되는 버그를 차단합니다.
 */
export function shouldRestoreRemotePinFailCount(params: {
  remoteFails: number;
  localFails: number;
  remoteUntil: number;
  localUntil: number;
  nowMs?: number;
}): boolean {
  const now = params.nowMs ?? Date.now();
  if (params.remoteFails <= params.localFails) return false;
  // 원격 잠금이 설정되었으나 이미 24시간이 경과해 만료된 상태면 과거 실패 카운트를 무시
  if (params.remoteUntil > 0 && params.remoteUntil <= now) return false;
  // 현재 원격 잠금이 활성 상태이면 복원
  if (params.remoteUntil > now) return true;
  // 잠금 전 단계(1~4회 실패, remoteUntil === 0)이고 로컬 잠금도 없을 때만 동기화
  return params.remoteUntil === 0 && params.localUntil === 0 && params.remoteFails < MAX_FAIL_COUNT;
}

/**
 * subscribeUserMeta(onSnapshot)로 이미 수신한 user_meta 문서를 재사용하여
 * 추가 getDoc 네트워크 호출 없이 PIN 해시·솔트·24시간 잠금 상태를 동기화합니다.
 */
export function applyPinDataFromUserMeta(uid: string, data: Record<string, any>) {
  if (!uid || !data) return;
  if (typeof data.pinHash === 'string' && data.pinHash && typeof data.pinSalt === 'string' && data.pinSalt) {
    try {
      localStorage.setItem(LOCK_PIN_HASH_KEY, data.pinHash);
      localStorage.setItem(LOCK_PIN_SALT_KEY, data.pinSalt);
      if (String(data.pinHashVer || '') === PIN_HASH_VER_PBKDF2) {
        localStorage.setItem(LOCK_PIN_HASH_VER_KEY, PIN_HASH_VER_PBKDF2);
      } else {
        localStorage.removeItem(LOCK_PIN_HASH_VER_KEY);
      }
      localStorage.removeItem(LEGACY_LOCK_PIN_STORAGE_KEY);
    } catch (err) {
      logIgnoredError('pinHashSyncWrite', err);
    }
  }

  const now = Date.now();
  const remoteUntil = data.pinLockoutUntil
    ? (typeof data.pinLockoutUntil.toMillis === 'function' ? data.pinLockoutUntil.toMillis() : Number(data.pinLockoutUntil) || 0)
    : 0;
  let localUntil = Number(localStorage.getItem(LOCK_PIN_LOCKOUT_UNTIL_KEY) || 0);
  if (localUntil > 0 && localUntil <= now) {
    try {
      localStorage.removeItem(LOCK_PIN_LOCKOUT_UNTIL_KEY);
      localStorage.removeItem(LOCK_PIN_FAIL_COUNT_KEY);
    } catch (err) {
      logIgnoredError('pinLockoutClear', err);
    }
    localUntil = 0;
  }
  if (remoteUntil > now && remoteUntil > localUntil) {
    try {
      localStorage.setItem(LOCK_PIN_LOCKOUT_UNTIL_KEY, String(remoteUntil));
    } catch (err) {
      logIgnoredError('pinLockoutWrite', err);
    }
  }

  const remoteFails = Number(data.pinFailCount || 0);
  const localFails = Number(localStorage.getItem(LOCK_PIN_FAIL_COUNT_KEY) || 0);
  if (remoteUntil > 0 && remoteUntil <= now && remoteFails > 0) {
    // 만료된 원격 잠금 잔여 카운트는 서버에서도 정리하여 다음 세션 혼선 방지
    setDoc(
      doc(db, 'user_meta', uid),
      { pinFailCount: 0, pinLockoutUntil: null },
      { merge: true }
    ).catch(() => {});
  } else if (
    shouldRestoreRemotePinFailCount({
      remoteFails,
      localFails,
      remoteUntil,
      localUntil,
      nowMs: now,
    })
  ) {
    try {
      localStorage.setItem(LOCK_PIN_FAIL_COUNT_KEY, String(remoteFails));
    } catch (err) {
      logIgnoredError('pinFailCountWrite', err);
    }
  }

  // 타 기기 또는 이전 세션에서 5회 연속 오류 보안 잠금이 발생했다면 인앱 경고 표시 (1회)
  const alertMs = data.lastSecurityAlertAt
    ? (typeof data.lastSecurityAlertAt.toMillis === 'function'
        ? data.lastSecurityAlertAt.toMillis()
        : Number(data.lastSecurityAlertAt) || 0)
    : 0;
  if (alertMs > 0) {
    try {
      const seenKey = 'mynote_seen_sec_alert_ms';
      const seenRaw = localStorage.getItem(seenKey);
      if (seenRaw === null) {
        // 최초 기기 동기화 시 과거 이력은 기준점으로만 기록
        localStorage.setItem(seenKey, String(alertMs));
      } else if (alertMs > Number(seenRaw)) {
        localStorage.setItem(seenKey, String(alertMs));
        const alertDateStr = new Date(alertMs).toLocaleString('ko-KR');
        showToast(`🚨 보안 알림: ${alertDateStr}에 PIN 5회 오류 잠금이 발생했습니다`);
      }
    } catch {}
  }

  pinMetaSyncedUid = uid;
}

/**
 * Firestore user_meta/{uid}와 PIN 해시·24시간 잠금 상태를 양방향 동기화.
 * 브라우저 사이트 데이터(localStorage) 삭제 후에도 기존 PIN 설정과 잠금 차단이 우회되지 않도록 보호합니다.
 */
export async function syncPinFromUserMeta(force = false): Promise<void> {
  const user = appState.currentUser;
  if (!user) return;
  if (!force && pinMetaSyncedUid === user.uid) return;
  if (!force && pinMetaSyncPromise) return pinMetaSyncPromise;

  pinMetaSyncPromise = (async () => {
    try {
      const metaRef = doc(db, 'user_meta', user.uid);
      const snap = await getDoc(metaRef);
      const data = snap.exists() ? snap.data() : {};

      // 1) PIN 해시 & 솔트 동기화
      if (typeof data.pinHash === 'string' && data.pinHash && typeof data.pinSalt === 'string' && data.pinSalt) {
        try {
          localStorage.setItem(LOCK_PIN_HASH_KEY, data.pinHash);
          localStorage.setItem(LOCK_PIN_SALT_KEY, data.pinSalt);
          if (String(data.pinHashVer || '') === PIN_HASH_VER_PBKDF2) {
            localStorage.setItem(LOCK_PIN_HASH_VER_KEY, PIN_HASH_VER_PBKDF2);
          } else {
            localStorage.removeItem(LOCK_PIN_HASH_VER_KEY);
          }
          localStorage.removeItem(LEGACY_LOCK_PIN_STORAGE_KEY);
        } catch { }
      } else {
        // 클라우드에 아직 없고 로컬에만 해시가 있다면 클라우드에 백업
        try {
          const localHash = localStorage.getItem(LOCK_PIN_HASH_KEY);
          const localSalt = localStorage.getItem(LOCK_PIN_SALT_KEY);
          const localVer = localStorage.getItem(LOCK_PIN_HASH_VER_KEY);
          if (localHash && localSalt) {
            await setDoc(
              metaRef,
              { pinHash: localHash, pinSalt: localSalt, ...(localVer ? { pinHashVer: localVer } : {}) },
              { merge: true }
            );
          }
        } catch { }
      }

      // 2) 24시간 잠금 만료 시각 & 실패 횟수 복원
      const now = Date.now();
      const remoteUntil = data.pinLockoutUntil
        ? (typeof data.pinLockoutUntil.toMillis === 'function' ? data.pinLockoutUntil.toMillis() : Number(data.pinLockoutUntil) || 0)
        : 0;
      let localUntil = Number(localStorage.getItem(LOCK_PIN_LOCKOUT_UNTIL_KEY) || 0);
      if (localUntil > 0 && localUntil <= now) {
        try {
          localStorage.removeItem(LOCK_PIN_LOCKOUT_UNTIL_KEY);
          localStorage.removeItem(LOCK_PIN_FAIL_COUNT_KEY);
        } catch {}
        localUntil = 0;
      }
      if (remoteUntil > now && remoteUntil > localUntil) {
        try {
          localStorage.setItem(LOCK_PIN_LOCKOUT_UNTIL_KEY, String(remoteUntil));
        } catch { }
      }

      const remoteFails = Number(data.pinFailCount || 0);
      const localFails = Number(localStorage.getItem(LOCK_PIN_FAIL_COUNT_KEY) || 0);
      if (remoteUntil > 0 && remoteUntil <= now && remoteFails > 0) {
        setDoc(metaRef, { pinFailCount: 0, pinLockoutUntil: null }, { merge: true }).catch(() => {});
      } else if (
        shouldRestoreRemotePinFailCount({
          remoteFails,
          localFails,
          remoteUntil,
          localUntil,
          nowMs: now,
        })
      ) {
        try {
          localStorage.setItem(LOCK_PIN_FAIL_COUNT_KEY, String(remoteFails));
        } catch { }
      }

      pinMetaSyncedUid = user.uid;
    } catch (e) {
      console.warn('Firestore PIN 상태 동기화 실패:', e);
    } finally {
      pinMetaSyncPromise = null;
    }
  })();

  return pinMetaSyncPromise;
}

export async function setStoredLockPin(pin: string): Promise<void> {
  if (!/^\d{4}$/.test(pin)) return;
  try {
    const salt = getOrCreateSalt();
    const hash = await hashPin(pin, salt);
    localStorage.setItem(LOCK_PIN_HASH_KEY, hash);
    localStorage.setItem(LOCK_PIN_HASH_VER_KEY, PIN_HASH_VER_PBKDF2);
    // 기존에 평문으로 남아있던 PIN 키는 즉시 안전하게 파기
    localStorage.removeItem(LEGACY_LOCK_PIN_STORAGE_KEY);
    if (appState.currentUser) {
      setDoc(
        doc(db, 'user_meta', appState.currentUser.uid),
        { pinHash: hash, pinSalt: salt, pinHashVer: PIN_HASH_VER_PBKDF2 },
        { merge: true }
      ).catch(err => console.warn('클라우드 PIN 해시 백업 오류:', err));
    }
  } catch (e) {
    console.error('PIN 암호화 저장 실패:', e);
  }
}

// 초기 실행 시에는 클라우드 PIN 해시만 조용히 동기화하고, 실제 암호 설정은 사용자가 잠금 기능을 처음 쓸 때 요청
export async function scheduleInitialPinSetupCheck() {
  if (hasStoredLockPin() || hasTriggeredInitialSetup) return;
  if (appState.currentUser) {
    await syncPinFromUserMeta();
  }
  hasTriggeredInitialSetup = true;
}

function updateModalTexts() {
  const iconEl = $('pin-modal-icon');
  const titleEl = $('pin-modal-title');
  const descEl = $('pin-modal-desc');
  const cancelBtn = $('pin-btn-cancel');
  const actionsWrap = $('pin-modal-actions');

  if (currentMode === 'setup') {
    if (setupStep === 1) {
      if (iconEl) iconEl.textContent = '🔐';
      if (titleEl) titleEl.textContent = 'Lock 암호 초기 설정';
      if (descEl) descEl.textContent = '이 기기에서 잠금 메모에 사용할 4자리 숫자를 입력해주세요';
      if (actionsWrap && cancelBtn) {
        if (allowCancel) {
          actionsWrap.style.display = 'block';
          cancelBtn.textContent = '취소';
        } else {
          actionsWrap.style.display = 'none';
        }
      }
    } else {
      if (iconEl) iconEl.textContent = '✅';
      if (titleEl) titleEl.textContent = 'Lock 암호 확인';
      if (descEl) descEl.textContent = '확인을 위해 동일한 4자리 숫자를 한 번 더 입력해주세요';
      if (actionsWrap && cancelBtn) {
        actionsWrap.style.display = 'block';
        cancelBtn.textContent = '← 다시 입력';
      }
    }
  } else {
    if (iconEl) iconEl.textContent = '🔒';
    if (titleEl) titleEl.textContent = customVerifyTitle || '잠긴 메모';
    if (descEl) descEl.textContent = customVerifyDesc || '메모를 열려면 4자리 암호를 입력해주세요';
    if (actionsWrap && cancelBtn) {
      actionsWrap.style.display = 'block';
      cancelBtn.textContent = '취소';
    }
  }
}

function updateLockoutUI() {
  const remMs = getLockoutRemainingMs();
  const keypad = $('pin-keypad');
  const dotsWrap = $('pin-dots');
  const iconEl = $('pin-modal-icon');
  const titleEl = $('pin-modal-title');
  const descEl = $('pin-modal-desc');

  if (remMs > 0) {
    if (keypad) keypad.classList.add('locked-out');
    if (dotsWrap) dotsWrap.style.display = 'none';
    if (iconEl) iconEl.textContent = '🚫';
    if (titleEl) titleEl.textContent = '암호 입력 24시간 차단됨';
    if (descEl) {
      const notifyNote = ALERT_WEBHOOK_URL
        ? `<b style="color:var(--danger)">${escHtml(ALERT_EMAIL)}</b>으로 보안 경고가 통지되었습니다.`
        : `보안 감사 로그에 기록되었습니다.`;
      descEl.innerHTML = `암호 5회 연속 오류로 24시간 동안 잠겼습니다.<br>${notifyNote}`;
    }
    setErrorMsg(`⏳ 남은 잠금 시간: ${formatRemainingTime(remMs)}`, false);
  } else {
    if (keypad) keypad.classList.remove('locked-out');
    if (dotsWrap) dotsWrap.style.display = 'flex';
    if (lockoutTimerInterval) {
      clearInterval(lockoutTimerInterval);
      lockoutTimerInterval = null;
    }
    updateModalTexts();
    setErrorMsg('');
  }
}

function startLockoutTimer() {
  if (lockoutTimerInterval) clearInterval(lockoutTimerInterval);
  updateLockoutUI();
  lockoutTimerInterval = setInterval(() => {
    const rem = getLockoutRemainingMs();
    if (rem <= 0) {
      clearInterval(lockoutTimerInterval);
      lockoutTimerInterval = null;
      updateLockoutUI();
      showToast('24시간 잠금이 해제되었습니다. 암호를 다시 입력해주세요.');
    } else {
      updateLockoutUI();
    }
  }, 1000);
}

function renderDots() {
  const dotsWrap = $('pin-dots');
  if (!dotsWrap) return;
  const dots = dotsWrap.querySelectorAll('.pin-dot');
  dots.forEach((dot, idx) => {
    dot.classList.toggle('filled', idx < currentInput.length);
  });
}

function setErrorMsg(msg: string, shake = false) {
  const errEl = $('pin-error-msg');
  if (errEl) errEl.textContent = msg;
  if (shake) {
    const dotsWrap = $('pin-dots');
    if (dotsWrap) {
      dotsWrap.classList.remove('shake');
      void dotsWrap.offsetWidth;
      dotsWrap.classList.add('shake');
    }
  }
}

function finishModal(result: boolean) {
  pinSessionToken++;
  if (lockoutTimerInterval) {
    clearInterval(lockoutTimerInterval);
    lockoutTimerInterval = null;
  }
  closeDialog('pin-modal');
  const keypad = $('pin-keypad');
  if (keypad) keypad.classList.remove('locked-out');
  const dotsWrap = $('pin-dots');
  if (dotsWrap) dotsWrap.style.display = 'flex';

  isOpen = false;
  isProcessingStep = false;
  currentInput = '';
  firstPin = '';
  setupStep = 1;
  customVerifyTitle = null;
  customVerifyDesc = null;
  if (!result) {
    lastVerifiedPinOnce = null;
  }
  renderDots();
  setErrorMsg('');
  if (pendingResolve) {
    const resolve = pendingResolve;
    pendingResolve = null;
    resolve(result);
  }
}

export function openPinModal(
  mode: PinModalMode,
  canCancel = true,
  options?: { syncHistory?: boolean }
): Promise<boolean> {
  pinSessionToken++;
  if (pendingResolve) {
    const prev = pendingResolve;
    pendingResolve = null;
    prev(false);
  }

  currentMode = mode;
  allowCancel = canCancel;
  setupStep = 1;
  firstPin = '';
  currentInput = '';
  isProcessingStep = false;
  isOpen = true;

  openDialog('pin-modal', options);

  if (mode === 'verify' && isCurrentlyLockedOut()) {
    startLockoutTimer();
  } else {
    updateModalTexts();
    renderDots();
    setErrorMsg('');
  }

  return new Promise<boolean>((resolve) => {
    pendingResolve = resolve;
  });
}

// 잠긴 메모를 열기 전에 호출: 동일 포그라운드 세션(5분 이내)이면 즉시 통과하고, 만료/백그라운드 전환 후에는 재검증
export async function verifyLockPinForNote(options?: { syncHistory?: boolean }): Promise<boolean> {
  const uid = appState.currentUser?.uid || null;
  if (uid && pinVerifiedSessionUid === uid && Date.now() < pinVerifiedSessionUntil) {
    pinVerifiedSessionUntil = Date.now() + PIN_SESSION_GRACE_MS;
    return true;
  }
  if (appState.currentUser) {
    await syncPinFromUserMeta();
  }
  const savedPin = getStoredLockPin();
  const ok = !savedPin
    ? await openPinModal('setup', true, options)
    : await openPinModal('verify', true, options);
  lastVerifiedPinOnce = null;
  if (ok && uid) {
    pinVerifiedSessionUid = uid;
    pinVerifiedSessionUntil = Date.now() + PIN_SESSION_GRACE_MS;
  }
  return ok;
}

/**
 * 기존 4자리 잠금 암호(PIN)를 검증한 뒤 새로운 4자리 암호로 안전하게 변경합니다.
 */
export async function changeLockPinFlow(): Promise<boolean> {
  if (appState.currentUser) {
    await syncPinFromUserMeta();
  }
  const hasExisting = Boolean(getStoredLockPin());
  if (hasExisting) {
    customVerifyTitle = '현재 암호 확인';
    customVerifyDesc = '암호를 변경하려면 먼저 현재 4자리 암호를 입력해주세요';
    const verified = await openPinModal('verify', true);
    lastVerifiedPinOnce = null;
    if (!verified) return false;
  }
  const changed = await openPinModal('setup', true);
  const newPinOnce = changed ? lastVerifiedPinOnce : null;
  lastVerifiedPinOnce = null;
  if (changed) {
    const uid = appState.currentUser?.uid || null;
    if (uid) {
      pinVerifiedSessionUid = uid;
      pinVerifiedSessionUntil = Date.now() + PIN_SESSION_GRACE_MS;
    }
    // 클라우드 암호화 동기화 중인 AI API 키는 반드시 새 PIN으로 재암호화 완료까지 대기하여 타 기기 복호화 불일치 방지
    if (newPinOnce && appState.currentUser) {
      try {
        if (localStorage.getItem('mynote_ai_cloud_sync_enabled') === '1') {
          const ai = await import('../services/ai');
          let key = ai.getGeminiApiKey();
          let proxy = ai.getAiProxyUrl();
          if (key || proxy) {
            await ai.saveAiConfig(key, proxy, true, newPinOnce);
          }
        }
      } catch (err) {
        console.warn('PIN 변경 후 AI 설정 재암호화 동기화 오류:', err);
        showToast('⚠️ PIN은 변경되었지만 클라우드 AI 키 재암호화에 실패했어요. AI 설정에서 다시 저장해주세요.', { durationMs: 6000 });
      }
    }
    showToast('잠금 암호(PIN)가 변경되었어요 🔑');
  }
  return changed;
}

/**
 * Web Crypto(AES-GCM) 암·복호화 키 유도를 위해 4자리 PIN을 검증받고 1회용으로 반환합니다.
 * 반환 직후 내부 임시 변수는 즉시 파기되어 메모리에 평문 PIN이 잔류하지 않습니다.
 */
export async function requestVerifiedPin(titleText?: string, descText?: string): Promise<string | null> {
  if (appState.currentUser) {
    await syncPinFromUserMeta();
  }
  lastVerifiedPinOnce = null;
  customVerifyTitle = titleText || null;
  customVerifyDesc = descText || null;
  const savedPin = getStoredLockPin();
  const ok = !savedPin ? await openPinModal('setup', true) : await openPinModal('verify', true);
  const pin = ok ? lastVerifiedPinOnce : null;
  lastVerifiedPinOnce = null;
  return pin;
}

// 뒤로가기(PWA popstate)나 취소 버튼 처리
export function closePinModalSilently() {
  if (isOpen) finishModal(false);
}
export function closePinModalByBack() {
  if (!isOpen) return;
  if (currentMode === 'setup' && setupStep === 2) {
    setupStep = 1;
    firstPin = '';
    currentInput = '';
    isProcessingStep = false;
    setErrorMsg('');
    updateModalTexts();
    renderDots();
    return;
  }
  if (allowCancel) {
    finishModal(false);
  }
}

function handleFourDigitsEntered() {
  if (currentInput.length !== 4 || isProcessingStep) return;
  if (currentMode === 'verify' && isCurrentlyLockedOut()) return;

  isProcessingStep = true;
  const sessionTok = pinSessionToken;

  setTimeout(async () => {
    if (!isOpen || sessionTok !== pinSessionToken) return;

    if (currentMode === 'setup') {
      if (setupStep === 1) {
        firstPin = currentInput;
        currentInput = '';
        setupStep = 2;
        isProcessingStep = false;
        setErrorMsg('');
        updateModalTexts();
        renderDots();
      } else {
        if (currentInput === firstPin) {
          const confirmedPin = currentInput;
          await setStoredLockPin(confirmedPin);
          if (!isOpen || sessionTok !== pinSessionToken) return;
          lastVerifiedPinOnce = confirmedPin;
          localStorage.removeItem(LOCK_PIN_FAIL_COUNT_KEY);
          localStorage.removeItem(LOCK_PIN_LOCKOUT_UNTIL_KEY);
          showToast('이 기기에 4자리 잠금 암호가 암호화되어 저장되었어요 🔒');
          finishModal(true);
        } else {
          setupStep = 1;
          firstPin = '';
          currentInput = '';
          isProcessingStep = false;
          updateModalTexts();
          renderDots();
          setErrorMsg('암호가 일치하지 않아요. 처음부터 다시 입력해주세요', true);
        }
      }
      return;
    }

    // verify 모드: PBKDF2 해시 검증 (구버전 SHA-256 및 레거시 평문은 검증 성공 시 자동으로 PBKDF2로 업그레이드)
    const pinToVerify = currentInput;
    let isValid = false;
    try {
      const storedHash = localStorage.getItem(LOCK_PIN_HASH_KEY);
      if (storedHash) {
        const salt = getOrCreateSalt();
        const hashVer = localStorage.getItem(LOCK_PIN_HASH_VER_KEY);
        if (hashVer === PIN_HASH_VER_PBKDF2) {
          const computed = await hashPin(pinToVerify, salt);
          isValid = computed === storedHash;
        } else {
          // 구버전 SHA-256 검증 후 일치하면 즉시 PBKDF2로 업그레이드
          const computedLegacy = await hashPinLegacySha256(pinToVerify, salt);
          if (computedLegacy === storedHash) {
            isValid = true;
            await setStoredLockPin(pinToVerify);
          } else {
            const computedPbkdf2 = await hashPin(pinToVerify, salt);
            if (computedPbkdf2 === storedHash) {
              isValid = true;
              localStorage.setItem(LOCK_PIN_HASH_VER_KEY, PIN_HASH_VER_PBKDF2);
            }
          }
        }
      } else {
        const legacyPin = localStorage.getItem(LEGACY_LOCK_PIN_STORAGE_KEY);
        if (legacyPin && legacyPin === pinToVerify) {
          isValid = true;
          // 평문 암호를 즉시 PBKDF2 해시로 업그레이드하고 평문 키 삭제
          await setStoredLockPin(pinToVerify);
        }
      }
    } catch (e) {
      console.error('PIN 검증 중 오류:', e);
    }

    if (!isOpen || sessionTok !== pinSessionToken) return;

    if (isValid) {
      lastVerifiedPinOnce = pinToVerify;
      // 검증 성공 시 실패 카운트 및 잠금 해제 (로컬 + 클라우드 동시 초기화)
      localStorage.removeItem(LOCK_PIN_FAIL_COUNT_KEY);
      localStorage.removeItem(LOCK_PIN_LOCKOUT_UNTIL_KEY);
      if (appState.currentUser) {
        setDoc(
          doc(db, 'user_meta', appState.currentUser.uid),
          { pinFailCount: 0, pinLockoutUntil: null },
          { merge: true }
        ).catch(() => { });
      }
      finishModal(true);
    } else {
      currentInput = '';
      isProcessingStep = false;
      renderDots();

      let failCount = Number(localStorage.getItem(LOCK_PIN_FAIL_COUNT_KEY) || 0) + 1;
      localStorage.setItem(LOCK_PIN_FAIL_COUNT_KEY, String(failCount));

      if (failCount >= MAX_FAIL_COUNT) {
        const lockoutUntil = Date.now() + LOCKOUT_DURATION_MS;
        localStorage.setItem(LOCK_PIN_LOCKOUT_UNTIL_KEY, String(lockoutUntil));
        // 이메일/보안 로그 기록 시도
        sendLockoutEmailNotification(failCount, lockoutUntil).catch(() => {});
        showToast(
          ALERT_WEBHOOK_URL
            ? `⚠️ 암호 5회 연속 오류로 24시간 동안 잠겼습니다. 관리자 메일(${ALERT_EMAIL})로 통지되었습니다.`
            : '⚠️ 암호 5회 연속 오류로 24시간 동안 잠겼습니다. 보안 로그에 기록되었습니다.'
        );
        startLockoutTimer();
      } else {
        if (appState.currentUser) {
          setDoc(
            doc(db, 'user_meta', appState.currentUser.uid),
            { pinFailCount: failCount },
            { merge: true }
          ).catch(() => { });
        }
        const remain = MAX_FAIL_COUNT - failCount;
        setErrorMsg(`암호가 일치하지 않아요 (${failCount}/${MAX_FAIL_COUNT}회 오류 · ${remain}회 후 24시간 잠금)`, true);
      }
    }
  }, 130);
}

function appendDigit(digit: string) {
  if (!isOpen || isProcessingStep || currentInput.length >= 4) return;
  if (currentMode === 'verify' && isCurrentlyLockedOut()) return;
  if (!/^\d$/.test(digit)) return;
  setErrorMsg('');
  currentInput += digit;
  renderDots();
  if (currentInput.length === 4) {
    handleFourDigitsEntered();
  }
}

function deleteLastDigit() {
  if (!isOpen || isProcessingStep || currentInput.length === 0) return;
  if (currentMode === 'verify' && isCurrentlyLockedOut()) return;
  setErrorMsg('');
  currentInput = currentInput.slice(0, -1);
  renderDots();
}

function resetDigits() {
  if (!isOpen || isProcessingStep) return;
  if (currentMode === 'verify' && isCurrentlyLockedOut()) return;
  setErrorMsg('');
  currentInput = '';
  renderDots();
}

export function initPinModal() {
  const keypad = $('pin-keypad');
  if (keypad) {
    keypad.addEventListener('click', (e) => {
      if (currentMode === 'verify' && isCurrentlyLockedOut()) return;
      const btn = (e.target as HTMLElement).closest('button') as HTMLButtonElement | null;
      if (!btn) return;
      const digit = btn.dataset.digit;
      if (digit !== undefined) {
        appendDigit(digit);
      } else if (btn.id === 'pin-key-back') {
        deleteLastDigit();
      } else if (btn.id === 'pin-key-reset') {
        resetDigits();
      }
    });
  }

  const cancelBtn = $('pin-btn-cancel');
  if (cancelBtn) {
    cancelBtn.onclick = () => closePinModalByBack();
  }

  const modal = $('pin-modal');
  if (modal) {
    modal.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).id === 'pin-modal' && allowCancel) {
        finishModal(false);
      }
    });
    // 네이티브 <dialog> Esc / 플랫폼 뒤로가기 시 allowCancel 정책 유지
    modal.addEventListener('cancel', (e) => {
      e.preventDefault();
      closePinModalByBack();
    });
  }

  window.addEventListener('keydown', (e: KeyboardEvent) => {
    if (!isOpen) return;
    if (currentMode === 'verify' && isCurrentlyLockedOut()) {
      if (e.key === 'Escape') {
        e.preventDefault();
        closePinModalByBack();
      }
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key >= '0' && e.key <= '9') {
      e.preventDefault();
      appendDigit(e.key);
    } else if (e.key === 'Backspace') {
      e.preventDefault();
      deleteLastDigit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closePinModalByBack();
    }
  });
}
