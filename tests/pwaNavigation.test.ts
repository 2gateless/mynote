import { describe, it, expect } from 'vitest';
import {
  createNavigationHistoryController,
  LogicalNavState,
} from '../src/pwa';

interface SimulatedHistoryEntry {
  state: unknown;
  /** Chromium의 should_skip_on_back_forward_ui(사용자 제스처 없는 pushState 호출 엔트리 스킵) 플래그 시뮬레이션 */
  skippable: boolean;
}

/**
 * Chromium / Android PWA의 실제 세션 히스토리 및 History Manipulation Intervention을 재현하는 테스트 하네스.
 * - 사용자 제스처(userGestureActive) 없이 pushState가 호출되면 직전 엔트리가 skippable로 마킹되어
 *   다음 하드웨어 뒤로가기 시 해당 엔트리를 건너뛰고 앱이 조기 종료(appExited = true)됩니다.
 */
function createChromiumHistoryHarness(options: {
  initialEntries?: SimulatedHistoryEntry[];
  initialIndex?: number;
} = {}) {
  const entries: SimulatedHistoryEntry[] = options.initialEntries
    ? options.initialEntries.map(e => ({ ...e }))
    : [{ state: null, skippable: false }];
  let index = options.initialIndex ?? 0;
  let userGestureActive = false;
  let appExited = false;
  const microtasks: Array<() => void> = [];
  const pendingBrowserGoQueue: Array<() => void> = [];

  let onPopStateCallback: ((state: unknown) => void) | null = null;

  function flushMicrotasks() {
    while (microtasks.length > 0) {
      const fn = microtasks.shift()!;
      fn();
    }
  }

  function flushPendingHistoryGo() {
    flushMicrotasks();
    while (pendingBrowserGoQueue.length > 0) {
      const task = pendingBrowserGoQueue.shift()!;
      task();
      flushMicrotasks();
    }
  }

  const historyAdapter = {
    get state() {
      return entries[index]?.state ?? null;
    },
    pushState(data: unknown) {
      if (!userGestureActive && entries[index]) {
        // Chromium 개입 규칙: 사용자 활성화 없이 pushState를 호출한 엔트리는 뒤로가기 시 스킵 대상이 됨
        entries[index].skippable = true;
      }
      entries.splice(index + 1);
      entries.push({ state: data, skippable: false });
      index = entries.length - 1;
    },
    replaceState(data: unknown) {
      if (entries[index]) {
        entries[index].state = data;
      }
    },
    go(delta = 0) {
      if (delta === 0) return;
      pendingBrowserGoQueue.push(() => {
        const nextIdx = index + delta;
        if (nextIdx < 0) {
          appExited = true;
          return;
        }
        if (nextIdx >= entries.length) return;
        index = nextIdx;
        const prevGesture = userGestureActive;
        userGestureActive = false;
        try {
          onPopStateCallback?.(entries[index].state);
        } finally {
          userGestureActive = prevGesture;
        }
      });
    },
    getHref() {
      return 'https://2gateless.github.io/mynote/';
    },
  };

  function withUserGesture(action: () => void) {
    userGestureActive = true;
    if (entries[index]) {
      entries[index].skippable = false;
    }
    try {
      action();
      flushMicrotasks();
    } finally {
      userGestureActive = false;
    }
    flushPendingHistoryGo();
  }

  function pressHardwareBack() {
    flushPendingHistoryGo();
    userGestureActive = false;
    let targetIdx = index - 1;
    while (targetIdx >= 0 && entries[targetIdx].skippable) {
      targetIdx--;
    }
    if (targetIdx < 0) {
      appExited = true;
      return;
    }
    index = targetIdx;
    onPopStateCallback?.(entries[index].state);
    flushPendingHistoryGo();
  }

  function pressBrowserForward() {
    flushPendingHistoryGo();
    userGestureActive = false;
    if (index + 1 >= entries.length) return;
    index += 1;
    onPopStateCallback?.(entries[index].state);
    flushPendingHistoryGo();
  }

  return {
    historyAdapter,
    scheduleMicrotask(cb: () => void) {
      microtasks.push(cb);
    },
    setPopStateListener(cb: (state: unknown) => void) {
      onPopStateCallback = cb;
    },
    withUserGesture,
    pressHardwareBack,
    pressBrowserForward,
    flushAll: flushPendingHistoryGo,
    isAppExited: () => appExited,
    getEntriesCount: () => entries.length,
    getCurrentIndex: () => index,
  };
}

/**
 * 실제 앱(main.ts + listDetail.ts + search.ts)의 화면·검색·상세 스택 상태 전이를 시뮬레이션하는 모델
 */
function createSimulatedAppModel() {
  let screen: 'home' | 'list' | 'detail' = 'home';
  let currentCat: string | null = null;
  let currentTag: string | null = null;
  let isSearchOpen = false;
  let searchReturnTarget: { catId: string; tag: string | null } | null = null;
  let detailFrom: 'list' | 'search' | 'home' = 'list';
  let detailStack: Array<{ noteId: string; from: 'list' | 'search' | 'home' }> = [];
  let currentNoteId: string | null = null;

  function getLogicalState(): LogicalNavState {
    if (screen === 'home') {
      return isSearchOpen ? { step: 1, view: 'home-search' } : { step: 0, view: 'home' };
    }
    if (screen === 'list') {
      return isSearchOpen ? { step: 2, view: 'list-search' } : { step: 1, view: 'list' };
    }
    if (detailFrom === 'home') {
      return { step: 1 + detailStack.length, view: `detail:home:${detailStack.length}` };
    }
    if (detailFrom === 'search' && searchReturnTarget) {
      return { step: 3 + detailStack.length, view: `detail:list-search:${detailStack.length}` };
    }
    return { step: 2 + detailStack.length, view: `detail:${detailFrom}:${detailStack.length}` };
  }

  return {
    get state() {
      return {
        screen,
        currentCat,
        currentTag,
        isSearchOpen,
        searchReturnTarget,
        detailFrom,
        detailStackDepth: detailStack.length,
        currentNoteId,
      };
    },
    getLogicalState,
    openList(catId: string, tag: string | null = null, sync?: () => void) {
      detailStack = [];
      isSearchOpen = false;
      searchReturnTarget = null;
      sync?.();
      currentCat = catId;
      currentTag = tag;
      screen = 'list';
      sync?.();
    },
    openNoteFromList(noteId: string, sync?: () => void) {
      currentNoteId = noteId;
      detailFrom = 'list';
      screen = 'detail';
      sync?.();
    },
    openNoteFromHomeRecent(noteId: string, sync?: () => void) {
      isSearchOpen = false;
      detailStack = [];
      currentNoteId = noteId;
      detailFrom = 'home';
      screen = 'detail';
      sync?.();
    },
    openWikiLinkedNote(nextNoteId: string, sync?: () => void) {
      if (currentNoteId) {
        detailStack.push({ noteId: currentNoteId, from: detailFrom });
      }
      currentNoteId = nextNoteId;
      screen = 'detail';
      sync?.();
    },
    openHomeSearch(sync?: () => void) {
      searchReturnTarget = null;
      screen = 'home';
      isSearchOpen = true;
      sync?.();
    },
    openListSearch(sync?: () => void) {
      if (currentCat) {
        searchReturnTarget = { catId: currentCat, tag: currentTag };
      }
      isSearchOpen = true;
      sync?.();
    },
    openNoteFromSearch(noteId: string, sync?: () => void) {
      detailStack = [];
      currentNoteId = noteId;
      detailFrom = 'search';
      screen = 'detail';
      sync?.();
    },
    goBackFromDetail(sync?: () => void) {
      if (detailStack.length > 0) {
        const prev = detailStack.pop()!;
        currentNoteId = prev.noteId;
        detailFrom = prev.from;
        screen = 'detail';
        sync?.();
        return;
      }
      currentNoteId = null;
      if (detailFrom === 'home') {
        currentCat = null;
        currentTag = null;
        screen = 'home';
        sync?.();
        return;
      }
      if (detailFrom === 'search') {
        screen = searchReturnTarget ? 'list' : 'home';
        isSearchOpen = true;
        sync?.();
        return;
      }
      screen = currentCat ? 'list' : 'home';
      sync?.();
    },
    exitSearch(sync?: () => void) {
      const ret = searchReturnTarget;
      searchReturnTarget = null;
      isSearchOpen = false;
      if (ret) {
        currentCat = ret.catId;
        currentTag = ret.tag;
        screen = 'list';
      } else {
        screen = 'home';
      }
      sync?.();
    },
    returnToHomeFromList(sync?: () => void) {
      isSearchOpen = false;
      searchReturnTarget = null;
      currentCat = null;
      currentTag = null;
      detailStack = [];
      screen = 'home';
      sync?.();
    },
    handlePopNavigateBack(sync?: () => void) {
      if (screen === 'detail') {
        this.goBackFromDetail(sync);
        return;
      }
      if (screen === 'home') {
        if (isSearchOpen) {
          this.exitSearch(sync);
        }
        return;
      }
      if (screen === 'list') {
        if (isSearchOpen) {
          this.exitSearch(sync);
          return;
        }
        this.returnToHomeFromList(sync);
      }
    },
  };
}

describe('PWA 다단계 뒤로가기 히스토리 네비게이션', () => {
  it('첫화면 → 하부메뉴("과학") → 메모 상세 진입 후 뒤로가기 시 과학 → 첫화면 순으로 이동하고 첫화면에서만 종료되어야 한다', () => {
    const harness = createChromiumHistoryHarness();
    const app = createSimulatedAppModel();
    const ctrl = createNavigationHistoryController({
      historyAdapter: harness.historyAdapter,
      getLogicalState: app.getLogicalState,
      onPopNavigateBack: () => app.handlePopNavigateBack(ctrl.sync),
      scheduleMicrotask: cb => cb(),
    });
    harness.setPopStateListener(ctrl.handlePopState);
    ctrl.init();

    expect(app.state.screen).toBe('home');
    expect(ctrl.getTrackedStep()).toBe(0);

    // 1. 첫화면에서 하부메뉴 "과학" 클릭 진입
    harness.withUserGesture(() => {
      app.openList('ref_science', null, ctrl.sync);
    });
    expect(app.state.screen).toBe('list');
    expect(app.state.currentCat).toBe('ref_science');
    expect(ctrl.getTrackedStep()).toBe(1);

    // 2. "과학" 목록에서 메모 클릭 진입
    harness.withUserGesture(() => {
      app.openNoteFromList('note-quantum', ctrl.sync);
    });
    expect(app.state.screen).toBe('detail');
    expect(ctrl.getTrackedStep()).toBe(2);

    // 3. 뒤로가기 1회: 메모가 속한 하부메뉴("과학")로 복귀 (앱 종료 안 됨)
    harness.pressHardwareBack();
    expect(harness.isAppExited()).toBe(false);
    expect(app.state.screen).toBe('list');
    expect(app.state.currentCat).toBe('ref_science');
    expect(ctrl.getTrackedStep()).toBe(1);

    // 4. 화면 터치 없이 즉시 뒤로가기 2회: Chromium 개입에 스킵되지 않고 초기 화면(첫화면)으로 복귀 (앱 종료 안 됨)
    harness.pressHardwareBack();
    expect(harness.isAppExited()).toBe(false);
    expect(app.state.screen).toBe('home');
    expect(app.state.currentCat).toBeNull();
    expect(ctrl.getTrackedStep()).toBe(0);

    // 5. 첫화면(초기 화면)에서 뒤로가기 3회: 이때만 앱이 종료됨
    harness.pressHardwareBack();
    expect(harness.isAppExited()).toBe(true);
  });

  it('초기 화면(첫화면)에서 곧바로 뒤로가기 시 불필요한 두 번 입력 없이 즉시 종료되어야 한다', () => {
    const harness = createChromiumHistoryHarness();
    const app = createSimulatedAppModel();
    const ctrl = createNavigationHistoryController({
      historyAdapter: harness.historyAdapter,
      getLogicalState: app.getLogicalState,
      onPopNavigateBack: () => app.handlePopNavigateBack(ctrl.sync),
      scheduleMicrotask: cb => cb(),
    });
    harness.setPopStateListener(ctrl.handlePopState);
    ctrl.init();

    expect(harness.getEntriesCount()).toBe(1);
    harness.pressHardwareBack();
    expect(harness.isAppExited()).toBe(true);
  });

  it('앱 내 상단 ← 버튼 클릭과 하드웨어 뒤로가기를 혼합 사용해도 히스토리 깊이가 정확히 동기화되어야 한다', () => {
    const harness = createChromiumHistoryHarness();
    const app = createSimulatedAppModel();
    const ctrl = createNavigationHistoryController({
      historyAdapter: harness.historyAdapter,
      getLogicalState: app.getLogicalState,
      onPopNavigateBack: () => app.handlePopNavigateBack(ctrl.sync),
      scheduleMicrotask: harness.scheduleMicrotask,
    });
    harness.setPopStateListener(ctrl.handlePopState);
    ctrl.init();

    // 첫화면 → "과학" → 메모 상세
    harness.withUserGesture(() => app.openList('ref_science', null, ctrl.sync));
    harness.withUserGesture(() => app.openNoteFromList('note-1', ctrl.sync));
    expect(ctrl.getTrackedStep()).toBe(2);

    // 상세 화면에서 앱 내 '←' 버튼 클릭으로 "과학" 이동
    harness.withUserGesture(() => app.goBackFromDetail(ctrl.sync));
    expect(app.state.screen).toBe('list');
    expect(ctrl.getTrackedStep()).toBe(1);
    expect(harness.isAppExited()).toBe(false);

    // "과학"에서 하드웨어 뒤로가기 입력 → 첫화면으로 복귀
    harness.pressHardwareBack();
    expect(app.state.screen).toBe('home');
    expect(ctrl.getTrackedStep()).toBe(0);
    expect(harness.isAppExited()).toBe(false);

    // 첫화면에서 하드웨어 뒤로가기 → 즉시 앱 종료
    harness.pressHardwareBack();
    expect(harness.isAppExited()).toBe(true);
  });

  it('상세와 하부메뉴 모두 앱 내 ← 버튼으로 복귀한 뒤에도 첫화면에서 뒤로가기 1회 시 즉시 종료되어야 한다', async () => {
    const harness = createChromiumHistoryHarness();
    const app = createSimulatedAppModel();
    // 기본 네이티브 queueMicrotask 스케줄러 경로도 함께 검증
    const ctrl = createNavigationHistoryController({
      historyAdapter: harness.historyAdapter,
      getLogicalState: app.getLogicalState,
      onPopNavigateBack: () => app.handlePopNavigateBack(ctrl.sync),
    });
    harness.setPopStateListener(ctrl.handlePopState);
    ctrl.init();

    harness.withUserGesture(() => app.openList('ref_science', null, ctrl.sync));
    harness.withUserGesture(() => app.openNoteFromList('note-1', ctrl.sync));

    // 앱 내 ← 버튼 두 번으로 첫화면까지 복귀 (네이티브 마이크로태스크 체크포인트 경유)
    harness.withUserGesture(() => app.goBackFromDetail(ctrl.sync));
    await Promise.resolve();
    harness.flushAll();
    expect(app.state.screen).toBe('list');

    harness.withUserGesture(() => app.returnToHomeFromList(ctrl.sync));
    await Promise.resolve();
    harness.flushAll();
    expect(app.state.screen).toBe('home');
    expect(ctrl.getTrackedStep()).toBe(0);
    expect(harness.isAppExited()).toBe(false);

    // 첫화면에서 뒤로가기 1회 시 잔여 가드 없이 곧바로 앱 종료
    harness.pressHardwareBack();
    expect(harness.isAppExited()).toBe(true);
  });

  it('하부메뉴("과학") 안에서 하위 태그 필터(#물리, #화학)를 여러 번 전환해도 뒤로가기 1회로 첫화면에 돌아가야 한다', () => {
    const harness = createChromiumHistoryHarness();
    const app = createSimulatedAppModel();
    const ctrl = createNavigationHistoryController({
      historyAdapter: harness.historyAdapter,
      getLogicalState: app.getLogicalState,
      onPopNavigateBack: () => app.handlePopNavigateBack(ctrl.sync),
    });
    harness.setPopStateListener(ctrl.handlePopState);
    ctrl.init();

    harness.withUserGesture(() => app.openList('ref_science', null, ctrl.sync));
    harness.withUserGesture(() => app.openList('ref_science', '물리', ctrl.sync));
    harness.withUserGesture(() => app.openList('ref_science', '화학', ctrl.sync));
    expect(ctrl.getTrackedStep()).toBe(1);

    harness.pressHardwareBack();
    expect(app.state.screen).toBe('home');
    expect(harness.isAppExited()).toBe(false);

    harness.pressHardwareBack();
    expect(harness.isAppExited()).toBe(true);
  });

  it('위키링크 연속 이동 및 상세 화면 내 태그 칩 클릭 점프 시에도 단계별 복귀와 첫화면 종료가 정확히 동작해야 한다', () => {
    const harness = createChromiumHistoryHarness();
    const app = createSimulatedAppModel();
    const ctrl = createNavigationHistoryController({
      historyAdapter: harness.historyAdapter,
      getLogicalState: app.getLogicalState,
      onPopNavigateBack: () => app.handlePopNavigateBack(ctrl.sync),
      scheduleMicrotask: harness.scheduleMicrotask,
    });
    harness.setPopStateListener(ctrl.handlePopState);
    ctrl.init();

    // 첫화면 → "과학" → 메모 A → 위키링크 메모 B
    harness.withUserGesture(() => app.openList('ref_science', null, ctrl.sync));
    harness.withUserGesture(() => app.openNoteFromList('note-a', ctrl.sync));
    harness.withUserGesture(() => app.openWikiLinkedNote('note-b', ctrl.sync));
    expect(ctrl.getTrackedStep()).toBe(3);

    // 뒤로가기 1회: 메모 A
    harness.pressHardwareBack();
    expect(app.state.screen).toBe('detail');
    expect(app.state.currentNoteId).toBe('note-a');
    expect(ctrl.getTrackedStep()).toBe(2);

    // 메모 A에서 #물리 태그 칩 클릭 → "과학 #물리" 목록(step 1)으로 직접 점프
    harness.withUserGesture(() => app.openList('ref_science', '물리', ctrl.sync));
    expect(app.state.screen).toBe('list');
    expect(ctrl.getTrackedStep()).toBe(1);

    // "과학 #물리"에서 뒤로가기 → 첫화면
    harness.pressHardwareBack();
    expect(app.state.screen).toBe('home');
    expect(harness.isAppExited()).toBe(false);

    // 첫화면에서 뒤로가기 → 앱 종료
    harness.pressHardwareBack();
    expect(harness.isAppExited()).toBe(true);
  });

  it('하부메뉴 내 검색 → 메모 상세 진입 후 뒤로가기 시 검색 결과 → 하부메뉴 → 첫화면 → 앱 종료 순으로 동작해야 한다', () => {
    const harness = createChromiumHistoryHarness();
    const app = createSimulatedAppModel();
    const ctrl = createNavigationHistoryController({
      historyAdapter: harness.historyAdapter,
      getLogicalState: app.getLogicalState,
      onPopNavigateBack: () => app.handlePopNavigateBack(ctrl.sync),
    });
    harness.setPopStateListener(ctrl.handlePopState);
    ctrl.init();

    harness.withUserGesture(() => app.openList('ref_science', null, ctrl.sync));
    harness.withUserGesture(() => app.openListSearch(ctrl.sync));
    harness.withUserGesture(() => app.openNoteFromSearch('note-relativity', ctrl.sync));
    expect(ctrl.getTrackedStep()).toBe(3);

    // 1) 상세 → 하부메뉴 검색 결과
    harness.pressHardwareBack();
    expect(app.state.screen).toBe('list');
    expect(app.state.isSearchOpen).toBe(true);
    expect(harness.isAppExited()).toBe(false);

    // 2) 하부메뉴 검색 결과 → "과학" 목록
    harness.pressHardwareBack();
    expect(app.state.screen).toBe('list');
    expect(app.state.isSearchOpen).toBe(false);
    expect(harness.isAppExited()).toBe(false);

    // 3) "과학" 목록 → 첫화면
    harness.pressHardwareBack();
    expect(app.state.screen).toBe('home');
    expect(harness.isAppExited()).toBe(false);

    // 4) 첫화면 → 앱 종료
    harness.pressHardwareBack();
    expect(harness.isAppExited()).toBe(true);
  });

  it('여러 하부메뉴를 반복 출입하거나 브라우저 앞으로가기(Forward)가 발생해도 첫화면 종료 규칙이 깨지지 않아야 한다', () => {
    const harness = createChromiumHistoryHarness();
    const app = createSimulatedAppModel();
    const ctrl = createNavigationHistoryController({
      historyAdapter: harness.historyAdapter,
      getLogicalState: app.getLogicalState,
      onPopNavigateBack: () => app.handlePopNavigateBack(ctrl.sync),
    });
    harness.setPopStateListener(ctrl.handlePopState);
    ctrl.init();

    // 1차 탐색: 과학 → 메모 → 과학 → 첫화면
    harness.withUserGesture(() => app.openList('ref_science', null, ctrl.sync));
    harness.withUserGesture(() => app.openNoteFromList('note-1', ctrl.sync));
    harness.pressHardwareBack();
    expect(app.state.screen).toBe('list');
    harness.pressHardwareBack();
    expect(app.state.screen).toBe('home');
    expect(harness.isAppExited()).toBe(false);

    // 첫화면에서 실수로 브라우저 '앞으로가기' 입력 시에도 첫화면(step 0) 유지
    harness.pressBrowserForward();
    expect(app.state.screen).toBe('home');
    expect(ctrl.getTrackedStep()).toBe(0);

    // 2차 탐색: 기억 → 메모 → 기억 → 첫화면 → 앱 종료
    harness.withUserGesture(() => app.openList('memory', null, ctrl.sync));
    harness.withUserGesture(() => app.openNoteFromList('note-2', ctrl.sync));
    harness.pressHardwareBack();
    expect(app.state.screen).toBe('list');
    expect(app.state.currentCat).toBe('memory');
    harness.pressHardwareBack();
    expect(app.state.screen).toBe('home');
    expect(harness.isAppExited()).toBe(false);

    harness.pressHardwareBack();
    expect(harness.isAppExited()).toBe(true);
  });

  it('하위 화면(step > 0) 상태에서 새로고침되어 첫화면으로 재부팅된 경우 잔여 히스토리를 자동 정리해야 한다', () => {
    const harness = createChromiumHistoryHarness({
      initialEntries: [
        { state: { mynoteNav: true, sessionId: 'old', step: 0, view: 'home' }, skippable: false },
        { state: { mynoteNav: true, sessionId: 'old', step: 1, view: 'list' }, skippable: false },
        { state: { mynoteNav: true, sessionId: 'old', step: 2, view: 'detail:list:0' }, skippable: false },
      ],
      initialIndex: 2,
    });
    const app = createSimulatedAppModel();
    const ctrl = createNavigationHistoryController({
      historyAdapter: harness.historyAdapter,
      getLogicalState: app.getLogicalState,
      onPopNavigateBack: () => app.handlePopNavigateBack(ctrl.sync),
    });
    harness.setPopStateListener(ctrl.handlePopState);

    ctrl.init();
    harness.flushAll();

    expect(harness.getCurrentIndex()).toBe(0);
    expect(ctrl.getTrackedStep()).toBe(0);
    expect(app.state.screen).toBe('home');

    // 정리된 첫화면에서 뒤로가기 1회 시 즉시 종료
    harness.pressHardwareBack();
    expect(harness.isAppExited()).toBe(true);
  });
});
