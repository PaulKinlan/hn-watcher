/**
 * Parse HN URLs from shared text/URLs to extract item IDs and usernames.
 *
 * Supported patterns:
 *   https://news.ycombinator.com/item?id=12345       -> item
 *   https://news.ycombinator.com/user?id=dang        -> user
 *   https://news.ycombinator.com/threads?id=dang     -> user
 *   https://news.ycombinator.com/submitted?id=dang   -> user
 *   Plain item ID numbers (e.g. "12345")             -> item
 *   Plain usernames (e.g. "dang")                    -> user
 */

export interface ParsedHNShare {
  type: "item" | "user" | "unknown";
  itemId?: number;
  username?: string;
  sourceUrl?: string;
  rawText: string;
}

const HN_ITEM_RE = /(?:https?:\/\/)?(?:www\.)?news\.ycombinator\.com\/item\?[^\s]*?\bid=(\d+)/gi;
const HN_USER_RE =
  /(?:https?:\/\/)?(?:www\.)?news\.ycombinator\.com\/(?:user|threads|submitted|favorites)\?[^\s]*?\bid=([a-zA-Z0-9_-]+)/gi;

export function parseHNShare(url?: string, title?: string, text?: string): ParsedHNShare[] {
  const parts = [url, title, text].filter(Boolean).join(" ");
  if (!parts.trim()) return [];

  const results: ParsedHNShare[] = [];
  const seenItems = new Set<number>();
  const seenUsers = new Set<string>();

  for (const match of parts.matchAll(HN_ITEM_RE)) {
    const id = parseInt(match[1], 10);
    if (!Number.isNaN(id) && id > 0 && id < 999_999_999 && !seenItems.has(id)) {
      seenItems.add(id);
      results.push({
        type: "item",
        itemId: id,
        sourceUrl: match[0],
        rawText: parts,
      });
    }
  }

  for (const match of parts.matchAll(HN_USER_RE)) {
    const username = match[1];
    if (username && !seenUsers.has(username.toLowerCase())) {
      seenUsers.add(username.toLowerCase());
      results.push({
        type: "user",
        username,
        sourceUrl: match[0],
        rawText: parts,
      });
    }
  }

  if (results.length === 0) {
    const trimmed = parts.trim();
    if (/^\d+$/.test(trimmed)) {
      const id = parseInt(trimmed, 10);
      if (id > 0 && id < 999_999_999) {
        results.push({ type: "item", itemId: id, rawText: parts });
      }
    } else if (/^[a-zA-Z][a-zA-Z0-9_-]{0,49}$/.test(trimmed)) {
      results.push({ type: "user", username: trimmed, rawText: parts });
    } else {
      results.push({ type: "unknown", rawText: parts });
    }
  }

  return results;
}
