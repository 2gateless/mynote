import { describe, it, expect } from 'vitest';
import { createBodyInsertStateController } from '../src/ui/bodyInsertState';

describe('메모 본문 이미지 삽입 커서 위치 보존 상태 머신 (회귀 방지)', () => {
  it('핵심 회귀 케이스: 시트에서 보관함/카메라 선택 후 비동기 <dialog> close 이벤트와 blur(0)가 도착해도 원래 커서 위치(350)를 유지해야 한다', () => {
    const ctrl = createBodyInsertStateController();
    const bodyLength = 1000;

    // 1. 사용자가 수정 모드에서 본문 350 위치에 커서를 둠
    expect(
      ctrl.recordLiveSelection({
        start: 350,
        end: 350,
        scrollTop: 120,
        isBodyFocused: true,
        isSubDialogOpen: false,
      })
    ).toBe(true);

    // 2. [이미지 삽입] 버튼 터치(touchstart/pointerdown) -> 포커스 해제 전 350 잠금
    expect(
      ctrl.armImageInsertTrigger({
        bodyLength,
        liveSelection: {
          start: 350,
          end: 350,
          scrollTop: 120,
          isBodyFocused: true,
          isSubDialogOpen: false,
        },
      })
    ).toEqual({ start: 350, end: 350 });

    // 3. 이미지 소스 선택 시트(#img-source-modal) 오픈
    expect(
      ctrl.openSourceSheet({
        bodyLength,
        liveSelection: {
          start: 0,
          end: 0,
          isBodyFocused: false,
          isSubDialogOpen: false,
        },
      })
    ).toEqual({ start: 350, end: 350 });
    expect(ctrl.getFlowState()).toBe('sheet-open');

    // 4. 하위 모달이 inert 처리되면서 브라우저가 selectionStart = 0 스냅샷을 보내도 오염되지 않아야 함
    expect(
      ctrl.recordLiveSelection({
        start: 0,
        end: 0,
        isBodyFocused: false,
        isSubDialogOpen: true,
      })
    ).toBe(false);

    // 5. 사용자가 [사진 보관함에서 바로 올리기] 클릭 -> closeDialog 호출 전 chooseExternalPicker 실행
    expect(ctrl.chooseExternalPicker({ bodyLength })).toEqual({ start: 350, end: 350 });
    expect(ctrl.getFlowState()).toBe('awaiting-os-picker');

    // 6. 수 ms 뒤 도착하는 HTML <dialog>의 비동기 close 이벤트 실행 -> 예약 범위가 절대 지워지면 안 됨!
    ctrl.onSourceSheetClosed();
    expect(ctrl.getPendingRange()).toEqual({ start: 350, end: 350 });
    expect(ctrl.getFlowState()).toBe('awaiting-os-picker');

    // 7. OS 갤러리 앱에서 복귀하며 onchange 직전 합성 포커스/selectionchange(0)가 발생해도 무시해야 함
    expect(
      ctrl.recordLiveSelection({
        start: 0,
        end: 0,
        isBodyFocused: true,
        isSubDialogOpen: false,
      })
    ).toBe(false);

    // 8. 파일 선택 완료(onchange -> handlePickedImageFile): 최상단(0)이 아닌 정확히 350에 삽입되어야 함
    expect(ctrl.consumeRangeForPickedFile(bodyLength)).toEqual({ start: 350, end: 350 });
    expect(ctrl.getFlowState()).toBe('idle');
  });

  it('소프트 키보드 닫힘(blur)이나 다른 입력칸 포커스 이동 시 브라우저가 0을 반환해도 기존 커서(420)가 보존되어야 한다', () => {
    const ctrl = createBodyInsertStateController();

    ctrl.recordLiveSelection({
      start: 420,
      end: 420,
      scrollTop: 80,
      isBodyFocused: true,
      isSubDialogOpen: false,
    });

    // 소프트 키보드 내림 또는 제목/키워드 필드 클릭으로 본문 포커스가 풀린 상태에서 0 전달
    const recorded = ctrl.recordLiveSelection({
      start: 0,
      end: 0,
      scrollTop: 0,
      isBodyFocused: false,
      isSubDialogOpen: false,
    });
    expect(recorded).toBe(false);
    expect(ctrl.getSnapshot()).toEqual({ start: 420, end: 420, scrollTop: 80 });

    // 포커스가 본문 밖에 있는 상태에서 바로 [이미지 삽입] 실행 시 420 위치 반환
    expect(
      ctrl.resolveInsertRange({
        bodyLength: 900,
        liveSelection: { start: 0, end: 0, isBodyFocused: false, isSubDialogOpen: false },
      })
    ).toEqual({ start: 420, end: 420 });
  });

  it('시트를 열었다가 취소(취소 버튼·배경 탭·Esc)한 뒤 커서를 새 위치(680)로 옮기면 새 위치에 삽입되어야 한다', () => {
    const ctrl = createBodyInsertStateController();
    const bodyLength = 1000;

    ctrl.recordLiveSelection({
      start: 350,
      end: 350,
      isBodyFocused: true,
      isSubDialogOpen: false,
    });
    ctrl.armImageInsertTrigger({ bodyLength });
    ctrl.openSourceSheet({ bodyLength });

    // 외부 피커를 고르지 않고 시트를 닫음 -> 비동기 close 이벤트에서 예약 범위 해제
    ctrl.onSourceSheetClosed();
    expect(ctrl.getPendingRange()).toBeNull();
    expect(ctrl.getFlowState()).toBe('idle');

    // 취소 직후 본문을 다시 건드리지 않고 곧바로 다시 열면 직전 유효 커서(350)는 그대로 기억
    expect(ctrl.resolveInsertRange({ bodyLength })).toEqual({ start: 350, end: 350 });

    // 사용자가 본문 680 위치를 새로 클릭한 뒤 다시 [이미지 삽입] 실행
    ctrl.recordLiveSelection({
      start: 680,
      end: 680,
      isBodyFocused: true,
      isSubDialogOpen: false,
    });
    ctrl.armImageInsertTrigger({
      bodyLength,
      liveSelection: { start: 680, end: 680, isBodyFocused: true, isSubDialogOpen: false },
    });
    ctrl.openSourceSheet({ bodyLength });
    ctrl.chooseExternalPicker({ bodyLength });
    ctrl.onSourceSheetClosed();

    expect(ctrl.consumeRangeForPickedFile(bodyLength)).toEqual({ start: 680, end: 680 });
  });

  it('구형 브라우저에서 OS 파일 피커 취소 시 cancel 이벤트가 누락되어도 본문을 다시 터치하면 즉시 새 커서(750)를 추적해야 한다', () => {
    const ctrl = createBodyInsertStateController();
    const bodyLength = 1000;

    ctrl.recordLiveSelection({
      start: 200,
      end: 200,
      isBodyFocused: true,
      isSubDialogOpen: false,
    });
    ctrl.armImageInsertTrigger({ bodyLength });
    ctrl.openSourceSheet({ bodyLength });
    ctrl.chooseExternalPicker({ bodyLength });
    ctrl.onSourceSheetClosed();
    expect(ctrl.getFlowState()).toBe('awaiting-os-picker');

    // cancel 이벤트 없이 사용자가 본문 750 위치를 터치(pointerdown -> click)
    ctrl.onBodyUserInteractionStart();
    expect(ctrl.getFlowState()).toBe('idle');
    expect(ctrl.getPendingRange()).toBeNull();

    ctrl.recordLiveSelection({
      start: 750,
      end: 750,
      isBodyFocused: true,
      isSubDialogOpen: false,
    });
    expect(ctrl.resolveInsertRange({ bodyLength })).toEqual({ start: 750, end: 750 });
  });

  it('수정 모달 진입 직후 본문을 한 번도 클릭하지 않은 상태에서는 최상단(0)이 아닌 본문 끝(bodyLength)에 삽입해야 한다', () => {
    const ctrl = createBodyInsertStateController();
    ctrl.resetSession();

    expect(ctrl.hasSelection()).toBe(false);
    expect(
      ctrl.resolveInsertRange({
        bodyLength: 850,
        liveSelection: { start: 0, end: 0, isBodyFocused: false, isSubDialogOpen: false },
      })
    ).toEqual({ start: 850, end: 850 });

    // 반대로 사용자가 의도적으로 본문 맨 앞(0)을 직접 탭하여 포커스한 경우에는 0 위치를 그대로 존중해야 함
    ctrl.recordLiveSelection({
      start: 0,
      end: 0,
      isBodyFocused: true,
      isSubDialogOpen: false,
    });
    expect(ctrl.hasSelection()).toBe(true);
    expect(ctrl.resolveInsertRange({ bodyLength: 850 })).toEqual({ start: 0, end: 0 });
  });

  it('[이미지 삽입] 버튼 touchstart와 click 사이의 짧은 간격에 포커스가 풀리며 0이 들어와도 잠긴 커서(510)가 보호되어야 한다', () => {
    const ctrl = createBodyInsertStateController();
    const bodyLength = 1200;

    // touchstart 시점에는 본문 포커스가 살아 있어 510 잠금
    ctrl.armImageInsertTrigger({
      bodyLength,
      liveSelection: { start: 510, end: 510, isBodyFocused: true, isSubDialogOpen: false },
    });
    expect(ctrl.getFlowState()).toBe('trigger-armed');

    // touchend ~ click 사이 브라우저가 합성 selectionchange(0)를 발생시켜도 무시됨
    expect(
      ctrl.recordLiveSelection({
        start: 0,
        end: 0,
        isBodyFocused: true,
        isSubDialogOpen: false,
      })
    ).toBe(false);

    // 이어지는 pointerdown(포커스 이미 해제됨) 및 click -> 시트 오픈 -> 보관함 선택
    ctrl.armImageInsertTrigger({
      bodyLength,
      liveSelection: { start: 0, end: 0, isBodyFocused: false, isSubDialogOpen: false },
    });
    ctrl.openSourceSheet({
      bodyLength,
      liveSelection: { start: 0, end: 0, isBodyFocused: false, isSubDialogOpen: false },
    });
    ctrl.chooseExternalPicker({ bodyLength });
    ctrl.onSourceSheetClosed();

    expect(ctrl.consumeRangeForPickedFile(bodyLength)).toEqual({ start: 510, end: 510 });
  });
});
