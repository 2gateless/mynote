import { describe, it, expect, vi } from 'vitest';

vi.mock('../src/services/firebase', () => ({
  db: {},
  auth: {},
  app: {},
}));

import {
  cosineSimilarity,
  cleanTextForEmbedding,
  extractQueryTermGroups,
  buildNoteEmbeddingInput,
  isCurrentEmbedding,
  computeHybridWeights,
  computeBm25Scores,
  splitTextIntoSearchChunks,
  computeTimeDecayBonus,
  computeProximityRerankBonus,
  encryptAiConfigWithPin,
  decryptAiConfigWithPin,
  parseSuggestedMetaJson,
  upsertVectorNoteCache,
  findRelatedNotesByLocalVector,
  releaseVectorMemoryCache,
  isBroadSynthesisQuery,
  buildContextualSearchQuery,
  extractTemporalFilterHint,
  getNotesRagCoverageStats,
  EMBEDDING_VERSION,
  EMBEDDING_DIM
} from '../src/services/ai';
import { appState } from '../src/state';

describe('ai 서비스 순수 함수', () => {
  it('cosineSimilarity는 동일 벡터에서 1, 직교 벡터에서 0, 길이가 다르면 0을 반환해야 한다', () => {
    expect(cosineSimilarity([1, 0, 0], [1, 0, 0])).toBeCloseTo(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
    expect(cosineSimilarity([1, 2], [1])).toBe(0);
    expect(cosineSimilarity(null, [1, 2])).toBe(0);
  });

  it('cleanTextForEmbedding은 마크다운 이미지와 URL을 제거하고 최대 길이를 제한해야 한다', () => {
    const text = '안녕 ![사진설명](https://example.com/img.png) https://google.com 반가워';
    expect(cleanTextForEmbedding(text)).toBe('안녕 사진설명 반가워');
  });

  it('extractQueryTermGroups는 한국어 조사를 제거하고 불용어를 필터링해야 한다', () => {
    const groups = extractQueryTermGroups('양자역학에 대해서 알려줘');
    expect(groups.some(g => g.includes('양자역학'))).toBe(true);
  });

  it('buildNoteEmbeddingInput은 잠금 메모의 본문을 제외해야 한다', () => {
    const lockedInput = buildNoteEmbeddingInput({
      title: '비밀 메모',
      category: 'family',
      body: '절대 노출되면 안 되는 본문',
      locked: true,
    });
    expect(lockedInput).toContain('비밀 메모');
    expect(lockedInput).not.toContain('절대 노출되면 안 되는 본문');
  });

  it('isCurrentEmbedding은 현재 모델 버전과 차원이 모두 일치할 때만 true를 반환해야 한다', () => {
    const validVec = new Array(EMBEDDING_DIM).fill(0.1);
    expect(isCurrentEmbedding(EMBEDDING_VERSION, validVec)).toBe(true);
    expect(isCurrentEmbedding('text-embedding-004', validVec)).toBe(false);
    expect(isCurrentEmbedding(EMBEDDING_VERSION, [0.1, 0.2])).toBe(false);
  });

  it('computeHybridWeights는 txtai 가이드에 따라 쿼리 유형별 Dense/Sparse 가중치를 조절해야 한다', () => {
    // 영문/숫자 코드 쿼리는 Sparse(BM25) 비중 우선
    const alnum = computeHybridWeights('a4', 1, true);
    expect(alnum.sparseWeight).toBeGreaterThan(alnum.denseWeight);

    // 자연어 질문형 쿼리는 Dense(시맨틱) 비중 우선
    const ragQuestion = computeHybridWeights('지난번 감기약 복용법이 뭐야?', 3, false);
    expect(ragQuestion.denseWeight).toBeGreaterThan(ragQuestion.sparseWeight);

    // 짧은 키워드형은 균형 유지
    const shortKw = computeHybridWeights('고양이', 1, false);
    expect(shortKw.denseWeight + shortKw.sparseWeight).toBeCloseTo(1);
  });

  it('computeBm25Scores는 반복 등장 빈도와 희귀 단어(IDF)를 반영해 높은 점수를 부여해야 한다', () => {
    const docs = [
      { docLen: 100, termTfs: [1, 0] }, // 흔한 단어 1회
      { docLen: 100, termTfs: [4, 1] }, // 흔한 단어 4회 + 희귀 단어 1회
      { docLen: 100, termTfs: [0, 0] }  // 미포함
    ];
    const docFreqs = [2, 1];
    const { rawScores, maxScore } = computeBm25Scores(docs, docFreqs);
    expect(rawScores[1]).toBeGreaterThan(rawScores[0]);
    expect(rawScores[0]).toBeGreaterThan(0);
    expect(rawScores[2]).toBe(0);
    expect(maxScore).toBe(rawScores[1]);
  });

  it('splitTextIntoSearchChunks는 긴 메모 본문을 오버랩 있는 청크로 분할해야 한다', () => {
    const shortText = '짧은 메모 내용';
    expect(splitTextIntoSearchChunks(shortText, 600, 100)).toEqual([shortText]);

    const longText = '가'.repeat(1300);
    const chunks = splitTextIntoSearchChunks(longText, 600, 100);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    expect(chunks[0].length).toBe(600);
  });

  it('computeTimeDecayBonus는 최신 메모일수록 더 높은 시간 보너스를 반환해야 한다', () => {
    const now = Date.now();
    const threeDaysAgo = now - 3 * 24 * 60 * 60 * 1000;
    const yearAgo = now - 365 * 24 * 60 * 60 * 1000;
    expect(computeTimeDecayBonus(threeDaysAgo, now)).toBeGreaterThan(computeTimeDecayBonus(yearAgo, now));
    expect(computeTimeDecayBonus(0, now)).toBe(0);
  });

  it('computeProximityRerankBonus는 연속 구문과 동일 청크 동시 출현 시 리랭크 보너스를 부여해야 한다', () => {
    const bonusExact = computeProximityRerankBonus(
      '감기약 복용법',
      '감기약 복용법 정리',
      '감기약 복용법 정리',
      '감기약 복용법은 식후 30분입니다',
      [['감기약'], ['복용법']]
    );
    const bonusScattered = computeProximityRerankBonus(
      '감기약 복용법',
      '병원 메모',
      '병원 메모',
      '감기약만 적혀 있음',
      [['감기약'], ['복용법']]
    );
    expect(bonusExact).toBeGreaterThan(bonusScattered);
  });

  it('encryptAiConfigWithPin 및 decryptAiConfigWithPin은 PIN 기반 AES-GCM 암·복호화를 수행하고 잘못된 PIN을 거부해야 한다', async () => {
    const original = { geminiApiKey: 'AIzaSySecretTestKey123', aiProxyUrl: 'https://proxy.example.com' };
    const encrypted = await encryptAiConfigWithPin(original, '1234', 'user_uid_1');
    expect(encrypted.cipherText).not.toContain('AIzaSySecretTestKey123');

    const decrypted = await decryptAiConfigWithPin(encrypted, '1234', 'user_uid_1');
    expect(decrypted).toEqual(original);

    await expect(decryptAiConfigWithPin(encrypted, '9999', 'user_uid_1')).rejects.toThrow();
  });

  it('parseSuggestedMetaJson은 허용된 하위 태그만 필터링하고 코드펜스가 포함된 JSON에서도 키워드와 요약을 정제 추출해야 한다', () => {
    const raw = '```json\n{"tags": ["물리", "허용안된태그", "수학"], "keywords": ["#양자역학", "슈뢰딩거", "양자역학", "파동함수"], "summary": "양자역학의 파동함수와\\n슈뢰딩거 방정식의 핵심을 정리한 메모입니다."}\n```';
    const parsed = parseSuggestedMetaJson(raw, ['물리', '수학', '화학']);
    expect(parsed.tags).toEqual(['물리', '수학']);
    expect(parsed.keywords).toEqual(['양자역학', '슈뢰딩거', '파동함수']);
    expect(parsed.summary).toBe('양자역학의 파동함수와 슈뢰딩거 방정식의 핵심을 정리한 메모입니다.');

    const legacy = parseSuggestedMetaJson('{"tags":["물리"],"keywords":["광전효과"]}', ['물리']);
    expect(legacy.summary).toBe('');
  });

  it('findRelatedNotesByLocalVector는 인메모리 정규화 벡터(normVec) 상태에서도 유사한 비잠금 메모를 정상 반환해야 한다', async () => {
    releaseVectorMemoryCache();
    appState.currentUser = { uid: 'u_test_vec' } as any;

    const baseVec = new Array<number>(EMBEDDING_DIM).fill(0);
    baseVec[0] = 0.9;
    baseVec[1] = 0.4;

    const similarVec = new Array<number>(EMBEDDING_DIM).fill(0);
    similarVec[0] = 0.88;
    similarVec[1] = 0.45;

    const orthogonalVec = new Array<number>(EMBEDDING_DIM).fill(0);
    orthogonalVec[2] = 1.0;

    // 먼저 초기 캐시 맵을 열기 위해 1회 호출 후 upsertVectorNoteCache로 normVec(embedding=[]) 레코드 적재
    appState.allNotesCache = [
      { id: 'n_target', title: '기준 메모', category: 'ref_science', tag: '물리', snippet: '', locked: false },
      { id: 'n_sim', title: '유사 메모', category: 'ref_science', tag: '물리', snippet: '', locked: false },
      { id: 'n_locked', title: '잠금 유사 메모', category: 'ref_science', tag: '물리', snippet: '', locked: true },
      { id: 'n_diff', title: '무관한 메모', category: 'memory', tag: '', snippet: '', locked: false },
    ];

    await findRelatedNotesByLocalVector('n_target', 5);

    upsertVectorNoteCache({
      id: 'n_target',
      uid: 'u_test_vec',
      title: '기준 메모',
      category: 'ref_science',
      tag: '물리',
      body: '양자역학 슈뢰딩거 방정식',
      embedding: baseVec,
      embeddingModel: EMBEDDING_VERSION,
    });
    upsertVectorNoteCache({
      id: 'n_sim',
      uid: 'u_test_vec',
      title: '유사 메모',
      category: 'ref_science',
      tag: '물리',
      body: '양자역학 파동함수 해석',
      embedding: similarVec,
      embeddingModel: EMBEDDING_VERSION,
    });
    upsertVectorNoteCache({
      id: 'n_locked',
      uid: 'u_test_vec',
      title: '잠금 유사 메모',
      category: 'ref_science',
      tag: '물리',
      body: '',
      locked: true,
      embedding: similarVec,
      embeddingModel: EMBEDDING_VERSION,
    });
    upsertVectorNoteCache({
      id: 'n_diff',
      uid: 'u_test_vec',
      title: '무관한 메모',
      category: 'memory',
      tag: '',
      body: '장보기 목록',
      embedding: orthogonalVec,
      embeddingModel: EMBEDDING_VERSION,
    });

    const related = await findRelatedNotesByLocalVector('n_target', 5);
    expect(related.length).toBe(1);
    expect(related[0].note.id).toBe('n_sim');
    expect(related[0].similarity).toBeGreaterThan(0.95);

    releaseVectorMemoryCache();
    appState.allNotesCache = [];
    appState.currentUser = null;
  });

  it('isBroadSynthesisQuery는 전체 메모 대상 요약·루틴·정리 질문을 광범위 종합 질문으로 판별해야 한다', () => {
    expect(isBroadSynthesisQuery('내가 그동안 운동 루틴에 대해 적어둔 내용 요약해 줘')).toBe(true);
    expect(isBroadSynthesisQuery('건강 관련 메모 전부 모아줘')).toBe(true);
    expect(isBroadSynthesisQuery('어제 주차 위치 어디야?')).toBe(false);
  });

  it('buildContextualSearchQuery는 멀티턴 후속 질문에 직전 대화의 핵심 주제어를 결합해야 한다', () => {
    const prevQueries = ['내가 그동안 운동 루틴에 대해 적어둔 내용 요약해 줘'];
    const expanded = buildContextualSearchQuery('그중에서 하체만 따로 정리해 줘', prevQueries);
    expect(expanded).toContain('하체');
    expect(expanded).toContain('운동');
    expect(expanded).toContain('루틴');
  });

  it('extractTemporalFilterHint는 연도 및 상대 기간(최근 한 달·올해·작년) 표현을 시간 범위로 파싱해야 한다', () => {
    const fixedNow = new Date(2026, 11, 13, 12, 0, 0).getTime();
    const year2025 = extractTemporalFilterHint('2025년에 읽은 책 메모 알려줘', fixedNow);
    expect(year2025?.afterMs).toBe(new Date(2025, 0, 1, 0, 0, 0, 0).getTime());
    expect(year2025?.beforeMs).toBe(new Date(2025, 11, 31, 23, 59, 59, 999).getTime());

    const lastMonth = extractTemporalFilterHint('최근 한 달 동안 기록한 메모 요약해 줘', fixedNow);
    expect(lastMonth?.afterMs).toBeLessThan(fixedNow);
    expect(lastMonth?.preferRecent).toBe(true);
  });

  it('getNotesRagCoverageStats는 전체 메모 수와 현재 모델 임베딩 완료 건수를 정확히 집계해야 한다', () => {
    appState.allNotesCache = [
      {
        id: '1',
        title: '운동 1',
        category: 'ref_others',
        tag: '건강',
        snippet: '',
        embeddingModel: EMBEDDING_VERSION,
        embeddingUpdatedAt: 1700000000000,
      },
      {
        id: '2',
        title: '운동 2',
        category: 'memory',
        tag: '',
        snippet: '',
        embeddingModel: null,
        embeddingUpdatedAt: null,
      },
    ];
    const allStats = getNotesRagCoverageStats(null);
    expect(allStats).toEqual({ totalNotesCount: 2, indexedEmbeddedCount: 1 });

    const catStats = getNotesRagCoverageStats('ref_others');
    expect(catStats).toEqual({ totalNotesCount: 1, indexedEmbeddedCount: 1 });
    appState.allNotesCache = [];
  });
});
