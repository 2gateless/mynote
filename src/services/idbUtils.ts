// ── IndexedDB 공통 오픈(onblocked 포함) 및 적응형 모바일 유휴 캐시 반납 타이머 유틸리티 ──
import { logIgnoredError } from '../utils/logger';

/**
 * 검색·챗봇 미사용 시 본문/벡터 인메모리 RAM을 자동 반납하기 위한 적응형 유휴 시간(ms)을 계산합니다.
 * (모바일/저사양 45초, 데스크톱 90초)
 */
export function getAdaptiveIdleEvictMs(): number {
  if (typeof navigator !== 'undefined') {
    const devMem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
    if (typeof devMem === 'number' && devMem <= 4) return 45_000;
  }
  if (typeof window !== 'undefined' && window.innerWidth < 768) {
    return 45_000;
  }
  return 90_000;
}

/**
 * IndexedDB 연결을 단일 Promise로 공유하고 onclose / onversionchange / onblocked / onerror 시
 * 안전하게 재시도할 수 있도록 초기화하는 오프너를 생성합니다.
 */
export function createIdbOpener(
  dbName: string,
  version: number,
  onUpgrade: (db: IDBDatabase) => void,
  logScope: string
): () => Promise<IDBDatabase | null> {
  let dbPromise: Promise<IDBDatabase | null> | null = null;

  return () => {
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    if (dbPromise) return dbPromise;

    dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(dbName, version);
        req.onupgradeneeded = () => {
          onUpgrade(req.result);
        };
        req.onsuccess = () => {
          const dbInst = req.result;
          dbInst.onclose = () => {
            dbPromise = null;
          };
          dbInst.onversionchange = () => {
            dbPromise = null;
            try {
              dbInst.close();
            } catch (err) {
              logIgnoredError(`${logScope}Close`, err);
            }
          };
          resolve(dbInst);
        };
        req.onerror = () => {
          logIgnoredError(`${logScope}OpenErr`, req.error);
          dbPromise = null;
          resolve(null);
        };
        req.onblocked = () => {
          logIgnoredError(`${logScope}Blocked`, new Error('IndexedDB version change blocked'));
          dbPromise = null;
          resolve(null);
        };
      } catch (err) {
        logIgnoredError(`${logScope}Open`, err);
        dbPromise = null;
        resolve(null);
      }
    });

    return dbPromise;
  };
}
