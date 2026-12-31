import { stopAllVideos } from './utils/formatter';
import { isDialogOpen } from './ui/dom';
import { showToast } from './utils/toast';
import { logIgnoredError } from './utils/logger';

export interface LogicalNavState {
  step: number;
  view: string;
}

export interface MyNoteHistoryState {
  mynoteNav: true;
  sessionId: string;
  step: number;
  view: string;
}

export interface HistoryAdapter {
  readonly state: unknown;
  pushState(data: unknown, unused: string, url?: string | URL | null): void;
  replaceState(data: unknown, unused: string, url?: string | URL | null): void;
  go(delta?: number): void;
  getHref(): string;
}

export interface NavigationControllerOptions {
  historyAdapter: HistoryAdapter;
  getLogicalState: () => LogicalNavState;
  onPopNavigateBack: () => void | Promise<void>;
  scheduleMicrotask?: (cb: () => void) => void;
  sessionId?: string;
}

export interface NavigationHistoryController {
  init: () => void;
  sync: () => void;
  handlePopState: (eventState: unknown) => void;
  getTrackedStep: () => number;
}

/**
 * 다단계 화면 이동(홈 ↔ 하부메뉴 ↔ 메모 상세 ↔ 검색)과 브라우저 히스토리 스택을 1:1로 동기화하는 컨트롤러.
 *
 * 핵심 설계 원칙:
 * 1. 첫화면(home, step: 0)에서는 pushState를 절대 호출하지 않고 replaceState만 유지하여,
 *    언제나 첫화면에서 뒤로가기 시 1회 입력만으로 즉시 앱이 종료되도록 보장합니다.
 * 2. 초기 부팅이나 popstate 콜백 내부(사용자 제스처 비활성 구간)에서 pushState를 호출하지 않습니다.
 *    (Chromium/Android PWA의 History Manipulation Intervention이 비활성 pushState가 실행된
 *     이전 엔트리를 skippable로 마킹하여 하부메뉴 단계를 건너뛰고 앱을 즉시 종료시키는 현상을 원천 차단합니다.)
 * 3. 사용자 탭/클릭으로 하부메뉴(step 1) → 메모 상세(step 2+)로 전진할 때 실제 단계별 pushState를 적재하고,
 *    앱 내 '←' 버튼 등 프로그래밍 방식 복귀 시에는 마이크로태스크 배칭으로 history.go(-diff)를 수행해 깊이를 일치시킵니다.
 */
export function createNavigationHistoryController(
  options: NavigationControllerOptions
): NavigationHistoryController {
  const {
    historyAdapter,
    getLogicalState,
    onPopNavigateBack,
    scheduleMicrotask = (cb: () => void) => {
      if (typeof queueMicrotask === 'function') {
        queueMicrotask(cb);
      } else {
        Promise.resolve().then(cb);
      }
    },
  } = options;

  const sessionId =
    options.sessionId || `mn_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  let trackedStep = 0;
  let isInitialized = false;
  let isHandlingPopstate = false;
  let pendingSilentPopCount = 0;
  let silentPopSafetyTimer: ReturnType<typeof setTimeout> | null = null;
  let unwindQueued = false;
  let pendingPostPopSync = false;

  function buildHistoryState(step: number, view: string): MyNoteHistoryState {
    return {
      mynoteNav: true,
      sessionId,
      step,
      view,
    };
  }

  function safeReplaceState(step: number, view: string) {
    try {
      historyAdapter.replaceState(buildHistoryState(step, view), '', historyAdapter.getHref());
    } catch (err) {
      logIgnoredError('pwaReplaceState', err);
    }
  }

  function safePushState(step: number, view: string) {
    try {
      historyAdapter.pushState(buildHistoryState(step, view), '', historyAdapter.getHref());
    } catch (err) {
      logIgnoredError('pwaPushState', err);
    }
  }

  function safeGo(delta: number) {
    if (delta === 0) return;
    try {
      historyAdapter.go(delta);
    } catch (err) {
      logIgnoredError('pwaHistoryGo', err);
    }
  }

  function armSilentPop() {
    pendingSilentPopCount++;
    if (silentPopSafetyTimer) clearTimeout(silentPopSafetyTimer);
    silentPopSafetyTimer = setTimeout(() => {
      silentPopSafetyTimer = null;
      if (pendingSilentPopCount > 0) {
        pendingSilentPopCount = 0;
        if (pendingPostPopSync) {
          pendingPostPopSync = false;
          // 타이머 콜백(사용자 제스처 비활성)에서는 pushState를 절대 호출하지 않고 안전하게 동기화
          reconcileAfterPopstate();
        }
      }
    }, 300);
  }

  function reconcileAfterPopstate() {
    const latest = getLogicalState();
    if (latest.step < trackedStep) {
      const diff = trackedStep - latest.step;
      trackedStep = latest.step;
      armSilentPop();
      safeGo(-diff);
      return;
    }
    // popstate 직후에는 사용자 제스처가 없으므로 pushState를 절대 호출하지 않고 현재 엔트리 메타데이터만 갱신
    safeReplaceState(trackedStep, latest.view);
  }

  function init() {
    isInitialized = true;
    const existing = historyAdapter.state as Partial<MyNoteHistoryState> | null;
    if (
      existing &&
      existing.mynoteNav === true &&
      typeof existing.step === 'number' &&
      existing.step > 0
    ) {
      // 하위 화면에서 새로고침되어 홈(step: 0)으로 부팅된 경우 이전 세션의 잔여 히스토리 깊이를 바닥(0)으로 되감기
      const staleSteps = existing.step;
      trackedStep = 0;
      armSilentPop();
      safeGo(-staleSteps);
      return;
    }
    trackedStep = 0;
    const initial = getLogicalState();
    safeReplaceState(0, initial.view);
    if (initial.step > 0) {
      sync();
    }
  }

  function sync() {
    if (!isInitialized) return;

    if (isHandlingPopstate) {
      return;
    }

    if (pendingSilentPopCount > 0) {
      pendingPostPopSync = true;
      return;
    }

    const target = getLogicalState();

    if (target.step > trackedStep) {
      while (trackedStep < target.step) {
        trackedStep++;
        safePushState(trackedStep, target.view);
      }
      return;
    }

    if (target.step === trackedStep) {
      safeReplaceState(trackedStep, target.view);
      return;
    }

    // target.step < trackedStep: 앱 내 '←' 버튼, 검색 닫기, 태그 이동 등 프로그래밍 방식 상위 화면 복귀
    // 동일 이벤트 틱 내 연속 상태 변경(예: 검색 닫기 직후 목록 열기)으로 인한 불필요한 go(-1) 충돌을 막기 위해 마이크로태스크로 배칭
    if (!unwindQueued) {
      unwindQueued = true;
      scheduleMicrotask(() => {
        unwindQueued = false;
        if (!isInitialized || isHandlingPopstate) return;
        if (pendingSilentPopCount > 0) {
          pendingPostPopSync = true;
          return;
        }
        const latest = getLogicalState();
        if (latest.step < trackedStep) {
          const diff = trackedStep - latest.step;
          trackedStep = latest.step;
          armSilentPop();
          safeGo(-diff);
        } else if (latest.step > trackedStep) {
          sync();
        } else {
          safeReplaceState(trackedStep, latest.view);
        }
      });
    }
  }

  function handlePopState(eventState: unknown) {
    if (!isInitialized) return;

    if (pendingSilentPopCount > 0) {
      pendingSilentPopCount--;
      if (pendingSilentPopCount === 0 && silentPopSafetyTimer) {
        clearTimeout(silentPopSafetyTimer);
        silentPopSafetyTimer = null;
      }
      const latest = getLogicalState();
      safeReplaceState(trackedStep, latest.view);
      if (pendingSilentPopCount === 0 && pendingPostPopSync) {
        pendingPostPopSync = false;
        // popstate 내부(사용자 제스처 비활성)에서는 pushState 없이 현재 엔트리와 하위 축소만 동기화
        reconcileAfterPopstate();
      }
      return;
    }

    const st = eventState as Partial<MyNoteHistoryState> | null;
    if (st && st.mynoteNav === true && st.sessionId === sessionId && typeof st.step === 'number') {
      if (st.step > trackedStep) {
        // 브라우저 '앞으로가기(Forward)' 입력 시 현재 UI 화면 깊이와 어긋나지 않도록 즉시 되돌림
        const diff = st.step - trackedStep;
        armSilentPop();
        safeGo(-diff);
        return;
      }
      trackedStep = Math.max(0, st.step);
    } else {
      trackedStep = Math.max(0, trackedStep - 1);
    }

    isHandlingPopstate = true;
    let isAsync = false;
    try {
      const res = onPopNavigateBack();
      if (res && typeof (res as Promise<void>).then === 'function') {
        isAsync = true;
        (res as Promise<void>)
          .catch(() => {})
          .finally(() => {
            isHandlingPopstate = false;
            reconcileAfterPopstate();
          });
      }
    } finally {
      if (!isAsync) {
        isHandlingPopstate = false;
        reconcileAfterPopstate();
      }
    }
  }

  return {
    init,
    sync,
    handlePopState,
    getTrackedStep: () => trackedStep,
  };
}

let activeAppScreenName: string | null = null;
let navHistoryController: NavigationHistoryController | null = null;

/**
 * View Transition 비동기 캡처 중에도 지연 없이 현재 활성 기본 화면('home' | 'list' | 'detail')을 반환합니다.
 */
export function getActiveAppScreen(): string {
  if (
    activeAppScreenName &&
    typeof document !== 'undefined' &&
    document.getElementById('screen-' + activeAppScreenName)
  ) {
    return activeAppScreenName;
  }
  if (typeof document !== 'undefined') {
    const active = document.querySelector('.screen.active');
    if (active) return active.id.replace('screen-', '');
  }
  return 'home';
}

export function currentScreen(): string {
  const isTrackedOpen = (id: string) => {
    const el = document.getElementById(id);
    return Boolean(el && isDialogOpen(el) && !el.dataset.noHistorySync);
  };
  if (isTrackedOpen('pin-modal')) return 'pin-modal';
  if (isTrackedOpen('ai-config-modal')) return 'ai-config-modal';
  if (isTrackedOpen('chatbot-modal')) return 'chatbot-modal';
  if (isTrackedOpen('export-modal')) return 'export-modal';
  if (isTrackedOpen('img-crop-modal')) return 'img-crop-modal';
  if (isTrackedOpen('img-source-modal')) return 'img-source-modal';
  if (isTrackedOpen('img-viewer')) return 'img-viewer';
  if (isTrackedOpen('pdf-viewer-modal')) return 'pdf-viewer-modal';
  if (isTrackedOpen('pdf-insert-modal')) return 'pdf-insert-modal';
  if (isTrackedOpen('note-link-modal')) return 'note-link-modal';
  if (isTrackedOpen('note-modal')) return 'modal';
  if (isTrackedOpen('del-modal')) return 'del-modal';
  return getActiveAppScreen();
}

export function syncNavigationHistory() {
  navHistoryController?.sync();
}

type ActiveViewTransition = {
  finished?: Promise<void>;
  skipTransition?: () => void;
};
let activeViewTransition: ActiveViewTransition | null = null;

export function showAppScreen(name: string, options?: { preserveScroll?: boolean }) {
  const prevName = getActiveAppScreen();
  activeAppScreenName = name;
  // View Transition 비동기 콜백 대기 전, 사용자 클릭 이벤트 컨텍스트 안에서 즉시 히스토리 스택을 동기화
  syncNavigationHistory();

  const clearDetachedDetailIfNeeded = () => {
    if (getActiveAppScreen() !== 'detail') {
      const detailContent = document.getElementById('detail-content');
      if (detailContent && detailContent.childElementCount > 0) {
        detailContent.innerHTML = '';
      }
    }
  };
  if (name !== 'detail') {
    stopAllVideos();
  }
  const applySwitch = () => {
    document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
    document.getElementById('screen-' + name)?.classList.add('active');
    if (!options?.preserveScroll) {
      window.scrollTo(0, 0);
    }
  };

  // 이전 화면 전환 애니메이션이 아직 진행 중이면 즉시 스킵하여 클릭/터치 씹힘 방지
  if (activeViewTransition) {
    try {
      activeViewTransition.skipTransition?.();
    } catch {
      // 뷰 전환 미지원/중단 상태 무시
    }
    activeViewTransition = null;
  }

  const prefersReducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Same-Document View Transitions API (지원 브라우저 & 모션 축소 비활성 시에만 적용)
  const docAny = document as Document & {
    startViewTransition?: (cb: () => void) => ActiveViewTransition;
  };
  if (prevName && prevName !== name && !prefersReducedMotion && typeof docAny.startViewTransition === 'function') {
    try {
      const vt = docAny.startViewTransition(applySwitch);
      activeViewTransition = vt;
      vt.finished?.finally(() => {
        if (activeViewTransition === vt) activeViewTransition = null;
        clearDetachedDetailIfNeeded();
      }).catch(() => {});
      return;
    } catch {
      activeViewTransition = null;
      // 폴백으로 즉시 전환
    }
  }
  applySwitch();
  clearDetachedDetailIfNeeded();
}

export function showRootScreen(name: string) {
  ['loading-screen', 'auth-screen', 'denied-screen', 'app'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    if (id === name) {
      if (el.style.display !== 'flex') el.style.display = 'flex';
      if (el.style.flexDirection !== 'column') el.style.flexDirection = 'column';
    } else if (el.style.display !== 'none') {
      el.style.display = 'none';
    }
  });
}

// PWA의 다단계 뒤로가기 히스토리 스택 및 popstate 리스너 초기화
export function initPwaNavigation(
  onNavigateBack: (screen: string) => void | Promise<void>,
  getLogicalState?: () => LogicalNavState
) {
  if (typeof window === 'undefined' || typeof history === 'undefined') return;

  navHistoryController = createNavigationHistoryController({
    historyAdapter: {
      get state() {
        return history.state;
      },
      pushState(data, unused, url) {
        history.pushState(data, unused, url);
      },
      replaceState(data, unused, url) {
        history.replaceState(data, unused, url);
      },
      go(delta) {
        history.go(delta);
      },
      getHref() {
        return location.href;
      },
    },
    getLogicalState:
      getLogicalState ||
      (() => {
        const scr = getActiveAppScreen();
        return { step: scr === 'home' ? 0 : 1, view: scr };
      }),
    onPopNavigateBack: () => {
      const screen = currentScreen();
      return onNavigateBack(screen);
    },
  });

  window.addEventListener('popstate', (e: PopStateEvent) => {
    navHistoryController?.handlePopState(e.state);
  });

  navHistoryController.init();
}

// 프로덕션 환경에서 오프라인 앱 셸 캐싱 및 새 배포 감지·청크 자동 복구를 위한 서비스 워커 등록
export function registerServiceWorker() {
  // 새 배포 직후 구버전 해시 동적 청크(404) 로드 실패 시 자동 새로고침으로 복구
  if (typeof window !== 'undefined') {
    window.addEventListener('vite:preloadError', () => {
      try {
        const key = 'mynote_chunk_reload_at';
        const last = Number(sessionStorage.getItem(key) || 0);
        if (Date.now() - last > 15000) {
          sessionStorage.setItem(key, String(Date.now()));
          window.location.reload();
        }
      } catch {}
    });
  }

  if (!(import.meta as any).env?.PROD) return;
  if ('serviceWorker' in navigator) {
    // 최초 방문 시 clients.claim()으로 인한 원치 않는 강제 새로고침(OAuth 중단 등)을 방지하기 위해 기존 컨트롤러 유무 기록
    const hadController = Boolean(navigator.serviceWorker.controller);
    let refreshing = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || refreshing) return;
      refreshing = true;
      window.location.reload();
    });
    const doRegister = () => {
      const base = (import.meta as any).env?.BASE_URL || '/mynote/';
      navigator.serviceWorker
        .register(`${base}sw.js`, { scope: base })
        .then(reg => {
          reg.addEventListener('updatefound', () => {
            const newWorker = reg.installing;
            if (!newWorker) return;
            newWorker.addEventListener('statechange', () => {
              if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
                showToast('새 버전이 준비되었어요 ✨', {
                  actionLabel: '새로고침',
                  durationMs: 12000,
                  onAction: () => {
                    newWorker.postMessage({ type: 'SKIP_WAITING' });
                  },
                });
              }
            });
          });
        })
        .catch(err => {
          console.warn('Service Worker 등록 실패:', err);
        });
    };
    if (document.readyState === 'complete') {
      doRegister();
    } else {
      window.addEventListener('load', doRegister, { once: true });
    }
  }
}
