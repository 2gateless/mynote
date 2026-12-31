import { defineConfig } from 'vite';

export default defineConfig({
  // 저장소 이름으로 base 설정 (깃허브 페이지용)
  base: '/mynote/',
  build: {
    chunkSizeWarningLimit: 600,
    // 홈 화면 44px 아이콘(notes.jpg)만 HTML에 인라인하여 첫 프레임(0ms)에 즉시 렌더링하고,
    // KaTeX 폰트 등 나머지 정적 파일은 기본 정책(4KB)을 유지해 CSS 비대화를 방지
    assetsInlineLimit(filePath) {
      if (filePath.replace(/\\/g, '/').endsWith('/src/notes.jpg')) return true;
      return undefined;
    },
    rollupOptions: {
      output: {
        manualChunks(id) {
          const norm = id.replace(/\\/g, '/');
          if (norm.includes('@firebase/storage') || norm.includes('firebase/storage')) {
            return undefined;
          }
          if (norm.includes('node_modules/firebase') || norm.includes('node_modules/@firebase')) {
            return 'firebase-vendor';
          }
          if (norm.includes('node_modules/katex')) {
            return 'katex-vendor';
          }
          if (norm.includes('node_modules/marked') || norm.includes('node_modules/dompurify')) {
            return 'markdown-vendor';
          }
        }
      }
    }
  }
});
