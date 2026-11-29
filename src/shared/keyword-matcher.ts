import type { HNItem, KeywordMatchType } from "./types";

export interface KeywordRule {
  pattern: string;
  match_type: KeywordMatchType;
}

/**
 * Strip HTML tags and decode common entities for keyword scanning.
 */
export function stripHtmlToText(html: string | undefined | null): string {
  if (!html) return "";
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Extract a normalized hostname (lowercased, without leading "www.") from a URL.
 */
export function extractHostname(url: string | undefined | null): string {
  if (!url) return "";
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

/**
 * Normalize a user-supplied domain watch pattern (e.g. "https://www.paul.kinlan.me/posts" -> "paul.kinlan.me").
 */
export function normalizeDomainPattern(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return "";
  try {
    const withScheme = /^https?:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`;
    return new URL(withScheme).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return trimmed
      .replace(/^https?:\/\//, "")
      .replace(/^www\./, "")
      .split("/")[0]
      .split("?")[0]
      .trim();
  }
}

/**
 * Normalize a keyword/domain pattern for storage and matching.
 */
export function normalizeWatchPattern(pattern: string, matchType: KeywordMatchType): string {
  if (matchType === "domain") {
    return normalizeDomainPattern(pattern);
  }
  return pattern.trim().replace(/\s+/g, " ");
}

/**
 * Escape special regex characters in a string.
 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Check whether an HN story/item matches a watched keyword or domain rule.
 * Returns the matched field ("domain" | "title" | "text") or null if no match.
 */
export function matchStoryAgainstRule(
  story: Pick<HNItem, "title" | "url" | "text">,
  rule: KeywordRule,
): "domain" | "title" | "text" | null {
  const normalized = normalizeWatchPattern(rule.pattern, rule.match_type);
  if (!normalized) return null;

  if (rule.match_type === "domain") {
    const host = extractHostname(story.url);
    if (host && (host === normalized || host.endsWith(`.${normalized}`))) {
      return "domain";
    }
    const text = stripHtmlToText(story.text).toLowerCase();
    if (text && new RegExp(`(?:^|[^a-z0-9.-])${escapeRegExp(normalized)}(?:$|[^a-z0-9-])`, "i").test(text)) {
      return "text";
    }
    return null;
  }

  // Keyword matching: use word boundaries on alphanumeric edges so "AI" doesn't match "daily",
  // while still matching phrases ("Web Push") and terms with punctuation ("C++", "Node.js").
  const startsWord = /^[a-z0-9]/i.test(normalized);
  const endsWord = /[a-z0-9]$/i.test(normalized);
  const regexSrc = `${startsWord ? "\\b" : ""}${escapeRegExp(normalized)}${endsWord ? "\\b" : ""}`;
  const matcher = new RegExp(regexSrc, "i");

  if (story.title && matcher.test(story.title)) {
    return "title";
  }
  const cleanText = stripHtmlToText(story.text);
  if (cleanText && matcher.test(cleanText)) {
    return "text";
  }
  return null;
}

/**
 * Infer whether a raw user input looks like a domain (e.g. "paul.kinlan.me", "https://cloudflare.com")
 * vs a keyword/phrase ("WebGPU", "Chrome").
 */
export function inferMatchType(input: string): KeywordMatchType {
  const trimmed = input.trim();
  if (/^https?:\/\//i.test(trimmed)) return "domain";
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(\/.*)?$/i.test(trimmed) && !/\s/.test(trimmed)) {
    // Avoid treating things like "node.js" or "vue.js" as domains unless TLD is a real common domain TLD
    const lastSegment = trimmed.split("/")[0].split(".").pop()?.toLowerCase() ?? "";
    if (lastSegment === "js" || lastSegment === "ts" || lastSegment === "rs" || lastSegment === "py") {
      return "keyword";
    }
    return "domain";
  }
  return "keyword";
}
