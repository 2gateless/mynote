# 📒 MyNote (v2.6) — 클라우드 동기화 & 하이브리드 AI 세컨드 브레인

**MyNote**는 빠르고 직관적인 마크다운 메모 관리와 **Google Firebase 실시간 오프라인·클라우드 동기화**, **1,400+ 전체 메모 기반 멀티턴 AI 챗봇(Personal RAG, 음성 입력 지원) · AI 1~2줄 요약 · 시맨틱 검색 · AI 태그/키워드 추천 · AI OCR**, **Google Drive PDF 인앱 미리보기**, 그리고 **양방향 링크(Backlinks) & 별칭 위키 링크**를 결합한 개인 지식 관리(PKM) 웹 애플리케이션(PWA)입니다.

---

## 🚀 최근 주요 업데이트 (What's New in v2.6)

### 1. 🤖 멀티턴 AI 챗봇(Personal RAG) · 음성 입력 · AI 요약 자동 보강
- **전용 대화형 챗봇 UI (`chatbotModal.ts`)**:
  - 홈 상단 헤더의 **`💬 AI 챗봇`** 버튼과 검색 바의 **`💬 메모 챗봇`** 버튼으로 즉시 실행할 수 있으며, 검색창에 입력해 둔 질문이 있으면 챗봇으로 자동 전달되어 바로 답변을 시작합니다.
  - 입력창에 **한국어 음성 입력(`🎤`) 버튼**(입력 후 전송 버튼 클릭 방식)과 모바일 하단 안전 여백을 적용했으며, 답변 복사 및 새 메모 저장을 지원합니다.
  - 탐색 범위를 **전체 메모** 또는 **특정 카테고리 폴더**로 전환할 수 있고, 원탭 추천 질문 칩 및 답변 중 **`■ 중단`**(AbortController)을 지원합니다.
- **AI 1~2줄 요약(`summary`) & 유사 메모 상위 3건 자동 추천**:
  - **`✨ AI 추천`** 및 조건부 저장 시 자동 보강에서 태그·키워드와 함께 **1~2줄 요약**을 생성해 저장하며, 기존 메모 상세 화면에서도 1클릭 **`✨ AI 요약 만들기`** 버튼으로 요약을 추가할 수 있습니다.
  - 생성된 요약은 검색 색인(`note_index`)과 검색 결과 카드에도 반영되어 본문을 열지 않고도 핵심 내용을 빠르게 파악할 수 있습니다.
  - 상세 화면 하단에서 외부 API 호출 없이 로컬 벡터(`Float32Array`)만으로 **유사 메모 상위 3건**을 유휴 시점에 자동 노출합니다.
- **1,400+ 전체 메모 대상 광범위 요약 & 멀티턴 맥락 추론 (`ai.ts`, `aiScoring.ts`, `aiGeminiClient.ts`, `aiVectorStore.ts`)**:
  - *"내가 그동안 운동 루틴에 대해 적어둔 내용 요약해 줘"* 같은 광범위 종합 질문을 자동 감지(`isBroadSynthesisQuery`)하여 로컬 의미 벡터 + 전체 본문 BM25 하이브리드 색인 + 기간 힌트(`올해`, `작년`, `최근 한 달` 등)로 상위 **최대 10건**의 연관 메모를 폭넓게 수집하고 배치 하이드레이션으로 원문을 읽어와 체계적으로 정리합니다.
  - *"그중에서 하체만 따로 정리해 줘"* 같은 후속 질문 시 직전 질문의 핵심 주제어와 참조 메모를 로컬에서 자동 결합(`buildContextualSearchQuery`)해 맥락이 끊기지 않는 멀티턴 대화를 이어갑니다.
  - 답변 속 **`[[메모 제목]]`** 링크나 하단 **`📚 참조 메모`** 칩을 탭하면 해당 메모 상세 화면으로 즉시 이동하며, 상단 **`챗봇으로 복귀 ↗`** 배너나 뒤로가기(`←`)로 직전 대화와 스크롤 위치 그대로 복귀합니다.

### 2. 🔗 양방향 링크(Backlinks) · 별칭 위키 링크 · 숨은 언급 일괄 연결
- **본문 흐름을 해치지 않는 위키 링크 표시 & 드래그 별칭 링크 (`noteModal.ts`, `formatter.ts`)**:
  - 본문 위키 링크는 박스 없이 **차분한 딥 블루(`#256D96`, `font-weight: 600`) 글씨 + 오른쪽 위 작은 `📝` 아이콘**으로 깔끔하게 표시되며, 정방향 링크 아이콘도 `📝`로 통일했습니다.
  - 메모 수정 창 본문에서 단어(예: `"포자체"`)를 드래그 선택한 뒤 **`메모링크`**로 대상 메모(예: `"포자체 배우체"`)를 선택하면, 기존 메모 제목을 바꾸지 않고 **`[[메모ID|포자체]]`** 별칭 링크로 자동 삽입되어 본문에는 `포자체📝`로 자연스럽게 보입니다.
  - 본문 입력 중 `[[` 입력 또는 **`메모링크`**(`Ctrl+L`) 모달에서 한글 초성·연음 실시간 검색으로 기존 메모를 연결할 수 있으며, 미작성 제목도 **`➕ 새 위키 링크([[제목]])로 삽입`**할 수 있습니다(동명 메모는 `[[ID|제목]]`으로 자동 구분).
  - 메모 생성·수정 시 `notes` 원본 문서와 `note_index` 샤드 양쪽에 정규화된 `links` 배열을 일관되게 동기화하며, 잠금 메모는 보안상 링크를 비공개 처리합니다.
- **O(1) 역방향 링크 그래프 · 자동 감지 배너 · `🔗 모두 연결` (`backlinks.ts`, `listDetail.ts`)**:
  - **목록 백링크 배지**: 다른 메모에서 참조된 메모에는 목록에 **`🔗 N`** 배지가 표시됩니다.
  - **언급 문맥 미리보기 카드**: 상세 화면 하단 **`🔗 이 메모를 언급한 메모`**에서 주변 문맥 스니펫을 함께 보여주며, 카드 클릭 시 해당 메모로 바로 이동합니다.
  - **숨은 언급 자동 감지 & 일괄 연결**: 새 메모 저장 직후 기존 메모 속 언급을 감지해 원클릭 연결 배너를 띄워주며, **`🔍 링크되지 않은 언급 역추적`** 결과 목록에서 1건을 연결해도 남은 목록이 유지되고 상단 **`🔗 모두 연결 (N)`** 버튼으로 일괄 변환할 수 있습니다.

### 3. 📄 Google Drive PDF 카드 & 인앱 미리보기 · 이미지 뷰어 슬라이드쇼
- **간편 Google Drive PDF 삽입 & 인앱 미리보기 (`noteModal.ts`, `listDetail.ts`, `formatter.ts`)**:
  - 편집 툴바를 **`PDF 넣기`** · **`할일`** 중심으로 단순화하고, 링크 붙여넣기 시 `.pdf-drive-card` 카드로 자동 렌더링됩니다.
  - Google Drive 링크에 로그인 계정(`authuser`)을 자동 지정하고, 안드로이드 Drive 앱의 계정 선택 팝업 가로채기를 피하기 위해 **인앱 PDF 미리보기 모달(`#pdf-viewer-modal`)**(`Esc`/뒤로가기 지원)을 제공합니다.
- **이미지 뷰어 슬라이드 보기 & 전체 화면 최적화 (`imageViewer.ts`, `imageViewerAssets.ts`)**:
  - 첨부 이미지가 2장 이상인 메모에서 확대 뷰어 하단 **`슬라이드 보기`**(3초 자동 순환)와 상단 우측 **화면 가득채우기**(`object-fit: contain`, `100dvw`/`100dvh`)를 지원해 모바일·PC 화면 크기에 맞춰 잘림 없이 감상할 수 있습니다.

### 4. ⚡ 체감 속도 최적화 (입력 지연 해소 · 마크다운 원문 번쩍임 제거)
- **상세 화면 원문 번쩍임 제거 (`database.ts`, `listDetail.ts`)**:
  - 메모리 LRU 캐시 미스 시 200자에서 잘린 `snippet` 대신 Firestore IndexedDB 영속 캐시(`getSingleNoteFromCache()`)에서 **완전한 전체 본문(이미지·링크 포함)**을 먼저 읽어와 1회 완성 렌더링합니다.
- **키보드 입력 & 파싱 최적화 (`noteModal.ts`, `noteDraft.ts`, `formatter.ts`, `style.css`)**:
  - `selectionchange`·키워드 입력창 높이 재계산을 `requestAnimationFrame`으로 배칭하고, `keyup` 중복 동기화 제거·키워드 칩/메모링크 검색 디바운스·유휴 시점(`requestIdleCallback`) 임시저장을 적용했습니다.
  - 위키 링크 복원을 `O(1)` ID Map 조회로 전환하고, 수식·동영상·위키링크·체크박스·PDF카드가 없는 일반 메모는 `DOMPurify` 살균을 1회만 수행하며 CSS `transition: all`을 실제 변경 속성으로 한정했습니다.

### 5. ✏️ 메모 추가·수정 공간 확대 & 앱 전반 메모리 효율화
- **더 넓고 쾌적한 메모 편집 공간 (`style.css`)**:
  - 본문 입력창(`#note-body`) 높이를 모바일 `clamp(240px, 48dvh, 480px)`, PC/태블릿 `clamp(340px, 52dvh, 560px)`로 확대하고, 메모 모달 최대 가로 폭을 `760px`(최대 높이 모바일 `97dvh`, PC `92dvh`)로 넓혔습니다.
- **지연 로드 · 저할당 검색 · 적응형 메모리 반납 (`chatbotModal.ts`, `ai.ts`, `notesCache.ts`, `main.ts`, `listDetail.ts`, `noteModal.ts`, `formatter.ts`)**:
  - 챗봇 UI를 별도 지연 로드 청크(`chatbotModal.js`)로 분리해 미사용 시 초기 번들 및 상시 RAM 점유를 `0`으로 유지하며, 대화 히스토리는 최대 24개 메시지 슬라이딩 상한과 경량 출처 메타만 유지합니다.
  - 1,400+ 메모 하이브리드 검색 루프의 단명 객체/Set 할당을 `Uint8Array` 재사용 버퍼로 대체해 GC 부하를 줄였고, 모바일/저메모리 기기의 유휴 캐시 반납 주기를 **45초**로 단축하고 유휴 시간에 삭제·잠금된 고아 본문 캐시를 IndexedDB에서 자동 청소(`pruneOrphanNoteBodies`)합니다.
  - 미사용 이미지 뷰어 에셋 선로드 차단(`isImageViewerLoaded` 가드), 상세 화면 이탈·취소 시 비활성 `#detail-content` 및 오프스크린 `tmpRoot` 이미지 비트맵/`src` 즉시 해제, `koreanImeGlobalRegexCache` 정리, 에디터 닫힘 시 `noteLinkList` DOM·임시 배열 정리를 적용했습니다.
- **TypeScript 7.1.2 네이티브 컴파일러 전환 (`package.json`)**:
  - 기존 TypeScript `6.0.3`에서 Go 기반 네이티브 컴파일러 **TypeScript `7.1.2`** 로 전환하여 `typecheck` · `test`(12개 파일 · 97개) · `build` 전체 통과를 확인했습니다.

### 6. ⚡ 무깜빡임 0ms 시동 & 홈 빠른 접근 (`🕒 최근 메모` · `✏️ 새 메모`)
- **초기 실행 깜빡임(FOUC) 제거 & 오프라인 우선 시동**:
  - JS 번들(Firebase SDK 등)이 로드되기 전 첫 페인트(`0ms`)에 인라인 부트스트랩 스크립트와 `localStorage` 캐시로 사용자 프로필·전체 메모 수·폴더별 카운트를 즉시 복원하고, 이어서 IndexedDB 영구 캐시로 전체 메모 인덱스를 고속 로드합니다.
  - 서비스 워커(`public/sw.js`)가 방문한 앱 셸과 정적 에셋을 캐싱하며, 새 배포 감지 시 새로고침 알림과 해시 청크 로드 실패 자동 복구(`vite:preloadError`)를 지원합니다.
- **홈 퀵 탭 & 플로팅 빠른 메모**:
  - 홈 상단의 **`🕒 최근 메모`**(최근 작성·수정한 메모 즉시 열기) 패널과 우측 하단 **`✏️ 새 메모`** 플로팅 버튼(FAB)으로 단계 이동 없이 바로 메모를 찾거나 기록할 수 있습니다.

### 7. 📷 카메라 직접 촬영 · 종이문서 스캔/다듬기 · AI OCR & 모바일 파일 복구
- **4가지 이미지·문서 입력 워크플로 (`#img-source-modal`)**:
  1. **카메라로 직접 촬영**: 모바일 후면 카메라(`capture="environment"`)로 문서를 바로 촬영 후 다듬기 편집기로 연결합니다.
  2. **사진 보관함에서 바로 올리기**: 갤러리·파일에서 이미지를 선택해 즉시 압축·업로드합니다.
  3. **사진 보관함에서 선택 후 다듬기**: 기존 촬영본의 여백을 자르거나 선명화한 뒤 삽입합니다.
  4. **사진에서 글자만 추출 (AI OCR)**: 책·문서·영수증 이미지 속 텍스트를 Gemini 비전으로 추출해 본문 커서 위치에 바로 입력합니다.
- **종이문서 전용 크롭 · 보정 모달 (`imageCropModal.ts`)**:
  - **📄 문서 자동 트림(여백 감지)**, 8방향 핸들 자유 자르기, **🔆 문서 선명화(명암·대비 보정)**, **↻ 90° 회전**, 그리고 **`📝 글자도 추출`**(다듬은 이미지 바로 아래에 OCR 추출 텍스트 동시 삽입)을 지원하며, 편집 종료 즉시 캔버스 비트맵 메모리를 해제합니다.
- **모바일 `NotReadableError` 방지 다단계 스냅샷 리더 (`imageFileReader.ts`)**:
  - Android/iOS에서 외부 카메라·클라우드 갤러리 복귀 직후 임시 `content://` URI 권한이 만료되어 발생하는 읽기 실패를 막기 위해, `change` 이벤트 즉시 `snapshotImageInputToBlob()`으로 인메모리 바이트 스냅샷을 확보하고 `arrayBuffer` → `FileReader`(`slice(0)` 재시도 포함) → `Response` → 디코더 다단계 폴백으로 복구합니다.
  - `사진 보관함에서 바로 올리기` 선택 시 여러 장의 사진을 한꺼번에 다중 선택하여 커서 위치에 순차 삽입할 수 있습니다.

### 8. 🎯 에디터 커서 상태 머신 & 빠른 마크다운 서식 · AI 메타 추천
- **정밀 커서 위치 보존 상태 머신 (`bodyInsertState.ts`)**:
  - 외부 창/앱에서 이미지를 복사해 돌아와 본문을 클릭하거나 모바일 클립보드·컨텍스트 메뉴·파일 피커를 경유할 때도 커서가 최상단(`0`)으로 초기화되지 않도록 순수 상태 머신(`BodyInsertController`)으로 커서 범위를 추적합니다.
  - 이미지 붙여넣기(`Ctrl+V`) 및 삽입 즉시 클릭한 자리에 업로드 표시자를 선삽입하고 완료 시 제자리에서 `![이미지](url)`로 치환하여 업로드 중 타이핑이나 스크롤이 발생해도 위치가 어긋나지 않습니다.
- **간결한 편집 툴바 · 목록 자동 이어쓰기 · 충돌/임시저장 보호**:
  - 본문 상단 툴바(**`📄 PDF 넣기`**, **`☐ 할일`**)와 단축키(`Ctrl+B` 굵게, `Ctrl+L` 메모링크)가 줄 중간을 쪼개지 않고 **줄 단위 접두사 토글** 및 네이티브 실행취소(`Ctrl+Z`)를 보존하며, 목록 줄에서 `Enter` 자동 이어쓰기(빈 항목에서 `Enter` 시 목록 종료)와 `Tab` / `Shift+Tab` 들여쓰기를 지원합니다.
  - 상세 화면에서 체크박스(`- [ ]` ↔ `- [x]`)를 탭하면 수정 창을 열지 않고도 즉시 완료 상태가 토글·저장되며, 다른 기기 동시 수정 충돌 시 덮어쓰기 또는 충돌 사본 저장을 선택할 수 있고 비파괴 임시저장 복구 배너를 제공합니다.
- **`✨ AI 추천` 자동 분류**:
  - 작성 중인 제목과 본문을 분석해 선택된 카테고리에 맞는 **하위 태그**와 **검색용 키워드**를 원클릭으로 추천·적용합니다.

### 9. 🖼️ 모바일 안전 이미지 클립보드 복사 · 전용 뷰어 & 백업 · 삭제 실행 취소
- **모바일·데스크톱 호환 이미지 복사 (`📋 복사`)**:
  - 전체화면 이미지 뷰어(`imageViewer.ts`) 하단 바 및 우클릭/길게 누르기 Popover 메뉴에서 **`📋 이미지 복사`**, **`⬇️ 저장`**, **`📤 공유`**를 지원합니다. 사전 PNG 변환과 CORS 타임아웃 폴백(`storage-cors.json` 포함)으로 클립보드 멈춤 현상을 제거했으며, 터치 환경에서는 의도치 않은 자동 확대를 막고 명시적 줌 조작을 지원합니다.
- **인앱 로컬 백업 내보내기·복원 (`📥 백업`) & 삭제 실행 취소(Undo)**:
  - 홈 유저바의 **`📥 백업`** 메뉴에서 전체 메모를 **JSON(`.json`)** 또는 **미분류 포함 카테고리별 통합 Markdown(`.md`)**으로 저장하고, 이전 백업 JSON 파일에서 누락된 메모를 안전하게 **가져오기(복원)** 하거나 **4자리 잠금 암호(PIN) 변경**을 수행할 수 있습니다.
  - 메모 삭제 및 임시저장 비우기 시 다른 일반 알림에 덮이지 않는 액션 토스트(**`↩ 실행 취소`**) 유예 시간을 제공합니다.

### 10. 🌐 Modern Web 표준(`dialog`, `Popover`, `View Transitions`, A11y) & 하이브리드 AI 검색
- **네이티브 Top Layer & 렌더링 최적화**:
  - 모든 모달과 뷰어에 네이티브 `<dialog>`(`showModal()`), 토스트·컨텍스트 메뉴에 **Popover API**, 화면 전환에 `document.startViewTransition()`, 대량 목록에 `content-visibility: auto`, 긴 작업에 `scheduler.yield()`(`yieldToMain`)를 적용했습니다.
- **PWA 다단계 뒤로가기 히스토리 스택 & 첫화면 단독 종료 보장 (`pwa.ts`)**:
  - 메모 상세(`detail`) → 소속 하부메뉴(`list`, 예: `🔬 과학`) → 초기 첫화면(`home`)으로 단계별 복귀하고 **언제나 초기 첫화면(`home`)에서 뒤로가기 할 때만 앱이 종료**되도록 `createNavigationHistoryController`로 실제 탐색 깊이와 브라우저 히스토리를 1:1 동기화합니다.
  - 모바일(Android/Chromium PWA)의 History Manipulation Intervention으로 인한 하부메뉴 건너뛰기(조기 종료)를 막기 위해 초기 부팅 및 `popstate` 내부의 비활성 `history.pushState`를 배제하고, 사용자 탭 전진 시에만 단계별 엔트리를 적재하며 앱 내 `←` 버튼 복귀 시 마이크로태스크 배칭 `history.go(-diff)`로 깊이를 일치시킵니다.
- **실시간 한글 IME 초성·연음 `[[메모링크]]` 검색**:
  - 모바일 키보드 가시 영역(`visualViewport`) 상단 고정 모달에서 엔터 없이 한글 조합·초성(`ㅇㅈㅇㅎ`)·연음 중간 단계(`양ㅈ`)까지 0ms로 매칭하여 위키 링크를 삽입합니다.
- **실시간 한국어 어근·초성 검색 & 하이브리드 AI 의미 검색**:
  - 메인 검색창에서도 한국어 조사 제거·초성(`ㅅㅁㄹ`) 제목 검색·일치 문맥(KWIC) 스니펫·최근 검색어 칩을 즉시 제공하며, `✨ AI 의미 검색` 실행 시 `gemini-embedding-001` 768차원 벡터와 서브인덱스 Okapi BM25를 결합한 하이브리드 검색과 고정 출처 칩 기반 온디맨드 `Gemini Flash` 종합 답변을 생성합니다.
  - 상세 화면 하단에서는 외부 API 호출 없이 로컬 벡터만으로 **`✨ 비슷한 메모 보기`**를 즉시 조회할 수 있으며, 아직 작성되지 않은 `[[깨진 위키링크]]`를 탭하면 해당 제목으로 새 메모 작성 창이 바로 열립니다.
- **PBKDF2 4자리 PIN 보안(5분 포그라운드 유예) & AES-GCM 키 동기화**:
  - `PBKDF2`(100,000회 + Salt) 해시 검증, 동일 포그라운드 세션 내 5분 재입력 유예(백그라운드 전환 시 즉시 만료), 암호 변경, 5회 연속 오류 시 24시간 잠금 및 `security_alerts` 감사 로그 기록, 그리고 `AES-GCM` 256-bit 기반 기기 간 API 키 암호화 동기화를 지원합니다.

---

## 🗂️ 카테고리 및 하위 태그 체계

하나의 메모에 **복수 카테고리(폴더)**와 **복수 하위 태그**를 동시에 지정할 수 있으며, 구버전 태그가 달린 기존 메모는 유휴 시간에 자동으로 새 태그명으로 무중단 마이그레이션됩니다.

| 카테고리 ID | 폴더명 | 하위 태그 (`SUB_TAGS`) |
| :--- | :--- | :--- |
| `memory` | 💭 기억 | *(하위 태그 없음)* |
| `ref_science` | 🔬 과학 | `물리`, `수학`, `화학`, `생명`, `지구/지질`, `돌/암석`, `과학일반` |
| `ref_art` | 🎨 예술/종교 | `문학/철학`, `미술`, `음악`, `종교`, `언어/미학/책` |
| `nature` | 🌿 식물/새/곤충 | `나무`, `풀/꽃`, `양치/선태`, `균류/지의류`, `새`, `절지/곤충`, `동/식물(포괄)` |
| `it_history` | 💻 IT/역사/문화 | `IT`, `국가/역사/문화`, `생활/화폐` |
| `ref_others` | 📋 좋은글/건강/기타 | `좋은글`, `건강`, `레시피`, `여행`, `영화`, `기타` |
| `finance_realty` | 💰 경제/금융/부동산 | `경제`, `금융/crypto`, `부동산` |
| `office` | 💼 법률/사무실 | `법률`, `사무실` |
| `family` | 👨‍👩‍👧‍👦 가족/private | `가족`, `private` |

---

## ⚠️ 모바일 메모리 관리 및 에디터 안정성 필수 수칙 (향후 개선 작업 시 필독)

모바일(PWA/WebView) 환경에서 대량 메모 사용 시 **RAM 폭주로 인한 GC 프리징, 키보드 입력 지연, 편집 화면 스크롤 먹통·커서 초기화, 뒤로가기 조기 종료, 상세 이미지 지연 및 0px 선 확장 현상**이 재발하지 않도록, 향후 기능 추가·리팩토링 시 아래 8가지 원칙을 **예외 없이 준수**해야 합니다.

1. **전체 본문·임베딩 벡터의 상시(Permanent) RAM 적재 절대 금지**
   - 상시 메모리(`appState.allNotesCache`)에는 경량 인덱스 메타데이터(제목·카테고리·태그·키워드·200자 `snippet`·`links`)만 유지합니다.
   - 전체 본문 맵(`notesCache.ts`의 `memoryBodyMap`)과 AI 벡터 맵(`ai.ts`의 `memoryVectorMap`)을 앱 부팅 직후 자동으로 메모리에 올리거나 백그라운드 전체 동기화를 돌리지 마세요.
   - 반드시 **사용자가 검색창·챗봇·숨은 언급 역추적을 실행했을 때만 온디맨드로 로드**하고, **① 검색창·챗봇 닫기, ② 적응형 유휴 타이머 만료(모바일/저사양 45초, 데스크톱 90초), ③ 메모 작성·수정 모달(`#note-modal`) 오픈 및 백그라운드 전환 즉시** 인메모리 파생 캐시(`searchIndex`, `notesByTitle`, `backlinkGraph`, 정규식 캐시, 벡터·본문 맵)를 일괄 비워(`releaseTransientMemoryCaches`) 가용 RAM을 확보해야 합니다.
   - 챗봇 모듈(`chatbotModal.ts`)은 동적 `import()` 지연 로드를 유지하고 대화 내역에 메모 원문 전체를 보관하지 않으며, 전체 인덱스 로드 완료 후 유휴 시간에 `pruneOrphanNoteBodies()`로 삭제·잠금된 고아 본문 캐시를 IndexedDB에서 정리합니다.
2. **검색 색인(`appState.searchIndex`) 내 전체 본문 문자열 중복 결합 금지**
   - `appState.searchIndex`에 전체 본문(`plainLower`)을 문자열 결합하여 저장하면 `memoryBodyMap`과 본문이 2~3중으로 힙에 복제됩니다.
   - `searchIndex.text`에는 경량 메타데이터(제목·200자 스니펫·키워드·태그)만 담고, 200자 이후 본문은 검색 필터링 시점에 `getCachedPlainBodyLower(id)`를 참조로만 조회하세요.
3. **메모 편집 모달(`#note-modal`) 열림 중 백그라운드 대량 작업 중단**
   - `syncMissingNoteBodiesForSearch()`, 레거시 태그 마이그레이션 등 다수 문서를 조회·정제·IndexedDB에 기록하는 작업은 `#note-modal`이 열려 있을 때 시작하지 않으며, 진행 중이더라도 즉시 중단(`isEditorModalCurrentlyOpen()`)하고 청크 사이에 메인 스레드를 양보해야 합니다.
4. **에디터 스크롤 강제 개입 및 타이핑 핫패스 레이아웃 측정 금지**
   - `visualViewport` 리사이즈 시 입력칸 가시성 보정은 **실제 소프트 키보드가 올라와 뷰포트 높이가 `80px` 이상 줄어들었을 때(`prevHeight - vv.height > 80`)만 1회** 실행해야 합니다. 미세 임계값이나 `#note-body` 포커스 연속 타이머를 걸면 손가락 스크롤 중 화면이 커서 위치로 강제 복귀하여 스크롤이 먹통이 됩니다.
   - `#note-body`에서 매 키 입력·터치 스크롤(`input`, `keyup`, `touchmove` 등)마다 DOM 레이아웃 측정(`getComputedStyle`, `caretMirrorEl`)을 수행하지 마세요.
5. **모바일 키보드 가시 영역을 고려한 반응형 본문 높이 유지**
   - `.form-textarea`(`#note-body`)에 모바일 가시 영역보다 큰 고정 `min-height`를 주면 내부 `textarea` 스크롤과 외부 `.modal` 스크롤이 충돌(Nested Scroll Trap)합니다. 모바일 `clamp(240px, 48dvh, 480px)` / PC `clamp(340px, 52dvh, 560px)`처럼 `dvh` 기반 반응형 높이를 유지하세요.
6. **커서 삽입 상태 머신(`bodyInsertState.ts`) 및 이미지 비트맵·스냅샷 즉시 해제 준수**
   - 비활성 창 클릭 복귀·외부 파일 피커·비동기 업로드 경유 시 커서 위치 계산은 임의 전역 변수 대신 `BodyInsertController`(`bodyInsertState.ts`)와 선삽입 플레이스홀더 치환 규약을 따르며, `tests/noteModalCursor.test.ts` 회귀 테스트를 항상 통과해야 합니다.
   - 모바일 파일 피커(`input[type="file"]`)의 `File` 객체는 비동기 모달을 열기 전에 `snapshotImageInputToBlob()`(`imageFileReader.ts`)으로 즉시 바이트 스냅샷을 확보하고, 크롭·압축용 `HTMLCanvasElement` / `ImageBitmap` / Object URL은 사용 직후 크기를 `0×0`으로 리셋 및 `revokeObjectURL`로 즉시 해제하세요.
7. **초기 부팅 및 `popstate` 내부의 비활성 `history.pushState` 절대 금지 (`pwa.ts`)**
   - Chromium / Android PWA는 사용자 제스처 없이(`popstate` 콜백이나 초기 로드 시) `history.pushState`를 호출한 히스토리 엔트리를 `skippable`로 마킹하여 다음 뒤로가기 시 하부메뉴를 건너뛰고 앱을 즉시 종료시킵니다.
   - 첫화면(`home`)은 항상 `step: 0`(`replaceState`) 바닥 상태를 유지하고, 모든 화면·검색 깊이 동기화는 `createNavigationHistoryController`(`pwa.ts`)를 통해서만 수행하며 `tests/pwaNavigation.test.ts` 회귀 테스트를 항상 통과해야 합니다.
8. **홈 아이콘 0ms 표시 및 상세 메모 이미지 즉시 표시·선 확장 차단 유지 (`listDetail.ts`, `formatter.ts`, `style.css`, `sw.js`, `vite.config.js`, `index.html`, `image.ts`)**
   - **상세 화면 오프스크린 선(先) 디코딩 & 1회 전환 유지**: `openNoteById`는 로컬 캐시(LRU / IndexedDB) 확인 전에 스피너나 빈 상세 화면으로 먼저 전환하지 않으며(서버 조회 220ms 이상 지연 시에만 지연 스피너 표시), `openDetail`은 `tmpRoot`에서 DOM을 구성한 뒤 상단 이미지(최대 2장)의 `waitForInitialDetailImages(tmpRoot, 2, 380)` 디코딩 완료 후 제목·본문·이미지를 한 프레임에 동시 마운트·전환합니다. 목록 진입 유휴 시점에 `warmupMarkdownModules()`로 마크다운 파서를 사전 로드하고, 상세 화면 상단 첫 3장 이미지는 `loading="eager" decoding="sync"`를 유지합니다.
   - **0px 테두리 선 확장 원천 차단**: 380ms 디코딩 제한 시간을 초과한 저속 네트워크 이미지는 `.detail-img-frame.img-loading`으로 0px `<img>` 테두리·그림자와 `🔍 확대` 버튼을 숨기고 부드러운 플레이스홀더를 표시한 뒤 디코딩 완료 시 1회 전환(`.img-revealed`)합니다. 이미 디코딩이 완료된 이미지에는 불필요한 진입 애니메이션을 걸지 않습니다.
   - **불변 메모 이미지 SW Cache-First & 로그아웃 정리 유지**: `public/sw.js`는 `req.destination === 'image'`인 Firebase Storage 메모 이미지(`notes%2F`, `alt=media`)만 `mynote-images-v1`에 Cache-First로 캐싱(비-이미지 `fetch`/Storage SDK는 통과)하고, `main.ts:clearAuthCache()`에서 로그아웃 시 `caches.delete('mynote-images-v1')`로 즉시 파기합니다. 불필요하게 `CACHE_NAME`/`ASSETS_CACHE_NAME` 버전을 올려 기존 캐시를 날리지 않으며, `sw.js` 수정 시 반드시 `node --check public/sw.js`로 구문 오류를 검증합니다.
   - **홈 아이콘 인라인·사전 연결·WebP 우선 업로드 유지**: `src/notes.jpg`(132×132)는 `vite.config.js`의 `assetsInlineLimit`으로 `dist/index.html`에 인라인을 유지하고, `index.html` `<head>`의 `firebasestorage.googleapis.com` `preconnect`와 `src/utils/image.ts`의 JPEG/PNG → WebP 우선 업로드(실패 시 JPEG 폴백)를 유지합니다.

---

## 🛠️ 시작하기 및 설정 방법

### 1. 로컬 개발 및 테스트
```bash
# 의존성 패키지 설치 (Node.js 24 권장)
npm install

# 개발 서버 실행
npm run dev

# TypeScript 타입 검사 및 Vitest 단위 테스트 실행
npm run typecheck
npm test

# 프로덕션 번들 빌드
npm run build
```

### 2. Gemini API 키 설정 (`⚙️ AI 설정`)
1. [Google AI Studio](https://aistudio.google.com/app/apikey)에서 **Gemini API Key**를 발급받습니다.
2. 앱 내 검색 영역의 **`⚙️ AI 설정`** 버튼을 열어 API 키(및 선택적 Cloud Functions 보안 프록시 URL)를 입력하고 **`💾 설정 저장`**을 누릅니다.
   - 기본값은 현재 기기(`localStorage`)에만 단독 보관되며, **`내 계정에 암호화 동기화`** 체크 시 4자리 PIN으로 유도한 **Web Crypto `AES-GCM` 256-bit 암호문** 형태로만 `user_meta/{uid}`에 저장되어 다른 기기에서도 복호화 연동됩니다.
3. 기존 메모들의 임베딩을 한 번에 생성하려면 모달 하단의 **`일괄 변환 실행`** 버튼을 클릭합니다.

### 3. Firebase Storage 이미지 복사 CORS 설정 (`storage-cors.json`)
브라우저 및 모바일에서 첨부 이미지 클립보드 복사(`📋 복사`)가 CORS 차단 없이 즉시 동작하도록 버킷에 `storage-cors.json`을 적용합니다.
```bash
gsutil cors set storage-cors.json gs://<YOUR_FIREBASE_STORAGE_BUCKET>
```

### 4. 선택적 환경변수 설정 (`.env`)
필요 시 아래 Vite 환경변수로 기본 계정 및 보안 알림 설정을 오버라이드할 수 있습니다.
- `VITE_ALLOWED_EMAILS`: 접근을 허용할 Google 이메일 목록 (쉼표 구분)
- `VITE_ALERT_EMAIL`: PIN 5회 오류 시 보안 경고를 수신할 이메일
- `VITE_ALERT_WEBHOOK_URL`: 보안 경고 전송용 커스텀 웹훅/Cloud Functions URL

---

## 📁 프로젝트 구조

```text
mynote/
├── .agents/                    # 프로젝트 규칙(AGENTS.md) 및 Google 공식 스킬(finding-google-skills, sign-in-with-google-web)
├── skills-lock.json            # 프로젝트 설치 스킬 잠금 파일
├── .github/workflows/
│   └── deploy.yml              # Node.js 24 기반 빌드·테스트 및 GitHub Pages 2단계 배포 워크플로
├── firebase.json               # Firebase Firestore 및 Storage 보안 규칙 배포 설정
├── firestore.rules             # Cloud Firestore 보안 규칙 (소유권·스키마·샤드 호환·불변 감사 로그 검증)
├── storage.rules               # Cloud Storage 보안 규칙 (본인 경로·이미지 MIME·크기 제한)
├── storage-cors.json           # Firebase Storage 브라우저 이미지 클립보드 복사용 CORS 설정
├── index.html                  # 메인 앱 셸, 0ms 초기 캐시 복원, 네이티브 <dialog> 및 Popover 마크업
├── public/
│   ├── manifest.json           # PWA 매니페스트 설정
│   └── sw.js                   # 오프라인 앱 셸 및 정적 에셋 캐싱 서비스 워커
├── vite.config.js              # Vite 빌드 설정 및 벤더 청크 분할 (firebase, katex, markdown)
├── src/
│   ├── main.ts                 # 앱 부트스트랩, 논리 네비게이션 깊이 계산, 홈 최근 메모 패널, 로컬 백업, 전역 단축키
│   ├── pwa.ts                  # 다단계 뒤로가기 히스토리 스택 컨트롤러, View Transitions 전환, 서비스 워커 등록
│   ├── state.ts                # 전역 상태 관리 (현재 메모, 사용자, 검색/목록 캐시 등)
│   ├── style.css               # 디자인 시스템, Top Layer 애니메이션, 크롭/뷰어·반응형·접근성 스타일시트
│   ├── services/
│   │   ├── firebase.ts         # Firebase 앱, Auth, Firestore 오프라인 영구 캐시(persistentLocalCache)
│   │   ├── idbUtils.ts         # IndexedDB 공통 오픈(onblocked/onversionchange) 및 적응형 유휴 해제 타이머
│   │   ├── notesCache.ts       # IndexedDB 기반 메모 인덱스·온디맨드 본문(note_bodies) 캐시 및 고아 레코드 GC
│   │   ├── backlinks.ts        # O(1) 지연 양방향 링크(Backlinks) 그래프 인덱스 및 숨은 언급 비블로킹 역추적
│   │   ├── ai.ts               # Gemini 임베딩, 저할당 하이브리드 검색, 멀티턴 Personal RAG 챗봇, 태그·요약 추천 & OCR
│   │   ├── aiConfig.ts         # Gemini API 키·프록시 설정 및 AES-GCM 클라우드 암호화 동기화
│   │   ├── aiGeminiClient.ts   # Gemini API 호출·재시도·오류 정규화 클라이언트
│   │   ├── aiScoring.ts        # 벡터 코사인 유사도, Okapi BM25 랭킹, 멀티턴 쿼리 확장 및 기간 힌트 파싱
│   │   ├── aiVectorStore.ts    # IndexedDB 로컬 벡터 저장소 및 유사 메모 탐색
│   │   ├── auth.ts             # Google OAuth 인증 및 허용 계정 검증
│   │   └── database.ts         # Firestore 트랜잭션 CRUD, 캐시 우선 단일 조회, links 동기화 및 레거시 태그 마이그레이션
│   │   └── databaseIndex.ts    # 인덱스 샤딩 분할·중복 제거·메타 필드 정규화 헬퍼
│   ├── ui/
│   │   ├── dom.ts              # 네이티브 <dialog> 헬퍼, scheduler.yield 래퍼, 스크롤 보존 커서 삽입
│   │   ├── bodyInsertState.ts  # 본문 커서 추적 및 비동기 이미지 플레이스홀더 치환 순수 상태 머신
│   │   ├── caretScroll.ts      # 에디터 커서 위치 가시성 및 모바일 소프트 키보드 스크롤 보정
│   │   ├── chatbotModal.ts     # 지연 로드 내 메모 기반 멀티턴 AI 챗봇(Personal RAG · 음성 입력) 모달 UI 컨트롤러
│   │   ├── listDetail.ts       # 카테고리 목록(점진 렌더링·백링크 배지), 상세 뷰(양방향 링크·AI 요약·PDF 미리보기·Undo)
│   │   ├── noteDraft.ts        # 새 메모·편집 메모 비파괴 로컬 임시저장(Draft) 유휴 저장 컨트롤러
│   │   ├── noteModal.ts        # 메모 작성·수정, PDF 넣기/할일 바, AI 추천/OCR, 한글 메모링크 및 별칭 링크 삽입
│   │   ├── voiceInput.ts       # Web Speech API 기반 연속 음성 입력 컨트롤러
│   │   ├── imageCropModal.ts   # 카메라/문서 사진 자동 트림, 8방향 자유 자르기, 선명화, 90° 회전, OCR 연동
│   │   ├── imageViewer.ts      # 멀티터치/명시적 줌, 슬라이드 보기, 화면 가득채우기 이미지 뷰어
│   │   ├── imageViewerAssets.ts # 이미지 클립보드 복사·공유·다운로드 및 CORS 폴백 유틸리티
│   │   ├── search.ts           # 실시간 키워드 검색(요약·단독 일치 가산점), 폴더 내 검색, 하이브리드 검색 & 챗봇 연계 UI
│   │   └── pinModal.ts         # PBKDF2 4자리 PIN 설정/검증, 5회 실패 24시간 잠금 및 보안 통지
│   ├── utils/
│   │   ├── formatter.ts        # 마크다운·체크리스트·KaTeX·동영상·PDF카드 파서, [[위키 링크]] 문맥/변환, 한글 초성/연음 매칭
│   │   ├── image.ts            # 이미지 리사이징·압축 및 Firebase Storage 업로드/삭제
│   │   ├── imageFileReader.ts  # 모바일 NotReadableError 방지 즉시 스냅샷 캡처 및 다단계 이미지 파일 리더
│   │   ├── imagePaths.ts       # 메모 본문 및 첨부 배열에서 Storage 이미지 경로 추출
│   │   ├── logger.ts           # 무시된 예외의 일관된 개발 로깅 헬퍼
│   │   └── toast.ts            # Popover Top Layer 기반 알림 및 실행 취소(Undo 액션) 토스트
│   └── types/
│       └── index.ts            # Note, NoteIndexItem 등 TypeScript 인터페이스 정의
├── tests/                      # Vitest 단위 및 회귀 방지 테스트 스위트 (12개 파일 · 97개 테스트)
│   ├── ai.test.ts              # 하이브리드 검색·임베딩·멀티턴 쿼리 확장·기간 힌트·AI 유틸 테스트
│   ├── aiGeminiClient.test.ts  # Gemini API 클라이언트 응답 파싱·오류 처리·재시도 테스트
│   ├── autoMetaEnrich.test.ts  # 저장 시 AI 요약·태그 조건부 자동 보강 판별 테스트
│   ├── backlinks.test.ts       # O(1) 역방향 링크 그래프·문맥 스니펫·숨은 언급 탐지 및 원탭 변환 테스트
│   ├── database.test.ts        # 카테고리/태그 정규화·인덱스 샤딩·이미지 경로 테스트
│   ├── formatter.test.ts       # 마크다운·체크리스트·PDF카드·위키 링크·한글 초성 매칭 테스트
│   ├── imageFileReader.test.ts # 모바일 파일 스냅샷 및 NotReadableError 다단계 폴백 복구 테스트
│   ├── imageViewer.test.ts     # 이미지 뷰어 터치/줌/슬라이드쇼 제스처 및 상태 테스트
│   ├── noteModalCursor.test.ts # 에디터 커서 위치 보존 및 비동기 이미지 삽입 상태 머신 테스트
│   ├── pinModal.test.ts        # PIN 잠금 만료 동기화 및 허용 이메일 정규화 테스트
│   ├── pwaNavigation.test.ts   # 다단계 뒤로가기 히스토리 스택·Chromium 스킵 방지·첫화면 종료 회귀 테스트
│   └── searchRanking.test.ts   # 키워드·제목 단독 일치 가산점 및 검색 랭킹 테스트
└── backups/                    # 서버 서비스 계정 기반 로컬 백업 전용 스크립트 (npx tsx backup.ts)
```
