// ── 이미지 뷰어 / 순환 갤러리 스와이프 / 이미지 컨텍스트 메뉴 모듈
// (다중 이미지 좌우 스와이프 및 무한 순환 / 2배 더블클릭 확대 / 팬 이동 / 휠 줌 / 롱프레스 메뉴 / 다운로드)
import { appState } from '../state';
import { showToast } from '../utils/toast';
import { openDialog, closeDialog, isDialogOpen } from './dom';

export interface SlideshowTransitionInput {
  type: 'start' | 'toggle' | 'zoom' | 'manualStep' | 'close';
  active: boolean;
  total: number;
}

/**
 * 슬라이드 쇼 상태 전환 규칙(시작·토글·확대/닫기 시 자동 중지·수동 이동 시 타이머 리셋)을 계산합니다.
 */
export function resolveSlideshowAction(
  input: SlideshowTransitionInput
): { nextActive: boolean; restartTimer: boolean } {
  if (input.total <= 1 || input.type === 'close' || input.type === 'zoom') {
    return { nextActive: false, restartTimer: false };
  }
  if (input.type === 'start') {
    return { nextActive: true, restartTimer: true };
  }
  if (input.type === 'toggle') {
    const next = !input.active;
    return { nextActive: next, restartTimer: next };
  }
  // manualStep: 재생 중이면 타이머를 리셋하고, 정지 상태면 정지 유지
  return { nextActive: input.active, restartTimer: input.active };
}

/**
 * 다중 이미지 갤러리에서 좌우 이동 시 순환(Wrap-around) 인덱스를 계산합니다.
 * - 마지막 이미지(total - 1)에서 다음(+1)으로 이동하면 첫 이미지(0)로 돌아갑니다.
 * - 첫 이미지(0)에서 이전(-1)으로 이동하면 마지막 이미지(total - 1)로 이동합니다.
 */
export function computeWrappedGalleryIndex(currentIndex: number, delta: number, total: number): number {
  if (total <= 0) return 0;
  return ((currentIndex + delta) % total + total) % total;
}

export interface TapCheckInput {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  startScrollY: number;
  endScrollY: number;
  maxMovePx?: number;
  maxScrollPx?: number;
}

/**
 * 터치/클릭이 화면 스크롤이나 드래그가 아닌 '의도적 정지 탭'인지 판별합니다.
 */
export function isIntentionalTap(input: TapCheckInput): boolean {
  const maxMove = input.maxMovePx ?? 10;
  const maxScroll = input.maxScrollPx ?? 4;
  const dx = Math.abs(input.endX - input.startX);
  const dy = Math.abs(input.endY - input.startY);
  const dScroll = Math.abs(input.endScrollY - input.startScrollY);
  return dx <= maxMove && dy <= maxMove && dScroll <= maxScroll;
}

export interface DoubleTapCheckInput {
  prevTime: number;
  currTime: number;
  prevX: number;
  prevY: number;
  currX: number;
  currY: number;
  maxIntervalMs?: number;
  maxDistancePx?: number;
}

/**
 * 두 번의 정지 탭이 동일한 이미지 영역을 의도적으로 빠르게 두 번 누른 더블탭인지 판별합니다.
 */
export function isIntentionalDoubleTap(input: DoubleTapCheckInput): boolean {
  if (input.prevTime <= 0) return false;
  const dt = input.currTime - input.prevTime;
  const maxInterval = input.maxIntervalMs ?? 340;
  if (dt <= 0 || dt > maxInterval) return false;
  const dist = Math.hypot(input.currX - input.prevX, input.currY - input.prevY);
  return dist <= (input.maxDistancePx ?? 40);
}

export interface PinchZoomInput {
  startScale: number;
  startDist: number;
  currentDist: number;
  startPanX: number;
  startPanY: number;
  startMidX: number;
  startMidY: number;
  currentMidX: number;
  currentMidY: number;
  viewportCenterX: number;
  viewportCenterY: number;
  minScale?: number;
  maxScale?: number;
}

/**
 * 두 손가락 핀치 줌(Pinch-to-zoom) 시 두 손가락 중점이 가리키는 이미지 지점이
 * 그대로 손가락 중점을 따라 이동·확대되도록 새 배율과 팬 좌표를 정밀 계산합니다.
 */
export function computePinchZoomState(input: PinchZoomInput): { scale: number; panX: number; panY: number } {
  const minS = input.minScale ?? 1;
  const maxS = input.maxScale ?? 5;
  const safeStartDist = Math.max(1, input.startDist);
  const rawScale = input.startScale * (Math.max(1, input.currentDist) / safeStartDist);
  const clampedScale = Math.min(maxS, Math.max(minS, Math.round(rawScale * 100) / 100));

  if (clampedScale <= 1) {
    return { scale: 1, panX: 0, panY: 0 };
  }

  const scaleRatio = clampedScale / Math.max(0.01, input.startScale);
  const relStartX = input.startMidX - input.viewportCenterX;
  const relStartY = input.startMidY - input.viewportCenterY;
  const midDeltaX = input.currentMidX - input.startMidX;
  const midDeltaY = input.currentMidY - input.startMidY;

  const panX = Math.round(relStartX - (relStartX - input.startPanX) * scaleRatio + midDeltaX);
  const panY = Math.round(relStartY - (relStartY - input.startPanY) * scaleRatio + midDeltaY);

  return { scale: clampedScale, panX, panY };
}

import {
  isMobileDevice,
  prefetchViewerAssetForSave,
  clearViewerAssetCaches,
  copyImageToClipboard,
  shareImageFile,
  downloadImage,
} from './imageViewerAssets';

export function initImageViewer() {
  let viewerScale = 1;
  let viewerPanX = 0;
  let viewerPanY = 0;
  let isPanning = false;
  let panStartX = 0;
  let panStartY = 0;
  let panStartPanX = 0;
  let panStartPanY = 0;
  let hasMoved = false;
  let rafId = 0;

  // 다중 이미지 갤러리 및 멀티터치 핀치 줌 상태
  let galleryUrls: string[] = [];
  let galleryIndex = 0;
  let isSwipingGallery = false;
  let swipeAxis: 'x' | 'y' | null = null;
  let swipeStartX = 0;
  let swipeStartY = 0;
  let swipeStartTime = 0;
  let swipeDeltaX = 0;
  let isPinching = false;
  let pinchStartDist = 1;
  let pinchStartScale = 1;
  let pinchStartPanX = 0;
  let pinchStartPanY = 0;
  let pinchStartMidX = 0;
  let pinchStartMidY = 0;

  const viewer = document.getElementById('img-viewer');
  const viewerViewport = document.getElementById('img-viewer-viewport');
  const viewerImg = document.getElementById('img-viewer-img') as HTMLImageElement | null;
  const viewerCounter = document.getElementById('img-viewer-counter');
  const viewerHint = document.getElementById('img-viewer-hint');
  const viewerPrevBtn = document.getElementById('img-viewer-prev') as HTMLButtonElement | null;
  const viewerNextBtn = document.getElementById('img-viewer-next') as HTMLButtonElement | null;
  const viewerBadge = document.getElementById('img-viewer-zoom-badge');
  const viewerToggleBtn = document.getElementById('img-viewer-zoom-toggle');
  const viewerResetBtn = document.getElementById('img-viewer-zoom-reset');
  const viewerZoomInBtn = document.getElementById('img-viewer-zoom-in');
  const viewerZoomOutBtn = document.getElementById('img-viewer-zoom-out');
  const viewerFillBtn = document.getElementById('img-viewer-fill') as HTMLButtonElement | null;
  const viewerCloseBtn = document.getElementById('img-viewer-close');
  const viewerSlideshowBtn = document.getElementById('img-viewer-slideshow') as HTMLButtonElement | null;
  const viewerCopyBtn = document.getElementById('img-viewer-copy') as HTMLButtonElement | null;
  const viewerDownloadBtn = document.getElementById('img-viewer-download') as HTMLButtonElement | null;
  const viewerShareBtn = document.getElementById('img-viewer-share') as HTMLButtonElement | null;

  // 슬라이드 보기 & 화면 가득채우기 상태
  const SLIDESHOW_INTERVAL_MS = 3000;
  let isSlideshowActive = false;
  let slideshowTimer: ReturnType<typeof setInterval> | null = null;
  let isFullscreenFill = false;

  if (viewerShareBtn && isMobileDevice() && typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    viewerShareBtn.style.display = 'flex';
  }

  /**
   * 현재 열려 있는 상세 메모(#detail-content)의 첨부 이미지 목록과 클릭된 이미지의 인덱스를 수집합니다.
   * (Google Drive 동영상 썸네일은 제외)
   */
  function collectCurrentNoteGallery(target: HTMLImageElement | string): { urls: string[]; index: number } {
    const fallbackUrl = typeof target === 'string' ? target : target.src;
    const detailEl = document.getElementById('detail-content');
    if (!detailEl) {
      return { urls: fallbackUrl ? [fallbackUrl] : [], index: 0 };
    }
    const imgs = Array.from(detailEl.querySelectorAll<HTMLImageElement>('img'))
      .filter(el => !el.closest('.video-drive-card') && Boolean(el.src));

    if (imgs.length === 0) {
      return { urls: fallbackUrl ? [fallbackUrl] : [], index: 0 };
    }

    const urls = imgs.map(el => el.src);
    let idx = -1;
    if (typeof target !== 'string') {
      idx = imgs.indexOf(target);
    }
    if (idx === -1 && fallbackUrl) {
      idx = urls.indexOf(fallbackUrl);
    }
    if (idx === -1) {
      return { urls: fallbackUrl ? [fallbackUrl] : [], index: 0 };
    }
    return { urls, index: idx };
  }

  let preloadNextImg: HTMLImageElement | null = null;
  let preloadPrevImg: HTMLImageElement | null = null;

  function preloadAdjacentImages() {
    const total = galleryUrls.length;
    if (total <= 1) return;
    const nextUrl = galleryUrls[computeWrappedGalleryIndex(galleryIndex, 1, total)];
    const prevUrl = galleryUrls[computeWrappedGalleryIndex(galleryIndex, -1, total)];
    if (nextUrl) {
      if (!preloadNextImg) {
        preloadNextImg = new Image();
        preloadNextImg.decoding = 'async';
      }
      if (preloadNextImg.src !== nextUrl) preloadNextImg.src = nextUrl;
    }
    if (prevUrl && prevUrl !== nextUrl) {
      if (!preloadPrevImg) {
        preloadPrevImg = new Image();
        preloadPrevImg.decoding = 'async';
      }
      if (preloadPrevImg.src !== prevUrl) preloadPrevImg.src = prevUrl;
    } else if (preloadPrevImg) {
      preloadPrevImg.removeAttribute('src');
    }
  }

  function syncSlideshowUI() {
    const hasMulti = galleryUrls.length > 1;
    if (viewerSlideshowBtn) {
      viewerSlideshowBtn.style.display = hasMulti ? 'flex' : 'none';
      viewerSlideshowBtn.classList.toggle('active', isSlideshowActive);
      viewerSlideshowBtn.setAttribute('aria-pressed', String(isSlideshowActive));
      viewerSlideshowBtn.textContent = isSlideshowActive ? '⏸ 슬라이드 중지' : '▶ 슬라이드 보기';
    }
    if (viewer) {
      viewer.classList.toggle('slideshow-active', isSlideshowActive);
    }
    if (viewerCounter && hasMulti) {
      viewerCounter.textContent = isSlideshowActive
        ? `▶ ${galleryIndex + 1} / ${galleryUrls.length}`
        : `${galleryIndex + 1} / ${galleryUrls.length}`;
    }
  }

  function clearSlideshowTimer() {
    if (slideshowTimer) {
      clearInterval(slideshowTimer);
      slideshowTimer = null;
    }
  }

  function restartSlideshowTimer() {
    clearSlideshowTimer();
    if (!isSlideshowActive || galleryUrls.length <= 1) return;
    slideshowTimer = setInterval(() => {
      if (!viewer || !isDialogOpen(viewer) || galleryUrls.length <= 1) {
        stopSlideshow();
        return;
      }
      stepGallery(1, true);
    }, SLIDESHOW_INTERVAL_MS);
  }

  function applySlideshowTransition(type: SlideshowTransitionInput['type']): boolean {
    const prevActive = isSlideshowActive;
    const { nextActive, restartTimer } = resolveSlideshowAction({
      type,
      active: isSlideshowActive,
      total: galleryUrls.length,
    });
    if (nextActive && !prevActive && viewerScale > 1.05) {
      resetViewerZoom(true);
    }
    isSlideshowActive = nextActive;
    if (restartTimer) {
      restartSlideshowTimer();
    } else if (!nextActive) {
      clearSlideshowTimer();
    }
    syncSlideshowUI();
    return nextActive && !prevActive;
  }

  function stopSlideshow() {
    applySlideshowTransition('close');
  }

  function toggleSlideshow() {
    if (applySlideshowTransition('toggle')) {
      showToast('슬라이드 보기를 시작했어요 (3초 간격)');
    }
  }

  function syncFillUI() {
    if (viewer) {
      viewer.classList.toggle('fullscreen-fill', isFullscreenFill);
    }
    if (viewerFillBtn) {
      viewerFillBtn.classList.toggle('active', isFullscreenFill);
      viewerFillBtn.setAttribute('aria-pressed', String(isFullscreenFill));
      viewerFillBtn.textContent = isFullscreenFill ? '🗗 기본화면' : '⛶ 가득채우기';
      viewerFillBtn.title = isFullscreenFill ? '기본 화면 크기로 복귀' : '화면 가득채우기 토글';
    }
  }

  function exitBrowserFullscreenIfActive() {
    if (typeof document !== 'undefined' && document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    }
  }

  function toggleFullscreenFill() {
    isFullscreenFill = !isFullscreenFill;
    if (isFullscreenFill) {
      if (viewerScale > 1.05) resetViewerZoom(false);
      // 브라우저 Fullscreen API 지원 시 실제 전체화면 진입 (미지원 시에도 CSS 가득채우기 동작)
      if (viewer && typeof viewer.requestFullscreen === 'function' && !document.fullscreenElement) {
        viewer.requestFullscreen().catch(() => {});
      }
    } else {
      exitBrowserFullscreenIfActive();
    }
    syncFillUI();
  }

  function syncGalleryControlsUI() {
    const total = galleryUrls.length;
    const hasMulti = total > 1;
    if (viewerCounter) {
      viewerCounter.style.display = hasMulti ? 'block' : 'none';
      if (hasMulti) {
        viewerCounter.textContent = isSlideshowActive
          ? `▶ ${galleryIndex + 1} / ${total}`
          : `${galleryIndex + 1} / ${total}`;
      }
    }
    if (viewerPrevBtn) viewerPrevBtn.style.display = hasMulti ? 'flex' : 'none';
    if (viewerNextBtn) viewerNextBtn.style.display = hasMulti ? 'flex' : 'none';
    if (viewerHint) {
      viewerHint.textContent = hasMulti
        ? '💡 좌우로 쓸어 넘기기 · 더블클릭 2배 확대 · Space 슬라이드'
        : '💡 더블클릭하면 2배 확대 · 드래그로 이동';
    }
    syncSlideshowUI();
    syncFillUI();
  }

  function updateViewerTransform(smooth = true) {
    if (!viewerImg) return;
    viewerImg.style.transition = smooth ? 'transform 0.22s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.18s ease' : 'none';
    viewerImg.style.transform = `translate(${viewerPanX}px, ${viewerPanY}px) scale(${viewerScale})`;
    if (viewerBadge) viewerBadge.textContent = `${Math.round(viewerScale * 100)}%`;
    if (viewerToggleBtn) viewerToggleBtn.textContent = viewerScale > 1.05 ? '↺ 맞춤' : '2x 확대';
    if (viewerViewport) {
      if (viewerScale > 1.05) {
        viewerViewport.classList.add('zoomed');
        viewerImg.style.cursor = isPanning ? 'grabbing' : 'grab';
      } else {
        viewerViewport.classList.remove('zoomed');
        viewerImg.style.cursor = isSwipingGallery ? 'grabbing' : (galleryUrls.length > 1 ? 'grab' : 'zoom-in');
      }
    }
  }

  // 드래그 중에는 이벤트마다가 아니라 프레임당 1회만 transform 갱신
  function scheduleDragTransform() {
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      updateViewerTransform(false);
    });
  }

  function resetViewerZoom(smooth = true) {
    viewerScale = 1;
    viewerPanX = 0;
    viewerPanY = 0;
    if (viewerImg) viewerImg.style.opacity = '1';
    updateViewerTransform(smooth);
  }

  /**
   * 갤러리에서 이전(-1) 또는 다음(+1) 이미지로 순환 이동합니다.
   */
  let stepRafId = 0;

  function stepGallery(delta: 1 | -1, fromTimer = false) {
    const total = galleryUrls.length;
    if (!viewerImg || total <= 1) return;

    if (!fromTimer) {
      applySlideshowTransition('manualStep');
    }

    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (stepRafId) {
      cancelAnimationFrame(stepRafId);
      stepRafId = 0;
    }

    galleryIndex = computeWrappedGalleryIndex(galleryIndex, delta, total);
    const nextUrl = galleryUrls[galleryIndex];
    if (!nextUrl) return;

    viewerScale = 1;
    viewerPanY = 0;
    viewerImg.classList.remove('dragging');
    viewerImg.src = nextUrl;
    if (viewerDownloadBtn) viewerDownloadBtn.dataset.url = nextUrl;
    syncGalleryControlsUI();
    preloadAdjacentImages();
    prefetchViewerAssetForSave(nextUrl);

    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    if (!prefersReducedMotion) {
      // 스와이프/이동 방향에 맞춰 반대편에서 부드럽게 슬라이드 인
      const enterOffset = delta > 0 ? 56 : -56;
      viewerPanX = enterOffset;
      viewerImg.style.opacity = '0.45';
      updateViewerTransform(false);
      stepRafId = requestAnimationFrame(() => {
        stepRafId = 0;
        viewerPanX = 0;
        if (viewerImg) viewerImg.style.opacity = '1';
        updateViewerTransform(true);
      });
    } else {
      viewerPanX = 0;
      viewerImg.style.opacity = '1';
      updateViewerTransform(false);
    }
  }

  function toggleViewerDoubleZoom(originX?: number, originY?: number) {
    if (viewerScale <= 1.05) {
      applySlideshowTransition('zoom');
      viewerScale = 2;
      if (originX !== undefined && originY !== undefined && viewerViewport) {
        const rect = viewerViewport.getBoundingClientRect();
        const clickOffsetX = originX - (rect.left + rect.width / 2);
        const clickOffsetY = originY - (rect.top + rect.height / 2);
        // 더블클릭한 영역이 시야 중심에 가깝게 이동하도록 팬 좌표 보정
        viewerPanX = Math.round(-clickOffsetX * 0.7);
        viewerPanY = Math.round(-clickOffsetY * 0.7);
      } else {
        viewerPanX = 0;
        viewerPanY = 0;
      }
    } else {
      viewerScale = 1;
      viewerPanX = 0;
      viewerPanY = 0;
    }
    updateViewerTransform(true);
  }

  let detachWindowMouseListeners: () => void = () => {};

  function cleanupImageViewerResources() {
    detachWindowMouseListeners();
    stopSlideshow();
    if (isFullscreenFill) {
      isFullscreenFill = false;
      syncFillUI();
    }
    exitBrowserFullscreenIfActive();
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (stepRafId) {
      cancelAnimationFrame(stepRafId);
      stepRafId = 0;
    }
    isPanning = false;
    isPinching = false;
    isSwipingGallery = false;
    swipeAxis = null;
    clearViewerAssetCaches();
    // 뷰어 닫힘 시 디코딩된 고해상도 이미지 비트맵 GPU/RAM 점유를 즉시 반환
    if (viewerImg) {
      viewerImg.removeAttribute('src');
    }
    if (preloadNextImg) {
      preloadNextImg.removeAttribute('src');
      preloadNextImg = null;
    }
    if (preloadPrevImg) {
      preloadPrevImg.removeAttribute('src');
      preloadPrevImg = null;
    }
    resetViewerZoom(false);
  }

  function closeImageViewer() {
    closeDialog(viewer);
    cleanupImageViewerResources();
  }

  appState.closeImageViewer = closeImageViewer;

  appState.openImageViewer = function (
    url: string,
    initialScale = 1,
    explicitGalleryUrls?: string[],
    explicitStartIndex?: number
  ) {
    if (!viewer || !viewerImg) return;

    if (Array.isArray(explicitGalleryUrls) && explicitGalleryUrls.length > 0) {
      galleryUrls = explicitGalleryUrls;
      const idx = typeof explicitStartIndex === 'number' && explicitStartIndex >= 0 && explicitStartIndex < explicitGalleryUrls.length
        ? explicitStartIndex
        : Math.max(0, explicitGalleryUrls.indexOf(url));
      galleryIndex = idx;
    } else {
      const collected = collectCurrentNoteGallery(url);
      galleryUrls = collected.urls;
      galleryIndex = collected.index;
    }

    const activeUrl = galleryUrls[galleryIndex] || url;
    viewerImg.src = activeUrl;
    viewerImg.style.opacity = '1';
    if (viewerDownloadBtn) viewerDownloadBtn.dataset.url = activeUrl;
    syncGalleryControlsUI();
    openDialog(viewer);
    viewerScale = initialScale || 1;
    viewerPanX = 0;
    viewerPanY = 0;
    updateViewerTransform(false);
    preloadAdjacentImages();
    prefetchViewerAssetForSave(activeUrl);
  };

  function openViewerFromElement(img: HTMLImageElement, initialScale = 1) {
    const { urls, index } = collectCurrentNoteGallery(img);
    appState.openImageViewer?.(img.src, initialScale, urls, index);
  }

  if (viewerCloseBtn) viewerCloseBtn.onclick = () => closeImageViewer();
  if (viewerResetBtn) viewerResetBtn.onclick = () => resetViewerZoom(true);
  if (viewerToggleBtn) viewerToggleBtn.onclick = () => toggleViewerDoubleZoom();
  if (viewerSlideshowBtn) {
    viewerSlideshowBtn.onclick = (e) => {
      e.stopPropagation();
      toggleSlideshow();
    };
  }
  if (viewerFillBtn) {
    viewerFillBtn.onclick = (e) => {
      e.stopPropagation();
      toggleFullscreenFill();
    };
  }

  // 사용자가 Esc 등으로 브라우저 전체화면을 직접 빠져나온 경우 가득채우기 버튼 상태 동기화
  if (typeof document !== 'undefined') {
    document.addEventListener('fullscreenchange', () => {
      if (!document.fullscreenElement && isFullscreenFill && viewer && isDialogOpen(viewer)) {
        isFullscreenFill = false;
        syncFillUI();
      }
    });
  }

  if (viewerPrevBtn) {
    viewerPrevBtn.onclick = (e) => {
      e.stopPropagation();
      stepGallery(-1);
    };
  }
  if (viewerNextBtn) {
    viewerNextBtn.onclick = (e) => {
      e.stopPropagation();
      stepGallery(1);
    };
  }

  if (viewerZoomInBtn) {
    viewerZoomInBtn.onclick = () => {
      applySlideshowTransition('zoom');
      viewerScale = Math.min(5, Math.round((viewerScale + 0.5) * 10) / 10);
      updateViewerTransform(true);
    };
  }

  if (viewerZoomOutBtn) {
    viewerZoomOutBtn.onclick = () => {
      viewerScale = Math.max(1, Math.round((viewerScale - 0.5) * 10) / 10);
      if (viewerScale === 1) { viewerPanX = 0; viewerPanY = 0; }
      updateViewerTransform(true);
    };
  }

  if (viewerCopyBtn) {
    viewerCopyBtn.onclick = () => {
      const url = viewerDownloadBtn?.dataset.url;
      if (url) copyImageToClipboard(url);
    };
  }

  if (viewerDownloadBtn) {
    viewerDownloadBtn.onclick = () => {
      const url = viewerDownloadBtn.dataset.url;
      if (url) downloadImage(url);
    };
  }

  if (viewerShareBtn) {
    viewerShareBtn.onclick = async () => {
      const url = viewerDownloadBtn?.dataset.url;
      if (!url) return;
      viewerShareBtn.disabled = true;
      try {
        const ok = await shareImageFile(url);
        if (!ok) {
          showToast('이 기기에서는 공유 기능을 사용할 수 없어요');
        }
      } finally {
        viewerShareBtn.disabled = false;
      }
    };
  }

  // 스와이프 완료 판정 (이동 거리 또는 빠른 플릭 속도 충족 시 이전/다음 순환 전환)
  function finishGallerySwipe(): boolean {
    const dx = swipeDeltaX;
    const elapsed = Math.max(1, Date.now() - swipeStartTime);
    const velocity = Math.abs(dx) / elapsed;
    const threshold = Math.min(72, Math.max(38, window.innerWidth * 0.12));
    const shouldSwitch =
      swipeAxis === 'x' &&
      galleryUrls.length > 1 &&
      (Math.abs(dx) >= threshold || (velocity > 0.32 && Math.abs(dx) >= 22));

    isSwipingGallery = false;
    swipeAxis = null;
    swipeDeltaX = 0;
    viewerImg?.classList.remove('dragging');

    if (shouldSwitch) {
      // 왼쪽으로 쓸기(dx < 0) => 다음 이미지(+1), 오른쪽으로 쓸기(dx > 0) => 이전 이미지(-1)
      stepGallery(dx < 0 ? 1 : -1);
      return true;
    }

    viewerPanX = 0;
    viewerPanY = 0;
    if (viewerImg) viewerImg.style.opacity = '1';
    updateViewerTransform(true);
    return false;
  }

  if (viewerViewport) {
    // 뷰포트 내 마우스 더블클릭 (2배 확대 토글)
    viewerViewport.addEventListener('dblclick', (e: MouseEvent) => {
      if ((e.target as HTMLElement).closest('.img-viewer-nav')) return;
      e.preventDefault();
      toggleViewerDoubleZoom(e.clientX, e.clientY);
    });

    // 마우스 드래그 (확대 상태: Pan / 1배율 다중 이미지 상태: 좌우 스와이프)
    const onMouseMove = (e: MouseEvent) => {
      if (isPanning) {
        const dx = e.clientX - panStartX;
        const dy = e.clientY - panStartY;
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) hasMoved = true;
        viewerPanX = panStartPanX + dx;
        viewerPanY = panStartPanY + dy;
        scheduleDragTransform();
        return;
      }
      if (isSwipingGallery) {
        const dx = e.clientX - swipeStartX;
        const dy = e.clientY - swipeStartY;
        if (!swipeAxis && (Math.abs(dx) > 6 || Math.abs(dy) > 6)) {
          hasMoved = true;
          swipeAxis = Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y';
        }
        if (swipeAxis === 'x') {
          swipeDeltaX = dx;
          viewerPanX = Math.round(dx * 0.92);
          scheduleDragTransform();
        }
      }
    };

    const onMouseUp = () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      if (isPanning) {
        isPanning = false;
        viewerViewport.classList.remove('panning');
        viewerImg?.classList.remove('dragging');
        updateViewerTransform(false);
        return;
      }
      if (isSwipingGallery) {
        finishGallerySwipe();
      }
    };

    detachWindowMouseListeners = () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      viewerViewport.classList.remove('panning');
      viewerImg?.classList.remove('dragging');
    };

    viewerViewport.addEventListener('mousedown', (e: MouseEvent) => {
      if (e.button !== 0) return;
      if ((e.target as HTMLElement).closest('.img-viewer-nav')) return;
      hasMoved = false;

      if (viewerScale > 1.05) {
        isPanning = true;
        panStartX = e.clientX;
        panStartY = e.clientY;
        panStartPanX = viewerPanX;
        panStartPanY = viewerPanY;
        viewerViewport.classList.add('panning');
        viewerImg?.classList.add('dragging');
        window.addEventListener('mousemove', onMouseMove);
        window.addEventListener('mouseup', onMouseUp);
      } else if (galleryUrls.length > 1) {
        isSwipingGallery = true;
        swipeAxis = null;
        swipeStartX = e.clientX;
        swipeStartY = e.clientY;
        swipeStartTime = Date.now();
        swipeDeltaX = 0;
        viewerImg?.classList.add('dragging');
        updateViewerTransform(false);
        window.addEventListener('mousemove', onMouseMove);
        window.addEventListener('mouseup', onMouseUp);
      }
    });

    // 휠 스크롤 부드러운 줌
    viewerViewport.addEventListener('wheel', (e: WheelEvent) => {
      e.preventDefault();
      const zoomFactor = e.deltaY < 0 ? 1.15 : 0.87;
      let newScale = viewerScale * zoomFactor;
      if (newScale < 1) newScale = 1;
      if (newScale > 5) newScale = 5;
      if (newScale > 1.05) applySlideshowTransition('zoom');
      viewerScale = Math.round(newScale * 100) / 100;
      if (viewerScale === 1) { viewerPanX = 0; viewerPanY = 0; }
      updateViewerTransform(true);
    }, { passive: false });

    // 배경 빈 영역 클릭 시 닫기 (드래그/스와이프하지 않은 경우)
    viewerViewport.addEventListener('click', (e: MouseEvent) => {
      if (hasMoved) {
        hasMoved = false;
        return;
      }
      if (e.target === viewerViewport) closeImageViewer();
    });

    // 모바일 터치 제스처 (두 손가락: 핀치 줌 / 1배율: 좌우 스와이프 순환 / 확대 상태: 드래그 Pan / 더블탭 2x 확대)
    let lastViewerTouchEnd = 0;
    const getTouchDistanceAndMid = (t1: Touch, t2: Touch) => ({
      dist: Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY),
      midX: (t1.clientX + t2.clientX) / 2,
      midY: (t1.clientY + t2.clientY) / 2
    });

    viewerViewport.addEventListener('touchstart', (e: TouchEvent) => {
      if ((e.target as HTMLElement).closest('.img-viewer-nav')) return;

      if (e.touches.length === 2) {
        clearTimeout(longPressTimer);
        applySlideshowTransition('zoom');
        if (isSwipingGallery) {
          isSwipingGallery = false;
          swipeAxis = null;
          swipeDeltaX = 0;
          viewerPanX = 0;
        }
        isPanning = false;
        isPinching = true;
        hasMoved = true;
        const { dist, midX, midY } = getTouchDistanceAndMid(e.touches[0], e.touches[1]);
        pinchStartDist = Math.max(1, dist);
        pinchStartScale = viewerScale;
        pinchStartPanX = viewerPanX;
        pinchStartPanY = viewerPanY;
        pinchStartMidX = midX;
        pinchStartMidY = midY;
        viewerImg?.classList.add('dragging');
        return;
      }

      if (e.touches.length !== 1) {
        if (isSwipingGallery) {
          isSwipingGallery = false;
          swipeAxis = null;
          swipeDeltaX = 0;
          viewerPanX = 0;
          updateViewerTransform(true);
        }
        return;
      }

      hasMoved = false;
      const touch = e.touches[0];

      if (viewerScale > 1.05) {
        isPanning = true;
        isSwipingGallery = false;
        panStartX = touch.clientX;
        panStartY = touch.clientY;
        panStartPanX = viewerPanX;
        panStartPanY = viewerPanY;
        viewerImg?.classList.add('dragging');
      } else if (galleryUrls.length > 1) {
        isSwipingGallery = true;
        isPanning = false;
        swipeAxis = null;
        swipeStartX = touch.clientX;
        swipeStartY = touch.clientY;
        swipeStartTime = Date.now();
        swipeDeltaX = 0;
        viewerImg?.classList.add('dragging');
      }
    }, { passive: true });

    viewerViewport.addEventListener('touchmove', (e: TouchEvent) => {
      if (isPinching && e.touches.length === 2) {
        if (e.cancelable) e.preventDefault();
        clearTimeout(longPressTimer);
        hasMoved = true;
        const { dist, midX, midY } = getTouchDistanceAndMid(e.touches[0], e.touches[1]);
        const rect = viewerViewport.getBoundingClientRect();
        const next = computePinchZoomState({
          startScale: pinchStartScale,
          startDist: pinchStartDist,
          currentDist: dist,
          startPanX: pinchStartPanX,
          startPanY: pinchStartPanY,
          startMidX: pinchStartMidX,
          startMidY: pinchStartMidY,
          currentMidX: midX,
          currentMidY: midY,
          viewportCenterX: rect.left + rect.width / 2,
          viewportCenterY: rect.top + rect.height / 2,
          minScale: 1,
          maxScale: 5
        });
        viewerScale = next.scale;
        viewerPanX = next.panX;
        viewerPanY = next.panY;
        scheduleDragTransform();
        return;
      }

      if (e.touches.length !== 1) return;
      const touch = e.touches[0];

      if (isPanning) {
        const dx = touch.clientX - panStartX;
        const dy = touch.clientY - panStartY;
        if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
          hasMoved = true;
          clearTimeout(longPressTimer);
        }
        viewerPanX = panStartPanX + dx;
        viewerPanY = panStartPanY + dy;
        scheduleDragTransform();
        return;
      }

      if (isSwipingGallery) {
        const dx = touch.clientX - swipeStartX;
        const dy = touch.clientY - swipeStartY;
        if (!swipeAxis && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) {
          hasMoved = true;
          clearTimeout(longPressTimer);
          swipeAxis = Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y';
        }
        if (swipeAxis === 'x') {
          swipeDeltaX = dx;
          viewerPanX = Math.round(dx * 0.92);
          scheduleDragTransform();
        }
      }
    }, { passive: false });

    viewerViewport.addEventListener('touchend', (e: TouchEvent) => {
      if ((e.target as HTMLElement).closest('.img-viewer-nav')) return;

      if (isPinching) {
        if (e.touches.length < 2) {
          isPinching = false;
          lastViewerTouchEnd = 0;
          if (e.touches.length === 1 && viewerScale > 1.05) {
            // 두 손가락 중 하나를 먼저 뗐을 때 남은 손가락으로 점프 없이 자연스럽게 Pan 이어가기
            isPanning = true;
            panStartX = e.touches[0].clientX;
            panStartY = e.touches[0].clientY;
            panStartPanX = viewerPanX;
            panStartPanY = viewerPanY;
          } else {
            isPanning = false;
            viewerImg?.classList.remove('dragging');
            if (viewerScale <= 1.05) {
              resetViewerZoom(true);
            } else {
              updateViewerTransform(false);
            }
          }
        }
        return;
      }

      if (isPanning) {
        isPanning = false;
        viewerImg?.classList.remove('dragging');
      }

      if (isSwipingGallery) {
        const switched = finishGallerySwipe();
        if (switched) {
          // 연속 빠른 스와이프가 더블탭 확대로 오인식되지 않도록 타이머 초기화
          lastViewerTouchEnd = 0;
          return;
        }
      }

      const now = Date.now();
      if (now - lastViewerTouchEnd <= 300 && !hasMoved) {
        const touch = e.changedTouches[0];
        toggleViewerDoubleZoom(touch?.clientX, touch?.clientY);
        lastViewerTouchEnd = 0;
        return;
      }
      lastViewerTouchEnd = hasMoved ? 0 : now;
    });

    viewerViewport.addEventListener('touchcancel', () => {
      clearTimeout(longPressTimer);
      isPanning = false;
      isPinching = false;
      if (isSwipingGallery) {
        isSwipingGallery = false;
        swipeAxis = null;
        swipeDeltaX = 0;
        viewerPanX = 0;
        viewerImg?.classList.remove('dragging');
        updateViewerTransform(true);
      } else {
        viewerImg?.classList.remove('dragging');
      }
    }, { passive: true });
  }

  // 네이티브 <dialog> 닫기(Esc/플랫폼 뒤로가기) 시 줌 상태 초기화 및 이미지 비트맵 해제
  if (viewer) {
    viewer.addEventListener('close', () => {
      if (!isDialogOpen(viewer)) {
        cleanupImageViewerResources();
      }
    });
  }

  // ── IMAGE CONTEXT MENU (Native Popover + ContextMenu & LongPress)
  let ctxMenuUrl: string | null = null;
  let ctxMenuTargetImg: HTMLImageElement | null = null;
  let longPressTimer: any = null;
  let longPressTriggeredAt = 0;
  const ctxMenu = document.getElementById('img-ctx-menu') as (HTMLElement & {
    showPopover?: () => void;
    hidePopover?: () => void;
  }) | null;
  if (ctxMenu) {
    ctxMenu.addEventListener('toggle', (e: Event) => {
      if ((e as Event & { newState?: string }).newState === 'closed') {
        ctxMenuUrl = null;
        ctxMenuTargetImg = null;
      }
    });
  }

  function showImgCtxMenu(x: number, y: number, url: string, sourceImg?: HTMLImageElement | null) {
    if (!ctxMenu) return;
    ctxMenuUrl = url;
    ctxMenuTargetImg = sourceImg || null;
    const menuW = 200, menuH = 110;
    const vw = window.innerWidth, vh = window.innerHeight;
    ctxMenu.style.left = Math.max(8, Math.min(x, vw - menuW - 8)) + 'px';
    ctxMenu.style.top  = Math.max(8, Math.min(y, vh - menuH - 8)) + 'px';
    if (typeof ctxMenu.showPopover === 'function') {
      try {
        if (!ctxMenu.matches(':popover-open')) ctxMenu.showPopover();
        return;
      } catch {}
    }
    ctxMenu.style.display = 'block';
  }
  function hideImgCtxMenu() {
    if (!ctxMenu) return;
    if (typeof ctxMenu.hidePopover === 'function') {
      try {
        if (ctxMenu.matches(':popover-open')) ctxMenu.hidePopover();
      } catch {}
    } else if (ctxMenu.style.display !== 'none') {
      ctxMenu.style.display = 'none';
    }
    ctxMenuUrl = null;
    ctxMenuTargetImg = null;
  }

  // 키보드 좌우 화살표 순환 이동 & 구형 브라우저용 Esc 폴백
  window.addEventListener('keydown', (e: KeyboardEvent) => {
    if (!viewer || !isDialogOpen(viewer)) return;
    if (e.key === 'ArrowLeft' && galleryUrls.length > 1) {
      e.preventDefault();
      stepGallery(-1);
      return;
    }
    if (e.key === 'ArrowRight' && galleryUrls.length > 1) {
      e.preventDefault();
      stepGallery(1);
      return;
    }
    if (e.key === ' ' && galleryUrls.length > 1) {
      e.preventDefault();
      toggleSlideshow();
      return;
    }
    if (e.key === 'Escape' && !(typeof HTMLDialogElement !== 'undefined' && viewer instanceof HTMLDialogElement)) {
      closeImageViewer();
    }
  });

  const ctxView = document.getElementById('img-ctx-view');
  if (ctxView) {
    ctxView.onclick = () => {
      if (ctxMenuTargetImg) {
        openViewerFromElement(ctxMenuTargetImg, 1);
      } else if (ctxMenuUrl) {
        appState.openImageViewer?.(ctxMenuUrl, 1);
      }
      hideImgCtxMenu();
    };
  }

  const ctxCopy = document.getElementById('img-ctx-copy');
  if (ctxCopy) {
    ctxCopy.onclick = () => {
      if (ctxMenuUrl) copyImageToClipboard(ctxMenuUrl);
      hideImgCtxMenu();
    };
  }

  const ctxDownload = document.getElementById('img-ctx-download');
  if (ctxDownload) {
    ctxDownload.onclick = () => {
      if (ctxMenuUrl) downloadImage(ctxMenuUrl);
      hideImgCtxMenu();
    };
  }

  document.addEventListener('click', e => {
    // 모바일 롱프레스 직후 손가락을 뗄 때 발생하는 합성 click으로 메뉴가 즉시 닫히는 현상 방지
    if (Date.now() - longPressTriggeredAt < 450) return;
    if (ctxMenu && !ctxMenu.contains(e.target as Node)) hideImgCtxMenu();
  });
  document.addEventListener('contextmenu', e => {
    if (ctxMenu && !ctxMenu.contains(e.target as Node)) hideImgCtxMenu();
  });

  // 상세 본문 이미지: 컨텍스트 메뉴 / 명시적 확대 버튼 / 터치 더블탭 / PC 클릭 / 롱프레스 (이벤트 위임)
  // 모바일에서 화면을 스크롤하다가 이미지에 살짝 스쳐도 확대되지 않도록,
  // 터치 입력은 [🔍 확대] 버튼 탭 또는 정지 더블탭(또는 롱프레스 메뉴)으로만 뷰어를 엽니다.
  let detailLastTapTime = 0;
  let detailLastTapX = 0;
  let detailLastTapY = 0;
  let detailLastTapImg: HTMLImageElement | null = null;
  let lastDetailTouchAt = 0;

  let detailTouchStartX = 0;
  let detailTouchStartY = 0;
  let detailTouchStartScrollY = 0;
  let detailTouchMoved = false;
  let detailTouchTargetImg: HTMLImageElement | null = null;
  let detailTouchTargetZoomBtn: HTMLElement | null = null;

  let detailMouseDownX = 0;
  let detailMouseDownY = 0;
  let detailMouseDownScrollY = 0;

  const detailContent = document.getElementById('detail-content');
  if (detailContent) {
    // Google Drive 동영상 카드(.video-drive-card) 내부의 썸네일 이미지는 뷰어 대상에서 제외
    const imgOf = (e: Event) => {
      const img = (e.target as HTMLElement).closest('img') as HTMLImageElement | null;
      if (!img || img.closest('.video-drive-card')) return null;
      return img;
    };

    const zoomBtnOf = (e: Event) =>
      (e.target as HTMLElement).closest('.detail-img-zoom-btn') as HTMLElement | null;

    const imgForZoomBtn = (btn: HTMLElement): HTMLImageElement | null => {
      const frame = btn.closest('.detail-img-frame');
      if (!frame) return null;
      const img = frame.querySelector('img') as HTMLImageElement | null;
      if (!img || img.closest('.video-drive-card')) return null;
      return img;
    };

    const pulseZoomButtonHint = (img: HTMLImageElement) => {
      const frame = img.closest('.detail-img-frame');
      const btn = frame?.querySelector('.detail-img-zoom-btn') as HTMLElement | null;
      if (!btn) return;
      btn.classList.remove('pulse-hint');
      void btn.offsetWidth;
      btn.classList.add('pulse-hint');
      setTimeout(() => btn.classList.remove('pulse-hint'), 650);
    };

    detailContent.addEventListener('contextmenu', e => {
      const img = imgOf(e);
      if (!img) return;
      e.preventDefault();
      e.stopPropagation();
      showImgCtxMenu((e as MouseEvent).clientX, (e as MouseEvent).clientY, img.src, img);
    });

    detailContent.addEventListener('mousedown', e => {
      if (e.button !== 0) return;
      detailMouseDownX = e.clientX;
      detailMouseDownY = e.clientY;
      detailMouseDownScrollY = window.scrollY;
    });

    // 본문 이미지 클릭:
    // - [🔍 확대] 버튼은 PC/모바일 모두 명시적 선택이므로 즉시 뷰어 열기
    // - 이미지 본체 클릭은 PC 마우스 정지 클릭에만 열기 (모바일 터치 합성 click은 무시하여 스크롤 오작동 원천 차단)
    detailContent.addEventListener('click', e => {
      if (Date.now() - longPressTriggeredAt < 450) return;

      const zoomBtn = zoomBtnOf(e);
      if (zoomBtn) {
        // 터치 직후 합성 click 중복 실행 방지 (touchend에서 이미 처리됨)
        if (Date.now() - lastDetailTouchAt < 700) return;
        const targetImg = imgForZoomBtn(zoomBtn);
        if (targetImg) {
          e.preventDefault();
          e.stopPropagation();
          openViewerFromElement(targetImg, 1);
        }
        return;
      }

      // 모바일 터치로 발생한 합성 click은 이미지 본체 1회 탭 확대를 차단
      if (Date.now() - lastDetailTouchAt < 700) return;

      const img = imgOf(e);
      if (!img) return;
      const isCleanMouseClick = isIntentionalTap({
        startX: detailMouseDownX,
        startY: detailMouseDownY,
        endX: e.clientX,
        endY: e.clientY,
        startScrollY: detailMouseDownScrollY,
        endScrollY: window.scrollY,
        maxMovePx: 8,
        maxScrollPx: 4,
      });
      if (!isCleanMouseClick) return;
      openViewerFromElement(img, 1);
    });

    // PC 마우스 더블클릭 시 즉시 2배 확대 상태로 열기
    detailContent.addEventListener('dblclick', e => {
      if (Date.now() - lastDetailTouchAt < 700) return;
      const img = imgOf(e);
      if (!img) return;
      e.preventDefault();
      openViewerFromElement(img, 2);
    });

    detailContent.addEventListener('touchstart', e => {
      if (e.touches.length !== 1) {
        clearTimeout(longPressTimer);
        detailTouchMoved = true;
        detailTouchTargetImg = null;
        detailTouchTargetZoomBtn = null;
        return;
      }
      const zoomBtn = zoomBtnOf(e);
      const img = zoomBtn ? imgForZoomBtn(zoomBtn) : imgOf(e);
      if (!img && !zoomBtn) {
        detailTouchTargetImg = null;
        detailTouchTargetZoomBtn = null;
        return;
      }
      const touch = e.touches[0];
      lastDetailTouchAt = Date.now();
      detailTouchStartX = touch.clientX;
      detailTouchStartY = touch.clientY;
      detailTouchStartScrollY = window.scrollY;
      detailTouchMoved = false;
      detailTouchTargetZoomBtn = zoomBtn;
      detailTouchTargetImg = img;

      clearTimeout(longPressTimer);
      if (img && !zoomBtn) {
        longPressTimer = setTimeout(() => {
          if (detailTouchMoved || Math.abs(window.scrollY - detailTouchStartScrollY) > 4) return;
          longPressTriggeredAt = Date.now();
          showImgCtxMenu(touch.clientX, touch.clientY, img.src, img);
        }, 600);
      }
    }, { passive: true });

    detailContent.addEventListener('touchmove', e => {
      if (!detailTouchTargetImg && !detailTouchTargetZoomBtn) return;
      const touch = e.touches[0];
      if (!touch) {
        detailTouchMoved = true;
        clearTimeout(longPressTimer);
        return;
      }
      const moved = !isIntentionalTap({
        startX: detailTouchStartX,
        startY: detailTouchStartY,
        endX: touch.clientX,
        endY: touch.clientY,
        startScrollY: detailTouchStartScrollY,
        endScrollY: window.scrollY,
        maxMovePx: detailTouchTargetZoomBtn ? 12 : 10,
        maxScrollPx: detailTouchTargetZoomBtn ? 6 : 4,
      });
      if (moved) {
        detailTouchMoved = true;
        clearTimeout(longPressTimer);
      }
    }, { passive: true });

    detailContent.addEventListener('touchend', e => {
      clearTimeout(longPressTimer);
      lastDetailTouchAt = Date.now();
      if (Date.now() - longPressTriggeredAt < 450) {
        if (e.cancelable) e.preventDefault();
        detailTouchTargetImg = null;
        detailTouchTargetZoomBtn = null;
        return;
      }

      const targetZoomBtn = detailTouchTargetZoomBtn;
      const targetImg = detailTouchTargetImg;
      const wasMoved = detailTouchMoved;
      detailTouchTargetZoomBtn = null;
      detailTouchTargetImg = null;
      detailTouchMoved = false;

      if (!targetImg && !targetZoomBtn) return;
      const touch = e.changedTouches[0];
      if (!touch) return;

      const isCleanTap = !wasMoved && isIntentionalTap({
        startX: detailTouchStartX,
        startY: detailTouchStartY,
        endX: touch.clientX,
        endY: touch.clientY,
        startScrollY: detailTouchStartScrollY,
        endScrollY: window.scrollY,
        maxMovePx: targetZoomBtn ? 12 : 10,
        maxScrollPx: targetZoomBtn ? 6 : 4,
      });

      if (!isCleanTap) {
        // 스크롤/드래그였으므로 더블탭 상태 초기화 후 즉시 종료
        detailLastTapTime = 0;
        detailLastTapImg = null;
        return;
      }

      // 1) 명시적 [🔍 확대] 버튼을 정지 탭한 경우 즉시 뷰어 열기
      if (targetZoomBtn && targetImg) {
        if (e.cancelable) e.preventDefault();
        detailLastTapTime = 0;
        detailLastTapImg = null;
        openViewerFromElement(targetImg, 1);
        return;
      }

      // 2) 이미지 본체를 정지 탭한 경우: 의도적 더블탭일 때만 뷰어 열기 (1회 탭은 확대 버튼 강조만 표시)
      if (targetImg) {
        const now = Date.now();
        const isDoubleTap =
          detailLastTapImg === targetImg &&
          isIntentionalDoubleTap({
            prevTime: detailLastTapTime,
            currTime: now,
            prevX: detailLastTapX,
            prevY: detailLastTapY,
            currX: touch.clientX,
            currY: touch.clientY,
          });
        if (isDoubleTap) {
          if (e.cancelable) e.preventDefault();
          detailLastTapTime = 0;
          detailLastTapImg = null;
          openViewerFromElement(targetImg, 1);
        } else {
          detailLastTapTime = now;
          detailLastTapX = touch.clientX;
          detailLastTapY = touch.clientY;
          detailLastTapImg = targetImg;
          pulseZoomButtonHint(targetImg);
        }
      }
    });

    detailContent.addEventListener('touchcancel', () => {
      clearTimeout(longPressTimer);
      detailTouchMoved = true;
      detailTouchTargetImg = null;
      detailTouchTargetZoomBtn = null;
    }, { passive: true });
  }

  // 이미지 뷰어 내부 롱프레스 / 우클릭 (현재 보고 있는 이미지 기준 다운로드 메뉴)
  if (viewerImg) {
    let viewerLongPressStartX = 0;
    let viewerLongPressStartY = 0;
    const currentUrl = () => viewerDownloadBtn ? viewerDownloadBtn.dataset.url : null;

    viewerImg.addEventListener('contextmenu', e => {
      e.preventDefault();
      e.stopPropagation();
      const url = currentUrl();
      if (url) showImgCtxMenu((e as MouseEvent).clientX, (e as MouseEvent).clientY, url);
    });
    viewerImg.addEventListener('touchstart', e => {
      if (e.touches.length !== 1) return;
      const touch = e.touches[0];
      viewerLongPressStartX = touch.clientX;
      viewerLongPressStartY = touch.clientY;
      clearTimeout(longPressTimer);
      longPressTimer = setTimeout(() => {
        if (!isDialogOpen(viewer)) return;
        const url = currentUrl();
        if (url && !hasMoved) {
          longPressTriggeredAt = Date.now();
          showImgCtxMenu(touch.clientX, touch.clientY, url);
        }
      }, 600);
    }, { passive: true });
    viewerImg.addEventListener('touchend', () => clearTimeout(longPressTimer), { passive: true });
    viewerImg.addEventListener('touchmove', e => {
      const touch = e.touches[0];
      if (!touch) {
        clearTimeout(longPressTimer);
        return;
      }
      if (Math.abs(touch.clientX - viewerLongPressStartX) > 8 || Math.abs(touch.clientY - viewerLongPressStartY) > 8) {
        clearTimeout(longPressTimer);
      }
    }, { passive: true });
  }
}
