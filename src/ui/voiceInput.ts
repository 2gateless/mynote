// ── 메모 작성·수정 모달 Web Speech API 실시간 음성 인식 입력 컨트롤러 모듈
import { $ } from './dom';
import { scrollTextareaCaretIntoView } from './caretScroll';
import { showToast } from '../utils/toast';

export interface VoiceInputControllerDeps {
  getBodyTextarea: () => HTMLTextAreaElement | null;
  getModalSessionToken: () => number;
  syncBodySelectionBeforeStart: () => void;
  resolveInsertRange: () => { start: number; end: number };
  setExplicitSelection: (sel: { start: number; end: number; scrollTop: number }) => void;
  onTextChanged: () => void;
}

export function createVoiceInputController(deps: VoiceInputControllerDeps) {
  let recognition: any = null;
  let isRecording = false;
  let caretScrollRafId: number | null = null;

  function cancelPendingCaretScroll() {
    if (caretScrollRafId !== null) {
      cancelAnimationFrame(caretScrollRafId);
      caretScrollRafId = null;
    }
  }

  function stopRecording() {
    cancelPendingCaretScroll();
    if (recognition) {
      try {
        recognition.onresult = null;
        recognition.onerror = null;
        recognition.onend = null;
        if (typeof recognition.abort === 'function') {
          recognition.abort();
        } else {
          recognition.stop();
        }
      } catch {}
      recognition = null;
    }
    isRecording = false;
    const vb = $('voice-btn');
    if (vb) {
      vb.textContent = '음성';
      vb.classList.remove('recording');
    }
  }

  function bindVoiceButton() {
    const voiceBtn = $('voice-btn');
    if (!voiceBtn) return;

    voiceBtn.addEventListener('touchstart', () => deps.syncBodySelectionBeforeStart(), { passive: true });
    voiceBtn.addEventListener('pointerdown', () => deps.syncBodySelectionBeforeStart(), { passive: true });
    voiceBtn.addEventListener('mousedown', e => e.preventDefault());

    voiceBtn.onclick = () => {
      if (isRecording) {
        stopRecording();
        return;
      }
      const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
      if (!SR) {
        showToast('이 브라우저는 음성 입력을 지원하지 않아요');
        return;
      }
      const bodyTa = deps.getBodyTextarea();
      if (!bodyTa) return;
      const sessionTokenAtStart = deps.getModalSessionToken();
      const targetRange = deps.resolveInsertRange();

      // 음성 인식 구간(voiceSpanStart ~ voiceSpanEnd)은 실제 음성 결과가 처음 도착할 때까지 본문을 덮어쓰지 않고 보존
      let voiceSpanStart = targetRange.start;
      let voiceSpanEnd = targetRange.end;
      let pendingLeadPad = (() => {
        const b = bodyTa.value.slice(0, targetRange.start);
        return b && !/\s$/.test(b) ? ' ' : '';
      })();
      let pendingTrailPad = (() => {
        const a = bodyTa.value.slice(targetRange.end);
        return a && !/^\s/.test(a) ? ' ' : '';
      })();
      let hasInjectedVoiceOnce = false;
      let lastInjectedSpoken = '';
      let lastCaretScrollAt = 0;
      let lastFinalLength = 0;
      const modalBox = $('note-modal')?.querySelector('.modal') as HTMLElement | null;

      const rec = new SR();
      recognition = rec;
      rec.lang = 'ko-KR';
      rec.continuous = true;
      rec.interimResults = true;
      rec.onresult = (e: any) => {
        if (recognition !== rec || sessionTokenAtStart !== deps.getModalSessionToken()) return;
        // Android Chrome continuous 모드에서 e.resultIndex가 0으로 초기화되며 재전달되는 경우 중복 누적을 막기 위해 전체 결과에서 재구성
        let finalText = '';
        let interim = '';
        for (let i = 0; i < e.results.length; i++) {
          const transcript = e.results[i]?.[0]?.transcript || '';
          if (e.results[i]?.isFinal) finalText += transcript;
          else interim += transcript;
        }
        const rawSpoken = finalText + interim;
        if (!rawSpoken) return;
        const hasNewFinal = finalText.length > lastFinalLength;
        lastFinalLength = finalText.length;

        const currentVal = bodyTa.value;
        let spokenToInject = rawSpoken;
        if (!hasInjectedVoiceOnce) {
          hasInjectedVoiceOnce = true;
          voiceSpanStart = Math.min(voiceSpanStart, currentVal.length);
          voiceSpanEnd = Math.min(Math.max(voiceSpanStart, voiceSpanEnd), currentVal.length);
          const curBefore = currentVal.slice(0, voiceSpanStart);
          const curAfter = currentVal.slice(voiceSpanEnd);
          pendingLeadPad = curBefore && !/\s$/.test(curBefore) ? ' ' : '';
          pendingTrailPad = curAfter && !/^\s/.test(curAfter) ? ' ' : '';
          spokenToInject = pendingLeadPad + rawSpoken + pendingTrailPad;
        } else {
          spokenToInject = pendingLeadPad + rawSpoken + pendingTrailPad;
          // 사용자가 녹음 중 앞쪽을 직접 수정해 인덱스가 밀렸다면 기존 voiceSpanStart와 가장 가까운 음성 문자열 위치를 재탐색해 안전하게 치환
          if (lastInjectedSpoken && currentVal.slice(voiceSpanStart, voiceSpanEnd) !== lastInjectedSpoken) {
            let bestIdx = -1;
            let bestDist = Infinity;
            let searchPos = 0;
            while (searchPos <= currentVal.length) {
              const hit = currentVal.indexOf(lastInjectedSpoken, searchPos);
              if (hit === -1) break;
              const dist = Math.abs(hit - voiceSpanStart);
              if (dist < bestDist) {
                bestDist = dist;
                bestIdx = hit;
              }
              searchPos = hit + 1;
            }
            if (bestIdx !== -1 && bestDist <= 200) {
              voiceSpanStart = bestIdx;
              voiceSpanEnd = bestIdx + lastInjectedSpoken.length;
            } else {
              const cur = deps.resolveInsertRange();
              voiceSpanStart = cur.start;
              voiceSpanEnd = cur.end;
              const curBefore = currentVal.slice(0, voiceSpanStart);
              const curAfter = currentVal.slice(voiceSpanEnd);
              pendingLeadPad = curBefore && !/\s$/.test(curBefore) ? ' ' : '';
              pendingTrailPad = curAfter && !/^\s/.test(curAfter) ? ' ' : '';
              spokenToInject = pendingLeadPad + rawSpoken + pendingTrailPad;
            }
          }
        }

        const prevScrollTop = bodyTa.scrollTop;
        let replaced = false;
        try {
          if (document.activeElement === bodyTa && typeof document.execCommand === 'function') {
            bodyTa.setSelectionRange(voiceSpanStart, voiceSpanEnd);
            replaced = document.execCommand('insertText', false, spokenToInject);
          }
        } catch {
          replaced = false;
        }
        if (!replaced) {
          if (typeof bodyTa.setRangeText === 'function') {
            bodyTa.setRangeText(spokenToInject, voiceSpanStart, voiceSpanEnd, 'end');
          } else {
            bodyTa.value = currentVal.slice(0, voiceSpanStart) + spokenToInject + currentVal.slice(voiceSpanEnd);
          }
        }
        bodyTa.scrollTop = prevScrollTop;
        voiceSpanEnd = voiceSpanStart + spokenToInject.length;
        lastInjectedSpoken = spokenToInject;
        const caret = voiceSpanEnd - pendingTrailPad.length;
        deps.setExplicitSelection({
          start: caret,
          end: caret,
          scrollTop: bodyTa.scrollTop
        });
        try {
          if (document.activeElement === bodyTa) {
            bodyTa.setSelectionRange(caret, caret);
          }
          // 모바일 입력 핫패스 레이아웃 스래싱 방지: 최종 확정(isFinal) 또는 250ms 간격으로만 rAF 미러 스크롤 실행
          const now = Date.now();
          if (modalBox && (hasNewFinal || now - lastCaretScrollAt >= 250) && caretScrollRafId === null) {
            lastCaretScrollAt = now;
            const targetCaret = caret;
            caretScrollRafId = requestAnimationFrame(() => {
              caretScrollRafId = null;
              if (recognition !== rec || sessionTokenAtStart !== deps.getModalSessionToken()) return;
              try {
                scrollTextareaCaretIntoView(modalBox, bodyTa, targetCaret);
              } catch {}
            });
          }
        } catch {}
        deps.onTextChanged();
      };
      rec.onerror = (errEvt: any) => {
        if (recognition !== rec) return;
        const code = String(errEvt?.error || '');
        if (code === 'aborted') return;
        if (code === 'no-speech') {
          showToast('음성이 감지되지 않았어요');
          return;
        }
        stopRecording();
        showToast(code === 'not-allowed' ? '마이크 사용 권한이 필요합니다' : '음성 인식 오류');
      };
      rec.onend = () => {
        if (recognition === rec && isRecording) stopRecording();
      };
      try {
        rec.start();
        isRecording = true;
        voiceBtn.textContent = '녹음중';
        voiceBtn.classList.add('recording');
      } catch {
        recognition = null;
        isRecording = false;
        showToast('음성 인식을 시작할 수 없어요');
      }
    };
  }

  return {
    bindVoiceButton,
    stopRecording,
  };
}
