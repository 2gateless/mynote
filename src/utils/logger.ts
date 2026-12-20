// ── 의도적으로 무시하는 비중요 오류를 일관되게 기록하는 경량 로거 ──

/**
 * 개발 환경에서만 무시된 예외를 디버그 로그로 남깁니다.
 * 프로덕션 환경에서는 조용히 무시하여 사용자 콘솔 노이즈를 줄입니다.
 */
export function logIgnoredError(scope: string, error: unknown): void {
  const isDev = Boolean((import.meta as ImportMeta & { env?: { DEV?: boolean } }).env?.DEV);
  if (isDev) {
    console.debug(`[MyNote:${scope}] 무시된 오류:`, error);
  }
}
