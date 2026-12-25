// ── 양방향 링크(Backlinks) 경량 지연 인덱스(O(1) 조회) 및 숨은 언급(Unlinked Mentions) 역추적 서비스
// 메모리 관리 원칙:
// - 앱 부팅 시 선계산하지 않고 상세·목록 화면에서 필요할 때만 지연 생성(Lazy Build)합니다.
// - allNotesCache 참조가 갱신되거나 편집기 진입·백그라운드 전환 시 invalidateBacklinkGraph()로 즉시 힙 메모리를 반납합니다.
import { NoteIndexItem } from '../types';
import {
  extractWikiLinks,
  extractWikiLinkDetails,
  findUnlinkedTitleMention,
  normalizeWikiLinkKey,
  toMillis
} from '../utils/formatter';
import { yieldToMain } from '../ui/dom';

export interface OutboundLinkEntry {
  label: string;
  normKey: string;
  targetId?: string;
  resolvedNote: NoteIndexItem | null;
}

export interface UnlinkedMentionEntry {
  note: NoteIndexItem;
  snippet: string;
}

let cachedSourceNotesRef: NoteIndexItem[] | null = null;
let cachedInboundMap: Map<string, NoteIndexItem[]> | null = null;
let cachedLookupNotesRef: NoteIndexItem[] | null = null;
let cachedByIdMap: Map<string, NoteIndexItem> | null = null;
let cachedByNormTitleMap: Map<string, NoteIndexItem> | null = null;

function ensureOutboundLookupMaps(allNotes: NoteIndexItem[]): {
  byId: Map<string, NoteIndexItem>;
  byNormTitle: Map<string, NoteIndexItem>;
} {
  if (cachedByIdMap && cachedByNormTitleMap && cachedLookupNotesRef === allNotes) {
    return { byId: cachedByIdMap, byNormTitle: cachedByNormTitleMap };
  }
  const byId = new Map<string, NoteIndexItem>();
  const byNormTitle = new Map<string, NoteIndexItem>();
  for (let i = 0; i < allNotes.length; i++) {
    const n = allNotes[i];
    if (!n?.id) continue;
    byId.set(n.id, n);
    const nk = normalizeWikiLinkKey(n.title || '');
    if (nk && !byNormTitle.has(nk)) byNormTitle.set(nk, n);
  }
  cachedLookupNotesRef = allNotes;
  cachedByIdMap = byId;
  cachedByNormTitleMap = byNormTitle;
  return { byId, byNormTitle };
}

function ensureInboundGraph(allNotes: NoteIndexItem[]): Map<string, NoteIndexItem[]> {
  if (cachedInboundMap && cachedSourceNotesRef === allNotes) {
    return cachedInboundMap;
  }

  const map = new Map<string, NoteIndexItem[]>();
  for (let i = 0; i < allNotes.length; i++) {
    const item = allNotes[i];
    if (!item?.id || item.locked) continue;

    // 신규 인덱스는 item.links에 전체 본문 링크가 모두 들어 있으며, 구버전 미보정 항목은 snippet에서 폴백 추출
    const keys = Array.isArray(item.links)
      ? item.links
      : item.snippet
        ? extractWikiLinks(item.snippet)
        : [];

    if (keys.length === 0) continue;

    for (let k = 0; k < keys.length; k++) {
      const rawKey = keys[k];
      if (!rawKey) continue;
      const key = rawKey.startsWith('id:') ? rawKey : normalizeWikiLinkKey(rawKey);
      if (!key) continue;
      let bucket = map.get(key);
      if (!bucket) {
        bucket = [item];
        map.set(key, bucket);
      } else if (bucket[bucket.length - 1]?.id !== item.id && !bucket.some(x => x.id === item.id)) {
        bucket.push(item);
      }
    }
  }

  cachedSourceNotesRef = allNotes;
  cachedInboundMap = map;
  return map;
}

/**
 * 메모리에 캐시된 역방향 링크 그래프를 즉시 해제합니다 (RAM 확보용).
 */
export function invalidateBacklinkGraph(): void {
  cachedSourceNotesRef = null;
  cachedInboundMap = null;
  cachedLookupNotesRef = null;
  cachedByIdMap = null;
  cachedByNormTitleMap = null;
}

/**
 * 특정 메모를 [[제목]] 또는 [[ID|제목]]으로 참조하고 있는 역방향 링크(Backlinks) 메모 목록을 O(1)로 조회합니다.
 */
export function getBacklinksForNote(
  target: { id?: string | null; title?: string | null },
  allNotes: NoteIndexItem[]
): NoteIndexItem[] {
  const cleanTitle = (target.title || '').trim();
  const normTitle = normalizeWikiLinkKey(cleanTitle);
  const idKey = target.id ? `id:${target.id}` : '';
  if (!normTitle && !idKey) return [];

  const graph = ensureInboundGraph(allNotes);
  const byTitle = normTitle ? graph.get(normTitle) : undefined;
  const byId = idKey ? graph.get(idKey) : undefined;

  if (!byTitle && !byId) return [];

  const seen = new Set<string>();
  const merged: NoteIndexItem[] = [];
  const selfId = target.id || '';

  const collect = (list?: NoteIndexItem[]) => {
    if (!list) return;
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (!item?.id || item.id === selfId || item.locked || seen.has(item.id)) continue;
      seen.add(item.id);
      merged.push(item);
    }
  };

  collect(byId);
  collect(byTitle);

  merged.sort((a, b) => {
    const bMs = Math.max(toMillis(b.updatedAt), toMillis(b.createdAt));
    const aMs = Math.max(toMillis(a.updatedAt), toMillis(a.createdAt));
    return bMs - aMs;
  });

  return merged;
}

/**
 * 목록 화면 배지 표시를 위해 특정 메모의 역방향 링크 개수를 빠르게 반환합니다.
 */
export function getBacklinkCountForNote(
  target: { id?: string | null; title?: string | null },
  allNotes: NoteIndexItem[]
): number {
  const cleanTitle = (target.title || '').trim();
  const normTitle = normalizeWikiLinkKey(cleanTitle);
  const idKey = target.id ? `id:${target.id}` : '';
  if (!normTitle && !idKey) return 0;

  const graph = ensureInboundGraph(allNotes);
  const byTitle = normTitle ? graph.get(normTitle) : undefined;
  const byId = idKey ? graph.get(idKey) : undefined;
  if (!byTitle && !byId) return 0;

  const selfId = target.id || '';
  if (byTitle && !byId) {
    let cnt = 0;
    for (let i = 0; i < byTitle.length; i++) {
      const n = byTitle[i];
      if (n?.id && n.id !== selfId && !n.locked) cnt++;
    }
    return cnt;
  }

  const seen = new Set<string>();
  if (byId) {
    for (let i = 0; i < byId.length; i++) {
      const n = byId[i];
      if (n?.id && n.id !== selfId && !n.locked) seen.add(n.id);
    }
  }
  if (byTitle) {
    for (let i = 0; i < byTitle.length; i++) {
      const n = byTitle[i];
      if (n?.id && n.id !== selfId && !n.locked) seen.add(n.id);
    }
  }
  return seen.size;
}

/**
 * 현재 메모 본문에서 연결한 정방향 위키 링크([[다른 메모]]) 목록과 연결 대상 메모 존재 여부를 반환합니다.
 */
export function getOutboundLinksForBody(
  rawBody: string,
  currentNoteId: string | undefined,
  allNotes: NoteIndexItem[],
  notesByTitle?: Map<string, NoteIndexItem> | null
): OutboundLinkEntry[] {
  const refs = extractWikiLinkDetails(rawBody);
  if (refs.length === 0) return [];

  const out: OutboundLinkEntry[] = [];
  const { byId, byNormTitle } = ensureOutboundLookupMaps(allNotes);
  for (const ref of refs) {
    let resolved: NoteIndexItem | null = null;
    if (ref.targetId) {
      resolved = byId.get(ref.targetId) || null;
    }
    if (!resolved && notesByTitle) {
      resolved = notesByTitle.get(ref.label) || notesByTitle.get(ref.normKey) || null;
    }
    if (!resolved && ref.rawInner) {
      const rawNorm = normalizeWikiLinkKey(ref.rawInner);
      resolved = notesByTitle?.get(ref.rawInner) || byNormTitle.get(rawNorm) || null;
    }
    if (!resolved) {
      resolved = byNormTitle.get(ref.normKey) || null;
    }
    if (resolved && currentNoteId && resolved.id === currentNoteId) {
      continue;
    }
    out.push({
      label: resolved && ref.rawInner && !ref.targetId ? ref.rawInner : ref.label,
      normKey: ref.normKey,
      targetId: resolved?.id || ref.targetId,
      resolvedNote: resolved,
    });
  }
  return out;
}

/**
 * 1,400+ 전체 메모를 비블로킹으로 스캔하여 [[위키 링크]]로 감싸지 않은 채 현재 메모 제목을 언급한
 * '숨은 언급(Unlinked Mentions)' 메모들과 주변 문맥 스니펫을 역추적합니다.
 */
export async function findUnlinkedMentionsForNote(params: {
  targetId?: string | null;
  targetTitle: string;
  allNotes: NoteIndexItem[];
  alreadyLinkedIds: Set<string>;
  getBodyOrSnippet: (item: NoteIndexItem) => string;
  isCancelled?: () => boolean;
  limit?: number;
}): Promise<UnlinkedMentionEntry[]> {
  const cleanTitle = (params.targetTitle || '').trim();
  if (cleanTitle.length < 2) return [];

  const { allNotes, targetId, alreadyLinkedIds, getBodyOrSnippet, isCancelled, limit = 25 } = params;
  const mentions: UnlinkedMentionEntry[] = [];

  for (let i = 0; i < allNotes.length; i++) {
    if (i > 0 && i % 250 === 0) {
      await yieldToMain();
      if (isCancelled?.()) return [];
    }
    const item = allNotes[i];
    if (!item?.id || item.id === targetId || item.locked || alreadyLinkedIds.has(item.id)) {
      continue;
    }

    const candidateText = getBodyOrSnippet(item);
    if (!candidateText) continue;

    const res = findUnlinkedTitleMention(candidateText, cleanTitle, 135);
    if (res.matched) {
      mentions.push({ note: item, snippet: res.snippet });
    }
  }

  mentions.sort((a, b) => {
    const bMs = Math.max(toMillis(b.note.updatedAt), toMillis(b.note.createdAt));
    const aMs = Math.max(toMillis(a.note.updatedAt), toMillis(a.note.createdAt));
    return bMs - aMs;
  });

  return mentions.slice(0, limit);
}
