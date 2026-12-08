import { describe, it, expect, afterEach } from 'vitest';
import {
  snapshotImageInputToBlob,
  inferImageMimeType,
  isFileNotReadableError,
  formatImageUploadError,
} from '../src/utils/imageFileReader';

const CHROMIUM_NOT_READABLE_MSG =
  'The requested file could not be read, typically due to permission problems that have occurred after a reference to a file was acquired.';

function makeNotReadableError(): Error {
  const err = new Error(CHROMIUM_NOT_READABLE_MSG);
  err.name = 'NotReadableError';
  return err;
}

describe('모바일 이미지 파일 스냅샷 리더 (NotReadableError 회귀 방지)', () => {
  const originalFileReader = (globalThis as any).FileReader;

  afterEach(() => {
    (globalThis as any).FileReader = originalFileReader;
  });

  it('호출된 동기 틱에서 즉시 file.arrayBuffer()를 개시하고, 반환된 순수 Blob은 중복 복사하지 않아야 한다', async () => {
    const rawBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
    const file = new File([rawBytes], 'insurance_1.jpg', { type: 'image/jpeg' });

    let arrayBufferCalledSynchronously = false;
    let readCallCount = 0;
    const origArrayBuffer = file.arrayBuffer.bind(file);
    file.arrayBuffer = () => {
      arrayBufferCalledSynchronously = true;
      readCallCount++;
      return origArrayBuffer();
    };

    const promise = snapshotImageInputToBlob(file, { retryDelaysMs: [0] });
    // 비동기 await 이전 동기 틱에서 이미 스트림 읽기가 시작되어야 함
    expect(arrayBufferCalledSynchronously).toBe(true);

    const safeBlob = await promise;
    expect(readCallCount).toBe(1);
    expect(safeBlob).toBeInstanceOf(Blob);
    expect(safeBlob instanceof File).toBe(false);
    expect(safeBlob.size).toBe(rawBytes.byteLength);
    expect(safeBlob.type).toBe('image/jpeg');

    // compressImage 등에서 이미 스냅샷된 Blob을 다시 전달할 경우 재복사 없이 동일 인스턴스를 그대로 반환
    const reused = await snapshotImageInputToBlob(safeBlob);
    expect(reused).toBe(safeBlob);
    expect(readCallCount).toBe(1);
  });

  it('1회성 Android content:// 스트림처럼 첫 읽기 후 원본 File이 무효화되어도 확보된 Blob은 반복 읽기가 가능해야 한다', async () => {
    const payload = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const ephemeralFile = new File([payload], 'capture.png', { type: 'image/png' });
    let consumed = false;
    const origArrayBuffer = ephemeralFile.arrayBuffer.bind(ephemeralFile);
    ephemeralFile.arrayBuffer = () => {
      if (consumed) {
        return Promise.reject(makeNotReadableError());
      }
      consumed = true;
      return origArrayBuffer();
    };

    const safeBlob = await snapshotImageInputToBlob(ephemeralFile, { retryDelaysMs: [0] });
    // 이후 원본 File은 NotReadableError로 막히더라도 safeBlob은 몇 번이든 안전하게 읽을 수 있어야 함
    await expect(ephemeralFile.arrayBuffer()).rejects.toThrow(CHROMIUM_NOT_READABLE_MSG);
    const buf1 = await safeBlob.arrayBuffer();
    const buf2 = await safeBlob.arrayBuffer();
    expect(buf1.byteLength).toBe(payload.byteLength);
    expect(buf2.byteLength).toBe(payload.byteLength);
  });

  it('1차 arrayBuffer()가 일시적 NotReadableError로 실패해도 FileReader 백오프 재시도로 복구해야 한다', async () => {
    const payload = new Uint8Array([10, 20, 30, 40, 50]);
    const flakyFile = new File([payload], 'cloud_photo.jpg', { type: 'image/jpeg' });

    // 1차 arrayBuffer() 실패 시뮬레이션
    flakyFile.arrayBuffer = () => Promise.reject(makeNotReadableError());

    let readerAttempt = 0;
    class MockFileReader {
      result: ArrayBuffer | null = null;
      error: Error | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;

      readAsArrayBuffer(_blob: Blob) {
        readerAttempt++;
        setTimeout(() => {
          if (readerAttempt === 1) {
            // 첫 재시도까지는 아직 클라우드 프로바이더 준비 중이라 실패
            this.error = makeNotReadableError();
            this.onerror?.();
            return;
          }
          this.result = payload.buffer.slice(
            payload.byteOffset,
            payload.byteOffset + payload.byteLength
          );
          this.onload?.();
        }, 5);
      }
    }
    (globalThis as any).FileReader = MockFileReader;

    const recovered = await snapshotImageInputToBlob(flakyFile, {
      retryDelaysMs: [0, 10],
    });
    expect(readerAttempt).toBe(2);
    expect(recovered.size).toBe(payload.byteLength);
    expect(recovered.type).toBe('image/jpeg');
  });

  it('arrayBuffer()와 FileReader가 실패해도 Response 스트림 파이프라인이 살아 있으면 바이트를 복구해야 한다', async () => {
    const streamRecoverableFile = new File([new Uint8Array([7, 8, 9])], 'stream_only.jpg', {
      type: 'image/jpeg',
    });
    streamRecoverableFile.arrayBuffer = () => Promise.reject(makeNotReadableError());

    class FailingFileReader {
      error: Error | null = null;
      onerror: (() => void) | null = null;
      readAsArrayBuffer() {
        setTimeout(() => {
          this.error = makeNotReadableError();
          this.onerror?.();
        }, 1);
      }
    }
    (globalThis as any).FileReader = FailingFileReader;

    const recovered = await snapshotImageInputToBlob(streamRecoverableFile, {
      retryDelaysMs: [0],
    });
    expect(recovered.size).toBe(3);
    expect(recovered.type).toBe('image/jpeg');
  });

  it('Android EXIF 마스킹 크기 불일치 등으로 모든 바이트 스트림 읽기가 실패해도 이미지 디코더 폴백으로 구출해야 한다', async () => {
    const brokenStreamFile = new File([new Uint8Array([1, 2, 3])], 'exif_redacted.jpg', {
      type: 'image/jpeg',
    });
    brokenStreamFile.arrayBuffer = () => Promise.reject(makeNotReadableError());
    Object.defineProperty(brokenStreamFile, 'stream', {
      value: () =>
        new ReadableStream({
          start(controller) {
            controller.error(makeNotReadableError());
          },
        }),
    });

    class FailingFileReader {
      error: Error | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsArrayBuffer() {
        setTimeout(() => {
          this.error = makeNotReadableError();
          this.onerror?.();
        }, 2);
      }
    }
    (globalThis as any).FileReader = FailingFileReader;

    const rescuedPixels = new Blob([new Uint8Array([9, 8, 7, 6])], { type: 'image/jpeg' });
    let decoderCalled = false;

    const rescued = await snapshotImageInputToBlob(brokenStreamFile, {
      retryDelaysMs: [0],
      decoderFallback: async (_src, mime) => {
        decoderCalled = true;
        expect(mime).toBe('image/jpeg');
        return rescuedPixels;
      },
    });

    expect(decoderCalled).toBe(true);
    expect(rescued.size).toBe(4);
  });

  it('모든 읽기 경로가 NotReadableError로 최종 실패할 경우 영문 원문 대신 명확한 한국어 안내 에러를 던져야 한다', async () => {
    const unreadableFile = new File([new Uint8Array([1])], 'offline_cloud.jpg', {
      type: 'image/jpeg',
    });
    unreadableFile.arrayBuffer = () => Promise.reject(makeNotReadableError());

    class AlwaysFailingFileReader {
      error: Error | null = null;
      onerror: (() => void) | null = null;
      readAsArrayBuffer() {
        setTimeout(() => {
          this.error = makeNotReadableError();
          this.onerror?.();
        }, 1);
      }
    }
    (globalThis as any).FileReader = AlwaysFailingFileReader;

    // Response 폴백에서도 동일하게 실패하는 File 스트림 시뮬레이션
    Object.defineProperty(unreadableFile, 'stream', {
      value: () =>
        new ReadableStream({
          start(controller) {
            controller.error(makeNotReadableError());
          },
        }),
    });

    await expect(
      snapshotImageInputToBlob(unreadableFile, {
        retryDelaysMs: [0],
        decoderFallback: async () => {
          throw new Error('디코딩 불가');
        },
      })
    ).rejects.toThrow(/선택한 사진을 읽을 수 없습니다/);

    expect(isFileNotReadableError(makeNotReadableError())).toBe(true);
    expect(formatImageUploadError(makeNotReadableError())).toContain('클라우드');
  });

  it('file.type이 누락되거나 application/octet-stream일 때 파일 확장자로 MIME 타입을 정확히 추론해야 한다', () => {
    expect(inferImageMimeType(new File(['a'], 'doc.PNG', { type: '' }))).toBe('image/png');
    expect(
      inferImageMimeType(new File(['a'], 'photo.webp', { type: 'application/octet-stream' }))
    ).toBe('image/webp');
    expect(inferImageMimeType(new File(['a'], 'ios.heic', { type: '' }))).toBe('image/heic');
    expect(inferImageMimeType(new File(['a'], 'unknown', { type: '' }))).toBe('image/jpeg');
  });
});
