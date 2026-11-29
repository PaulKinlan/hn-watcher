import { describe, expect, it } from "vitest";
import { batchNotification, diffItem, diffUser, isWithinQuietHours } from "../src/shared/diff";
import { parseHNShare } from "../src/shared/hn-url-parser";
import {
  extractHostname,
  inferMatchType,
  matchStoryAgainstRule,
  normalizeDomainPattern,
  stripHtmlToText,
} from "../src/shared/keyword-matcher";
import type { HNItem, HNUser } from "../src/shared/types";

describe("diffUser", () => {
  it("detects karma changes, profile edits, and new submissions", async () => {
    const prev = { karma: 100, submitted_ids: [1, 2], about: "Old bio" };
    const current: HNUser = {
      id: "pg",
      created: 1160418092,
      karma: 112,
      about: "New <i>bio</i>",
      submitted: [3, 1, 2],
    };
    const fakeFetchItem = async (id: number): Promise<HNItem | null> =>
      id === 3
        ? { id: 3, type: "story", by: "pg", time: 1700000000, title: "Show HN: Test" }
        : null;

    const events = await diffUser("pg", prev, current, fakeFetchItem);
    expect(events.map((e) => e.event_type)).toEqual([
      "karma_change",
      "profile_edit",
      "new_submission",
    ]);
    expect(events[0].dedup_key).toBe("user:pg:karma:100->112");
    expect(events[2].notification.body).toBe("Show HN: Test");
  });
});

describe("diffItem", () => {
  it("detects score change, new comments, and text edits", async () => {
    const prev = { score: 10, descendants: 1, text: "Hello", kids: [101] };
    const current: HNItem = {
      id: 999,
      type: "story",
      by: "dang",
      time: 1700000000,
      title: "Launch HN",
      score: 25,
      descendants: 3,
      text: "Hello world!",
      kids: [101, 102],
    };
    const fakeFetchItem = async (id: number): Promise<HNItem | null> =>
      id === 102
        ? { id: 102, type: "comment", by: "simonw", time: 1700000100, text: "<p>Great post</p>" }
        : null;

    const events = await diffItem(999, prev, current, fakeFetchItem);
    expect(events.map((e) => e.event_type)).toEqual([
      "score_change",
      "new_comment",
      "item_edit",
    ]);
    expect(events[1].notification.body).toContain("simonw: Great post");
    expect(events[2].event_data.summary).toBe("Text appended");

    const batched = batchNotification(events);
    expect(batched.title).toContain("Launch HN");
    expect(batched.body).toContain("Score +15");
    expect(batched.body).toContain("2 new comments");
  });
});

describe("isWithinQuietHours", () => {
  it("handles overnight quiet hours in local timezone offset", () => {
    const settings = {
      quiet_hours_enabled: true,
      quiet_start_hour: 22,
      quiet_end_hour: 7,
      timezone_offset_minutes: -300, // EST (UTC-5)
    };
    // 04:00 UTC -> 23:00 EST (inside 22:00..07:00)
    expect(isWithinQuietHours(settings, new Date("2026-06-01T04:00:00Z"))).toBe(true);
    // 14:00 UTC -> 09:00 EST (outside)
    expect(isWithinQuietHours(settings, new Date("2026-06-01T14:00:00Z"))).toBe(false);
    // Disabled
    expect(isWithinQuietHours({ ...settings, quiet_hours_enabled: false }, new Date("2026-06-01T04:00:00Z"))).toBe(false);
  });

  it("handles daytime quiet hours", () => {
    const settings = {
      quiet_hours_enabled: true,
      quiet_start_hour: 9,
      quiet_end_hour: 17,
      timezone_offset_minutes: 0,
    };
    expect(isWithinQuietHours(settings, new Date("2026-06-01T12:30:00Z"))).toBe(true);
    expect(isWithinQuietHours(settings, new Date("2026-06-01T18:00:00Z"))).toBe(false);
  });
});

describe("keyword-matcher", () => {
  it("strips HTML entities and extracts normalized domains", () => {
    expect(stripHtmlToText("<p>Hello &amp; &#x27;world&#x27;</p>")).toBe("Hello & 'world'");
    expect(extractHostname("https://www.paul.kinlan.me/posts/test")).toBe("paul.kinlan.me");
    expect(normalizeDomainPattern("https://WWW.Cloudflare.com/workers")).toBe("cloudflare.com");
  });

  it("matches keywords with word boundaries and domains with subdomain support", () => {
    const story = {
      title: "Building WebGPU shaders on Cloudflare Workers",
      url: "https://blog.cloudflare.com/webgpu",
      text: "Check out Node.js support too.",
    };

    expect(matchStoryAgainstRule(story, { pattern: "WebGPU", match_type: "keyword" })).toBe("title");
    expect(matchStoryAgainstRule(story, { pattern: "AI", match_type: "keyword" })).toBeNull();
    expect(matchStoryAgainstRule(story, { pattern: "Node.js", match_type: "keyword" })).toBe("text");
    expect(matchStoryAgainstRule(story, { pattern: "cloudflare.com", match_type: "domain" })).toBe("domain");
    expect(matchStoryAgainstRule(story, { pattern: "example.com", match_type: "domain" })).toBeNull();
  });

  it("infers keyword vs domain accurately", () => {
    expect(inferMatchType("https://paul.kinlan.me")).toBe("domain");
    expect(inferMatchType("simonwillison.net")).toBe("domain");
    expect(inferMatchType("node.js")).toBe("keyword");
    expect(inferMatchType("Web Push")).toBe("keyword");
  });
});

describe("hn-url-parser", () => {
  it("parses HN item URLs, user URLs, bare IDs, and bare usernames", () => {
    expect(parseHNShare("https://news.ycombinator.com/item?id=42001234")[0]).toMatchObject({
      type: "item",
      itemId: 42001234,
    });
    expect(parseHNShare("https://news.ycombinator.com/threads?id=simonw")[0]).toMatchObject({
      type: "user",
      username: "simonw",
    });
    expect(parseHNShare(undefined, undefined, "123456")[0]).toMatchObject({
      type: "item",
      itemId: 123456,
    });
    expect(parseHNShare(undefined, undefined, "dang")[0]).toMatchObject({
      type: "user",
      username: "dang",
    });
  });
});
