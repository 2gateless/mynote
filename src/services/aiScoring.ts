// ── AI 임베딩 텍스트 전처리, L2 정규화 벡터 연산, Okapi BM25 하이브리드 스코어링 및 리랭킹 순수 함수 모듈
import { CATEGORIES, getNoteCategories, getNoteTags } from './database';
import { matchesSearchToken } from '../utils/formatter';
import { Note } from '../types';

// gemini-embedding-001의 입력 한도(2,048 토큰)를 고려하여 4,200자까지 수용하되,
// 긴 메모의 경우 앞부분(75%)과 뒷부분 결론/요약(25%)이 모두 반영되도록 축약
export function cleanTextForEmbedding(raw: string, maxChars = 4200): string {
  if (!raw) return '';
  const cleaned = raw
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  const headLen = Math.floor(maxChars * 0.75);
  const tailLen = maxChars - headLen - 5;
  return `${cleaned.slice(0, headLen)} ... ${cleaned.slice(cleaned.length - tailLen)}`;
}

// 한국어 자연어 질문에서 문장부호를 제거하고 핵심 어근(조사/어미 제거본 포함) 그룹을 추출
const KO_SUFFIX_RE =
  /(?:이라서|이라고|이라는|이라도|이라며|인가요|할까요|일까요|였나요|였는지|인지요|에서부터|으로부터|에게서|한테서|에서는|으로는|에게는|한테는|이지만|이니까|이므로|이라|이란|이나|이며|이고|이야|이지|인가|인지|였지|였나|는데|은데|던데|나요|가요|까요|어요|아요|해요|세요|줘요|해줘|알려줘|찾아줘|정리해줘|비교해줘|요약해줘|에서|에게|한테|으로|부터|까지|처럼|같이|보다|마다|조차|마저|밖에|대로|만큼|은|는|이|가|을|를|의|에|로|와|과|도|만)$/;

export function extractQueryTermGroups(query: string): string[][] {
  const cleaned = query
    .toLowerCase()
    .replace(/[?!.,;:'"“”‘’()\[\]{}<>~`@#$%^&*+=|/\\]+/g, ' ')
    .trim();
  if (!cleaned) return [];

  const rawWords = cleaned.split(/\s+/).filter(Boolean);
  const groups: string[][] = [];
  const seen = new Set<string>();

  // 불용어(의문사/일반 서술어 등 단독 매칭 가치가 낮은 단어) 제외
  const stopWords = new Set([
    '뭐야', '뭔가', '무엇', '어디', '언제', '어떻게', '얼마', '누구',
    '있나', '있어', '없는', '없어', '알려', '찾아', '정리', '메모', '내용', '관련', '대한', '대해'
  ]);

  for (const word of rawWords) {
    if (word.length < 2) continue;
    const stripped = word.replace(KO_SUFFIX_RE, '');
    const stem = stripped.length >= 2 ? stripped : word;
    if (stopWords.has(word) || stopWords.has(stem)) continue;

    const key = stem;
    if (seen.has(key)) continue;
    seen.add(key);

    // 원본 단어를 항상 0번에 두고 조사/어미 제거 어근을 보조 변형으로 추가 (이미지→이미 등 오인식 carry-over 방지)
    const variants = stem !== word ? [word, stem] : [word];
    groups.push(variants);
  }
  return groups;
}

export function buildNoteEmbeddingInput(noteData: Partial<Note>): string {
  const title = (noteData.title || '').trim();
  const cats = getNoteCategories(noteData)
    .map(cid => CATEGORIES[cid]?.name || cid)
    .filter(Boolean)
    .join(', ');
  const tags = getNoteTags(noteData).join(', ');
  const keywords = (noteData.keywords || '').trim();
  // 잠금 메모(locked: true)는 외부 AI API에 본문을 전송하지 않고 제목/카테고리/태그/키워드로만 임베딩 생성 (보안 강화)
  const isLocked = Boolean(noteData.locked);
  const body = isLocked ? '' : cleanTextForEmbedding(noteData.body || '');

  const parts: string[] = [];
  if (title) parts.push(`제목: ${title}`);
  if (cats) parts.push(`카테고리: ${cats}`);
  if (tags) parts.push(`태그: ${tags}`);
  if (keywords) parts.push(`키워드: ${keywords}`);
  if (body) parts.push(`내용: ${body}`);

  return parts.join('\n').trim();
}

// 벡터를 단위 벡터(L2 정규화) Float32Array로 변환하여 유사도 계산 시 나눗셈·제곱근 연산 제거 및 메모리 절감
export function toNormalizedFloat32(vec: ArrayLike<number>): Float32Array {
  const len = vec.length;
  const out = new Float32Array(len);
  let normSq = 0;
  for (let i = 0; i < len; i++) {
    const v = vec[i];
    normSq += v * v;
  }
  if (normSq === 0) return out;
  const invNorm = 1 / Math.sqrt(normSq);
  for (let i = 0; i < len; i++) {
    out[i] = vec[i] * invNorm;
  }
  return out;
}

export function dotProductNormalized(vecA: Float32Array, vecB: Float32Array): number {
  const len = vecA.length;
  if (len === 0 || len !== vecB.length) return 0;
  let dot = 0;
  for (let i = 0; i < len; i++) {
    dot += vecA[i] * vecB[i];
  }
  return dot;
}

export function cosineSimilarity(vecA?: number[] | null, vecB?: number[] | null): number {
  if (!Array.isArray(vecA) || !Array.isArray(vecB)) return 0;
  if (vecA.length === 0 || vecA.length !== vecB.length) return 0;

  let dotProduct = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < vecA.length; i++) {
    const a = vecA[i];
    const b = vecB[i];
    dotProduct += a * b;
    normA += a * a;
    normB += b * b;
  }

  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom === 0) return 0;
  return dotProduct / denom;
}

/**
 * txtai 하이브리드 검색 가이드 기반 동적 가중치 계산 ([denseWeight, sparseWeight]):
 * - 영문·숫자/코드 쿼리: 정확한 토큰 매칭(BM25) 비중을 높여 다국어 임베딩 노이즈 억제 (0.35 / 0.65)
 * - 짧은 키워드형 쿼리(1~2단어): 의미 검색과 BM25 키워드 검색의 균형 유지 (0.52 / 0.48)
 * - 자연어 질문/긴 문장형 쿼리: 유의어·문맥 추론(Dense) 비중 강화 (0.78 / 0.22)
 */
export function computeHybridWeights(
  cleanQuery: string,
  termGroupCount: number,
  isAlnumQuery: boolean
): { denseWeight: number; sparseWeight: number } {
  if (isAlnumQuery) {
    return { denseWeight: 0.35, sparseWeight: 0.65 };
  }
  const isQuestionLike =
    /[?？]$/.test(cleanQuery) ||
    /(?:뭐야|뭔가|무엇|어디|언제|어떻게|왜|얼마|누구|알려|찾아|요약|정리|비교|인가요|할까요|일까요|나요|가요|까요)$/.test(cleanQuery);
  if (isQuestionLike || termGroupCount >= 3) {
    return { denseWeight: 0.78, sparseWeight: 0.22 };
  }
  return { denseWeight: 0.52, sparseWeight: 0.48 };
}

/**
 * Okapi BM25 기반 Sparse 점수 계산 (필드 가중치 + IDF 희귀도 + 문서 길이 정규화).
 */
export function computeBm25Scores(
  docs: Array<{ docLen: number; termTfs: number[] }>,
  docFreqs: number[],
  k1 = 1.2,
  b = 0.75
): { rawScores: number[]; maxScore: number } {
  const N = docs.length;
  if (N === 0 || docFreqs.length === 0) {
    return { rawScores: docs.map(() => 0), maxScore: 0 };
  }
  let totalLen = 0;
  for (const d of docs) totalLen += d.docLen;
  const avgLen = Math.max(1, totalLen / N);

  const idfs = docFreqs.map(df => Math.log(1 + (N - df + 0.5) / (df + 0.5)));
  const rawScores: number[] = new Array(N).fill(0);
  let maxScore = 0;

  for (let i = 0; i < N; i++) {
    const d = docs[i];
    const normFactor = 1 - b + b * (d.docLen / avgLen);
    let sum = 0;
    for (let t = 0; t < docFreqs.length; t++) {
      const tf = d.termTfs[t] || 0;
      if (tf <= 0) continue;
      sum += idfs[t] * ((tf * (k1 + 1)) / (tf + k1 * normFactor));
    }
    rawScores[i] = sum;
    if (sum > maxScore) maxScore = sum;
  }

  return { rawScores, maxScore };
}

/**
 * 긴 메모 본문을 600자 단위(100자 오버랩)로 청킹하여
 * 장문 중간에 포함된 짧은 핵심 문장도 길이 페널티 없이 포착할 수 있게 합니다.
 */
export function splitTextIntoSearchChunks(textLower: string, chunkSize = 600, overlap = 100): string[] {
  if (!textLower) return [];
  if (textLower.length <= chunkSize + 100) return [textLower];
  const chunks: string[] = [];
  const step = Math.max(100, chunkSize - overlap);
  for (let start = 0; start < textLower.length; start += step) {
    chunks.push(textLower.slice(start, start + chunkSize));
    if (start + chunkSize >= textLower.length) break;
  }
  return chunks;
}

/**
 * 최근 수정/작성된 메모에 완만한 시간 감쇠(Time Decay) 보너스를 부여합니다.
 * (최근 7일 이내 최대 +0.045, ~45일 반감기로 자연스럽게 감쇠)
 */
export function computeTimeDecayBonus(latestMs: number, nowMs = Date.now()): number {
  if (!latestMs || latestMs <= 0 || nowMs <= latestMs) {
    return latestMs > 0 ? 0.045 : 0;
  }
  const ageDays = (nowMs - latestMs) / (1000 * 60 * 60 * 24);
  return 0.045 * Math.exp(-ageDays / 45);
}

/**
 * 2단계 로컬 경량 리랭커:
 * 상위 후보에 대해 ① 연속 구문 일치 여부와 ② 동일 청크 내 다중 키워드 근접 동시 출현(Co-occurrence)을
 * 검사하여 1~3위 정밀도를 높입니다 (네트워크 지연 0ms).
 */
export function computeProximityRerankBonus(
  cleanQueryLower: string,
  titleLower: string,
  metaLower: string,
  bestChunkLower: string,
  queryTermGroups: string[][]
): number {
  let bonus = 0;
  if (queryTermGroups.length >= 2 && cleanQueryLower.length >= 3) {
    if (titleLower.includes(cleanQueryLower) || metaLower.includes(cleanQueryLower)) {
      bonus += 0.05;
    } else if (bestChunkLower && bestChunkLower.includes(cleanQueryLower)) {
      bonus += 0.035;
    }
  }
  if (queryTermGroups.length >= 2 && bestChunkLower) {
    let coOccurringGroups = 0;
    for (const variants of queryTermGroups) {
      if (variants.some(v => matchesSearchToken(bestChunkLower, v))) {
        coOccurringGroups++;
      }
    }
    if (coOccurringGroups === queryTermGroups.length) {
      bonus += 0.03;
    }
  }
  return bonus;
}

// 긴 메모 본문에서 질문 키워드가 등장하는 구간을 놓치지 않도록 컨텍스트 발췌
export function buildRagBodyExcerpt(rawBody: string, queryTermGroups: string[][], maxChars = 3200): string {
  const cleaned = (rawBody || '')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;

  const lower = cleaned.toLowerCase();
  const terms = queryTermGroups.flat();
  let matchIdx = -1;
  for (const t of terms) {
    const pos = lower.indexOf(t);
    if (pos >= Math.floor(maxChars * 0.6)) {
      matchIdx = pos;
      break;
    }
  }

  // 키워드가 본문 중·후반부에 등장하면 앞부분 요약 + 매칭 구간 주변을 결합
  if (matchIdx !== -1) {
    const headLen = Math.floor(maxChars * 0.45);
    const windowLen = maxChars - headLen - 15;
    const rawStart = Math.max(headLen, matchIdx - Math.floor(windowLen * 0.35));
    const end = Math.min(cleaned.length, rawStart + windowLen);
    const start = Math.max(headLen, end - windowLen);
    return `${cleaned.slice(0, headLen)}\n\n...(중략)...\n\n${cleaned.slice(start, end)}`;
  }

  // 기본적으로 앞부분(75%) + 뒷부분 결론(25%) 결합
  const headLen = Math.floor(maxChars * 0.75);
  const tailLen = maxChars - headLen - 15;
  return `${cleaned.slice(0, headLen)}\n\n...(중략)...\n\n${cleaned.slice(cleaned.length - tailLen)}`;
}

/**
 * Gemini JSON 응답에서 허용된 하위 태그 목록, 정제된 검색 키워드 배열, 1~2문장 요약을 안전하게 파싱합니다.
 */
export function parseSuggestedMetaJson(
  rawText: string,
  allowedTags: string[]
): { tags: string[]; keywords: string[]; summary: string } {
  if (!rawText) return { tags: [], keywords: [], summary: '' };
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  const jsonCandidate = match ? match[0] : cleaned;
  try {
    const parsed = JSON.parse(jsonCandidate);
    const allowedSet = new Set(allowedTags);
    const rawTags: unknown[] = Array.isArray(parsed?.tags) ? parsed.tags : [];
    const tags = Array.from(
      new Set(
        rawTags
          .filter((t): t is string => typeof t === 'string')
          .map(t => t.trim())
          .filter(t => t && allowedSet.has(t))
      )
    ).slice(0, 3);

    const rawKws: unknown[] = Array.isArray(parsed?.keywords) ? parsed.keywords : [];
    const keywords = Array.from(
      new Set(
        rawKws
          .filter((k): k is string => typeof k === 'string')
          .flatMap(k => k.split(','))
          .map(k => k.replace(/^#/, '').trim())
          .filter(k => k.length >= 1 && k.length <= 24)
      )
    ).slice(0, 6);

    const summary = typeof parsed?.summary === 'string'
      ? parsed.summary.replace(/\s+/g, ' ').trim().slice(0, 220)
      : '';

    return { tags, keywords, summary };
  } catch {
    return { tags: [], keywords: [], summary: '' };
  }
}

// ─────────────────────────────────────────────
// Personal RAG 멀티턴 챗봇용 질문 의도 판별·맥락 쿼리 확장·시간 범위 힌트 순수 함수
// ─────────────────────────────────────────────

export interface TemporalFilterHint {
  afterMs?: number;
  beforeMs?: number;
  preferRecent?: boolean;
}

/**
 * "내가 그동안 운동 루틴에 대해 적어둔 내용 요약해 줘"처럼 여러 메모를 폭넓게 모아
 * 종합·요약·목록화해야 하는 광범위 질문(Broad Synthesis Query)인지 판별합니다.
 */
export function isBroadSynthesisQuery(query: string): boolean {
  const q = (query || '').trim();
  if (!q) return false;
  return /(?:그동안|지금까지|전부|전체|모두|모든|다\s*찾아|모아|요약|정리|종합|비교|변화|흐름|목록|리스트|히스토리|연대기|패턴|공통점|루틴|원칙)/.test(
    q
  );
}

// 후속 질문에서 직전 대화 주제를 가리키는 지시어·연결어 패턴
const FOLLOWUP_PRONOUN_RE =
  /(?:그\s*중|그중|거기서|여기서|저기서|방금|아까|위에서|위에\s*나온|그\s*메모|해당\s*메모|그것|이것|그럼|그러면|그리고|추가로|더\s*자세히|따로)/;

/**
 * 멀티턴 대화에서 후속 질문("그중에서 하체 운동만 정리해 줘" 등)이 들어왔을 때,
 * 별도 LLM 재작성 호출(지연·비용) 없이 직전 질문들의 핵심 주제 어근을 결합한 검색 쿼리를 생성합니다.
 */
export function buildContextualSearchQuery(
  currentQuery: string,
  recentUserQueries: string[]
): string {
  const cleanCur = (currentQuery || '').trim();
  if (!cleanCur || recentUserQueries.length === 0) return cleanCur;

  const curGroups = extractQueryTermGroups(cleanCur);
  const hasFollowupSignal = FOLLOWUP_PRONOUN_RE.test(cleanCur) || curGroups.length <= 2;
  if (!hasFollowupSignal) return cleanCur;

  const curStemSet = new Set(curGroups.flat().map(s => s.toLowerCase()));
  const carryTerms: string[] = [];

  // 가장 최근 사용자 질문부터 역순으로 최대 2개 턴의 핵심 주제어를 추출
  const recentSlice = recentUserQueries.slice(-2).reverse();
  for (const prevQ of recentSlice) {
    const prevGroups = extractQueryTermGroups(prevQ);
    for (const grp of prevGroups) {
      const primary = grp[0];
      if (!primary || primary.length < 2) continue;
      if (curStemSet.has(primary.toLowerCase())) continue;
      // 시간/지시 일반어는 제외하고 실질 주제어만 계승
      if (/^(?:그동안|지금까지|최근|올해|작년|요약|정리|비교|질문|답변)$/.test(primary)) continue;
      curStemSet.add(primary.toLowerCase());
      carryTerms.push(primary);
      if (carryTerms.length >= 4) break;
    }
    if (carryTerms.length >= 4) break;
  }

  if (carryTerms.length === 0) return cleanCur;
  return `${cleanCur} (${carryTerms.join(' ')})`;
}

/**
 * 질문에 포함된 연도("2025년", "올해", "작년")나 상대 기간("최근 일주일", "최근 한 달", "최근 3개월")을 추출합니다.
 */
export function extractTemporalFilterHint(
  query: string,
  nowMs = Date.now()
): TemporalFilterHint | null {
  const q = (query || '').trim();
  if (!q) return null;

  const now = new Date(nowMs);
  const DAY_MS = 24 * 60 * 60 * 1000;

  const explicitYear = q.match(/\b(20\d{2})\s*년/);
  if (explicitYear) {
    const yr = parseInt(explicitYear[1], 10);
    const start = new Date(yr, 0, 1, 0, 0, 0, 0).getTime();
    const end = new Date(yr, 11, 31, 23, 59, 59, 999).getTime();
    return { afterMs: start, beforeMs: end };
  }

  if (/올해|금년/.test(q)) {
    const yr = now.getFullYear();
    return {
      afterMs: new Date(yr, 0, 1, 0, 0, 0, 0).getTime(),
      beforeMs: nowMs + DAY_MS,
      preferRecent: true,
    };
  }

  if (/작년|지난해/.test(q)) {
    const yr = now.getFullYear() - 1;
    return {
      afterMs: new Date(yr, 0, 1, 0, 0, 0, 0).getTime(),
      beforeMs: new Date(yr, 11, 31, 23, 59, 59, 999).getTime(),
    };
  }

  if (/최근\s*(?:1주|일주일|7일)|이번\s*주/.test(q)) {
    return { afterMs: nowMs - 8 * DAY_MS, preferRecent: true };
  }

  const monthsMatch = q.match(/최근\s*(\d{1,2})\s*개?월/);
  if (monthsMatch) {
    const months = Math.max(1, Math.min(24, parseInt(monthsMatch[1], 10)));
    return { afterMs: nowMs - months * 31 * DAY_MS, preferRecent: true };
  }

  if (/최근\s*한\s*달|이번\s*달|이달/.test(q)) {
    return { afterMs: nowMs - 32 * DAY_MS, preferRecent: true };
  }

  if (/최근|요즘|최신|마지막으로/.test(q)) {
    return { preferRecent: true };
  }

  return null;
}
