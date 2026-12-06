// ── 메모 본문(#note-body) 커서 스냅샷 및 이미지 삽입 피커 상태 머신 컨트롤러
// 회귀 방지 목적:
// 1. 모바일/브라우저에서 하위 <dialog> 오픈(inert 전환)이나 소프트 키보드 닫힘(blur) 시
//    textarea.selectionStart가 0으로 리셋되어 기존 커서 위치를 최상단(0)으로 덮어쓰는 오염을 원천 차단합니다.
// 2. HTML <dialog>.close()는 close 이벤트를 비동기로 발행하므로, 불리언 임시 플래그 대신
//    명시적 상태 머신('idle' -> 'trigger-armed' -> 'sheet-open' -> 'awaiting-os-picker')을 사용하여
//    외부 갤러리/카메라 전환 중 비동기 close 이벤트가 캡처된 삽입 위치(pendingRange)를 지우지 못하게 보호합니다.

export interface BodySelectionRange {
  start: number;
  end: number;
}

export interface BodySelectionSnapshot extends BodySelectionRange {
  scrollTop: number;
}

export type ImagePickerFlowState =
  | 'idle'
  | 'trigger-armed'
  | 'sheet-open'
  | 'awaiting-os-picker';

export interface RecordLiveSelectionParams {
  start: number | null | undefined;
  end: number | null | undefined;
  scrollTop?: number;
  isBodyFocused: boolean;
  isSubDialogOpen: boolean;
}

export interface LiveBodySelectionInput {
  start: number | null | undefined;
  end: number | null | undefined;
  scrollTop?: number;
  isBodyFocused: boolean;
  isSubDialogOpen?: boolean;
}

export interface ResolveInsertRangeParams {
  bodyLength: number;
  explicitRange?: BodySelectionRange | null;
  liveSelection?: LiveBodySelectionInput | null;
}

function clampRange(range: BodySelectionRange, bodyLength: number): BodySelectionRange {
  const len = Math.max(0, bodyLength);
  const start = Math.max(0, Math.min(range.start, len));
  const end = Math.max(start, Math.min(range.end, len));
  return { start, end };
}

export function createBodyInsertStateController() {
  let lastKnownSelection: BodySelectionSnapshot = { start: 0, end: 0, scrollTop: 0 };
  let hasKnownSelection = false;
  let pendingPickerRange: BodySelectionRange | null = null;
  let pickerFlowState: ImagePickerFlowState = 'idle';

  function resetSession(): void {
    lastKnownSelection = { start: 0, end: 0, scrollTop: 0 };
    hasKnownSelection = false;
    pendingPickerRange = null;
    pickerFlowState = 'idle';
  }

  /**
   * 사용자가 본문(#note-body)을 직접 다시 터치하거나 키 입력을 시작할 때 호출합니다.
   * 구형 브라우저에서 외부 파일 피커 취소 시 input cancel 이벤트가 누락되어
   * 'awaiting-os-picker' 또는 'trigger-armed' 상태가 남아 있더라도 즉시 정상 편집 상태로 복구합니다.
   */
  function onBodyUserInteractionStart(): void {
    if (pickerFlowState === 'awaiting-os-picker' || pickerFlowState === 'trigger-armed') {
      pickerFlowState = 'idle';
      pendingPickerRange = null;
    }
  }

  /**
   * 본문에 실제 포커스가 있고 서브 모달이 닫혀 있으며 피커 전환 중이 아닐 때만 커서 위치를 기록합니다.
   * blur / inert 시점에 브라우저가 리셋한 0 인덱스가 유효 커서를 덮어쓰는 현상을 차단합니다.
   */
  function recordLiveSelection(params: RecordLiveSelectionParams): boolean {
    if (!params.isBodyFocused || params.isSubDialogOpen || pickerFlowState !== 'idle') {
      return false;
    }
    if (typeof params.start !== 'number' || Number.isNaN(params.start)) {
      return false;
    }
    const start = Math.max(0, params.start);
    const end =
      typeof params.end === 'number' && !Number.isNaN(params.end)
        ? Math.max(start, params.end)
        : start;
    lastKnownSelection = {
      start,
      end,
      scrollTop: typeof params.scrollTop === 'number' ? params.scrollTop : lastKnownSelection.scrollTop,
    };
    hasKnownSelection = true;
    return true;
  }

  /**
   * 코드에서 직접 텍스트(이미지 마크다운, 메모 링크, 음성 인식 결과 등)를 삽입·치환한 직후
   * 확정된 다음 커서 위치를 명시적으로 반영합니다.
   */
  function setExplicitSelection(selection: { start: number; end: number; scrollTop?: number }): void {
    const start = Math.max(0, selection.start);
    const end = Math.max(start, selection.end);
    lastKnownSelection = {
      start,
      end,
      scrollTop:
        typeof selection.scrollTop === 'number' ? selection.scrollTop : lastKnownSelection.scrollTop,
    };
    hasKnownSelection = true;
  }

  /**
   * 현재 본문에 텍스트나 이미지를 삽입할 정확한 범위를 계산합니다.
   * 우선순위: 1) 명시 전달 범위 -> 2) 현재 포커스된 본문의 실시간 선택 범위 -> 3) 마지막 유효 스냅샷 -> 4) 본문 끝(length)
   */
  function resolveInsertRange(params: ResolveInsertRangeParams): BodySelectionRange {
    const len = Math.max(0, params.bodyLength);
    if (params.explicitRange) {
      return clampRange(params.explicitRange, len);
    }
    const live = params.liveSelection;
    if (
      live &&
      live.isBodyFocused &&
      !live.isSubDialogOpen &&
      pickerFlowState === 'idle' &&
      typeof live.start === 'number' &&
      !Number.isNaN(live.start)
    ) {
      const s = Math.max(0, live.start);
      const e = typeof live.end === 'number' && !Number.isNaN(live.end) ? Math.max(s, live.end) : s;
      return clampRange({ start: s, end: e }, len);
    }
    if (hasKnownSelection) {
      return clampRange(lastKnownSelection, len);
    }
    return { start: len, end: len };
  }

  /**
   * [이미지 삽입] 버튼의 touchstart / pointerdown 시점(포커스 이탈 직전)에 호출하여
   * 현재 커서 위치를 즉시 잠그고, click 실행 전까지 합성 blur/selectionchange 오염을 방어합니다.
   */
  function armImageInsertTrigger(params: Omit<ResolveInsertRangeParams, 'explicitRange'>): BodySelectionRange {
    const live = params.liveSelection;
    if (
      live &&
      live.isBodyFocused &&
      !live.isSubDialogOpen &&
      typeof live.start === 'number' &&
      !Number.isNaN(live.start)
    ) {
      pickerFlowState = 'idle';
      recordLiveSelection({
        start: live.start,
        end: live.end,
        scrollTop: live.scrollTop,
        isBodyFocused: true,
        isSubDialogOpen: false,
      });
      pendingPickerRange = clampRange(lastKnownSelection, params.bodyLength);
      pickerFlowState = 'trigger-armed';
      return pendingPickerRange;
    }

    if (pickerFlowState === 'trigger-armed' && pendingPickerRange) {
      pendingPickerRange = clampRange(pendingPickerRange, params.bodyLength);
      return pendingPickerRange;
    }

    pickerFlowState = 'idle';
    pendingPickerRange = resolveInsertRange(params);
    pickerFlowState = 'trigger-armed';
    return pendingPickerRange;
  }

  /**
   * 이미지 소스 선택 시트(#img-source-modal)를 열기 직전에 호출합니다.
   */
  function openSourceSheet(params: Omit<ResolveInsertRangeParams, 'explicitRange'>): BodySelectionRange {
    if (!pendingPickerRange || (pickerFlowState !== 'trigger-armed' && pickerFlowState !== 'sheet-open')) {
      pickerFlowState = 'idle';
      pendingPickerRange = resolveInsertRange(params);
    } else {
      pendingPickerRange = clampRange(pendingPickerRange, params.bodyLength);
    }
    pickerFlowState = 'sheet-open';
    return pendingPickerRange;
  }

  /**
   * 시트에서 [카메라] / [보관함] / [선택 후 다듬기]를 눌렀을 때
   * 반드시 closeDialog(imgSourceModal) 호출 **이전에** 실행해야 합니다.
   * 이후 도착하는 <dialog>의 비동기 close 이벤트에서 pendingPickerRange가 지워지지 않도록 보호합니다.
   */
  function chooseExternalPicker(
    fallbackParams?: Omit<ResolveInsertRangeParams, 'explicitRange'>
  ): BodySelectionRange | null {
    if (!pendingPickerRange && fallbackParams) {
      pickerFlowState = 'idle';
      pendingPickerRange = resolveInsertRange(fallbackParams);
    }
    pickerFlowState = 'awaiting-os-picker';
    return pendingPickerRange;
  }

  /**
   * #img-source-modal의 취소 버튼, 배경 클릭, Esc 닫기 및 비동기 close 이벤트에서 호출합니다.
   * 오직 'sheet-open' 상태(외부 피커를 선택하지 않고 시트만 닫은 경우)일 때만 예약 범위를 해제합니다.
   */
  function onSourceSheetClosed(): void {
    if (pickerFlowState === 'sheet-open' || pickerFlowState === 'trigger-armed') {
      pendingPickerRange = null;
      pickerFlowState = 'idle';
    }
  }

  /**
   * 외부 OS 파일/카메라 피커가 취소되었을 때(cancel 이벤트 또는 빈 파일 선택) 호출합니다.
   * 마지막 유효 본문 커서(lastKnownSelection)는 그대로 유지합니다.
   */
  function cancelExternalPicker(): void {
    pendingPickerRange = null;
    pickerFlowState = 'idle';
  }

  /**
   * 외부 피커에서 파일이 선택되어 실제 삽입/크롭 처리에 들어갈 때 예약된 커서 범위를 꺼내 소모합니다.
   */
  function consumeRangeForPickedFile(bodyLength: number): BodySelectionRange {
    const captured = pendingPickerRange;
    pendingPickerRange = null;
    pickerFlowState = 'idle';
    return resolveInsertRange({ bodyLength, explicitRange: captured });
  }

  return {
    resetSession,
    onBodyUserInteractionStart,
    recordLiveSelection,
    setExplicitSelection,
    resolveInsertRange,
    armImageInsertTrigger,
    openSourceSheet,
    chooseExternalPicker,
    onSourceSheetClosed,
    cancelExternalPicker,
    consumeRangeForPickedFile,
    getSnapshot: (): BodySelectionSnapshot => ({ ...lastKnownSelection }),
    hasSelection: (): boolean => hasKnownSelection,
    getPendingRange: (): BodySelectionRange | null =>
      pendingPickerRange ? { ...pendingPickerRange } : null,
    getFlowState: (): ImagePickerFlowState => pickerFlowState,
  };
}
