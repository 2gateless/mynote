// MyNote 오프라인 앱 셸 캐싱용 서비스 워커
// - Vite 해시 에셋(/assets/*): Cache-First + 최대 엔트리 상한 자동 정리 (구버전 번들 무한 누적 방지)
// - HTML 네비게이션 및 동일 출처 요청: Network-First(no-cache + 짧은 타임아웃) + 오프라인 폴백
const CACHE_NAME = 'mynote-shell-v10';
const ASSETS_CACHE_NAME = 'mynote-assets-v10';
const MAX_CACHE_ENTRIES = 120;
const MAX_SHELL_ENTRIES = 20;

async function trimCache(cacheName, maxItems) {
  try {
    const cache = await caches.open(cacheName);
    const keys = await cache.keys();
    if (keys.length > maxItems) {
      const toDelete = keys.slice(0, keys.length - maxItems);
      await Promise.all(toDelete.map((k) => cache.delete(k)));
    }
  } catch {}
}

function fetchWithTimeout(req, options, timeoutMs) {
  if (typeof AbortController === 'undefined') {
    return fetch(req, options);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  return fetch(req, { ...options, signal: ctrl.signal }).finally(() => clearTimeout(timer));
}

self.addEventListener('install', () => {
  // 깨진 구버전 워커(v9)에서 앱 JS가 로드되지 않아도 즉시 새 워커(v10)로 자동 교체되도록 skipWaiting 실행
  self.skipWaiting();
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== CACHE_NAME && k !== ASSETS_CACHE_NAME)
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // 동일 출처의 앱 셸/정적 에셋만 캐싱 (Firebase, Gemini API 등 외부 요청은 통과)
  if (url.origin !== self.location.origin) return;

  // Vite 빌드 해시 에셋은 내용이 불변이므로 Cache-First로 즉시 로드하되 상한 초과 시 오래된 항목 정리
  const assetsPrefix = `${new URL(self.registration.scope).pathname}assets/`;
  if (url.pathname.startsWith(assetsPrefix)) {
    event.respondWith(
      caches.open(ASSETS_CACHE_NAME).then((cache) =>
        cache.match(req).then((cached) => {
          if (cached) return cached;
          return fetch(req).then((res) => {
            if (res && res.status === 200 && res.type === 'basic') {
              const clone = res.clone();
              event.waitUntil(
                cache.put(req, clone)
                  .then(() => trimCache(ASSETS_CACHE_NAME, MAX_CACHE_ENTRIES))
                  .catch(() => {})
              );
            }
            return res;
          });
        })
      )
    );
    return;
  }

  // 문서 네비게이션 요청은 배포 직후 최신 index.html을 받도록 HTTP 캐시를 재검증(no-cache)하되,
  // 기존 캐시 셸이 있으면 약전계 대기 시간을 1.2초로 단축해 스플래시 멈춤 후 화면 전환 깜빡임을 방지
  const isNav = req.mode === 'navigate';

  event.respondWith(
    (async () => {
      let cachedFallback = null;
      if (isNav) {
        cachedFallback =
          (await caches.match(req, { ignoreSearch: true })) ||
          (await caches.match(self.registration.scope, { ignoreSearch: true })) ||
          (await caches.match(`${self.registration.scope}index.html`, { ignoreSearch: true }));
      }
      const timeoutMs = cachedFallback ? 1200 : 4500;
      try {
        const res = isNav
          ? await fetchWithTimeout(req, { cache: 'no-cache' }, timeoutMs)
          : await fetchWithTimeout(req, {}, 8000);
        if (isNav && cachedFallback && (!res || res.status >= 500)) {
          return cachedFallback;
        }
        if (res && res.status === 200 && res.type === 'basic') {
          const clone = res.clone();
          const cacheKey = isNav ? new Request(url.origin + url.pathname) : req;
          event.waitUntil(
            caches.open(CACHE_NAME)
              .then((cache) => cache.put(cacheKey, clone))
              .then(() => trimCache(CACHE_NAME, MAX_SHELL_ENTRIES))
              .catch(() => {})
          );
        }
        return res;
      } catch {
        if (cachedFallback) return cachedFallback;
        const exact = await caches.match(req, { ignoreSearch: isNav });
        if (exact) return exact;
        return Response.error();
      }
    })()
  );
});
