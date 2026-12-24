// ── 이미지 뷰어 에셋 캐시 · PNG 변환 · 클립보드 복사 · 공유 · 다운로드 모듈 ──
import { showToast } from '../utils/toast';
import { logIgnoredError } from '../utils/logger';
import { escHtml } from '../utils/formatter';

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
const viewerPngInflight = new Map<string, Promise<Blob>>();
const blobFetchFailedUrls = new Set<string>();
const attachmentReadyUrls = new Set<string>();
let viewerCacheEpoch = 0;
let isDownloadBusy = false;
let isCopyBusy = false;

function isAbortErr(err: unknown): boolean {
  return err instanceof Error ? err.name === 'AbortError' : (typeof err === 'object' && err !== null && 'name' in err && (err as { name?: unknown }).name === 'AbortError');
}

export function clearViewerAssetCaches(): void {
  viewerCacheEpoch++;
  viewerBlobCache.clear();
  viewerBlobInflight.clear();
  viewerPngCache.clear();
  viewerPngInflight.clear();
  blobFetchFailedUrls.clear();
  attachmentReadyUrls.clear();
}

export function isIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /iPad|iPhone|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

export function isAndroidDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Android/i.test(navigator.userAgent || '');
}

export function isMobileDevice(): boolean {
  return isIosDevice() || isAndroidDevice();
}

export function isStandalonePwa(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(
    window.matchMedia?.('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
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

async function getOrFetchViewerBlob(url: string, epoch = viewerCacheEpoch): Promise<Blob> {
  const cached = viewerBlobCache.get(url);
  if (cached) return cached;
  const inflight = viewerBlobInflight.get(url);
  if (inflight) return inflight;

  const p = (async () => {
    const imgMod = await getImageMod();
    try {
      const blob = await imgMod.fetchImageBlobSafe(url);
      if (epoch === viewerCacheEpoch) {
        blobFetchFailedUrls.delete(url);
        rememberViewerBlob(url, blob);
      }
      return blob;
    } catch (err) {
      if (epoch === viewerCacheEpoch) {
        blobFetchFailedUrls.add(url);
      }
      throw err;
    }
  })();

  viewerBlobInflight.set(url, p);
  try {
    return await p;
  } finally {
    if (viewerBlobInflight.get(url) === p) {
      viewerBlobInflight.delete(url);
    }
  }
}

export function prefetchViewerAssetForSave(url: string) {
  if (!url) return;
  const epoch = viewerCacheEpoch;
  if (!viewerBlobCache.has(url) && !viewerBlobInflight.has(url) && !blobFetchFailedUrls.has(url)) {
    getOrFetchViewerBlob(url, epoch)
      .then(() => {
        if (epoch !== viewerCacheEpoch) return;
        if (!viewerPngCache.has(url) && !viewerPngInflight.has(url)) {
          getOrCreateViewerPngBlob(url, epoch)
            .catch(err => logIgnoredError('viewerPngPrefetch', err));
        }
      })
      .catch(err => logIgnoredError('viewerBlobPrefetch', err));
  }
  if (isAndroidDevice() && isStandalonePwa() && !attachmentReadyUrls.has(url)) {
    getImageMod()
      .then(async m => {
        if (epoch !== viewerCacheEpoch || !m.isFirebaseStorageUrl(url)) return;
        const ok = await m.ensureStorageAttachmentMetadata(url, makeDownloadFileName(url));
        if (ok && epoch === viewerCacheEpoch) attachmentReadyUrls.add(url);
      })
      .catch(err => logIgnoredError('viewerAttachmentMeta', err));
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

/** 클립보드 표준 이미지 MIME(image/png)으로 안전하게 변환합니다. */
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
      cleanup = () => {
        img.onload = null;
        img.onerror = null;
        img.removeAttribute('src');
        URL.revokeObjectURL(objUrl);
      };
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
    return await new Promise<Blob>((res, rej) => {
      canvas.toBlob(b => (b && b.size > 0 ? res(b) : rej(new Error('PNG 변환 실패'))), 'image/png');
    });
  } finally {
    cleanup();
    canvas.width = 0;
    canvas.height = 0;
  }
}

async function getOrCreateViewerPngBlob(url: string, epoch = viewerCacheEpoch): Promise<Blob> {
  const cachedPng = viewerPngCache.get(url);
  if (cachedPng) return cachedPng;
  const inflight = viewerPngInflight.get(url);
  if (inflight) return inflight;

  const p = (async () => {
    const rawBlob = viewerBlobCache.get(url) || await getOrFetchViewerBlob(url, epoch);
    if (epoch !== viewerCacheEpoch) throw new Error('뷰어가 닫혔습니다.');
    const pngBlob = await convertBlobToPngBlob(rawBlob);
    if (epoch === viewerCacheEpoch) {
      rememberViewerPng(url, pngBlob);
    }
    return pngBlob;
  })();

  viewerPngInflight.set(url, p);
  try {
    return await p;
  } finally {
    if (viewerPngInflight.get(url) === p) {
      viewerPngInflight.delete(url);
    }
  }
}

async function copyFallbackHtmlOrUrl(url: string): Promise<boolean> {
  const isSafeImgScheme = /^(?:https?:\/\/|data:image\/)/i.test(url);
  const safeUrl = escHtml(url);
  if (
    isSafeImgScheme &&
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
  } catch (err) {
    logIgnoredError('copyFallbackExecCommand', err);
  }
  return false;
}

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

    if (hasClipboardWrite) {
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
  } catch (err) {
    logIgnoredError('copyImageToClipboard', err);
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
  if (!blobFetchFailedUrls.has(url)) {
    try {
      const blob = viewerBlobCache.get(url) || await getOrFetchViewerBlob(url);
      const fileName = makeDownloadFileName(url, blob.type);
      const mime = blob.type || mimeFromExt(inferImageExt(url));
      const file = new File([blob], fileName, { type: mime });
      if (typeof navigator.canShare !== 'function' || navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: 'MyNote 이미지' });
        return true;
      }
    } catch (err) {
      if (isAbortErr(err)) return true;
    }
  }
  try {
    await navigator.share({ title: 'MyNote 이미지', url });
    return true;
  } catch (err) {
    if (isAbortErr(err)) return true;
    return false;
  }
}

export async function downloadImage(url: string) {
  if (!url || isDownloadBusy) return;
  isDownloadBusy = true;

  const dlBtn = document.getElementById('img-viewer-download') as HTMLButtonElement | null;
  if (dlBtn) dlBtn.disabled = true;

  try {
    if (isIosDevice() && typeof navigator.share === 'function') {
      const shared = await shareImageFile(url);
      if (shared) return;
    }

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

    if (!viewerBlobCache.has(url)) {
      showToast('이미지 저장 중...');
    }
    const blob = viewerBlobCache.get(url) || await getOrFetchViewerBlob(url);
    const fileName = makeDownloadFileName(url, blob.type);
    const blobUrl = URL.createObjectURL(blob);
    triggerAnchorDownload(blobUrl, fileName, 60000);
    showToast('이미지가 저장되었어요 ✅');
  } catch {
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
