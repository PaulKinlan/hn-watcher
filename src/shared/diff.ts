import { fetchItem } from "./hn-api";
import { stripHtmlToText } from "./keyword-matcher";
import type {
  DetectedEvent,
  HNItem,
  HNUser,
  PushNotificationPayload,
  UserNotificationSettings,
} from "./types";

export async function diffUser(
  username: string,
  prev: { karma?: number | null; submitted_ids?: number[]; about?: string | null },
  current: HNUser,
  itemFetcher: (id: number) => Promise<HNItem | null> = fetchItem,
): Promise<DetectedEvent[]> {
  const events: DetectedEvent[] = [];

  if (prev.karma !== undefined && prev.karma !== null && current.karma !== prev.karma) {
    const delta = current.karma - prev.karma;
    const sign = delta > 0 ? "+" : "";
    events.push({
      entity_type: "user",
      entity_id: username,
      event_type: "karma_change",
      dedup_key: `user:${username}:karma:${prev.karma}->${current.karma}`,
      event_data: { prev: prev.karma, current: current.karma, delta },
      notification: {
        title: `⬆️ ${username} karma`,
        body: `${prev.karma} → ${current.karma} (${sign}${delta})`,
        url: `https://news.ycombinator.com/user?id=${encodeURIComponent(username)}`,
      },
    });
  }

  const prevAbout = (prev.about ?? "").trim();
  const currentAbout = (current.about ?? "").trim();
  if (prev.about !== undefined && prev.about !== null && prevAbout !== currentAbout) {
    events.push({
      entity_type: "user",
      entity_id: username,
      event_type: "profile_edit",
      dedup_key: `user:${username}:profile:${currentAbout.slice(0, 64)}`,
      event_data: {
        prev_about: prevAbout.slice(0, 200),
        new_about: currentAbout.slice(0, 200),
      },
      notification: {
        title: `✏️ ${username} updated profile`,
        body: currentAbout ? stripHtmlToText(currentAbout).slice(0, 120) : "Bio cleared",
        url: `https://news.ycombinator.com/user?id=${encodeURIComponent(username)}`,
      },
    });
  }

  const prevIds = new Set(prev.submitted_ids || []);
  const currentIds = (current.submitted || []).slice(0, 50);
  const newIds = currentIds.filter((id) => !prevIds.has(id));

  for (const id of newIds.slice(0, 5)) {
    try {
      const item = await itemFetcher(id);
      if (!item) continue;

      const typeEmoji = item.type === "comment" ? "💬" : item.type === "story" ? "📝" : "📋";
      const preview = item.title || stripHtmlToText(item.text).slice(0, 120) || `${item.type} #${id}`;

      events.push({
        entity_type: "user",
        entity_id: username,
        event_type: "new_submission",
        dedup_key: `user:${username}:sub:${id}`,
        event_data: {
          item_id: id,
          item_type: item.type,
          title: item.title,
          url: item.url,
          text: item.text?.slice(0, 300),
          parent: item.parent,
          by: item.by,
        },
        notification: {
          title: `${typeEmoji} ${username}`,
          body: preview,
          url: `https://news.ycombinator.com/item?id=${id}`,
        },
      });
    } catch {
      // Skip transient item fetch errors
    }
  }

  return events;
}

function normalizeText(text: string | undefined | null): string {
  return (text ?? "").trim();
}

function describeTextEdit(prevText: string, newText: string): { summary: string; detail: string } {
  const prevClean = stripHtmlToText(prevText);
  const newClean = stripHtmlToText(newText);

  const prevWords = prevClean ? prevClean.split(/\s+/) : [];
  const newWords = newClean ? newClean.split(/\s+/) : [];
  const wordDelta = newWords.length - prevWords.length;

  if (!prevClean && newClean) {
    return { summary: "Text added", detail: newClean.slice(0, 200) };
  }
  if (prevClean && !newClean) {
    return { summary: "Text removed", detail: `Previously: "${prevClean.slice(0, 150)}"` };
  }
  if (newClean.startsWith(prevClean)) {
    return { summary: "Text appended", detail: newClean.slice(prevClean.length).trim().slice(0, 200) };
  }

  const sign = wordDelta > 0 ? "+" : "";
  const direction = wordDelta > 0 ? "expanded" : wordDelta < 0 ? "shortened" : "modified";
  return {
    summary: `Text ${direction}${wordDelta !== 0 ? ` (${sign}${wordDelta} words)` : ""}`,
    detail: newClean.slice(0, 200),
  };
}

export async function diffItem(
  itemId: number,
  prev: { score?: number | null; descendants?: number | null; text?: string | null; kids?: number[] },
  current: HNItem,
  itemFetcher: (id: number) => Promise<HNItem | null> = fetchItem,
): Promise<DetectedEvent[]> {
  const events: DetectedEvent[] = [];
  const itemTitle = current.title || `Item #${itemId}`;
  const itemLabel =
    current.type === "comment"
      ? `comment by ${current.by || "unknown"}`
      : current.type === "story"
        ? itemTitle
        : `${current.type} #${itemId}`;

  if (
    prev.score !== undefined &&
    prev.score !== null &&
    current.score !== undefined &&
    current.score !== prev.score
  ) {
    const delta = current.score - prev.score;
    const sign = delta > 0 ? "+" : "";
    events.push({
      entity_type: "item",
      entity_id: String(itemId),
      event_type: "score_change",
      dedup_key: `item:${itemId}:score:${prev.score}->${current.score}`,
      event_data: {
        prev: prev.score,
        current: current.score,
        delta,
        item_title: itemTitle,
        item_type: current.type,
        by: current.by,
      },
      notification: {
        title: `⭐ ${itemLabel}`,
        body: `Score: ${prev.score} → ${current.score} (${sign}${delta})`,
        url: `https://news.ycombinator.com/item?id=${itemId}`,
      },
    });
  }

  if (
    prev.descendants !== undefined &&
    prev.descendants !== null &&
    current.descendants !== undefined &&
    current.descendants > prev.descendants
  ) {
    const delta = current.descendants - prev.descendants;
    const prevKids = new Set(prev.kids || []);
    const newKids = (current.kids || []).filter((k) => !prevKids.has(k));

    const newComments: Array<{ id: number; by: string; text: string }> = [];
    for (const kid of newKids.slice(0, 3)) {
      try {
        const comment = await itemFetcher(kid);
        if (comment?.by && comment?.text) {
          newComments.push({
            id: comment.id,
            by: comment.by,
            text: stripHtmlToText(comment.text).slice(0, 200),
          });
        }
      } catch {
        // Ignore transient fetch errors
      }
    }

    const bodyParts =
      newComments.length > 0
        ? newComments.map((c) => `${c.by}: ${c.text.slice(0, 80)}`).join("; ")
        : `${delta} new comment${delta > 1 ? "s" : ""} (${current.descendants} total)`;

    events.push({
      entity_type: "item",
      entity_id: String(itemId),
      event_type: "new_comment",
      dedup_key: `item:${itemId}:comments:${prev.descendants}->${current.descendants}`,
      event_data: {
        prev: prev.descendants,
        current: current.descendants,
        delta,
        item_title: itemTitle,
        item_type: current.type,
        by: current.by,
        new_comments: newComments,
      },
      notification: {
        title: `💬 ${itemLabel}`,
        body: bodyParts.slice(0, 150),
        url: `https://news.ycombinator.com/item?id=${itemId}`,
      },
    });
  }

  const prevText = normalizeText(prev.text);
  const currentText = normalizeText(current.text);
  if (prevText !== currentText && (prevText !== "" || currentText !== "")) {
    const { summary, detail } = describeTextEdit(prevText, currentText);
    let finalSummary = summary;
    let emoji = "✏️";
    if (current.deleted) {
      finalSummary = "Item was deleted";
      emoji = "🗑️";
    } else if (current.dead) {
      finalSummary = "Item was flagged/killed";
      emoji = "🚩";
    }

    events.push({
      entity_type: "item",
      entity_id: String(itemId),
      event_type: "item_edit",
      dedup_key: `item:${itemId}:edit:${finalSummary}:${currentText.length}`,
      event_data: {
        item_title: itemTitle,
        item_type: current.type,
        by: current.by,
        summary: finalSummary,
        detail,
        prev_text_preview: stripHtmlToText(prevText).slice(0, 150),
        new_text_preview: stripHtmlToText(currentText).slice(0, 150),
      },
      notification: {
        title: `${emoji} ${itemLabel}`,
        body: finalSummary + (detail ? `: ${detail.slice(0, 100)}` : ""),
        url: `https://news.ycombinator.com/item?id=${itemId}`,
      },
    });
  }

  return events;
}

export function batchNotification(events: DetectedEvent[]): PushNotificationPayload {
  if (events.length === 1) {
    return events[0].notification;
  }

  const emojiMap: Record<string, string> = {
    karma_change: "⬆️",
    new_submission: "📝",
    profile_edit: "✏️",
    score_change: "⭐",
    new_comment: "💬",
    item_edit: "✏️",
    keyword_match: "🔎",
  };

  const emojis = [...new Set(events.map((e) => emojiMap[e.event_type] || "📋"))];
  const summaries: string[] = [];

  for (const event of events) {
    const d = event.event_data;
    switch (event.event_type) {
      case "karma_change": {
        const delta = Number(d.delta || 0);
        summaries.push(`Karma ${delta > 0 ? "+" : ""}${delta}`);
        break;
      }
      case "score_change": {
        const delta = Number(d.delta || 0);
        summaries.push(`Score ${delta > 0 ? "+" : ""}${delta}`);
        break;
      }
      case "new_comment": {
        const n = Number(d.delta || 1);
        summaries.push(`${n} new comment${n > 1 ? "s" : ""}`);
        break;
      }
      case "new_submission": {
        const label = d.item_type === "comment" ? "New comment" : `Posted: ${(d.title as string) || "submission"}`;
        summaries.push(label);
        break;
      }
      case "profile_edit":
        summaries.push("Profile edited");
        break;
      case "item_edit":
        summaries.push((d.summary as string) || "Content edited");
        break;
      case "keyword_match":
        summaries.push((d.title as string) || `Matched ${event.entity_id}`);
        break;
      default:
        summaries.push(event.event_type);
    }
  }

  const first = events[0];
  const entityLabel =
    first.entity_type === "user"
      ? first.entity_id
      : first.entity_type === "keyword"
        ? `Match: ${first.entity_id}`
        : (first.event_data.item_title as string) || `Item #${first.entity_id}`;

  return {
    title: `${emojis.join("")} ${entityLabel}`,
    body: summaries.join(" · ").slice(0, 200),
    url: first.notification.url,
    tag: `batch:${first.entity_type}:${first.entity_id}`,
  };
}

/**
 * Determine whether `now` falls inside the user's configured quiet hours.
 * `timezone_offset_minutes` follows JS `-(new Date().getTimezoneOffset())` convention:
 * positive east of UTC (e.g. +60 for BST/CET), negative west of UTC (e.g. -300 for EST).
 */
export function isWithinQuietHours(
  settings: Pick<
    UserNotificationSettings,
    "quiet_hours_enabled" | "quiet_start_hour" | "quiet_end_hour" | "timezone_offset_minutes"
  >,
  now: Date = new Date(),
): boolean {
  if (!settings.quiet_hours_enabled) return false;
  const start = ((settings.quiet_start_hour % 24) + 24) % 24;
  const end = ((settings.quiet_end_hour % 24) + 24) % 24;
  if (start === end) return false;

  const shiftedMs = now.getTime() + settings.timezone_offset_minutes * 60_000;
  const localHour = new Date(shiftedMs).getUTCHours();

  if (start < end) {
    // Daytime window e.g. 09:00 -> 17:00
    return localHour >= start && localHour < end;
  }
  // Overnight window e.g. 22:00 -> 07:00
  return localHour >= start || localHour < end;
}
