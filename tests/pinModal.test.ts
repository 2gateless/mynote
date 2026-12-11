import { describe, it, expect, vi } from 'vitest';

vi.mock('../src/services/firebase', () => ({
  db: {},
  auth: {},
  app: {},
}));

import { shouldRestoreRemotePinFailCount } from '../src/ui/pinModal';
import { ALLOWED_EMAILS } from '../src/services/auth';

describe('PIN 잠금 만료 동기화 및 허용 이메일 정규화', () => {
  it('만료된 원격 24시간 잠금의 과거 실패 카운트(5회)는 로컬로 복원하지 않아야 한다', () => {
    const now = 1_800_000_000_000;
    const expiredRemoteUntil = now - 60_000;

    expect(
      shouldRestoreRemotePinFailCount({
        remoteFails: 5,
        localFails: 0,
        remoteUntil: expiredRemoteUntil,
        localUntil: 0,
        nowMs: now,
      })
    ).toBe(false);
  });

  it('현재 활성 상태인 원격 24시간 잠금의 실패 카운트는 로컬로 동기화해야 한다', () => {
    const now = 1_800_000_000_000;
    const activeRemoteUntil = now + 3_600_000;

    expect(
      shouldRestoreRemotePinFailCount({
        remoteFails: 5,
        localFails: 0,
        remoteUntil: activeRemoteUntil,
        localUntil: 0,
        nowMs: now,
      })
    ).toBe(true);
  });

  it('잠금 전 단계(1~4회 실패, remoteUntil === 0)의 원격 실패 카운트는 더 큰 값일 때만 동기화해야 한다', () => {
    const now = 1_800_000_000_000;

    expect(
      shouldRestoreRemotePinFailCount({
        remoteFails: 3,
        localFails: 1,
        remoteUntil: 0,
        localUntil: 0,
        nowMs: now,
      })
    ).toBe(true);

    expect(
      shouldRestoreRemotePinFailCount({
        remoteFails: 2,
        localFails: 2,
        remoteUntil: 0,
        localUntil: 0,
        nowMs: now,
      })
    ).toBe(false);
  });

  it('ALLOWED_EMAILS는 소문자로 정규화되어 있어야 한다', () => {
    expect(ALLOWED_EMAILS.length).toBeGreaterThan(0);
    for (const email of ALLOWED_EMAILS) {
      expect(email).toBe(email.trim().toLowerCase());
    }
  });
});
