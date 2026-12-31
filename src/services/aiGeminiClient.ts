// ── Gemini REST/SSE 공통 클라이언트, 재시도, Abort 유틸리티 ──

export const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

export const SPENDING_CAP_USER_MSG =
  'Google AI Studio 월간 사용 한도(spending cap)를 초과했습니다. https://aistudio.google.com/spend 에서 프로젝트 한도를 조정하거나 결제 설정을 확인해 주세요.';

export interface GeminiErrorDetail {
  retryDelay?: string;
  [key: string]: unknown;
}

export interface GeminiErrorPayload {
  error?: {
    message?: string;
    code?: number;
    status?: string;
    details?: GeminiErrorDetail[];
  };
}

export interface GeminiContentPart {
  text?: string;
  thought?: boolean;
  inlineData?: {
    mimeType: string;
    data: string;
  };
  inline_data?: {
    mime_type: string;
    data: string;
  };
  [key: string]: unknown;
}

export interface GeminiContentMessage {
  role: 'user' | 'model';
  parts: GeminiContentPart[];
}

export interface GeminiStreamModelResult {
  ok: boolean;
  status: number;
  answer?: string;
  errorMsg?: string;
  fatal?: boolean;
}

export interface GeminiHttpError extends Error {
  status?: number;
}

export interface StreamGeminiOptions {
  modelName: string;
  apiKey: string;
  systemInstruction: string;
  contents: GeminiContentMessage[];
  buildGenerationConfig: (cleanModel: string, disableThinking: boolean) => Record<string, unknown>;
  onChunk?: (accumulatedText: string) => void;
  signal?: AbortSignal;
}

export function buildGeminiHeaders(apiKey: string, includeJson = true): Record<string, string> {
  const headers: Record<string, string> = {
    'x-goog-api-key': apiKey,
  };
  if (includeJson) {
    headers['Content-Type'] = 'application/json';
  }
  return headers;
}

export function createAbortError(): Error {
  const err = new Error('요청이 취소되었습니다.');
  err.name = 'AbortError';
  return err;
}

export function isSpendingCapErrorMessage(msg: string): boolean {
  return /monthly spending cap|project spend cap|spending cap/i.test(msg || '');
}

export function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  const name = err instanceof Error ? err.name : (typeof err === 'object' && err !== null && 'name' in err ? String((err as { name?: unknown }).name) : '');
  return name === 'AbortError' || Boolean(signal?.aborted);
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 429 응답의 RetryInfo(예: "retryDelay": "23s")에서 대기 시간을 읽어옴 (없으면 null) */
export function parseRetryDelayMs(errJson: GeminiErrorPayload | null | undefined): number | null {
  const details = errJson?.error?.details;
  if (!Array.isArray(details)) return null;
  for (const d of details) {
    const raw = d?.retryDelay;
    if (typeof raw === 'string') {
      const sec = parseFloat(raw);
      if (Number.isFinite(sec)) {
        return Math.max(1000, Math.min(60000, Math.ceil(sec * 1000)));
      }
    }
  }
  return null;
}

/** Gemini 응답 parts 배열에서 thought(내부 추론)를 제외한 가시 텍스트만 추출 */
export function extractVisibleTextFromParts(parts: GeminiContentPart[] | unknown[]): string {
  if (!Array.isArray(parts)) return '';
  let out = '';
  for (const p of parts) {
    if (!p || typeof p !== 'object') continue;
    const part = p as GeminiContentPart;
    if (!part.thought && typeof part.text === 'string') {
      out += part.text;
    }
  }
  return out;
}

/** 429(할당량 초과)/503(일시 과부하)에 한해 지수 백오프로 재시도. 취소 및 그 외 오류는 즉시 throw */
export async function postGeminiWithRetry<T = unknown>(
  url: string,
  body: unknown,
  apiKey: string,
  maxRetries: number,
  signal?: AbortSignal
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    throwIfAborted(signal);
    const res = await fetch(url, {
      method: 'POST',
      headers: buildGeminiHeaders(apiKey, true),
      body: JSON.stringify(body),
      signal,
    });
    if (res.ok) return (await res.json()) as T;

    const errJson = (await res.json().catch(() => ({}))) as GeminiErrorPayload;
    const errMsg = errJson?.error?.message || `HTTP ${res.status}`;
    if (isSpendingCapErrorMessage(errMsg)) {
      const err: GeminiHttpError = new Error(SPENDING_CAP_USER_MSG);
      err.status = res.status;
      throw err;
    }
    const retryable = res.status === 429 || res.status === 503;
    if (!retryable || attempt >= maxRetries) {
      const err: GeminiHttpError = new Error(`Gemini 임베딩 오류 (${res.status}): ${errMsg}`);
      err.status = res.status;
      throw err;
    }
    const waitMs = parseRetryDelayMs(errJson) ?? Math.min(60000, 5000 * 2 ** attempt);
    console.warn(`임베딩 API ${res.status} — ${Math.round(waitMs / 1000)}초 후 재시도 (${attempt + 1}/${maxRetries})`);
    await sleep(waitMs, signal);
  }
}

/**
 * Gemini `streamGenerateContent?alt=sse` 공통 호출기.
 * thinking 비활성 400 폴백, spending cap 즉시 중단, 429/503 1회 재시도, SSE 청크 파싱을 통합 처리합니다.
 */
export async function streamGenerateContentSse(
  options: StreamGeminiOptions
): Promise<GeminiStreamModelResult> {
  const {
    modelName,
    apiKey,
    systemInstruction,
    contents,
    buildGenerationConfig,
    onChunk,
    signal,
  } = options;

  const cleanModel = modelName.replace(/^models\//, '');
  const url = `${GEMINI_API_BASE}/models/${cleanModel}:streamGenerateContent?alt=sse`;

  let useThinkingDisabled = true;
  let retriedTransient = false;
  for (let loop = 0; loop < 4; loop++) {
    throwIfAborted(signal);
    const res = await fetch(url, {
      method: 'POST',
      headers: buildGeminiHeaders(apiKey, true),
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents,
        generationConfig: buildGenerationConfig(cleanModel, useThinkingDisabled),
      }),
      signal,
    });

    if (!res.ok) {
      const errJson = (await res.json().catch(() => ({}))) as GeminiErrorPayload;
      const errorMsg = errJson?.error?.message || `HTTP ${res.status}`;
      if (res.status === 400 && useThinkingDisabled && /thinking/i.test(errorMsg)) {
        useThinkingDisabled = false;
        continue;
      }
      if (isSpendingCapErrorMessage(errorMsg)) {
        throw new Error(SPENDING_CAP_USER_MSG);
      }
      if ((res.status === 429 || res.status === 503) && !retriedTransient) {
        retriedTransient = true;
        await sleep(1200, signal);
        continue;
      }
      const fatal = res.status === 401 || res.status === 403;
      return { ok: false, status: res.status, errorMsg, fatal };
    }

    if (!res.body) {
      return { ok: false, status: 500, errorMsg: '스트리밍 응답 본문이 없습니다.' };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let accumulated = '';
    let streamErrorMsg: string | null = null;

    const consumeSseLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) return;
      const jsonStr = trimmed.slice(5).trim();
      if (!jsonStr || jsonStr === '[DONE]') return;
      try {
        const chunkJson = JSON.parse(jsonStr) as {
          error?: { message?: string };
          candidates?: Array<{ content?: { parts?: GeminiContentPart[] } }>;
        };
        if (chunkJson?.error?.message) {
          streamErrorMsg = chunkJson.error.message;
          return;
        }
        const parts = chunkJson?.candidates?.[0]?.content?.parts || [];
        const delta = extractVisibleTextFromParts(parts);
        if (delta) {
          accumulated += delta;
          onChunk?.(accumulated);
        }
      } catch {
        // 불완전 SSE 청크는 다음 청크와 결합되므로 무시
      }
    };

    try {
      while (true) {
        if (signal?.aborted) {
          await reader.cancel().catch(() => {});
          throw createAbortError();
        }
        const { value, done } = await reader.read();
        if (done) {
          buffer += decoder.decode();
          if (buffer.trim()) {
            for (const tailLine of buffer.split(/\r?\n/)) {
              consumeSseLine(tailLine);
            }
          }
          break;
        }
        if (signal?.aborted) {
          await reader.cancel().catch(() => {});
          throw createAbortError();
        }
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          consumeSseLine(line);
        }
      }
    } catch (readErr) {
      await reader.cancel().catch(() => {});
      throw readErr;
    }

    if (streamErrorMsg) {
      if (isSpendingCapErrorMessage(streamErrorMsg)) {
        throw new Error(SPENDING_CAP_USER_MSG);
      }
      return { ok: false, status: 500, errorMsg: streamErrorMsg };
    }

    const finalAnswer = accumulated.trim();
    if (!finalAnswer) {
      return {
        ok: false,
        status: 200,
        errorMsg: `모델(${cleanModel})이 빈 응답을 반환했습니다.`,
      };
    }

    return { ok: true, status: 200, answer: finalAnswer };
  }

  return { ok: false, status: 503, errorMsg: `${cleanModel} 재시도 초과` };
}

export interface GenerateGeminiOnceOptions {
  modelName: string;
  apiKey: string;
  systemInstruction: string;
  contents: GeminiContentMessage[];
  buildGenerationConfig: (cleanModel: string, disableThinking: boolean) => Record<string, unknown>;
  retryWaitMs?: number;
  signal?: AbortSignal;
}

export interface GenerateGeminiOnceResult extends GeminiStreamModelResult {
  truncated?: boolean;
}

/**
 * Gemini `:generateContent` 단건 공통 호출기.
 * thinking-400 폴백과 429/503 일시 오류 1회 재시도를 독립 플래그로 분리해 충돌 없이 처리합니다.
 */
export async function generateContentOnce(
  options: GenerateGeminiOnceOptions
): Promise<GenerateGeminiOnceResult> {
  const {
    modelName,
    apiKey,
    systemInstruction,
    contents,
    buildGenerationConfig,
    retryWaitMs = 1200,
    signal,
  } = options;

  const cleanModel = modelName.replace(/^models\//, '');
  const url = `${GEMINI_API_BASE}/models/${cleanModel}:generateContent`;

  let useThinkingDisabled = true;
  let retriedTransient = false;
  for (let loop = 0; loop < 4; loop++) {
    throwIfAborted(signal);
    const res = await fetch(url, {
      method: 'POST',
      headers: buildGeminiHeaders(apiKey, true),
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents,
        generationConfig: buildGenerationConfig(cleanModel, useThinkingDisabled),
      }),
      signal,
    });

    if (!res.ok) {
      const errJson = (await res.json().catch(() => ({}))) as GeminiErrorPayload;
      const errorMsg = errJson?.error?.message || `HTTP ${res.status}`;
      if (res.status === 400 && useThinkingDisabled && /thinking/i.test(errorMsg)) {
        useThinkingDisabled = false;
        continue;
      }
      if (isSpendingCapErrorMessage(errorMsg)) {
        throw new Error(SPENDING_CAP_USER_MSG);
      }
      if ((res.status === 429 || res.status === 503) && !retriedTransient) {
        retriedTransient = true;
        await sleep(retryWaitMs, signal);
        continue;
      }
      const fatal = res.status === 401 || res.status === 403;
      return { ok: false, status: res.status, errorMsg, fatal };
    }

    const json = (await res.json()) as {
      candidates?: Array<{
        finishReason?: string;
        content?: { parts?: GeminiContentPart[] };
      }>;
    };
    const candidate = json?.candidates?.[0];
    const parts = candidate?.content?.parts || [];
    const answer = extractVisibleTextFromParts(parts).trim();

    if (!answer) {
      return {
        ok: false,
        status: 200,
        errorMsg: `모델(${cleanModel})이 빈 응답을 반환했습니다.`,
      };
    }

    return {
      ok: true,
      status: 200,
      answer,
      truncated: candidate?.finishReason === 'MAX_TOKENS',
    };
  }

  return { ok: false, status: 503, errorMsg: `${cleanModel} 재시도 초과` };
}

/**
 * 보안 프록시(`/generate`) 공통 POST 호출기.
 */
export async function postAiProxyGenerate(
  proxyUrl: string,
  payload: Record<string, unknown>,
  idToken?: string | null,
  signal?: AbortSignal,
  errLabel = 'AI 프록시 오류'
): Promise<string> {
  throwIfAborted(signal);
  const res = await fetch(`${proxyUrl.replace(/\/$/, '')}/generate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
    },
    body: JSON.stringify(payload),
    signal,
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`${errLabel} (${res.status}): ${errText}`);
  }
  const data = (await res.json()) as { text?: unknown; answer?: unknown };
  return String(data?.text || data?.answer || '').trim();
}
