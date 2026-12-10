// Toast 메시지 유틸리티 (Popover API Top Layer 지원 + 연속 호출 시 깜빡임 방지 + 실행 취소 액션 보호 큐잉 지원)
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let toastHideTimer: ReturnType<typeof setTimeout> | null = null;
let activeActionUntil = 0;
let queuedInfoMsg: { msg: string; durationMs?: number } | null = null;

export interface ToastOptions {
  actionLabel?: string;
  onAction?: () => void;
  durationMs?: number;
}

export function hideToastImmediate() {
  const t = document.getElementById('toast') as (HTMLElement & {
    hidePopover?: () => void;
  }) | null;
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  if (toastHideTimer) {
    clearTimeout(toastHideTimer);
    toastHideTimer = null;
  }
  activeActionUntil = 0;
  queuedInfoMsg = null;
  if (!t) return;
  t.classList.remove('show', 'has-action');
  if (typeof t.hidePopover === 'function') {
    try {
      if (t.matches(':popover-open')) t.hidePopover();
    } catch {}
  }
}

export function showToast(msg: string, options?: ToastOptions) {
  const t = document.getElementById('toast') as (HTMLElement & {
    showPopover?: () => void;
    hidePopover?: () => void;
  }) | null;
  if (!t) return;

  const hasAction = Boolean(options?.actionLabel && typeof options?.onAction === 'function');

  // 실행 취소(Undo) 등 액션 토스트가 표시 중일 때는 일반 안내 토스트가 버튼을 덮어써서 소멸시키지 않도록 대기열에 보관
  if (!hasAction && Date.now() < activeActionUntil && t.classList.contains('has-action')) {
    queuedInfoMsg = { msg, durationMs: options?.durationMs };
    return;
  }

  if (toastHideTimer) {
    clearTimeout(toastHideTimer);
    toastHideTimer = null;
  }

  const duration = options?.durationMs ?? (hasAction ? 5200 : 2500);
  if (hasAction) {
    activeActionUntil = Date.now() + duration;
    queuedInfoMsg = null;
  } else {
    activeActionUntil = 0;
  }

  t.textContent = '';
  if (hasAction) {
    t.classList.add('has-action');
    const msgSpan = document.createElement('span');
    msgSpan.className = 'toast-msg-text';
    msgSpan.textContent = msg;
    const actionBtn = document.createElement('button');
    actionBtn.type = 'button';
    actionBtn.className = 'toast-action-btn';
    actionBtn.textContent = options!.actionLabel!;
    actionBtn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      hideToastImmediate();
      options!.onAction?.();
    };
    t.appendChild(msgSpan);
    t.appendChild(actionBtn);
  } else {
    t.classList.remove('has-action');
    t.textContent = msg;
  }

  // Popover API 지원 브라우저에서는 <dialog> Top Layer 위에서도 가려지지 않도록 showPopover 호출
  if (typeof t.showPopover === 'function') {
    try {
      if (t.matches(':popover-open')) {
        t.hidePopover?.();
      }
      t.showPopover();
    } catch {}
  }
  t.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    activeActionUntil = 0;
    if (queuedInfoMsg) {
      const next = queuedInfoMsg;
      queuedInfoMsg = null;
      t.classList.remove('has-action');
      showToast(next.msg, { durationMs: next.durationMs });
      return;
    }
    t.classList.remove('show', 'has-action');
    if (typeof t.hidePopover === 'function') {
      toastHideTimer = setTimeout(() => {
        toastHideTimer = null;
        try {
          if (t.matches(':popover-open')) t.hidePopover?.();
        } catch {}
      }, 320);
    }
  }, duration);
}
