// ── 모바일/안드로이드 파일 피커(content://) 및 클립보드 File 참조 무효화(NotReadableError) 방어 유틸리티
// 배경:
// 1. Android Chrome / WebView에서 <input type="file">로 획득한 File 객체는
//    파일을 메모리에 읽기 전에 input.value = ''로 초기화하거나 비동기 경계(동적 import, 모달 대기 등)를 넘기면
//    임시 URI 읽기 권한이 해제되어 NotReadableError("The requested file could not be read...")가 발생합니다.
// 2. Android 10+ MediaProvider의 EXIF 위치정보 실시간 마스킹(보고된 file.size와 실제 스트림 길이 불일치)이나
//    클라우드 연동 갤러리(Google 포토·삼성 클라우드 등)의 지연 스트림 준비로 단일 file.arrayBuffer()가 실패할 수 있습니다.
// 해결:
// - onchange / paste 이벤트의 동기 틱에서 즉시 스트림 읽기를 개시하고,
// - 1차 arrayBuffer() -> 2차 FileReader + 짧은 백오프 재시도 -> 3차 이미지 디코더(ObjectURL/ImageBitmap) 픽셀 추출 순으로
//   순수 인메모리 Blob을 확보합니다.

const READ_TIMEOUT_MS = 12000;
const FALLBACK_CANVAS_MAX_DIM = 2560;

export function withTimeout<T>(promise: Promise<T>, ms: number, errorMsg: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(errorMsg)), ms);
    promise.then(
      val => {
        clearTimeout(timer);
        resolve(val);
      },
      err => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * File/Blob의 MIME 타입을 안전하게 추론합니다.
 * 일부 모바일 파일 탐색기에서 file.type이 빈 문자열이나 application/octet-stream으로 전달되는 경우 확장자로 보정합니다.
 */
export function inferImageMimeType(source: File | Blob): string {
  const rawType = (source.type || '').trim().toLowerCase();
  if (rawType.startsWith('image/')) {
    return rawType;
  }
  const name = typeof (source as File).name === 'string' ? (source as File).name.toLowerCase() : '';
  if (name.endsWith('.png')) return 'image/png';
  if (name.endsWith('.webp')) return 'image/webp';
  if (name.endsWith('.gif')) return 'image/gif';
  if (name.endsWith('.heic')) return 'image/heic';
  if (name.endsWith('.heif')) return 'image/heif';
  if (name.endsWith('.bmp')) return 'image/bmp';
  return 'image/jpeg';
}

/**
 * OS 파일 핸들 만료·권한 해제·크기 불일치로 발생하는 NotReadableError 계열 오류인지 판별합니다.
 */
export function isFileNotReadableError(err: unknown): boolean {
  if (!err) return false;
  const name = String((err as any)?.name || '');
  const msg = String((err as any)?.message || err);
  return (
    name === 'NotReadableError' ||
    /could not be read|permission problems|ERR_UPLOAD_FILE_CHANGED|NotReadableError/i.test(msg)
  );
}

/**
 * 이미지 읽기/업로드 오류를 사용자가 이해하기 쉬운 한국어 안내 문구로 변환합니다.
 */
export function formatImageUploadError(err: unknown): string {
  if (isFileNotReadableError(err)) {
    return '선택한 사진을 읽을 수 없습니다. 클라우드(Google 포토 등) 전용 사진이면 기기에 저장한 뒤 다시 선택해주세요.';
  }
  const msg = String((err as any)?.message || '').trim();
  if (!msg) return '알 수 없는 오류가 발생했습니다.';
  if (/network|offline|Failed to fetch/i.test(msg)) {
    return '네트워크 연결이 불안정합니다. 연결 상태를 확인 후 다시 시도해주세요.';
  }
  if (/storage\/unauthorized|permission-denied/i.test(msg)) {
    return '저장소 업로드 권한이 없습니다. 다시 로그인한 뒤 시도해주세요.';
  }
  if (/storage\/retry-limit-exceeded/i.test(msg)) {
    return '네트워크 지연으로 업로드 제한 시간을 초과했습니다. 잠시 후 다시 시도해주세요.';
  }
  return msg;
}

/**
 * FileReader를 사용하여 Blob/File 바이트를 새 인메모리 Blob으로 읽어들입니다.
 */
export function readBlobViaFileReader(source: Blob, mimeType: string): Promise<Blob> {
  return withTimeout(
    new Promise<Blob>((resolve, reject) => {
      if (typeof FileReader === 'undefined') {
        reject(new Error('FileReader를 사용할 수 없는 환경입니다.'));
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const res = reader.result;
        if (res instanceof ArrayBuffer && res.byteLength > 0) {
          resolve(new Blob([res], { type: mimeType }));
        } else {
          reject(reader.error || new Error('이미지 파일 데이터가 비어 있습니다.'));
        }
      };
      reader.onerror = () => {
        reject(reader.error || new Error('파일을 읽는 중 오류가 발생했습니다.'));
      };
      reader.onabort = () => {
        reject(new Error('파일 읽기가 중단되었습니다.'));
      };
      try {
        reader.readAsArrayBuffer(source);
      } catch (err) {
        reject(err);
      }
    }),
    READ_TIMEOUT_MS,
    '이미지 파일을 읽는 중 시간이 초과되었습니다.'
  );
}

/**
 * Android MediaProvider의 EXIF 위치정보 실시간 마스킹 등으로 file.size와 실제 스트림 바이트 수가 달라
 * arrayBuffer() / FileReader가 모두 NotReadableError를 던질 때,
 * 브라우저 이미지 디코더로 픽셀을 직접 읽어 안전한 인메모리 Blob을 추출합니다.
 */
async function rescueImageViaDecoder(source: Blob, mimeType: string): Promise<Blob> {
  if (typeof document === 'undefined' || mimeType === 'image/gif') {
    throw new Error('이미지 디코더 폴백을 사용할 수 없습니다.');
  }

  let drawSource: CanvasImageSource | null = null;
  let srcW = 0;
  let srcH = 0;
  let cleanupSource = () => {};

  // 1) ObjectURL + HTMLImageElement 로더 우선 시도 (스트림 길이 불일치에 가장 관대함)
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && typeof Image !== 'undefined') {
    const objUrl = URL.createObjectURL(source);
    try {
      const img = await withTimeout(
        new Promise<HTMLImageElement>((res, rej) => {
          const el = new Image();
          el.onload = () => res(el);
          el.onerror = () => rej(new Error('이미지 ObjectURL 디코딩 실패'));
          el.src = objUrl;
        }),
        10000,
        '이미지 디코딩 시간이 초과되었습니다.'
      );
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        drawSource = img;
        srcW = img.naturalWidth;
        srcH = img.naturalHeight;
        cleanupSource = () => URL.revokeObjectURL(objUrl);
      } else {
        URL.revokeObjectURL(objUrl);
      }
    } catch {
      URL.revokeObjectURL(objUrl);
    }
  }

  // 2) createImageBitmap 폴백 시도
  if (!drawSource && typeof createImageBitmap === 'function') {
    const bmp = await withTimeout(createImageBitmap(source), 8000, '비트맵 디코딩 시간 초과');
    drawSource = bmp;
    srcW = bmp.width;
    srcH = bmp.height;
    cleanupSource = () => bmp.close();
  }

  if (!drawSource || srcW <= 0 || srcH <= 0) {
    throw new Error('이미지 디코딩 폴백 실패');
  }

  let canvas: HTMLCanvasElement | null = null;
  try {
    const ratio = Math.min(1, FALLBACK_CANVAS_MAX_DIM / Math.max(1, srcW, srcH));
    const w = Math.max(1, Math.round(srcW * ratio));
    const h = Math.max(1, Math.round(srcH * ratio));

    canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('캔버스 컨텍스트를 생성할 수 없습니다.');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(drawSource, 0, 0, w, h);

    // 원본 이미지 리소스 즉시 해제
    cleanupSource();
    cleanupSource = () => {};

    const outType = mimeType === 'image/png' || mimeType === 'image/webp' ? 'image/webp' : 'image/jpeg';
    return await withTimeout(
      new Promise<Blob>((res, rej) => {
        canvas!.toBlob(
          b => (b && b.size > 0 ? res(b) : rej(new Error('캔버스 Blob 변환 실패'))),
          outType,
          0.9
        );
      }),
      10000,
      '이미지 변환 시간이 초과되었습니다.'
    );
  } finally {
    cleanupSource();
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

export interface SnapshotImageOptions {
  /** 재시도 대기 시간(ms) 목록 (테스트에서 빠르게 오버라이드 가능) */
  retryDelaysMs?: number[];
  /** 커스텀 디코더 폴백 주입 (테스트용) */
  decoderFallback?: (source: Blob, mimeType: string) => Promise<Blob>;
}

/**
 * OS 파일 피커나 클립보드에서 전달받은 File/Blob을 즉시 안전한 순수 인메모리 Blob으로 스냅샷합니다.
 * - 반드시 <input type="file">의 value = '' 초기화 **이전** 동기 틱에서 호출해야 합니다.
 * - 이미 File이 아닌 순수 Blob이면 불필요한 재복사 없이 그대로 반환합니다.
 */
export function snapshotImageInputToBlob(
  source: File | Blob,
  options?: SnapshotImageOptions
): Promise<Blob> {
  const mimeType = inferImageMimeType(source);

  // 이미 인메모리 Blob인 경우 중복 메모리 할당 없이 즉시 반환
  const isFileInstance = typeof File !== 'undefined' && source instanceof File;
  if (!isFileInstance) {
    if (source.size <= 0) {
      return Promise.reject(new Error('선택한 이미지 파일이 비어 있습니다.'));
    }
    return Promise.resolve(source.type ? source : new Blob([source], { type: mimeType }));
  }

  // 핵심: async 진입 후 await 이후에 열지 않고, 호출된 동기 틱에서 즉시 네이티브 arrayBuffer() 읽기를 시작합니다.
  const firstReadPromise =
    typeof source.arrayBuffer === 'function'
      ? source.arrayBuffer()
      : Promise.reject(new Error('arrayBuffer 미지원'));

  return (async () => {
    let lastError: unknown = null;

    // 1차: 동기 틱에 즉시 개시한 arrayBuffer() 결과 확인
    try {
      const buf = await withTimeout(
        firstReadPromise,
        READ_TIMEOUT_MS,
        '이미지 파일을 읽는 중 시간이 초과되었습니다.'
      );
      if (buf && buf.byteLength > 0) {
        return new Blob([buf], { type: mimeType });
      }
      lastError = new Error('선택한 이미지 파일이 비어 있습니다.');
    } catch (err) {
      lastError = err;
    }

    // 2차: FileReader 및 짧은 백오프 재시도 (클라우드 갤러리 파일 준비 경합·스트림 지연 복구)
    const retryDelays = options?.retryDelaysMs ?? [0, 150, 350];
    for (let i = 0; i < retryDelays.length; i++) {
      if (retryDelays[i] > 0) {
        await delay(retryDelays[i]);
      }
      try {
        // slice(0)로 새 Blob 뷰를 생성하여 이전 실패 핸들 캐싱 우회 시도
        const targetBlob = i > 0 && typeof source.slice === 'function' ? source.slice(0) : source;
        const viaReader = await readBlobViaFileReader(targetBlob, mimeType);
        if (viaReader.size > 0) {
          return viaReader;
        }
      } catch (err) {
        lastError = err;
      }

      // Response 스트림 파이프라인 폴백 (마지막 재시도 단계에서 추가 시도)
      if (i === retryDelays.length - 1 && typeof Response !== 'undefined') {
        try {
          const buf = await withTimeout(
            new Response(source).arrayBuffer(),
            READ_TIMEOUT_MS,
            '이미지 스트림 읽기 시간 초과'
          );
          if (buf && buf.byteLength > 0) {
            return new Blob([buf], { type: mimeType });
          }
        } catch (err) {
          lastError = err;
        }
      }
    }

    // 3차: 바이트 직접 읽기가 NotReadableError 등으로 실패했을 때 이미지 디코더 픽셀 추출 폴백
    try {
      const decoderFn = options?.decoderFallback ?? rescueImageViaDecoder;
      const rescued = await decoderFn(source, mimeType);
      if (rescued && rescued.size > 0) {
        return rescued;
      }
    } catch {
      // 원본 lastError를 유지하여 정확한 실패 사유 전달
    }

    if (isFileNotReadableError(lastError)) {
      throw new Error(formatImageUploadError(lastError));
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(formatImageUploadError(lastError));
  })();
}
