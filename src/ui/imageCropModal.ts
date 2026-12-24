// ── 카메라 촬영 및 문서 이미지 다듬기(자동 트림 · 직접 자르기 · 회전 · 선명화) 지연 로딩 모듈
// 메모리 관리 원칙:
// 1. 사용 시에만 동적 import()로 로드됩니다.
// 2. 고화소(12MP~50MP) 카메라 원본은 디코딩 직후 단일 작업 캔버스(최대 2400px)로 축소하고 원본 비트맵을 즉시 close()합니다.
// 3. 크롭 핸들 드래그 중에는 캔버스 재드로잉 없이 CSS 퍼센트 좌표만 갱신하여 60fps 반응성을 유지합니다.
// 4. 확인/취소/닫기 시 모든 캔버스의 width=0, height=0을 호출해 GPU·RAM 텍스처 버퍼를 즉시 반환합니다.

import { $, openDialog, closeDialog, isDialogOpen } from './dom';
import { showToast } from '../utils/toast';
import { snapshotImageInputToBlob } from '../utils/imageFileReader';

const MAX_WORK_DIM = 2400;
const MAX_PREVIEW_DIM = 960;
const DETECT_MAX_DIM = 300;
const MIN_CROP_FRAC = 0.08;

interface CropRect {
  x: number; // 0..1
  y: number; // 0..1
  w: number; // 0..1
  h: number; // 0..1
}

type DragMode = 'move' | 'nw' | 'ne' | 'sw' | 'se' | 'n' | 's' | 'w' | 'e';

let isInitialized = false;
let workCanvas: HTMLCanvasElement | null = null;
let enhanceDocMode = false;
let ocrExtractMode = false;
let lastConfirmedOcrRequest = false;
let cropRect: CropRect = { x: 0, y: 0, w: 1, h: 1 };
let pendingResolve: ((blob: Blob | null) => void) | null = null;
let isExporting = false;
let dragRafId = 0;
let cropSessionToken = 0;
let resetActiveCropDrag: (() => void) | null = null;

function releaseCanvas(canvas: HTMLCanvasElement | null) {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

function withTimeout<T>(promise: Promise<T>, ms: number, errorMsg: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(errorMsg)), ms);
    promise.then(
      val => { clearTimeout(timer); resolve(val); },
      err => { clearTimeout(timer); reject(err); }
    );
  });
}

async function decodeToWorkingCanvas(input: File | Blob): Promise<HTMLCanvasElement> {
  // 이미 스냅샷된 인메모리 Blob이면 중복 arrayBuffer 복사 없이 즉시 사용하고, File이면 안전하게 스냅샷 획득
  const blob = await snapshotImageInputToBlob(input);

  let source: CanvasImageSource | null = null;
  let srcW = 0;
  let srcH = 0;
  let cleanupSource = () => {};

  if ('createImageBitmap' in window) {
    try {
      const bmp = await withTimeout(
        createImageBitmap(blob, { imageOrientation: 'from-image' } as ImageBitmapOptions),
        8000,
        '비트맵 디코딩 시간 초과'
      );
      source = bmp;
      srcW = bmp.width;
      srcH = bmp.height;
      cleanupSource = () => bmp.close();
    } catch {
      try {
        const bmp = await withTimeout(createImageBitmap(blob), 8000, '비트맵 디코딩 시간 초과');
        source = bmp;
        srcW = bmp.width;
        srcH = bmp.height;
        cleanupSource = () => bmp.close();
      } catch {
        // 아래 HTMLImageElement 폴백으로 진행
      }
    }
  }

  if (!source) {
    const objUrl = URL.createObjectURL(blob);
    try {
      const img = await withTimeout(
        new Promise<HTMLImageElement>((res, rej) => {
          const el = new Image();
          el.onload = () => res(el);
          el.onerror = () => rej(new Error('사진 디코딩 실패'));
          el.src = objUrl;
        }),
        10000,
        '사진 로딩 시간 초과'
      );
      source = img;
      srcW = img.naturalWidth;
      srcH = img.naturalHeight;
      cleanupSource = () => URL.revokeObjectURL(objUrl);
    } catch (err) {
      URL.revokeObjectURL(objUrl);
      throw err;
    }
  }

  try {
    const ratio = Math.min(1, MAX_WORK_DIM / Math.max(1, srcW, srcH));
    const targetW = Math.max(1, Math.round(srcW * ratio));
    const targetH = Math.max(1, Math.round(srcH * ratio));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('캔버스 컨텍스트를 생성할 수 없습니다.');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, targetW, targetH);
    return canvas;
  } finally {
    // 12MP~50MP 원본 비트맵 메모리를 즉시 해제
    cleanupSource();
  }
}

// 문서 가독성 향상 LUT (어두운 글씨는 또렷하게, 종이 배경 그림자는 밝게 보정)
let scanLut: Uint8Array | null = null;
function getScanLut(): Uint8Array {
  if (scanLut) return scanLut;
  const lut = new Uint8Array(256);
  const blackPoint = 52;
  const whitePoint = 206;
  const span = whitePoint - blackPoint;
  for (let i = 0; i < 256; i++) {
    if (i <= blackPoint) {
      lut[i] = Math.round((i / blackPoint) * 24);
    } else if (i >= whitePoint) {
      lut[i] = 255;
    } else {
      const norm = (i - blackPoint) / span;
      // 완만한 S-커브로 종이 배경 톤 정리
      const curved = norm * norm * (3 - 2 * norm);
      lut[i] = Math.min(255, Math.max(0, Math.round(24 + curved * 231)));
    }
  }
  scanLut = lut;
  return lut;
}

function applyDocumentScanEnhancement(ctx: CanvasRenderingContext2D, w: number, h: number) {
  const imgData = ctx.getImageData(0, 0, w, h);
  const data = imgData.data;
  const lut = getScanLut();
  for (let i = 0; i < data.length; i += 4) {
    // 채도가 낮은 종이/글씨 영역은 대비를 높이고, 컬러 도장·형광펜 색감은 자연스럽게 유지
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
    const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
    if (maxC - minC < 42) {
      const lum = (r * 77 + g * 150 + b * 29) >> 8;
      const v = lut[lum];
      data[i] = v;
      data[i + 1] = v;
      data[i + 2] = v;
    } else {
      data[i] = lut[r];
      data[i + 1] = lut[g];
      data[i + 2] = lut[b];
    }
  }
  ctx.putImageData(imgData, 0, 0);
}

/**
 * 저해상도(최대 300px) 썸네일에서 종이문서 경계를 고속 탐색합니다 (< 3ms, 탐색 직후 캔버스 즉시 해제).
 */
export function detectDocumentBounds(source: HTMLCanvasElement): CropRect | null {
  if (!source.width || !source.height) return null;
  const scale = Math.min(1, DETECT_MAX_DIM / Math.max(source.width, source.height));
  const w = Math.max(24, Math.round(source.width * scale));
  const h = Math.max(24, Math.round(source.height * scale));

  const thumb = document.createElement('canvas');
  thumb.width = w;
  thumb.height = h;
  try {
    const ctx = thumb.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(source, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;

    // 1) 외곽 테두리(상하좌우 3% 스트립) 픽셀 샘플링으로 책상/배경 대표 색상 추정
    const borderSamplesR: number[] = [];
    const borderSamplesG: number[] = [];
    const borderSamplesB: number[] = [];
    const stripX = Math.max(2, Math.round(w * 0.035));
    const stripY = Math.max(2, Math.round(h * 0.035));

    for (let y = 0; y < h; y += 2) {
      for (let x = 0; x < w; x += 2) {
        if (x < stripX || x >= w - stripX || y < stripY || y >= h - stripY) {
          const idx = (y * w + x) * 4;
          borderSamplesR.push(data[idx]);
          borderSamplesG.push(data[idx + 1]);
          borderSamplesB.push(data[idx + 2]);
        }
      }
    }

    const medianOf = (arr: number[]) => {
      if (arr.length === 0) return 128;
      const sorted = arr.slice().sort((a, b) => a - b);
      return sorted[Math.floor(sorted.length / 2)];
    };

    const bgR = medianOf(borderSamplesR);
    const bgG = medianOf(borderSamplesG);
    const bgB = medianOf(borderSamplesB);

    const borderDists: number[] = [];
    for (let i = 0; i < borderSamplesR.length; i++) {
      borderDists.push(
        Math.abs(borderSamplesR[i] - bgR) +
        Math.abs(borderSamplesG[i] - bgG) +
        Math.abs(borderSamplesB[i] - bgB)
      );
    }
    borderDists.sort((a, b) => a - b);
    const p80Dist = borderDists[Math.floor(borderDists.length * 0.8)] || 20;
    const diffThreshold = Math.max(40, Math.min(105, p80Dist * 1.45 + 24));

    // 픽셀별 전경(문서) 마스크 생성: 배경 대비 색상 차이 또는 밝은 종이 특성 결합
    const mask = new Uint8Array(w * h);
    const bgLum = (bgR * 77 + bgG * 150 + bgB * 29) >> 8;
    const lookForBrightPaper = bgLum < 165;

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];
        const dist = Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB);
        if (dist >= diffThreshold) {
          mask[y * w + x] = 1;
          continue;
        }
        if (lookForBrightPaper) {
          const lum = (r * 77 + g * 150 + b * 29) >> 8;
          const sat = Math.max(r, g, b) - Math.min(r, g, b);
          if (lum >= Math.max(150, bgLum + 28) && sat <= 52) {
            mask[y * w + x] = 1;
          }
        }
      }
    }

    const rowRatio = new Float32Array(h);
    const colRatio = new Float32Array(w);
    const xMargin = Math.floor(w * 0.04);
    const yMargin = Math.floor(h * 0.04);
    const innerW = Math.max(1, w - xMargin * 2);
    const innerH = Math.max(1, h - yMargin * 2);

    for (let y = 0; y < h; y++) {
      let sum = 0;
      for (let x = xMargin; x < w - xMargin; x++) sum += mask[y * w + x];
      rowRatio[y] = sum / innerW;
    }
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let y = yMargin; y < h - yMargin; y++) sum += mask[y * w + x];
      colRatio[x] = sum / innerH;
    }

    const ROW_THR = 0.16;
    const COL_THR = 0.16;

    let top = 0;
    while (top < h - 2 && !(rowRatio[top] >= ROW_THR && rowRatio[top + 1] >= ROW_THR)) top++;
    let bottom = h - 1;
    while (bottom > top + 2 && !(rowRatio[bottom] >= ROW_THR && rowRatio[bottom - 1] >= ROW_THR)) bottom--;

    let left = 0;
    while (left < w - 2 && !(colRatio[left] >= COL_THR && colRatio[left + 1] >= COL_THR)) left++;
    let right = w - 1;
    while (right > left + 2 && !(colRatio[right] >= COL_THR && colRatio[right - 1] >= COL_THR)) right--;

    const boxW = (right - left + 1) / w;
    const boxH = (bottom - top + 1) / h;

    if (boxW < 0.18 || boxH < 0.18 || boxW * boxH > 0.965) {
      return null;
    }

    const pad = 0.012;
    const nx = Math.max(0, left / w - pad);
    const ny = Math.max(0, top / h - pad);
    const nx2 = Math.min(1, (right + 1) / w + pad);
    const ny2 = Math.min(1, (bottom + 1) / h + pad);

    return {
      x: nx,
      y: ny,
      w: Math.max(MIN_CROP_FRAC, nx2 - nx),
      h: Math.max(MIN_CROP_FRAC, ny2 - ny)
    };
  } finally {
    releaseCanvas(thumb);
  }
}

function syncCropBoxStyle() {
  const box = $('img-crop-box');
  if (!box) return;
  box.style.left = `${(cropRect.x * 100).toFixed(3)}%`;
  box.style.top = `${(cropRect.y * 100).toFixed(3)}%`;
  box.style.width = `${(cropRect.w * 100).toFixed(3)}%`;
  box.style.height = `${(cropRect.h * 100).toFixed(3)}%`;
}

function scheduleCropBoxStyle() {
  if (dragRafId) return;
  dragRafId = requestAnimationFrame(() => {
    dragRafId = 0;
    syncCropBoxStyle();
  });
}

function renderPreviewCanvas() {
  const stage = $('img-crop-stage');
  const wrap = $('img-crop-canvas-wrap');
  const preview = $('img-crop-preview') as HTMLCanvasElement | null;
  if (!stage || !wrap || !preview || !workCanvas) return;

  const stageRect = stage.getBoundingClientRect();
  const availW = Math.max(160, stageRect.width - 24);
  const availH = Math.max(160, stageRect.height - 24);

  const scale = Math.min(availW / workCanvas.width, availH / workCanvas.height);
  const cssW = Math.max(40, Math.floor(workCanvas.width * scale));
  const cssH = Math.max(40, Math.floor(workCanvas.height * scale));

  wrap.style.width = `${cssW}px`;
  wrap.style.height = `${cssH}px`;

  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const physScale = Math.min(1, MAX_PREVIEW_DIM / Math.max(cssW * dpr, cssH * dpr));
  const bufW = Math.max(40, Math.round(cssW * dpr * physScale));
  const bufH = Math.max(40, Math.round(cssH * dpr * physScale));

  preview.width = bufW;
  preview.height = bufH;
  preview.style.width = `${cssW}px`;
  preview.style.height = `${cssH}px`;

  const ctx = preview.getContext('2d');
  if (!ctx) return;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(workCanvas, 0, 0, bufW, bufH);

  if (enhanceDocMode) {
    applyDocumentScanEnhancement(ctx, bufW, bufH);
  }
  syncCropBoxStyle();
}

function syncEnhanceBtnUI() {
  const btn = $('btn-crop-enhance');
  if (btn) {
    btn.classList.toggle('active', enhanceDocMode);
    btn.setAttribute('aria-pressed', String(enhanceDocMode));
  }
  const ocrBtn = $('btn-crop-ocr');
  if (ocrBtn) {
    ocrBtn.classList.toggle('active', ocrExtractMode);
    ocrBtn.setAttribute('aria-pressed', String(ocrExtractMode));
  }
}

export function consumeLastCropOcrRequested(): boolean {
  const val = lastConfirmedOcrRequest;
  lastConfirmedOcrRequest = false;
  return val;
}

function rotateWorkCanvas90() {
  if (!workCanvas) return;
  const old = workCanvas;
  const rotated = document.createElement('canvas');
  rotated.width = old.height;
  rotated.height = old.width;
  const ctx = rotated.getContext('2d');
  if (!ctx) {
    releaseCanvas(rotated);
    return;
  }
  ctx.translate(rotated.width, 0);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(old, 0, 0);
  workCanvas = rotated;
  // 이전 작업 캔버스 GPU 버퍼 즉시 해제
  releaseCanvas(old);

  // 시계 방향 90도 회전에 맞춰 선택 영역 좌표도 함께 회전
  const prev = cropRect;
  cropRect = {
    x: Math.max(0, Math.min(1 - prev.h, 1 - (prev.y + prev.h))),
    y: Math.max(0, Math.min(1 - prev.w, prev.x)),
    w: prev.h,
    h: prev.w
  };
  renderPreviewCanvas();
}

async function exportCroppedBlob(): Promise<Blob> {
  if (!workCanvas) throw new Error('편집할 이미지가 없습니다.');
  const sx = Math.max(0, Math.round(cropRect.x * workCanvas.width));
  const sy = Math.max(0, Math.round(cropRect.y * workCanvas.height));
  const sw = Math.max(1, Math.min(workCanvas.width - sx, Math.round(cropRect.w * workCanvas.width)));
  const sh = Math.max(1, Math.min(workCanvas.height - sy, Math.round(cropRect.h * workCanvas.height)));

  const outCanvas = document.createElement('canvas');
  outCanvas.width = sw;
  outCanvas.height = sh;
  try {
    const ctx = outCanvas.getContext('2d');
    if (!ctx) throw new Error('출력 캔버스 생성 실패');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(workCanvas, sx, sy, sw, sh, 0, 0, sw, sh);

    if (enhanceDocMode) {
      applyDocumentScanEnhancement(ctx, sw, sh);
    }

    return await withTimeout(
      new Promise<Blob>((res, rej) => {
        outCanvas.toBlob(b => (b ? res(b) : rej(new Error('이미지 변환 실패'))), 'image/jpeg', 0.88);
      }),
      10000,
      '이미지 인코딩 시간 초과'
    );
  } finally {
    releaseCanvas(outCanvas);
  }
}

function cleanupSessionAndFinish(result: Blob | null) {
  resetActiveCropDrag?.();
  if (dragRafId) {
    cancelAnimationFrame(dragRafId);
    dragRafId = 0;
  }
  window.removeEventListener('resize', onWindowResize);
  releaseCanvas(workCanvas);
  workCanvas = null;
  const preview = $('img-crop-preview') as HTMLCanvasElement | null;
  releaseCanvas(preview);
  lastConfirmedOcrRequest = Boolean(result && ocrExtractMode);
  enhanceDocMode = false;
  ocrExtractMode = false;
  syncEnhanceBtnUI();
  isExporting = false;

  const modal = $('img-crop-modal');
  if (modal && isDialogOpen(modal)) {
    closeDialog(modal);
  }

  const resolver = pendingResolve;
  pendingResolve = null;
  if (resolver) resolver(result);
}

function onWindowResize() {
  if (workCanvas && isDialogOpen('img-crop-modal')) {
    renderPreviewCanvas();
  }
}

function ensureCropModalBindings() {
  if (isInitialized) return;
  isInitialized = true;

  const modal = $('img-crop-modal');
  const wrap = $('img-crop-canvas-wrap');
  const btnAutoTrim = $('btn-crop-autotrim');
  const btnEnhance = $('btn-crop-enhance');
  const btnRotate = $('btn-crop-rotate');
  const btnOcr = $('btn-crop-ocr');
  const btnReset = $('btn-crop-reset');
  const btnCancel = $('btn-crop-cancel');
  const btnClose = $('btn-crop-close');
  const btnConfirm = $('btn-crop-confirm') as HTMLButtonElement | null;

  if (btnAutoTrim) {
    btnAutoTrim.onclick = () => {
      if (!workCanvas) return;
      const detected = detectDocumentBounds(workCanvas);
      if (detected) {
        cropRect = detected;
        syncCropBoxStyle();
        showToast('문서 테두리를 자동 감지해 여백을 다듬었어요 ✂️');
      } else {
        cropRect = { x: 0.04, y: 0.04, w: 0.92, h: 0.92 };
        syncCropBoxStyle();
        showToast('뚜렷한 배경 경계가 없어 기본 여백을 잡았어요. 모서리를 직접 끌어 조정해보세요');
      }
    };
  }

  if (btnEnhance) {
    btnEnhance.onclick = () => {
      if (!workCanvas) return;
      enhanceDocMode = !enhanceDocMode;
      syncEnhanceBtnUI();
      renderPreviewCanvas();
      showToast(enhanceDocMode ? '문서 글씨 선명화 필터를 적용했어요 🔆' : '원본 사진 색감으로 되돌렸어요');
    };
  }

  if (btnRotate) {
    btnRotate.onclick = () => rotateWorkCanvas90();
  }

  if (btnOcr) {
    btnOcr.onclick = () => {
      if (!workCanvas) return;
      ocrExtractMode = !ocrExtractMode;
      syncEnhanceBtnUI();
      showToast(
        ocrExtractMode
          ? '확인 시 이미지 아래에 사진 속 글자(AI OCR)도 함께 추출해요 📝'
          : '글자 추출(OCR)을 껐어요'
      );
    };
  }

  if (btnReset) {
    btnReset.onclick = () => {
      if (!workCanvas) return;
      cropRect = { x: 0, y: 0, w: 1, h: 1 };
      ocrExtractMode = false;
      if (enhanceDocMode) {
        enhanceDocMode = false;
        syncEnhanceBtnUI();
        renderPreviewCanvas();
      } else {
        syncEnhanceBtnUI();
        syncCropBoxStyle();
      }
      showToast('영역과 효과를 원본 상태로 초기화했어요');
    };
  }

  const cancelHandler = () => {
    if (isExporting) return;
    cleanupSessionAndFinish(null);
  };
  if (btnCancel) btnCancel.onclick = cancelHandler;
  if (btnClose) btnClose.onclick = cancelHandler;

  if (modal) {
    modal.addEventListener('cancel', e => {
      e.preventDefault();
      cancelHandler();
    });
    modal.addEventListener('close', () => {
      if (pendingResolve || workCanvas) {
        cleanupSessionAndFinish(null);
      }
    });
  }

  if (btnConfirm) {
    btnConfirm.onclick = async () => {
      if (!workCanvas || isExporting) return;
      const tok = cropSessionToken;
      isExporting = true;
      btnConfirm.disabled = true;
      const prevText = btnConfirm.textContent;
      btnConfirm.textContent = '처리 중...';
      try {
        const blob = await exportCroppedBlob();
        if (tok !== cropSessionToken) return;
        cleanupSessionAndFinish(blob);
      } catch (e: any) {
        if (tok === cropSessionToken) {
          isExporting = false;
          showToast('이미지 편집 실패: ' + (e?.message || '오류'));
        }
      } finally {
        btnConfirm.disabled = false;
        btnConfirm.textContent = prevText || '✓ 확인 · 메모에 올리기';
      }
    };
  }

  // 크롭 박스 및 8방향 핸들 포인터(터치·마우스 통합) 드래그
  if (wrap) {
    let activePointerId: number | null = null;
    let dragMode: DragMode | null = null;
    let startClientX = 0;
    let startClientY = 0;
    let startRect: CropRect = { x: 0, y: 0, w: 1, h: 1 };
    let wrapRect: DOMRect | null = null;

    wrap.addEventListener('pointerdown', (e: PointerEvent) => {
      if (activePointerId !== null || !workCanvas) return;
      const target = e.target as HTMLElement;
      const handleEl = target.closest('[data-crop-handle]') as HTMLElement | null;
      const boxEl = target.closest('#img-crop-box');

      if (handleEl?.dataset.cropHandle) {
        dragMode = handleEl.dataset.cropHandle as DragMode;
      } else if (boxEl) {
        dragMode = 'move';
      } else {
        return;
      }

      e.preventDefault();
      e.stopPropagation();
      activePointerId = e.pointerId;
      startClientX = e.clientX;
      startClientY = e.clientY;
      startRect = { ...cropRect };
      wrapRect = wrap.getBoundingClientRect();
      try {
        wrap.setPointerCapture(e.pointerId);
      } catch {}
    });

    wrap.addEventListener('pointermove', (e: PointerEvent) => {
      if (e.pointerId !== activePointerId || !dragMode || !wrapRect || wrapRect.width <= 0 || wrapRect.height <= 0) {
        return;
      }
      e.preventDefault();
      const dx = (e.clientX - startClientX) / wrapRect.width;
      const dy = (e.clientY - startClientY) / wrapRect.height;

      if (dragMode === 'move') {
        const nx = Math.max(0, Math.min(1 - startRect.w, startRect.x + dx));
        const ny = Math.max(0, Math.min(1 - startRect.h, startRect.y + dy));
        cropRect = { x: nx, y: ny, w: startRect.w, h: startRect.h };
        scheduleCropBoxStyle();
        return;
      }

      let left = startRect.x;
      let top = startRect.y;
      let right = startRect.x + startRect.w;
      let bottom = startRect.y + startRect.h;

      if (dragMode.includes('w')) {
        left = Math.max(0, Math.min(right - MIN_CROP_FRAC, left + dx));
      }
      if (dragMode.includes('e')) {
        right = Math.min(1, Math.max(left + MIN_CROP_FRAC, right + dx));
      }
      if (dragMode.includes('n')) {
        top = Math.max(0, Math.min(bottom - MIN_CROP_FRAC, top + dy));
      }
      if (dragMode.includes('s')) {
        bottom = Math.min(1, Math.max(top + MIN_CROP_FRAC, bottom + dy));
      }

      cropRect = {
        x: left,
        y: top,
        w: right - left,
        h: bottom - top
      };
      scheduleCropBoxStyle();
    });

    const endDrag = (e: PointerEvent) => {
      if (e.pointerId !== activePointerId) return;
      try {
        if (wrap.hasPointerCapture(e.pointerId)) {
          wrap.releasePointerCapture(e.pointerId);
        }
      } catch {}
      activePointerId = null;
      dragMode = null;
      wrapRect = null;
      syncCropBoxStyle();
    };

    resetActiveCropDrag = () => {
      if (activePointerId !== null) {
        try {
          if (wrap.hasPointerCapture(activePointerId)) {
            wrap.releasePointerCapture(activePointerId);
          }
        } catch {}
      }
      activePointerId = null;
      dragMode = null;
      wrapRect = null;
    };

    wrap.addEventListener('pointerup', endDrag);
    wrap.addEventListener('pointercancel', endDrag);
    wrap.addEventListener('lostpointercapture', endDrag);
  }
}

export function closeImageCropModalCancel() {
  cropSessionToken++;
  if (pendingResolve || workCanvas || isDialogOpen('img-crop-modal')) {
    cleanupSessionAndFinish(null);
  }
}

export async function openImageCropModal(file: File | Blob): Promise<Blob | null> {
  ensureCropModalBindings();
  const tok = ++cropSessionToken;
  // 혹시 이전 세션 캔버스가 남아 있다면 먼저 안전하게 정리
  if (workCanvas || pendingResolve) {
    cleanupSessionAndFinish(null);
  }

  const loadedCanvas = await decodeToWorkingCanvas(file);
  if (tok !== cropSessionToken) {
    releaseCanvas(loadedCanvas);
    return null;
  }
  if (workCanvas) {
    releaseCanvas(workCanvas);
    workCanvas = null;
  }
  workCanvas = loadedCanvas;
  enhanceDocMode = false;
  ocrExtractMode = false;
  lastConfirmedOcrRequest = false;
  cropRect = { x: 0, y: 0, w: 1, h: 1 };
  syncEnhanceBtnUI();

  const modal = $('img-crop-modal');
  if (!modal) {
    releaseCanvas(workCanvas);
    workCanvas = null;
    throw new Error('이미지 편집 모달 요소를 찾을 수 없습니다.');
  }

  openDialog(modal);
  window.addEventListener('resize', onWindowResize, { passive: true });
  requestAnimationFrame(() => {
    renderPreviewCanvas();
  });

  return new Promise<Blob | null>((resolve) => {
    pendingResolve = resolve;
  });
}
