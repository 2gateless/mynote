# Antigravity Agent Rules

1. **Language**: Always respond in Korean (한국어).
2. **Commentary**: 코드 주석과 문서는 한국어로 작성한다.
3. **작업 원칙**:
   - 요청된 작업에 집중하되, 명확한 버그나 더 나은 개선점이 있으면 간결히 제안한다.
   - 불필요한 복잡성과 중복을 피하고, 기존 코드·스킬의 흐름을 자연스럽게 따른다.
   - 향후 기능 추가·리팩토링 시 `README.md`의 **「모바일 메모리 관리 및 에디터 안정성 필수 수칙 (1~8번)」**을 반드시 준수한다. 특히 **8번(상세 메모 이미지 오프스크린 선 디코딩·지연 스피너·`.detail-img-frame.img-loading` 0px 선 확장 차단·`sw.js` `mynote-images-v1` Cache-First 및 로그아웃 삭제·`notes.jpg` HTML 인라인·`firebasestorage` `preconnect`·WebP 우선 업로드)**은 기존 동작을 훼손하지 않도록 항상 유지한다.
   - 코드 수정 후에는 `npm run typecheck`, `npm test`, `npm run build`로 동작을 검증한다(`public/sw.js` 수정 시 `node --check public/sw.js` 포함).
