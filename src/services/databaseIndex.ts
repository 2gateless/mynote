// ── 카테고리/태그 정규화, 샤드 분할, 인덱스 항목 변환 순수 헬퍼 모듈 ──
import { NoteIndexItem } from '../types';
import { extractWikiLinks } from '../utils/formatter';

export const SNIPPET_LEN = 200;

export const CATEGORIES: Record<string, { name: string; icon: string }> = {
  memory:         { name: '기억',             icon: '💭' },
  ref_science:    { name: '과학',             icon: '🔬' },
  ref_art:        { name: '예술/종교',        icon: '🎨' },
  nature:         { name: '식물/새/곤충',     icon: '🌿' },
  it_history:     { name: 'IT/역사/문화',     icon: '💻' },
  ref_others:     { name: '좋은글/건강/기타', icon: '📋' },
  finance_realty: { name: '경제/금융/부동산', icon: '💰' },
  office:         { name: '법률/사무실',      icon: '💼' },
  family:         { name: '가족/private',     icon: '👨‍👩‍👧‍👦' },
};

export const SUB_TAGS: Record<string, string[]> = {
  ref_science: ['물리', '수학', '화학', '생명', '지구/지질', '돌/암석', '과학일반'],
  ref_art: ['문학/철학', '미술', '음악', '종교', '언어/미학/책'],
  nature: ['나무', '풀/꽃', '양치/선태', '균류/지의류', '새', '절지/곤충', '동/식물(포괄)'],
  it_history: ['IT', '국가/역사/문화', '생활/화폐'],
  finance_realty: ['경제', '금융/crypto', '부동산'],
  ref_others: ['좋은글', '건강', '레시피', '여행', '영화', '기타'],
  office: ['법률', '사무실'],
  family: ['가족', 'private'],
};

/** 구버전 태그명 자동 치환 맵 (전역 고유 태그명) */
const LEGACY_TAG_RENAME_MAP: Record<string, string> = {
  문학: '문학/철학',
};

/** 카테고리별 구버전 '기타' 태그 치환 맵 */
const CATEGORY_ETC_RENAME_MAP: Record<string, string> = {
  ref_science: '과학일반',
  ref_art: '언어/미학/책',
  nature: '동/식물(포괄)',
};

/** '기타'를 하위 태그로 그대로 유지하는 카테고리 목록 (좋은글/건강/기타) */
const CATS_KEEPING_ETC_TAG = new Set(['ref_others']);

export interface NoteLikeRecord {
  category?: unknown;
  categories?: unknown;
  tag?: unknown;
  tags?: unknown;
  title?: unknown;
  body?: unknown;
  snippet?: unknown;
  keywords?: unknown;
  summary?: unknown;
  links?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  pinned?: unknown;
  pinnedAt?: unknown;
  locked?: unknown;
  embeddingUpdatedAt?: unknown;
  embeddingModel?: unknown;
  uid?: unknown;
  images?: unknown;
}

/**
 * 메모의 카테고리 구성을 기준으로 구버전 '기타' 태그를 치환할 새 태그명을 반환합니다.
 * 좋은글/건강/기타(ref_others) 전용 메모의 '기타'는 그대로 유지(null 반환)합니다.
 */
export function resolveLegacyEtcReplacement(data: NoteLikeRecord | null | undefined): string | null {
  const cats = getNoteCategories(data);
  if (cats.length === 0) return null;
  const rawCat = data?.category;
  const primary = typeof rawCat === 'string' && rawCat in CATEGORIES ? rawCat : cats[0];
  const ordered = [primary, ...cats.filter(c => c !== primary)];
  for (const c of ordered) {
    if (c in CATEGORY_ETC_RENAME_MAP) return CATEGORY_ETC_RENAME_MAP[c];
    if (CATS_KEEPING_ETC_TAG.has(c)) return null;
  }
  return null;
}

function normalizeTagName(raw: string, etcReplacement: string | null): string {
  const trimmed = raw.trim();
  if (trimmed === '기타' && etcReplacement) {
    return etcReplacement;
  }
  return LEGACY_TAG_RENAME_MAP[trimmed] || trimmed;
}

/** 메모 객체에서 복수 카테고리 배열을 안전하게 추출 (구버전 단일 category 호환) */
export function getNoteCategories(data: NoteLikeRecord | null | undefined): string[] {
  if (!data) return [];
  const categories = data.categories;
  if (Array.isArray(categories) && categories.length > 0) {
    const valid = Array.from(
      new Set(categories.filter((c): c is string => typeof c === 'string' && c in CATEGORIES))
    );
    if (valid.length > 0) return valid;
  }
  if (typeof data.category === 'string' && data.category) {
    return [data.category];
  }
  return [];
}

/** 메모 객체에서 복수 태그 배열을 안전하게 추출 (구버전 단일 tag 및 변경된 레거시 태그명 자동 호환) */
export function getNoteTags(data: NoteLikeRecord | null | undefined): string[] {
  if (!data) return [];
  const etcReplacement = resolveLegacyEtcReplacement(data);
  const tags = data.tags;
  if (Array.isArray(tags)) {
    return Array.from(
      new Set(
        tags
          .filter((t): t is string => typeof t === 'string' && t.trim() !== '')
          .map(t => normalizeTagName(t, etcReplacement))
      )
    );
  }
  if (typeof data.tag === 'string' && data.tag.trim() !== '') {
    return [normalizeTagName(data.tag, etcReplacement)];
  }
  return [];
}

/** Firestore 단일 문서 1MiB 제한을 안전하게 회피하기 위한 오버플로우 샤드 임계값 */
export const MAX_NOTES_PER_INDEX_SHARD = 550;
export const MAX_INDEX_SHARD_BYTES = 700 * 1024; // 약 700KB 단위로 자동 분할

const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function estimateJsonUtf8Bytes(item: unknown): number {
  try {
    const str = JSON.stringify(item);
    if (!str) return 128;
    if (utf8Encoder) return utf8Encoder.encode(str).length;
    let bytes = 0;
    for (let i = 0; i < str.length; i++) {
      bytes += str.charCodeAt(i) > 0x7f ? 3 : 1;
    }
    return bytes;
  } catch {
    return 512;
  }
}

/**
 * 대량 메모 누적 시 Firestore 단일 문서 1MiB 한계를 넘지 않도록 인덱스 배열을 샤드 단위로 분할합니다.
 * - 일반적인 규모에서는 단일 샤드([notes])를 반환하므로 기존 문서 구조와 100% 호환되며 추가 읽기 비용이 없습니다.
 */
export function splitNotesIntoIndexShards(
  notes: NoteIndexItem[],
  maxItemsPerShard = MAX_NOTES_PER_INDEX_SHARD,
  maxBytesPerShard = MAX_INDEX_SHARD_BYTES
): NoteIndexItem[][] {
  if (!Array.isArray(notes) || notes.length === 0) return [[]];

  const shards: NoteIndexItem[][] = [];
  let currentShard: NoteIndexItem[] = [];
  let currentBytes = 0;

  for (const item of notes) {
    const approxBytes = estimateJsonUtf8Bytes(item);

    const exceedsCount = currentShard.length >= maxItemsPerShard;
    const exceedsBytes = currentShard.length > 0 && currentBytes + approxBytes > maxBytesPerShard;

    if (exceedsCount || exceedsBytes) {
      shards.push(currentShard);
      currentShard = [];
      currentBytes = 0;
    }
    currentShard.push(item);
    currentBytes += approxBytes;
  }

  if (currentShard.length > 0 || shards.length === 0) {
    shards.push(currentShard);
  }
  return shards;
}

export function dedupeIndexItems(items: NoteIndexItem[]): NoteIndexItem[] {
  const map = new Map<string, NoteIndexItem>();
  for (const item of items) {
    if (item && item.id) {
      map.set(item.id, item);
    }
  }
  return Array.from(map.values());
}

/** Firestore 보안 규칙(links <= 500개, 각 항목 <= 250자, 잠금 메모는 빈 배열)에 맞춘 위키 링크 배열 생성 */
export function buildSafeNoteLinks(body: unknown, isLocked: boolean): string[] {
  if (isLocked || typeof body !== 'string' || !body) return [];
  return extractWikiLinks(body)
    .map(l => l.slice(0, 250))
    .filter(Boolean)
    .slice(0, 500);
}

/** 메모 데이터 → 인덱스 항목 변환 (목록 표시 및 전체 백링크 추적에 필요한 필드 포함) */
export function toIndexItem(id: string, data: NoteLikeRecord, shardCategory?: string): NoteIndexItem {
  const cats = getNoteCategories(data);
  const rawCategory = typeof data.category === 'string' ? data.category : '';
  const primaryCat = shardCategory || rawCategory || cats[0] || '';
  const effectiveCats = cats.length > 0 ? cats : (primaryCat ? [primaryCat] : []);
  const tags = getNoteTags(data);
  const isLocked = !!data.locked;
  const links = isLocked
    ? []
    : typeof data.body === 'string'
      ? buildSafeNoteLinks(data.body, false)
      : Array.isArray(data.links)
        ? (data.links as string[]).slice(0, 500)
        : [];

  return {
    id,
    title: typeof data.title === 'string' ? data.title : '',
    category: primaryCat,
    categories: effectiveCats,
    tag: tags[0] || '',
    tags,
    // 잠금 메모는 본문 미리보기와 링크 목록을 인덱스에 남기지 않음
    snippet: isLocked
      ? ''
      : typeof data.body === 'string'
        ? data.body.substring(0, SNIPPET_LEN)
        : typeof data.snippet === 'string'
          ? data.snippet
          : '',
    keywords: typeof data.keywords === 'string' ? data.keywords : '',
    summary: isLocked ? '' : (typeof data.summary === 'string' ? data.summary : ''),
    links,
    createdAt: (data.createdAt ?? null) as NoteIndexItem['createdAt'],
    updatedAt: (data.updatedAt ?? null) as NoteIndexItem['updatedAt'],
    pinned: !!data.pinned,
    pinnedAt: (data.pinnedAt ?? null) as NoteIndexItem['pinnedAt'],
    locked: isLocked,
    embeddingUpdatedAt: (data.embeddingUpdatedAt ?? null) as NoteIndexItem['embeddingUpdatedAt'],
    embeddingModel: typeof data.embeddingModel === 'string' ? data.embeddingModel : null,
  };
}

export function isOfflineWriteError(err: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  const obj = typeof err === 'object' && err !== null ? (err as { code?: unknown; message?: unknown }) : {};
  const code = String(obj.code || '');
  const msg = String(obj.message || '');
  return code === 'unavailable' || /offline|unavailable|network error|failed to get document/i.test(msg);
}
