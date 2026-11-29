import { describe, it, expect } from 'vitest';
import { computeWrappedGalleryIndex, computePinchZoomState } from '../src/ui/imageViewer';

describe('이미지 뷰어 순환 갤러리 인덱스 계산', () => {
  it('다음(+1)으로 이동 시 마지막 이미지에서 첫 번째 이미지(0)로 순환해야 한다', () => {
    expect(computeWrappedGalleryIndex(0, 1, 3)).toBe(1);
    expect(computeWrappedGalleryIndex(1, 1, 3)).toBe(2);
    expect(computeWrappedGalleryIndex(2, 1, 3)).toBe(0);
  });

  it('이전(-1)으로 이동 시 첫 번째 이미지(0)에서 마지막 이미지(total - 1)로 순환해야 한다', () => {
    expect(computeWrappedGalleryIndex(0, -1, 3)).toBe(2);
    expect(computeWrappedGalleryIndex(2, -1, 3)).toBe(1);
    expect(computeWrappedGalleryIndex(1, -1, 3)).toBe(0);
  });

  it('단일 이미지(total = 1) 또는 빈 배열(total = 0)에서도 안전하게 0을 반환해야 한다', () => {
    expect(computeWrappedGalleryIndex(0, 1, 1)).toBe(0);
    expect(computeWrappedGalleryIndex(0, -1, 1)).toBe(0);
    expect(computeWrappedGalleryIndex(0, 1, 0)).toBe(0);
  });

  it('computePinchZoomState는 두 손가락 거리 비율에 맞춰 배율(1x~5x)과 중점 팬 좌표를 계산해야 한다', () => {
    // 2배 확대 + 중점 우측 30px 이동
    const zoomed = computePinchZoomState({
      startScale: 1,
      startDist: 100,
      currentDist: 200,
      startPanX: 0,
      startPanY: 0,
      startMidX: 200,
      startMidY: 300,
      currentMidX: 230,
      currentMidY: 300,
      viewportCenterX: 200,
      viewportCenterY: 300,
    });
    expect(zoomed.scale).toBe(2);
    expect(zoomed.panX).toBe(30);
    expect(zoomed.panY).toBe(0);

    // 1배율 미만으로 좁힐 경우 1x 및 원점(0, 0)으로 클램핑
    const clampedMin = computePinchZoomState({
      startScale: 1.5,
      startDist: 200,
      currentDist: 80,
      startPanX: 40,
      startPanY: -20,
      startMidX: 200,
      startMidY: 300,
      currentMidX: 200,
      currentMidY: 300,
      viewportCenterX: 200,
      viewportCenterY: 300,
    });
    expect(clampedMin).toEqual({ scale: 1, panX: 0, panY: 0 });
  });
});
