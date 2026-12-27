// ── 내 메모 기반 멀티턴 AI 챗봇 (Personal RAG) UI 컨트롤러 (지연 로드 모듈)
// 메모리 관리 원칙:
// - 사용자가 챗봇을 열기 전까지 번들 로드 및 상시 메모리 점유 0바이트
// - 대화 히스토리는 최대 MAX_STORED_TURNS(24개 메시지) 슬라이딩 상한을 유지하여 장기 대화 시에도 DOM·힙 메모리 폭주 방지
// - 챗봇 창을 닫을 때 진행 중인 스트리밍을 즉시 중단(Abort)하고 벡터·본문 임시 인메모리 캐시를 즉시 반납
import { appState } from '../state';
import { CATEGORIES } from '../services/database';
import { escHtml, parseMarkdownBody } from '../utils/formatter';
import { showToast } from '../utils/toast';
import { syncNavigationHistory } from '../pwa';
import { $, openDialog, closeDialog, isDialogOpen } from './dom';
import { requestVerifiedPin } from './pinModal';
import type { PersonalRagChatSource, PersonalRagChatTurn, PersonalRagStageInfo } from '../services/ai';

export interface ChatbotModalDeps {
  getAi: () => Promise<typeof import('../services/ai')>;
  ensureSearchIndexReady: () => boolean;
  ensureAllNotesCache: () => void;
  warmFullBodySearchCache?: () => void;
  releaseMemoryCaches?: () => void;
  openAiConfigModal: () => Promise<void>;
  openNoteFromChatbot: (noteId: string) => Promise<void>;
  openAddModal: (preferredCatId?: string | null, prefillTitle?: string, prefillBody?: string) => void;
}

export interface ChatbotModalApi {
  openChatbotModal: (options?: { initialQuery?: string; preferredCategoryId?: string | null; resume?: boolean }) => Promise<void>;
  closeChatbotModal: (preserveForNoteJump?: boolean) => void;
  clearChatbotSession: () => void;
  hasActiveChatHistory: () => boolean;
}

const MAX_STORED_TURNS = 24;

const SUGGESTED_PROMPTS = [
  '내가 그동안 운동 루틴에 대해 적어둔 내용 요약해 줘',
  '최근 한 달 동안 기록한 주요 메모들 핵심만 정리해 줘',
  '건강이나 식단 관련해서 내가 적어둔 원칙들 모아줘',
  '좋은 글이나 책·문화 관련해서 인상 깊게 기록한 내용 요약해 줘',
];

let singletonApi: ChatbotModalApi | null = null;

export function initChatbotModalModule(deps: ChatbotModalDeps): ChatbotModalApi {
  if (singletonApi) return singletonApi;

  const modalEl = $('chatbot-modal') as HTMLElement | null;
  const boxEl = modalEl?.querySelector('.chatbot-box') as HTMLElement | null;
  const scopeSelect = $('chatbot-scope-select') as HTMLSelectElement | null;
  const statusBar = $('chatbot-status-bar') as HTMLElement | null;
  const messagesEl = $('chatbot-messages') as HTMLElement | null;
  const inputEl = $('chatbot-input') as HTMLTextAreaElement | null;
  const btnVoice = $('btn-chatbot-voice') as HTMLButtonElement | null;
  const btnSend = $('btn-chatbot-send') as HTMLButtonElement | null;
  const btnClear = $('btn-chatbot-clear') as HTMLButtonElement | null;
  const btnConfig = $('btn-chatbot-config') as HTMLButtonElement | null;
  const btnClose = $('btn-chatbot-close') as HTMLButtonElement | null;

  interface UiChatMessage extends PersonalRagChatTurn {
    id: number;
    renderedHtml?: string;
    isError?: boolean;
  }

  let msgSeq = 0;
  let chatHistory: UiChatMessage[] = [];
  let activeAbortController: AbortController | null = null;
  let isGenerating = false;
  let savedMessagesScrollTop = 0;
  let chatSessionToken = 0;
  let voiceRecognition: any = null;
  let isVoiceRecording = false;

  function stopChatbotVoice() {
    if (voiceRecognition) {
      try {
        voiceRecognition.onresult = null;
        voiceRecognition.onerror = null;
        voiceRecognition.onend = null;
        if (typeof voiceRecognition.abort === 'function') {
          voiceRecognition.abort();
        } else {
          voiceRecognition.stop();
        }
      } catch { /* 이미 종료된 음성 인식 객체 무시 */ }
      voiceRecognition = null;
    }
    isVoiceRecording = false;
    if (btnVoice) {
      btnVoice.classList.remove('recording');
      btnVoice.setAttribute('aria-pressed', 'false');
      btnVoice.textContent = '🎤';
      btnVoice.title = '음성으로 질문 입력';
    }
  }

  function startChatbotVoice() {
    if (!inputEl) return;
    const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SR) {
      showToast('이 브라우저는 음성 입력을 지원하지 않아요');
      return;
    }
    const baseText = inputEl.value.trim();
    const rec = new SR();
    rec.lang = 'ko-KR';
    rec.interimResults = true;
    rec.continuous = false;
    voiceRecognition = rec;
    isVoiceRecording = true;
    if (btnVoice) {
      btnVoice.classList.add('recording');
      btnVoice.setAttribute('aria-pressed', 'true');
      btnVoice.textContent = '⏹';
      btnVoice.title = '음성 입력 중지';
    }
    showToast('말씀해 주세요 🎤 (완료 후 전송 버튼을 누르세요)');

    rec.onresult = (event: any) => {
      let transcript = '';
      for (let i = 0; i < event.results.length; i++) {
        transcript += event.results[i][0].transcript;
      }
      const clean = transcript.trim();
      inputEl.value = baseText ? `${baseText} ${clean}`.trim() : clean;
      autoResizeInput();
    };
    rec.onerror = (event: any) => {
      const code = event?.error;
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        showToast('마이크 권한이 차단되어 있어요. 브라우저 설정에서 허용해 주세요');
      } else if (code !== 'aborted' && code !== 'no-speech') {
        showToast('음성 인식에 실패했어요. 다시 시도해 주세요');
      }
      stopChatbotVoice();
    };
    rec.onend = () => {
      stopChatbotVoice();
      inputEl.focus({ preventScroll: true });
    };
    try {
      rec.start();
    } catch {
      stopChatbotVoice();
      showToast('음성 입력을 시작할 수 없어요');
    }
  }

  function abortGeneration() {
    if (activeAbortController) {
      activeAbortController.abort();
      activeAbortController = null;
    }
    isGenerating = false;
    syncSendButtonUI();
  }

  function syncSendButtonUI() {
    if (!btnSend) return;
    if (isGenerating) {
      btnSend.textContent = '■ 중단';
      btnSend.classList.add('abort-mode');
      btnSend.title = '답변 생성 중단';
    } else {
      btnSend.textContent = '전송';
      btnSend.classList.remove('abort-mode');
      btnSend.title = '질문 보내기';
    }
  }

  function autoResizeInput() {
    if (!inputEl) return;
    inputEl.style.height = 'auto';
    const nextH = Math.min(120, Math.max(42, inputEl.scrollHeight));
    inputEl.style.height = `${nextH}px`;
  }

  function populateScopeSelect(selectedCatId?: string | null) {
    if (!scopeSelect) return;
    const allCount = Array.isArray(appState.allNotesCache) ? appState.allNotesCache.length : 0;
    const prevVal = selectedCatId !== undefined ? (selectedCatId || '') : scopeSelect.value;
    const optionsHtml = [
      `<option value="">전체 메모${allCount > 0 ? ` (${allCount.toLocaleString()})` : ''}</option>`,
      ...Object.entries(CATEGORIES).map(
        ([cid, info]) => `<option value="${escHtml(cid)}">${info.icon} ${escHtml(info.name)}</option>`
      ),
    ].join('');
    scopeSelect.innerHTML = optionsHtml;
    if (prevVal && prevVal in CATEGORIES) {
      scopeSelect.value = prevVal;
    } else {
      scopeSelect.value = '';
    }
  }

  async function refreshStatusBar() {
    if (!statusBar) return;
    try {
      const ai = await deps.getAi();
      const scopeCat = scopeSelect?.value || null;
      const stats = ai.getNotesRagCoverageStats(scopeCat);
      const scopeText = scopeCat && CATEGORIES[scopeCat]
        ? `${CATEGORIES[scopeCat].icon} ${CATEGORIES[scopeCat].name}`
        : '전체 메모';

      if (stats.totalNotesCount === 0) {
        statusBar.innerHTML = `<span>⏳ 메모 색인을 불러오는 중입니다...</span>`;
        return;
      }

      const needBackfillHint = stats.indexedEmbeddedCount < Math.floor(stats.totalNotesCount * 0.7);
      statusBar.innerHTML =
        `<span>📚 <b>${escHtml(scopeText)} ${stats.totalNotesCount.toLocaleString()}건</b> 대상 탐색` +
        (stats.indexedEmbeddedCount > 0 ? ` · 의미 벡터 ${stats.indexedEmbeddedCount.toLocaleString()}건` : ' · 키워드·본문 하이브리드 탐색') +
        `</span>` +
        (needBackfillHint
          ? `<button type="button" class="chatbot-status-link" data-open-ai-cfg="1">⚡ 벡터 색인 보강</button>`
          : '');
    } catch {
      statusBar.textContent = '📚 내 메모 전체를 기반으로 답변합니다.';
    }
  }

  function renderSourcesHtml(sources?: PersonalRagChatSource[]): string {
    if (!sources || sources.length === 0) return '';
    const chips = sources
      .map(src => {
        const cat = CATEGORIES[src.category];
        const icon = cat ? cat.icon : '📝';
        const pct = Math.round(src.score * 100);
        return (
          `<button type="button" class="chat-source-chip" data-chat-source-id="${escHtml(src.id)}" title="${escHtml(src.dateStr || '메모 열기')}">` +
          `<span>${icon}</span>` +
          `<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:190px">${escHtml(src.title)}</span>` +
          `<span class="chat-source-pct">${pct}%</span>` +
          `</button>`
        );
      })
      .join('');
    return `<div class="chat-sources-wrap"><span class="chat-sources-label">📚 참조 메모 (${sources.length}):</span>${chips}</div>`;
  }

  function renderAssistantActionsHtml(turn: UiChatMessage): string {
    if (turn.isError || !turn.content || !turn.content.trim()) return '';
    return (
      `<div style="display:flex;align-items:center;gap:6px;margin-top:8px;padding-top:6px;border-top:1px dashed var(--border-color)">` +
      `<button type="button" data-chat-copy-id="${turn.id}" style="font-size:11px;padding:3px 8px;border-radius:7px;border:1px solid var(--border-color);background:var(--white);color:var(--text-light);cursor:pointer;font-weight:600">📋 복사</button>` +
      `<button type="button" data-chat-save-id="${turn.id}" style="font-size:11px;padding:3px 8px;border-radius:7px;border:1px solid #C7D2FE;background:#EEF2FF;color:#4338CA;cursor:pointer;font-weight:600">📝 새 메모로 저장</button>` +
      `</div>`
    );
  }

  function renderWelcomeHtml(): string {
    const allCount = Array.isArray(appState.allNotesCache) ? appState.allNotesCache.length : 0;
    const countBadge = allCount > 0 ? `${allCount.toLocaleString()}개의 ` : '전체 ';
    return `
      <div class="chatbot-welcome">
        <div class="chatbot-welcome-title">✨ 내 ${countBadge}메모와 대화해 보세요</div>
        <div class="chatbot-welcome-desc">
          저장해 둔 모든 메모를 탐색하여 요약·비교·정리해 드립니다. 답변 속 <b>[[메모 제목]]</b>을 누르면 원문 메모로 바로 이동하며, 이어서 후속 질문도 할 수 있어요.
        </div>
        <div class="chatbot-suggestions">
          ${SUGGESTED_PROMPTS.map(
            p => `<button type="button" class="chatbot-suggest-chip" data-suggest-prompt="${escHtml(p)}">💬 "${escHtml(p)}"</button>`
          ).join('')}
        </div>
      </div>
    `;
  }

  function renderAllMessages(scrollToBottom = true) {
    if (!messagesEl) return;
    if (chatHistory.length === 0) {
      messagesEl.innerHTML = renderWelcomeHtml();
      return;
    }

    messagesEl.innerHTML = chatHistory
      .map(turn => {
        if (turn.role === 'user') {
          return `<div class="chat-row user" data-msg-id="${turn.id}"><div class="chat-bubble-user">${escHtml(turn.content)}</div></div>`;
        }
        const errStyle = turn.isError ? ' style="border-color:var(--danger);color:var(--danger)"' : '';
        const bodyHtml = turn.renderedHtml ?? escHtml(turn.content);
        return (
          `<div class="chat-row assistant" data-msg-id="${turn.id}">` +
          `<div class="chat-bubble-assistant"${errStyle}>` +
          `<div class="chat-assistant-content">${bodyHtml}</div>` +
          `${renderSourcesHtml(turn.sources)}` +
          `${renderAssistantActionsHtml(turn)}` +
          `</div></div>`
        );
      })
      .join('');

    if (scrollToBottom) {
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }
  }

  function trimHistoryToCap() {
    if (chatHistory.length <= MAX_STORED_TURNS) return;
    chatHistory = chatHistory.slice(chatHistory.length - MAX_STORED_TURNS);
  }

  function stageLabelHtml(info: PersonalRagStageInfo): string {
    const totalStr = info.totalScanned > 0 ? `${info.totalScanned.toLocaleString()}개 ` : '전체 ';
    if (info.phase === 'searching') {
      return `<div class="chat-stage-status"><div class="spinner" style="width:14px;height:14px;border-width:2px;margin:0"></div><span>🔍 내 ${totalStr}메모에서 관련 기록을 탐색하고 있어요...</span></div>`;
    }
    if (info.phase === 'reading') {
      return `<div class="chat-stage-status"><div class="spinner" style="width:14px;height:14px;border-width:2px;margin:0"></div><span>📖 연관 메모 ${info.matchedCount}건의 전체 내용을 읽고 있어요...</span></div>`;
    }
    return `<div class="chat-stage-status"><div class="spinner" style="width:14px;height:14px;border-width:2px;margin:0"></div><span>✍️ 연관 메모 ${info.matchedCount}건을 바탕으로 답변을 작성하고 있어요...</span></div>`;
  }

  let isPreparingQuestion = false;
  async function submitQuestion(rawText?: string) {
    stopChatbotVoice();
    if (isGenerating) {
      abortGeneration();
      return;
    }
    if (isPreparingQuestion) return;
    const q = (rawText !== undefined ? rawText : (inputEl?.value || '')).trim();
    if (!q) {
      showToast('질문할 내용을 입력해주세요 💬');
      inputEl?.focus();
      return;
    }

    let ai: Awaited<ReturnType<typeof deps.getAi>>;
    const prepToken = chatSessionToken;
    isPreparingQuestion = true;
    try {
      ai = await deps.getAi();
      if (prepToken !== chatSessionToken || !modalEl || !isDialogOpen(modalEl) || !appState.currentUser) {
        return;
      }
      if (!ai.hasAiCredentials() && appState.currentUser) {
        await ai.syncAiConfigFromUserMeta(() =>
          requestVerifiedPin(
            'AI 설정 복호화',
            '클라우드에 암호화된 API 키를 불러오려면 4자리 암호를 입력해주세요'
          )
        );
      }
      if (prepToken !== chatSessionToken || !modalEl || !isDialogOpen(modalEl) || !appState.currentUser) {
        return;
      }
      if (!ai.hasAiCredentials()) {
        showToast('챗봇을 사용하려면 먼저 ⚙️ AI 설정에서 Gemini API 키를 등록해주세요 ✨');
        closeChatbotModal(true);
        await deps.openAiConfigModal();
        return;
      }

      deps.ensureSearchIndexReady();
      deps.ensureAllNotesCache();

      if (inputEl && rawText === undefined) {
        inputEl.value = '';
        autoResizeInput();
      }
    } finally {
      isPreparingQuestion = false;
    }

    const priorTurnsForContext: PersonalRagChatTurn[] = chatHistory
      .filter(t => !t.isError && t.content.trim().length > 0)
      .map(t => ({ role: t.role, content: t.content, sources: t.sources }));

    const userTurn: UiChatMessage = {
      id: ++msgSeq,
      role: 'user',
      content: q,
    };
    const assistantTurn: UiChatMessage = {
      id: ++msgSeq,
      role: 'assistant',
      content: '',
      renderedHtml: stageLabelHtml({
        phase: 'searching',
        totalScanned: Array.isArray(appState.allNotesCache) ? appState.allNotesCache.length : 0,
        matchedCount: 0,
      }),
    };

    chatHistory.push(userTurn, assistantTurn);
    trimHistoryToCap();
    renderAllMessages(true);

    const abortCtrl = new AbortController();
    activeAbortController = abortCtrl;
    isGenerating = true;
    syncSendButtonUI();

    const getAssistantContentEl = () =>
      messagesEl?.querySelector(`.chat-row.assistant[data-msg-id="${assistantTurn.id}"] .chat-assistant-content`) as HTMLElement | null;
    const getAssistantBubbleEl = () =>
      messagesEl?.querySelector(`.chat-row.assistant[data-msg-id="${assistantTurn.id}"] .chat-bubble-assistant`) as HTMLElement | null;

    const isNearBottom = () => {
      if (!messagesEl) return true;
      return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 120;
    };

    let lastRenderTs = 0;
    let renderTimer: ReturnType<typeof setTimeout> | null = null;
    let latestStreamMd = '';

    const flushStreamMarkdown = async (md: string) => {
      if (abortCtrl.signal.aborted) return;
      const cleanMd = md.replace(/!\[[^\]]*\]\([^)]*\)/g, '').trim();
      if (!cleanMd) return;
      const stickBottom = isNearBottom();
      const html = await parseMarkdownBody(cleanMd);
      if (abortCtrl.signal.aborted) return;
      assistantTurn.content = cleanMd;
      assistantTurn.renderedHtml = html;
      const el = getAssistantContentEl();
      if (el) {
        el.innerHTML = html;
        if (stickBottom && messagesEl) {
          messagesEl.scrollTop = messagesEl.scrollHeight;
        }
      }
    };

    try {
      const scopeCatId = scopeSelect?.value || null;
      const res = await ai.askPersonalRagChatbotStream({
        userQuery: q,
        history: priorTurnsForContext,
        categoryId: scopeCatId,
        signal: abortCtrl.signal,
        onStage: (stage) => {
          if (abortCtrl.signal.aborted || assistantTurn.content) return;
          const stageHtml = stageLabelHtml(stage);
          assistantTurn.renderedHtml = stageHtml;
          const el = getAssistantContentEl();
          if (el) el.innerHTML = stageHtml;
        },
        onChunk: (accumulated) => {
          if (abortCtrl.signal.aborted) return;
          latestStreamMd = accumulated;
          const now = Date.now();
          if (!renderTimer && now - lastRenderTs >= 110) {
            lastRenderTs = now;
            flushStreamMarkdown(accumulated).catch(() => {});
          } else if (!renderTimer) {
            renderTimer = setTimeout(() => {
              renderTimer = null;
              lastRenderTs = Date.now();
              if (latestStreamMd) flushStreamMarkdown(latestStreamMd).catch(() => {});
            }, 110);
          }
        },
      });

      if (renderTimer) {
        clearTimeout(renderTimer);
        renderTimer = null;
      }
      if (abortCtrl.signal.aborted) return;

      const finalClean = res.answer.replace(/!\[[^\]]*\]\([^)]*\)/g, '').trim();
      const finalHtml = await parseMarkdownBody(finalClean);
      if (abortCtrl.signal.aborted) return;
      assistantTurn.content = finalClean;
      assistantTurn.renderedHtml = finalHtml;
      assistantTurn.sources = res.sources;

      const bubbleEl = getAssistantBubbleEl();
      if (bubbleEl) {
        bubbleEl.innerHTML = `<div class="chat-assistant-content">${finalHtml}</div>${renderSourcesHtml(res.sources)}${renderAssistantActionsHtml(assistantTurn)}`;
      }
      if (messagesEl && isNearBottom()) {
        messagesEl.scrollTop = messagesEl.scrollHeight;
      }
      refreshStatusBar().catch(() => {});
    } catch (err: any) {
      if (renderTimer) {
        clearTimeout(renderTimer);
        renderTimer = null;
      }
      if (ai.isAbortError(err, abortCtrl.signal)) {
        if (!assistantTurn.content) {
          assistantTurn.content = '답변 생성이 중단되었습니다.';
          assistantTurn.renderedHtml = `<span style="color:var(--text-light)">⏹ 답변 생성이 중단되었습니다.</span>`;
        }
        const el = getAssistantContentEl();
        if (el && assistantTurn.renderedHtml) el.innerHTML = assistantTurn.renderedHtml;
        return;
      }
      const errMsg = err?.message || '알 수 없는 오류가 발생했습니다.';
      assistantTurn.isError = true;
      assistantTurn.content = errMsg;
      assistantTurn.renderedHtml = `⚠️ ${escHtml(errMsg)}`;
      renderAllMessages(true);
    } finally {
      if (activeAbortController === abortCtrl) {
        activeAbortController = null;
      }
      isGenerating = false;
      syncSendButtonUI();
    }
  }

  // 모바일 가상 키보드 올라올 때 챗봇 다이얼로그 높이 실시간 동기화
  let vvRaf = 0;
  function syncChatbotViewport() {
    if (!modalEl || !isDialogOpen(modalEl) || !window.visualViewport) return;
    const vv = window.visualViewport;
    modalEl.style.height = `${Math.floor(vv.height)}px`;
    modalEl.style.top = `${Math.floor(vv.offsetTop)}px`;
    modalEl.style.bottom = 'auto';
    if (boxEl) {
      boxEl.style.maxHeight = `${Math.max(260, Math.floor(vv.height - 8))}px`;
    }
  }

  function resetChatbotViewport() {
    if (!modalEl) return;
    modalEl.style.height = '';
    modalEl.style.top = '';
    modalEl.style.bottom = '';
    if (boxEl) boxEl.style.maxHeight = '';
  }

  if (typeof window !== 'undefined' && window.visualViewport) {
    const onVv = () => {
      if (!modalEl || !isDialogOpen(modalEl) || vvRaf) return;
      vvRaf = requestAnimationFrame(() => {
        vvRaf = 0;
        syncChatbotViewport();
      });
    };
    window.visualViewport.addEventListener('resize', onVv, { passive: true });
    window.visualViewport.addEventListener('scroll', onVv, { passive: true });
  }

  async function openChatbotModal(options?: {
    initialQuery?: string;
    preferredCategoryId?: string | null;
    resume?: boolean;
  }) {
    if (!modalEl) return;
    deps.ensureSearchIndexReady();
    deps.ensureAllNotesCache();
    deps.warmFullBodySearchCache?.();

    if (!options?.resume) {
      populateScopeSelect(options?.preferredCategoryId ?? null);
    } else if (scopeSelect && scopeSelect.options.length <= 1) {
      populateScopeSelect(null);
    }

    openDialog(modalEl);
    syncChatbotViewport();
    syncNavigationHistory();
    refreshStatusBar().catch(() => {});

    if (options?.resume && chatHistory.length > 0) {
      renderAllMessages(false);
      if (messagesEl && savedMessagesScrollTop > 0) {
        messagesEl.scrollTop = savedMessagesScrollTop;
      }
    } else {
      renderAllMessages(true);
    }

    if (options?.initialQuery && options.initialQuery.trim()) {
      await submitQuestion(options.initialQuery.trim());
    } else if (window.innerWidth >= 640) {
      // 데스크톱에서만 입력창 자동 포커스 (모바일에서는 추천 질문 칩을 먼저 한눈에 볼 수 있도록 키보드 강제 팝업 억제)
      inputEl?.focus({ preventScroll: true });
    }
  }

  function closeChatbotModal(preserveForNoteJump = false) {
    if (!modalEl) return;
    if (messagesEl) {
      savedMessagesScrollTop = messagesEl.scrollTop;
    }
    abortGeneration();
    stopChatbotVoice();
    resetChatbotViewport();
    if (isDialogOpen(modalEl)) {
      closeDialog(modalEl);
    }
    if (!preserveForNoteJump) {
      deps.releaseMemoryCaches?.();
    }
    syncNavigationHistory();
  }

  function clearChatbotSession() {
    chatSessionToken++;
    abortGeneration();
    stopChatbotVoice();
    chatHistory = [];
    savedMessagesScrollTop = 0;
    if (inputEl) {
      inputEl.value = '';
      autoResizeInput();
    }
    if (modalEl && isDialogOpen(modalEl)) {
      renderAllMessages(true);
    } else if (messagesEl) {
      messagesEl.innerHTML = '';
    }
  }

  // 이벤트 바인딩
  if (btnClose) {
    btnClose.onclick = () => closeChatbotModal(false);
  }
  if (btnClear) {
    btnClear.onclick = () => {
      if (chatHistory.length === 0) return;
      clearChatbotSession();
      showToast('새 대화를 시작합니다 💬');
    };
  }
  if (btnConfig) {
    btnConfig.onclick = async () => {
      closeChatbotModal(true);
      await deps.openAiConfigModal();
    };
  }
  if (scopeSelect) {
    scopeSelect.addEventListener('change', () => {
      refreshStatusBar().catch(() => {});
    });
  }
  if (statusBar) {
    statusBar.addEventListener('click', async e => {
      const target = e.target as HTMLElement;
      if (target.closest('[data-open-ai-cfg]')) {
        closeChatbotModal(true);
        await deps.openAiConfigModal();
      }
    });
  }
  if (btnVoice) {
    btnVoice.onclick = () => {
      if (isVoiceRecording) {
        stopChatbotVoice();
      } else {
        startChatbotVoice();
      }
    };
  }
  if (btnSend) {
    btnSend.onclick = () => {
      submitQuestion();
    };
  }
  if (inputEl) {
    inputEl.addEventListener('input', () => autoResizeInput());
    inputEl.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        if (!isGenerating) {
          submitQuestion();
        }
      }
    });
  }
  if (messagesEl) {
    messagesEl.addEventListener('click', e => {
      const target = e.target as HTMLElement;

      const copyBtn = target.closest('[data-chat-copy-id]') as HTMLElement | null;
      if (copyBtn) {
        const msgId = Number(copyBtn.dataset.chatCopyId);
        const turn = chatHistory.find(t => t.id === msgId);
        if (turn?.content) {
          if (navigator.clipboard?.writeText) {
            navigator.clipboard.writeText(turn.content)
              .then(() => showToast('답변을 클립보드에 복사했어요 📋'))
              .catch(() => showToast('복사에 실패했어요'));
          } else {
            try {
              const ta = document.createElement('textarea');
              ta.value = turn.content;
              ta.style.position = 'fixed';
              ta.style.opacity = '0';
              document.body.appendChild(ta);
              ta.select();
              document.execCommand('copy');
              document.body.removeChild(ta);
              showToast('답변을 클립보드에 복사했어요 📋');
            } catch {
              showToast('복사에 실패했어요');
            }
          }
        }
        return;
      }

      const saveBtn = target.closest('[data-chat-save-id]') as HTMLElement | null;
      if (saveBtn) {
        const msgId = Number(saveBtn.dataset.chatSaveId);
        const idx = chatHistory.findIndex(t => t.id === msgId);
        const turn = idx >= 0 ? chatHistory[idx] : null;
        if (turn?.content) {
          const prevUser = idx > 0 && chatHistory[idx - 1]?.role === 'user' ? chatHistory[idx - 1].content.trim() : '';
          const title = prevUser
            ? `[AI 요약] ${prevUser.slice(0, 40)}${prevUser.length > 40 ? '…' : ''}`
            : '[AI 요약] 내 메모 정리';
          const refLinks = (turn.sources || []).length > 0
            ? `\n\n---\n참조 메모: ${(turn.sources || []).map(s => `[[${s.title}]]`).join(', ')}`
            : '';
          const body = `${turn.content}${refLinks}`;
          const preferredCat = scopeSelect?.value || null;
          closeChatbotModal(true);
          deps.openAddModal(preferredCat, title, body);
        }
        return;
      }

      const suggestBtn = target.closest('[data-suggest-prompt]') as HTMLElement | null;
      if (suggestBtn?.dataset.suggestPrompt) {
        submitQuestion(suggestBtn.dataset.suggestPrompt);
        return;
      }

      const sourceChip = target.closest('[data-chat-source-id]') as HTMLElement | null;
      if (sourceChip?.dataset.chatSourceId) {
        const targetId = sourceChip.dataset.chatSourceId;
        closeChatbotModal(true);
        deps.openNoteFromChatbot(targetId);
        return;
      }

      const wikiLink = target.closest('.note-link[data-note-id]') as HTMLElement | null;
      if (wikiLink?.dataset.noteId) {
        const targetId = wikiLink.dataset.noteId;
        closeChatbotModal(true);
        deps.openNoteFromChatbot(targetId);
        return;
      }

      const brokenLink = target.closest('.note-link.broken[data-broken-title]') as HTMLElement | null;
      if (brokenLink?.dataset.brokenTitle) {
        const titleToCreate = brokenLink.dataset.brokenTitle;
        const preferredCat = scopeSelect?.value || null;
        closeChatbotModal(true);
        deps.openAddModal(preferredCat, titleToCreate);
      }
    });
  }
  if (modalEl) {
    modalEl.addEventListener('click', e => {
      if ((e.target as HTMLElement).id === 'chatbot-modal') {
        closeChatbotModal(false);
      }
    });
    modalEl.addEventListener('close', () => {
      chatSessionToken++;
      abortGeneration();
      resetChatbotViewport();
    });
    modalEl.addEventListener('cancel', e => {
      e.preventDefault();
      closeChatbotModal(false);
    });
  }

  singletonApi = {
    openChatbotModal,
    closeChatbotModal,
    clearChatbotSession,
    hasActiveChatHistory: () => chatHistory.length > 0,
  };
  return singletonApi;
}
