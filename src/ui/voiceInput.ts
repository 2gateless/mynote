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

  function stopRecording() {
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

      // 음성 인식 구간(voiceSpanStart ~ voiceSpanEnd)만 부분 교체하여 녹음 중 키보드 편집이나 이미지 첨부 내용 보존
      const initialBefore = bodyTa.value.slice(0, targetRange.start);
      const initialAfter = bodyTa.value.slice(targetRange.end);
      const leadPad = initialBefore && !/\s$/.test(initialBefore) ? ' ' : '';
      const trailPad = initialAfter && !/^\s/.test(initialAfter) ? ' ' : '';
      if (leadPad || trailPad || targetRange.start !== targetRange.end) {
        bodyTa.value = initialBefore + leadPad + trailPad + initialAfter;
      }
      let voiceSpanStart = initialBefore.length + leadPad.length;
      let voiceSpanEnd = voiceSpanStart;
      let lastInjectedSpoken = '';
      let finalText = '';

      const rec = new SR();
      recognition = rec;
      rec.lang = 'ko-KR';
      rec.continuous = true;
      rec.interimResults = true;
      rec.onresult = (e: any) => {
        if (recognition !== rec || sessionTokenAtStart !== deps.getModalSessionToken()) return;
        let interim = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          if (e.results[i].isFinal) finalText += e.results[i][0].transcript;
          else interim += e.results[i][0].transcript;
        }
        const spoken = finalText + interim;
        const currentVal = bodyTa.value;
        // 사용자가 녹음 중 앞쪽을 직접 수정해 인덱스가 밀렸다면 직전 음성 문자열 위치를 재탐색해 안전하게 치환
        if (lastInjectedSpoken && currentVal.slice(voiceSpanStart, voiceSpanEnd) !== lastInjectedSpoken) {
          const foundIdx = currentVal.indexOf(lastInjectedSpoken);
          if (foundIdx !== -1) {
            voiceSpanStart = foundIdx;
            voiceSpanEnd = foundIdx + lastInjectedSpoken.length;
          } else {
            const cur = deps.resolveInsertRange();
            voiceSpanStart = cur.start;
            voiceSpanEnd = cur.end;
          }
        } else if (!lastInjectedSpoken) {
          voiceSpanStart = Math.min(voiceSpanStart, currentVal.length);
          voiceSpanEnd = Math.min(Math.max(voiceSpanStart, voiceSpanEnd), currentVal.length);
        }

        bodyTa.value = currentVal.slice(0, voiceSpanStart) + spoken + currentVal.slice(voiceSpanEnd);
        voiceSpanEnd = voiceSpanStart + spoken.length;
        lastInjectedSpoken = spoken;
        const caret = voiceSpanEnd;
        deps.setExplicitSelection({
          start: caret,
          end: caret,
          scrollTop: bodyTa.scrollTop
        });
        try {
          if (document.activeElement === bodyTa) {
            bodyTa.setSelectionRange(caret, caret);
          }
          const modalBox = $('note-modal')?.querySelector('.modal') as HTMLElement | null;
          if (modalBox) scrollTextareaCaretIntoView(modalBox, bodyTa, caret);
        } catch {}
        deps.onTextChanged();
      };
      rec.onerror = () => {
        if (recognition !== rec) return;
        stopRecording();
        showToast('음성 인식 오류');
      };
      rec.onend = () => {
        if (recognition === rec && isRecording) stopRecording();
      };
      rec.start();
      isRecording = true;
      voiceBtn.textContent = '녹음중';
      voiceBtn.classList.add('recording');
    };
  }

  return {
    bindVoiceButton,
    stopRecording,
  };
}
