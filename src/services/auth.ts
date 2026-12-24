import {
  GoogleAuthProvider,
  signInWithPopup,
  browserPopupRedirectResolver,
  signOut,
  onAuthStateChanged,
  User
} from 'firebase/auth';
import { auth } from './firebase';
import { appState } from '../state';

// 환경변수(VITE_ALLOWED_EMAILS, 쉼표 구분)로 클라이언트 허용 계정 오버라이드 지원 (미설정 시 기본값 폴백)
// ※ 주의: 서버 측 보안 규칙(firestore.rules 및 storage.rules의 email.lower() 화이트리스트)도 함께 검증하므로,
//    허용 이메일을 추가하거나 변경할 때는 반드시 firestore.rules와 storage.rules도 동일하게 수정·배포해야 합니다.
const ENV_ALLOWED = (import.meta as any).env?.VITE_ALLOWED_EMAILS as string | undefined;
export const ALLOWED_EMAILS = (
  ENV_ALLOWED
    ? ENV_ALLOWED.split(',').map(e => e.trim().toLowerCase()).filter(Boolean)
    : ['2gateless@gmail.com']
);

let isHandlingDeniedSignOut = false;
let signedOutCallback: (() => void) | null = null;

export function initAuthListener(
  onAuthSuccess: (user: User) => void,
  onAuthFailed: (email?: string) => void,
  onSignedOut: () => void
): () => void {
  signedOutCallback = onSignedOut;
  return onAuthStateChanged(auth, user => {
    if (user) {
      const normalizedEmail = (user.email || '').trim().toLowerCase();
      if (normalizedEmail && user.emailVerified !== false && ALLOWED_EMAILS.includes(normalizedEmail)) {
        isHandlingDeniedSignOut = false;
        appState.currentUser = user;
        onAuthSuccess(user);
      } else {
        appState.currentUser = null;
        const deniedEmail = user.email || '';
        isHandlingDeniedSignOut = true;
        onAuthFailed(deniedEmail);
        // 권한 없는 계정은 즉시 세션 토큰을 파기하되, 방금 띄운 접근 거부 화면은 유지
        signOut(auth).catch(err => {
          isHandlingDeniedSignOut = false;
          console.error(err);
        });
      }
    } else {
      appState.currentUser = null;
      if (isHandlingDeniedSignOut) {
        isHandlingDeniedSignOut = false;
        return;
      }
      onSignedOut();
    }
  });
}

export async function loginWithGoogle() {
  const provider = new GoogleAuthProvider();
  return signInWithPopup(auth, provider, browserPopupRedirectResolver);
}

export async function logout() {
  isHandlingDeniedSignOut = false;
  const hadUser = Boolean(auth.currentUser);
  await signOut(auth);
  if (!hadUser) {
    signedOutCallback?.();
  }
}
