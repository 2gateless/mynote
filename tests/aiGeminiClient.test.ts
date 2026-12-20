import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  buildGeminiHeaders,
  extractVisibleTextFromParts,
  isSpendingCapErrorMessage,
  parseRetryDelayMs,
  SPENDING_CAP_USER_MSG,
  streamGenerateContentSse,
} from '../src/services/aiGeminiClient';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('aiGeminiClient 유틸리티', () => {
  it('buildGeminiHeaders는 JSON Content-Type 포함 여부를 제어한다', () => {
    expect(buildGeminiHeaders('test-key', true)).toEqual({
      'Content-Type': 'application/json',
      'x-goog-api-key': 'test-key',
    });
    expect(buildGeminiHeaders('test-key', false)).toEqual({
      'x-goog-api-key': 'test-key',
    });
  });

  it('extractVisibleTextFromParts는 thought 토큰을 제외하고 텍스트만 결합한다', () => {
    const out = extractVisibleTextFromParts([
      { thought: true, text: '내부 추론' },
      { text: '안녕' },
      { text: '하세요' },
    ]);
    expect(out).toBe('안녕하세요');
  });

  it('isSpendingCapErrorMessage는 월간 사용 한도 초과 메시지를 감지한다', () => {
    expect(isSpendingCapErrorMessage('Your project has exceeded its monthly spending cap.')).toBe(true);
    expect(isSpendingCapErrorMessage('quota exceeded')).toBe(false);
  });

  it('parseRetryDelayMs는 retryDelay 초 단위를 ms로 변환한다', () => {
    expect(parseRetryDelayMs({ error: { details: [{ retryDelay: '12.5s' }] } })).toBe(12500);
    expect(parseRetryDelayMs({ error: { details: [] } })).toBeNull();
  });
});

describe('streamGenerateContentSse', () => {
  it('SSE 청크를 누적 파싱하고 thought 파트는 제외한다', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"숨김"},{"text":"첫"}]}}]}\n\n'
          )
        );
        controller.enqueue(
          encoder.encode(
            'data: {"candidates":[{"content":{"parts":[{"text":" 번째"}]}}]}\n\ndata: [DONE]\n\n'
          )
        );
        controller.close();
      },
    });

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(stream, { status: 200 })));

    const chunks: string[] = [];
    const res = await streamGenerateContentSse({
      modelName: 'models/gemini-2.5-flash',
      apiKey: 'dummy',
      systemInstruction: 'sys',
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      buildGenerationConfig: () => ({ temperature: 0.2 }),
      onChunk: text => chunks.push(text),
    });

    expect(res).toEqual({ ok: true, status: 200, answer: '첫 번째' });
    expect(chunks).toEqual(['첫', '첫 번째']);
  });

  it('thinking 관련 400 오류 시 thinking 비활성 옵션을 끄고 1회 재시도한다', async () => {
    const encoder = new TextEncoder();
    const okStream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode('data: {"candidates":[{"content":{"parts":[{"text":"성공"}]}}]}\n\n')
        );
        controller.close();
      },
    });

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'thinking budget is not supported' } }), {
          status: 400,
        })
      )
      .mockResolvedValueOnce(new Response(okStream, { status: 200 }));

    vi.stubGlobal('fetch', fetchMock);

    const disableFlags: boolean[] = [];
    const res = await streamGenerateContentSse({
      modelName: 'gemini-2.5-flash',
      apiKey: 'dummy',
      systemInstruction: 'sys',
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      buildGenerationConfig: (_m, disableThinking) => {
        disableFlags.push(disableThinking);
        return {};
      },
    });

    expect(res).toEqual({ ok: true, status: 200, answer: '성공' });
    expect(disableFlags).toEqual([true, false]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('spending cap 초과 응답 시 즉시 사용자 안내 메시지로 예외를 던진다', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ error: { message: 'Your project has exceeded its monthly spending cap.' } }),
          { status: 429 }
        )
      )
    );

    await expect(
      streamGenerateContentSse({
        modelName: 'gemini-2.5-flash',
        apiKey: 'dummy',
        systemInstruction: 'sys',
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        buildGenerationConfig: () => ({}),
      })
    ).rejects.toThrow(SPENDING_CAP_USER_MSG);
  });
});
