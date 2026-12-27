# Antigravity Agent Rules
1. **Language**: Always respond in Korean (한국어). Even if the user asks in English or the project contains English files, you must answer in Korean.
2. **Commentary**: All code comments and documentation should be written in Korean.
3. **Behavior**: Ensure all interactions, including artifact generation and planning, are in Korean.

## Karpathy Coding Guidelines (코딩 4대 원칙)

1. **코딩 전 생각하기 (Think Before Coding)**
   - 모호한 요구사항을 임의로 추측하거나 조용히 가정하지 말고, 전제 조건을 명시적으로 드러낸다.
   - 여러 해석이 가능하거나 불확실한 부분이 있으면 구현 전에 먼저 질문하고 선택지·트레이드오프를 제시한다.
   - 더 단순한 접근법이 있다면 그대로 진행하기 전에 먼저 제안하고, 혼란스러운 지점이 있으면 멈추고 명확히 한다.

2. **단순성 우선 (Simplicity First)**
   - 요청된 문제를 해결하는 최소한의 코드만 작성한다.
   - 요청받지 않은 기능 추가, 1회성 코드를 위한 과도한 추상화, 불필요한 설정/유연성, 투기적(발생 불가능한) 시나리오의 예외 처리를 금지한다.
   - 200줄로 작성한 코드가 50줄로 더 명확해진다면 과감히 단순화한다.

3. **외과수술식 변경 (Surgical Changes)**
   - 요청을 달성하는 데 반드시 필요한 부분만 수정하고, 모든 변경 라인이 사용자 요청과 직접 연결되도록 한다.
   - 무관한 기존 코드의 스타일, 주석, 포매팅, 구조를 임의로 리팩토링하거나 수정하지 않는다.
   - 내 변경으로 인해 사용되지 않게 된 import·변수·함수만 정리하며, 원래 있던 미사용(dead) 코드는 요청이 없는 한 삭제하지 않고 언급만 한다.

4. **목표 지향적 실행 (Goal-Driven Execution)**
   - 작업을 검증 가능한 성공 기준으로 변환하여 진행한다 (예: 버그 재현 → 수정 → 통과 확인).
   - 다단계 작업에서는 간단한 단계별 계획과 각 단계의 검증 방법을 세우고, 실제로 검증(테스트·빌드·실행 확인 등)이 끝날 때까지 완료로 간주하지 않는다.
