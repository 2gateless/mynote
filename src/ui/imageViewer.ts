// ── 이미지 뷰어 / 순환 갤러리 스와이프 / 이미지 컨텍스트 메뉴 모듈
// (다중 이미지 좌우 스와이프 및 무한 순환 / 2배 더블클릭 확대 / 팬 이동 / 휠 줌 / 롱프레스 메뉴 / 다운로드)
import { appState } from '../state';
import { showToast } from '../utils/toast';
import { openDialog, closeDialog, isDialogOpen } from './dom';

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

let imageModPromise: Promise<typeof import('../utils/image')> | null = null;
function getImageMod() {
  if (!imageModPromise) {
    imageModPromise = import('../utils/image').catch(err => {
      imageModPromise = null;
      throw err;
    });
  }
  return imageModPromise;
}

// 뷰어 열림 중 미리 받아둔 이미지 Blob 및 클립보드용 PNG 캐시 (버튼 클릭 시 네트워크 대기 0ms -> 모바일 User Activation 만료 방지)
const viewerBlobCache = new Map<string, Blob>();
const viewerBlobInflight = new Map<string, Promise<Blob>>();
const viewerPngCache = new Map<string, Blob>();
const blobFetchFailedUrls = new Set<string>();
const attachmentReadyUrls = new Set<string>();
let isDownloadBusy = false;
let isCopyBusy = false;

function isIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /iPad|iPhone|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function isAndroidDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Android/i.test(navigator.userAgent || '');
}

function isMobileDevice(): boolean {
  return isIosDevice() || isAndroidDevice();
}

function isStandalonePwa(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(
    window.matchMedia?.('(display-mode: standalone)').matches ||
    (navigator as any).standalone === true
  );
}

function inferImageExt(url: string, mimeType?: string): string {
  const m = (mimeType || '').toLowerCase();
  if (m.includes('png')) return 'png';
  if (m.includes('gif')) return 'gif';
  if (m.includes('webp')) return 'webp';
  if (m.includes('heic')) return 'heic';
  if (m.includes('heif')) return 'heif';
  if (m.includes('jpeg') || m.includes('jpg')) return 'jpg';
  const clean = url.split('?')[0].toLowerCase();
  if (clean.endsWith('.png')) return 'png';
  if (clean.endsWith('.gif')) return 'gif';
  if (clean.endsWith('.webp')) return 'webp';
  return 'jpg';
}

function makeDownloadFileName(url: string, mimeType?: string): string {
  const ext = inferImageExt(url, mimeType);
  return `mynote_image_${Date.now()}.${ext}`;
}

function mimeFromExt(ext: string): string {
  if (ext === 'png') return 'image/png';
  if (ext === 'gif') return 'image/gif';
  if (ext === 'webp') return 'image/webp';
  return 'image/jpeg';
}

function rememberViewerBlob(url: string, blob: Blob) {
  if (!url || blob.size === 0) return;
  if (viewerBlobCache.has(url)) viewerBlobCache.delete(url);
  viewerBlobCache.set(url, blob);
  if (viewerBlobCache.size > 4) {
    const oldest = viewerBlobCache.keys().next().value;
    if (oldest) viewerBlobCache.delete(oldest);
  }
}

async function getOrFetchViewerBlob(url: string): Promise<Blob> {
  const cached = viewerBlobCache.get(url);
  if (cached) return cached;
  const inflight = viewerBlobInflight.get(url);
  if (inflight) return inflight;

  const p = (async () => {
    const imgMod = await getImageMod();
    try {
      const blob = await imgMod.fetchImageBlobSafe(url);
      blobFetchFailedUrls.delete(url);
      rememberViewerBlob(url, blob);
      return blob;
    } catch (err) {
      blobFetchFailedUrls.add(url);
      throw err;
    }
  })();

  viewerBlobInflight.set(url, p);
  try {
    return await p;
  } finally {
    viewerBlobInflight.delete(url);
  }
}

function prefetchViewerAssetForSave(url: string) {
  if (!url) return;
  if (!viewerBlobCache.has(url) && !viewerBlobInflight.has(url) && !blobFetchFailedUrls.has(url)) {
    getOrFetchViewerBlob(url)
      .then(blob => {
        // 클립보드 복사 클릭 시 0ms 즉시 실행되도록 PNG 변환도 백그라운드에서 선행 준비
        if (!viewerPngCache.has(url)) {
          convertBlobToPngBlob(blob)
            .then(png => rememberViewerPng(url, png))
            .catch(() => {});
        }
      })
      .catch(() => {});
  }
  // 모바일 Android PWA에서 직접 다운로드 시에도 인라인 열림 없이 즉시 파일로 저장되도록 메타데이터 선행 준비
  if (isAndroidDevice() && !attachmentReadyUrls.has(url)) {
    getImageMod()
      .then(async m => {
        if (!m.isFirebaseStorageUrl(url)) return;
        const ok = await m.ensureStorageAttachmentMetadata(url, makeDownloadFileName(url));
        if (ok) attachmentReadyUrls.add(url);
      })
      .catch(() => {});
  }
}

function triggerAnchorDownload(href: string, fileName: string, revokeObjectUrlAfterMs = 0) {
  const a = document.createElement('a');
  a.href = href;
  a.download = fileName;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    if (a.parentNode) a.parentNode.removeChild(a);
  }, 300);
  if (revokeObjectUrlAfterMs > 0) {
    // 모바일 다운로드 매니저 인계 및 중복 파일 확인 창 대기 시간을 위해 충분히 길게(60초) 유지
    setTimeout(() => URL.revokeObjectURL(href), revokeObjectUrlAfterMs);
  }
}

function rememberViewerPng(url: string, pngBlob: Blob) {
  if (!url || pngBlob.size === 0) return;
  if (viewerPngCache.has(url)) viewerPngCache.delete(url);
  viewerPngCache.set(url, pngBlob);
  if (viewerPngCache.size > 3) {
    const oldest = viewerPngCache.keys().next().value;
    if (oldest) viewerPngCache.delete(oldest);
  }
}

/**
 * 클립보드 표준 이미지 MIME(image/png)으로 안전하게 변환합니다.
 * - 이미 PNG이면 재인코딩 없이 그대로 반환합니다.
 * - 초고화소 이미지는 모바일 클립보드 용량·메모리 보호를 위해 최대 2048px로 축소 후 캔버스를 즉시 해제합니다.
 */
async function convertBlobToPngBlob(blob: Blob): Promise<Blob> {
  if (blob.type === 'image/png' && blob.size > 0) return blob;

  const MAX_CLIPBOARD_DIM = 2048;
  let source: CanvasImageSource | null = null;
  let srcW = 0;
  let srcH = 0;
  let cleanup = () => {};

  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(blob);
      source = bmp;
      srcW = bmp.width;
      srcH = bmp.height;
      cleanup = () => bmp.close();
    } catch {
      // 아래 <img> 폴백으로 진행
    }
  }

  if (!source) {
    const objUrl = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((res, rej) => {
        const el = new Image();
        el.onload = () => res(el);
        el.onerror = () => rej(new Error('이미지 디코딩 실패'));
        el.src = objUrl;
      });
      source = img;
      srcW = img.naturalWidth;
      srcH = img.naturalHeight;
      cleanup = () => URL.revokeObjectURL(objUrl);
    } catch (err) {
      URL.revokeObjectURL(objUrl);
      throw err;
    }
  }

  const canvas = document.createElement('canvas');
  try {
    const ratio = Math.min(1, MAX_CLIPBOARD_DIM / Math.max(1, srcW, srcH));
    canvas.width = Math.max(1, Math.round(srcW * ratio));
    canvas.height = Math.max(1, Math.round(srcH * ratio));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('캔버스 생성 실패');
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    const png = await new Promise<Blob>((res, rej) => {
      canvas.toBlob(b => (b && b.size > 0 ? res(b) : rej(new Error('PNG 변환 실패'))), 'image/png');
    });
    return png;
  } finally {
    cleanup();
    canvas.width = 0;
    canvas.height = 0;
  }
}

async function getOrCreateViewerPngBlob(url: string): Promise<Blob> {
  const cachedPng = viewerPngCache.get(url);
  if (cachedPng) return cachedPng;
  const rawBlob = viewerBlobCache.get(url) || await getOrFetchViewerBlob(url);
  const pngBlob = await convertBlobToPngBlob(rawBlob);
  rememberViewerPng(url, pngBlob);
  return pngBlob;
}

/**
 * 이미지 바이너리(PNG)를 직접 가져올 수 없는 환경(예: Storage CORS 미설정)에서
 * User Activation이 살아있는 상태로 즉시 HTML 이미지 + 링크를 클립보드에 복사합니다.
 */
async function copyFallbackHtmlOrUrl(url: string): Promise<boolean> {
  const safeUrl = url.replace(/"/g, '&quot;');
  if (
    typeof navigator !== 'undefined' &&
    Boolean(navigator.clipboard?.write) &&
    typeof ClipboardItem !== 'undefined'
  ) {
    try {
      const htmlBlob = new Blob([`<img src="${safeUrl}" alt="MyNote 이미지">`], { type: 'text/html' });
      const textBlob = new Blob([url], { type: 'text/plain' });
      await navigator.clipboard.write([
        new ClipboardItem({ 'text/html': htmlBlob, 'text/plain': textBlob }),
      ]);
      showToast('이미지 링크가 복사되었어요 📋 (붙여넣기 가능)');
      return true;
    } catch {
      // 아래 writeText 폴백으로 진행
    }
  }

  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(url);
      showToast('이미지 링크가 복사되었어요 📋 (붙여넣기 가능)');
      return true;
    } catch {
      // 아래 execCommand 폴백으로 진행
    }
  }

  try {
    const ta = document.createElement('textarea');
    ta.value = url;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, url.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    if (ok) {
      showToast('이미지 링크가 복사되었어요 📋');
      return true;
    }
  } catch {
    // 최종 실패
  }
  return false;
}

/**
 * 현재 이미지를 시스템 클립보드에 PNG 이미지로 복사하여 카카오톡·문자·이메일 등 다른 앱에 바로 붙여넣을 수 있게 합니다.
 * - 선행 준비된 PNG 캐시가 있으면 0ms 즉시 복사하고, 없으면 Promise-in-ClipboardItem으로 User Activation을 유지합니다.
 * - CORS 미설정 등으로 바이너리 조회가 이미 차단된 경우 대기 없이 즉시 HTML/링크 복사로 폴백합니다.
 */
export async function copyImageToClipboard(url: string): Promise<boolean> {
  if (!url || isCopyBusy) return false;
  isCopyBusy = true;

  const copyBtn = document.getElementById('img-viewer-copy') as HTMLButtonElement | null;
  if (copyBtn) copyBtn.disabled = true;

  try {
    const hasClipboardWrite =
      typeof navigator !== 'undefined' &&
      Boolean(navigator.clipboard?.write) &&
      typeof ClipboardItem !== 'undefined';

    // 프리페치에서 이미 CORS 등으로 바이너리 읽기가 실패한 URL이면 15초 빙빙 돌지 않고 즉시 폴백 실행
    if (hasClipboardWrite && !blobFetchFailedUrls.has(url)) {
      const readyPng = viewerPngCache.get(url);
      if (readyPng) {
        try {
          await navigator.clipboard.write([
            new ClipboardItem({ 'image/png': readyPng }),
          ]);
          showToast('이미지가 복사되었어요! 다른 앱에 붙여넣기 하세요 📋');
          return true;
        } catch {
          // 아래 폴백으로 진행
        }
      } else {
        // 1차: Promise 기반 ClipboardItem (iOS Safari / 모바일 Chrome User Activation 유지)
        let pngBlobResult: Blob | null = null;
        const pngPromise = getOrCreateViewerPngBlob(url).then(b => {
          pngBlobResult = b;
          return b;
        });
        pngPromise.catch(() => {});
        try {
          await navigator.clipboard.write([
            new ClipboardItem({ 'image/png': pngPromise }),
          ]);
          showToast('이미지가 복사되었어요! 다른 앱에 붙여넣기 하세요 📋');
          return true;
        } catch {
          // pngPromise 자체가 성공했는데 브라우저가 Promise-in-ClipboardItem만 미지원한 경우에만 완성 Blob 재시도
          if (pngBlobResult) {
            try {
              await navigator.clipboard.write([
                new ClipboardItem({ 'image/png': pngBlobResult }),
              ]);
              showToast('이미지가 복사되었어요! 다른 앱에 붙여넣기 하세요 📋');
              return true;
            } catch {
              // 아래 링크 폴백으로 진행
            }
          }
        }
      }
    }

    const fallbackOk = await copyFallbackHtmlOrUrl(url);
    if (fallbackOk) return true;

    showToast('복사에 실패했어요. 이미지를 길게 눌러 복사해 보세요');
    return false;
  } catch {
    showToast('복사에 실패했어요. 잠시 후 다시 시도해 주세요');
    return false;
  } finally {
    isCopyBusy = false;
    if (copyBtn) copyBtn.disabled = false;
  }
}

export async function shareImageFile(url: string): Promise<boolean> {
  if (!url || typeof navigator === 'undefined' || typeof navigator.share !== 'function') {
    return false;
  }
  try {
    const blob = viewerBlobCache.get(url) || await getOrFetchViewerBlob(url);
    const fileName = makeDownloadFileName(url, blob.type);
    const mime = blob.type || mimeFromExt(inferImageExt(url));
    const file = new File([blob], fileName, { type: mime });
    if (typeof navigator.canShare !== 'function' || navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: 'MyNote 이미지' });
      return true;
    }
  } catch (e: any) {
    if (e?.name === 'AbortError') {
      // 사용자가 공유/저장 시트를 스스로 닫은 경우 정상 종료로 간주
      return true;
    }
  }
  // 파일 직접 공유가 실패/미지원인 경우 URL 공유 시트로 폴백
  try {
    await navigator.share({ title: 'MyNote 이미지', url });
    return true;
  } catch (e: any) {
    if (e?.name === 'AbortError') return true;
    return false;
  }
}

export async function downloadImage(url: string) {
  if (!url || isDownloadBusy) return;
  isDownloadBusy = true;

  const dlBtn = document.getElementById('img-viewer-download') as HTMLButtonElement | null;
  if (dlBtn) dlBtn.disabled = true;

  try {
    // 1) iOS(아이폰/아이패드): <a download>는 사진첩(갤러리)에 저장되지 않으므로 네이티브 공유 시트('이미지 저장') 우선 실행
    if (isIosDevice() && typeof navigator.share === 'function') {
      const shared = await shareImageFile(url);
      if (shared) return;
    }

    // 2) Android 홈 화면 설치 PWA(Standalone): blob: 스킴이 시스템 DownloadManager에서 차단되는 기기 대응
    if (isAndroidDevice() && isStandalonePwa()) {
      const imgMod = await getImageMod();
      if (imgMod.isFirebaseStorageUrl(url)) {
        const fileName = makeDownloadFileName(url, viewerBlobCache.get(url)?.type);
        let ready = attachmentReadyUrls.has(url);
        if (!ready) {
          showToast('이미지 저장 준비 중...');
          ready = await imgMod.ensureStorageAttachmentMetadata(url, fileName);
          if (ready) attachmentReadyUrls.add(url);
        }
        if (ready) {
          triggerAnchorDownload(url, fileName, 0);
          showToast('다운로드 폴더(갤러리)에 이미지를 저장하고 있어요 ⬇️');
          return;
        }
      }
    }

    // 3) 표준 CORS-안전 Blob 다운로드 (선행 캐시 히트 시 0ms 즉시 실행, 60초간 ObjectURL 유지)
    if (!viewerBlobCache.has(url)) {
      showToast('이미지 저장 중...');
    }
    const blob = viewerBlobCache.get(url) || await getOrFetchViewerBlob(url);
    const fileName = makeDownloadFileName(url, blob.type);
    const blobUrl = URL.createObjectURL(blob);
    triggerAnchorDownload(blobUrl, fileName, 60000);
    showToast('이미지가 저장되었어요 ✅');
  } catch (e) {
    // 4) Blob 추출 실패 시 모바일 친화 폴백: 공유 시트 시도 후 새 창 열기
    if (isMobileDevice()) {
      const shared = await shareImageFile(url);
      if (shared) return;
    }
    const a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    showToast('열린 화면에서 이미지를 길게 눌러 저장하세요');
  } finally {
    isDownloadBusy = false;
    if (dlBtn) dlBtn.disabled = false;
  }
}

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
  const viewerCloseBtn = document.getElementById('img-viewer-close');
  const viewerCopyBtn = document.getElementById('img-viewer-copy') as HTMLButtonElement | null;
  const viewerDownloadBtn = document.getElementById('img-viewer-download') as HTMLButtonElement | null;
  const viewerShareBtn = document.getElementById('img-viewer-share') as HTMLButtonElement | null;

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
    }
  }

  function syncGalleryControlsUI() {
    const total = galleryUrls.length;
    const hasMulti = total > 1;
    if (viewerCounter) {
      viewerCounter.style.display = hasMulti ? 'block' : 'none';
      if (hasMulti) {
        viewerCounter.textContent = `${galleryIndex + 1} / ${total}`;
      }
    }
    if (viewerPrevBtn) viewerPrevBtn.style.display = hasMulti ? 'flex' : 'none';
    if (viewerNextBtn) viewerNextBtn.style.display = hasMulti ? 'flex' : 'none';
    if (viewerHint) {
      viewerHint.textContent = hasMulti
        ? '💡 좌우로 쓸어 넘기기 · 더블클릭 2배 확대'
        : '💡 더블클릭하면 2배 확대 · 드래그로 이동';
    }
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
  function stepGallery(delta: 1 | -1) {
    const total = galleryUrls.length;
    if (!viewerImg || total <= 1) return;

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
      requestAnimationFrame(() => {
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

  function cleanupImageViewerResources() {
    isPanning = false;
    isPinching = false;
    isSwipingGallery = false;
    swipeAxis = null;
    viewerBlobCache.clear();
    viewerPngCache.clear();
    blobFetchFailedUrls.clear();
    attachmentReadyUrls.clear();
    // 뷰어 닫힘 시 디코딩된 고해상도 이미지 비트맵 GPU/RAM 점유를 즉시 반환
    if (viewerImg) {
      viewerImg.removeAttribute('src');
    }
    if (preloadNextImg) preloadNextImg.removeAttribute('src');
    if (preloadPrevImg) preloadPrevImg.removeAttribute('src');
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
      lastViewerTouchEnd = now;
    });

    viewerViewport.addEventListener('touchcancel', () => {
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
      cleanupImageViewerResources();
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
