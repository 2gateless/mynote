import { describe, it, expect } from 'vitest';
import {
  computeWrappedGalleryIndex,
  computePinchZoomState,
  resolveSlideshowAction,
  isIntentionalTap,
  isIntentionalDoubleTap,
} from '../src/ui/imageViewer';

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

  it('isIntentionalTap은 스크롤이나 손가락 이동이 발생하면 false, 정지 탭이면 true를 반환해야 한다', () => {
    expect(
      isIntentionalTap({
        startX: 120,
        startY: 300,
        endX: 123,
        endY: 304,
        startScrollY: 200,
        endScrollY: 201,
      })
    ).toBe(true);

    // 화면을 위로 쓸어 올리는 스크롤 중 이미지에 닿은 경우
    expect(
      isIntentionalTap({
        startX: 120,
        startY: 300,
        endX: 122,
        endY: 270,
        startScrollY: 200,
        endScrollY: 230,
      })
    ).toBe(false);

    // 손가락 위치는 비슷해도 페이지 스크롤이 움직인 경우
    expect(
      isIntentionalTap({
        startX: 120,
        startY: 300,
        endX: 121,
        endY: 301,
        startScrollY: 200,
        endScrollY: 215,
      })
    ).toBe(false);
  });

  it('isIntentionalDoubleTap은 짧은 시간 내 동일 위치의 연속 정지 탭만 true를 반환해야 한다', () => {
    expect(
      isIntentionalDoubleTap({
        prevTime: 1000,
        currTime: 1220,
        prevX: 150,
        prevY: 260,
        currX: 158,
        currY: 265,
      })
    ).toBe(true);

    // 시간 간격 초과
    expect(
      isIntentionalDoubleTap({
        prevTime: 1000,
        currTime: 1500,
        prevX: 150,
        prevY: 260,
        currX: 152,
        currY: 261,
      })
    ).toBe(false);

    // 서로 멀리 떨어진 위치의 두 탭
    expect(
      isIntentionalDoubleTap({
        prevTime: 1000,
        currTime: 1200,
        prevX: 100,
        prevY: 200,
        currX: 220,
        currY: 200,
      })
    ).toBe(false);
  });

  it('resolveSlideshowAction은 슬라이드 쇼 시작·수동 이동 리셋·확대/닫기 중지 규칙을 정확히 계산한다', () => {
    expect(resolveSlideshowAction({ type: 'start', active: false, total: 3 })).toEqual({
      nextActive: true,
      restartTimer: true,
    });
    expect(resolveSlideshowAction({ type: 'start', active: false, total: 1 })).toEqual({
      nextActive: false,
      restartTimer: false,
    });
    expect(resolveSlideshowAction({ type: 'manualStep', active: true, total: 3 })).toEqual({
      nextActive: true,
      restartTimer: true,
    });
    expect(resolveSlideshowAction({ type: 'manualStep', active: false, total: 3 })).toEqual({
      nextActive: false,
      restartTimer: false,
    });
    expect(resolveSlideshowAction({ type: 'zoom', active: true, total: 3 })).toEqual({
      nextActive: false,
      restartTimer: false,
    });
    expect(resolveSlideshowAction({ type: 'close', active: true, total: 3 })).toEqual({
      nextActive: false,
      restartTimer: false,
    });
    expect(resolveSlideshowAction({ type: 'toggle', active: true, total: 3 })).toEqual({
      nextActive: false,
      restartTimer: false,
    });
  });
});
