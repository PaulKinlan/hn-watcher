import type { HNItem, HNUser } from "./types";

export const HN_API_BASE = "https://hacker-news.firebaseio.com/v0";

export const HN_FEED_ENDPOINTS = {
  top: "topstories",
  ask: "askstories",
  show: "showstories",
  jobs: "jobstories",
  new: "newstories",
  best: "beststories",
} as const;

export type HNFeedKey = keyof typeof HN_FEED_ENDPOINTS;

export async function fetchUser(username: string): Promise<HNUser | null> {
  const resp = await fetch(`${HN_API_BASE}/user/${encodeURIComponent(username)}.json`);
  if (!resp.ok) return null;
  const data = (await resp.json()) as HNUser | null;
  return data;
}

export async function fetchItem(id: number): Promise<HNItem | null> {
  const resp = await fetch(`${HN_API_BASE}/item/${id}.json`);
  if (!resp.ok) return null;
  const data = (await resp.json()) as HNItem | null;
  return data;
}

export async function fetchFeedIds(feed: HNFeedKey): Promise<number[]> {
  const endpoint = HN_FEED_ENDPOINTS[feed];
  const resp = await fetch(`${HN_API_BASE}/${endpoint}.json`);
  if (!resp.ok) {
    throw new Error(`HN API returned ${resp.status} for ${endpoint}`);
  }
  const ids = (await resp.json()) as number[];
  return Array.isArray(ids) ? ids : [];
}

export async function fetchFeedStories(feed: HNFeedKey, limit = 30): Promise<HNItem[]> {
  const ids = await fetchFeedIds(feed);
  const slice = ids.slice(0, Math.min(Math.max(limit, 1), 50));
  const results = await Promise.all(
    slice.map(async (id) => {
      try {
        return await fetchItem(id);
      } catch {
        return null;
      }
    }),
  );
  return results.filter((item): item is HNItem => Boolean(item && !item.deleted && !item.dead));
}
