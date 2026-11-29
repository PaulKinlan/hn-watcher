import {
  addActivityEvent,
  bulkUpdateItemSnapshot,
  bulkUpdateUserSnapshot,
  getAllWatchedKeywords,
  getDistinctWatchedItems,
  getDistinctWatchedUsernames,
  getPushSubscriptions,
  getUserNotificationSettings,
  getUsersWatching,
  getUsersWatchingItem,
  isStillWatchingItem,
  isStillWatchingUser,
  recordCronRunFinish,
  recordCronRunStart,
  removePushSubscription,
  updateKeywordMatchedIds,
} from "./db";
import { sendWebPush } from "./webpush";
import { batchNotification, diffItem, diffUser, isWithinQuietHours } from "../shared/diff";
import { fetchFeedIds, fetchItem, fetchUser } from "../shared/hn-api";
import { matchStoryAgainstRule, stripHtmlToText } from "../shared/keyword-matcher";
import type { DetectedEvent, HNItem, UserNotificationSettings } from "../shared/types";

export interface PollerEnv {
  DB: D1Database;
  VAPID_KEYS?: string;
  VAPID_SUBJECT?: string;
}

export interface PollOptions {
  dryRun?: boolean;
  now?: Date;
}

export interface PollResult {
  status: "ok" | "error";
  dryRun: boolean;
  users_checked: number;
  items_checked: number;
  keywords_checked: number;
  events_created: number;
  pushes_sent: number;
  pushes_suppressed_quiet_hours: number;
  stale_subscriptions_removed: number;
  errors: string[];
  preview?: Array<{ user_id: string; event_type: string; entity_id: string; dedup_key: string }>;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let index = 0;
  async function worker() {
    while (index < items.length) {
      const current = index++;
      results[current] = await fn(items[current]);
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, Math.max(items.length, 1)) }, worker);
  await Promise.all(workers);
  return results;
}

function safeParseJsonArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

async function deliverEventsToWatchers(
  env: PollerEnv,
  watchers: string[],
  events: DetectedEvent[],
  settingsCache: Map<string, UserNotificationSettings>,
  now: Date,
  dryRun: boolean,
  preview: PollResult["preview"],
): Promise<{ eventsCreated: number; pushesSent: number; suppressedQuiet: number; staleRemoved: number }> {
  let eventsCreated = 0;
  let pushesSent = 0;
  let suppressedQuiet = 0;
  let staleRemoved = 0;

  for (const userId of watchers) {
    let settings = settingsCache.get(userId);
    if (!settings) {
      settings = await getUserNotificationSettings(env.DB, userId);
      settingsCache.set(userId, settings);
    }

    const unmutedEvents = events.filter((e) => !settings.muted_event_types.includes(e.event_type));
    if (unmutedEvents.length === 0) continue;

    const insertedEvents: DetectedEvent[] = [];
    for (const event of unmutedEvents) {
      if (dryRun) {
        eventsCreated++;
        insertedEvents.push(event);
        preview?.push({
          user_id: userId,
          event_type: event.event_type,
          entity_id: event.entity_id,
          dedup_key: event.dedup_key,
        });
      } else {
        const inserted = await addActivityEvent(
          env.DB,
          userId,
          event.entity_type,
          event.entity_id,
          event.event_type,
          event.event_data,
          event.dedup_key,
        );
        if (inserted) {
          eventsCreated++;
          insertedEvents.push(event);
        }
      }
    }

    if (insertedEvents.length === 0) continue;

    if (isWithinQuietHours(settings, now)) {
      suppressedQuiet++;
      continue;
    }

    if (dryRun || !env.VAPID_KEYS || !env.VAPID_SUBJECT) {
      continue;
    }

    const subscriptions = await getPushSubscriptions(env.DB, userId);
    if (subscriptions.length === 0) continue;

    const notification = batchNotification(insertedEvents);
    const payloadJson = JSON.stringify(notification);

    for (const sub of subscriptions) {
      try {
        const res = await sendWebPush(
          { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth },
          payloadJson,
          env.VAPID_KEYS,
          env.VAPID_SUBJECT,
          { topic: notification.tag },
        );
        if (res.ok) {
          pushesSent++;
        } else if (res.stale) {
          await removePushSubscription(env.DB, sub.endpoint);
          staleRemoved++;
        }
      } catch (err) {
        console.error(`[poller] Web Push failed for ${sub.endpoint}:`, err);
      }
    }
  }

  return { eventsCreated, pushesSent, suppressedQuiet, staleRemoved };
}

export async function runWatcherPoll(env: PollerEnv, options: PollOptions = {}): Promise<PollResult> {
  const dryRun = Boolean(options.dryRun);
  const now = options.now ?? new Date();
  const runId = dryRun ? null : await recordCronRunStart(env.DB);
  const settingsCache = new Map<string, UserNotificationSettings>();

  const result: PollResult = {
    status: "ok",
    dryRun,
    users_checked: 0,
    items_checked: 0,
    keywords_checked: 0,
    events_created: 0,
    pushes_sent: 0,
    pushes_suppressed_quiet_hours: 0,
    stale_subscriptions_removed: 0,
    errors: [],
    preview: dryRun ? [] : undefined,
  };

  try {
    // 1. Poll distinct watched HN users
    const watchedUsers = await getDistinctWatchedUsernames(env.DB);
    result.users_checked = watchedUsers.length;

    await mapWithConcurrency(watchedUsers, 4, async (row) => {
      try {
        const current = await fetchUser(row.username);
        if (!current) return;

        const prev = {
          karma: row.last_karma,
          submitted_ids: safeParseJsonArray<number>(row.last_submitted_ids),
          about: row.last_about,
        };

        const events = await diffUser(row.username, prev, current);
        if (events.length > 0) {
          const watchers = await getUsersWatching(env.DB, row.username);
          const confirmedWatchers: string[] = [];
          for (const uid of watchers) {
            if (await isStillWatchingUser(env.DB, uid, row.username)) {
              confirmedWatchers.push(uid);
            }
          }
          if (confirmedWatchers.length > 0) {
            const delivery = await deliverEventsToWatchers(
              env,
              confirmedWatchers,
              events,
              settingsCache,
              now,
              dryRun,
              result.preview,
            );
            result.events_created += delivery.eventsCreated;
            result.pushes_sent += delivery.pushesSent;
            result.pushes_suppressed_quiet_hours += delivery.suppressedQuiet;
            result.stale_subscriptions_removed += delivery.staleRemoved;
          }
        }

        if (!dryRun) {
          await bulkUpdateUserSnapshot(
            env.DB,
            row.username,
            current.karma,
            (current.submitted || []).slice(0, 50),
            current.about || "",
            JSON.stringify(current),
          );
        }
      } catch (err) {
        result.errors.push(
          `user:${row.username}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });

    // 2. Poll distinct watched HN items
    const watchedItems = await getDistinctWatchedItems(env.DB);
    result.items_checked = watchedItems.length;

    await mapWithConcurrency(watchedItems, 4, async (row) => {
      try {
        const current = await fetchItem(row.item_id);
        if (!current) return;

        const prev = {
          score: row.last_score,
          descendants: row.last_descendants,
          text: row.last_text,
          kids: safeParseJsonArray<number>(row.last_kids),
        };

        const events = await diffItem(row.item_id, prev, current);
        if (events.length > 0) {
          const watchers = await getUsersWatchingItem(env.DB, row.item_id);
          const confirmedWatchers: string[] = [];
          for (const uid of watchers) {
            if (await isStillWatchingItem(env.DB, uid, row.item_id)) {
              confirmedWatchers.push(uid);
            }
          }
          if (confirmedWatchers.length > 0) {
            const delivery = await deliverEventsToWatchers(
              env,
              confirmedWatchers,
              events,
              settingsCache,
              now,
              dryRun,
              result.preview,
            );
            result.events_created += delivery.eventsCreated;
            result.pushes_sent += delivery.pushesSent;
            result.pushes_suppressed_quiet_hours += delivery.suppressedQuiet;
            result.stale_subscriptions_removed += delivery.staleRemoved;
          }
        }

        if (!dryRun) {
          await bulkUpdateItemSnapshot(
            env.DB,
            row.item_id,
            current.score || 0,
            current.descendants || 0,
            current.text || "",
            current.kids || [],
            JSON.stringify(current),
          );
        }
      } catch (err) {
        result.errors.push(
          `item:${row.item_id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });

    // 3. Poll watched keywords & domains across HN top, new, and best stories
    const watchedKeywords = await getAllWatchedKeywords(env.DB);
    result.keywords_checked = watchedKeywords.length;

    if (watchedKeywords.length > 0) {
      const [topIds, newIds, bestIds] = await Promise.all([
        fetchFeedIds("top").catch(() => []),
        fetchFeedIds("new").catch(() => []),
        fetchFeedIds("best").catch(() => []),
      ]);
      const candidateIds = Array.from(
        new Set([...topIds.slice(0, 35), ...newIds.slice(0, 35), ...bestIds.slice(0, 25)]),
      );

      const fetchedStories = await mapWithConcurrency(candidateIds, 8, async (id) => {
        try {
          return await fetchItem(id);
        } catch {
          return null;
        }
      });
      const stories = fetchedStories.filter(
        (s): s is HNItem => Boolean(s && !s.deleted && !s.dead),
      );

      for (const kw of watchedKeywords) {
        try {
          const prevMatched = safeParseJsonArray<number>(kw.last_matched_ids);
          const prevMatchedSet = new Set(prevMatched);
          const newlyMatchedIds: number[] = [];
          const detectedEvents: DetectedEvent[] = [];

          for (const story of stories) {
            if (prevMatchedSet.has(story.id)) continue;
            const matchedIn = matchStoryAgainstRule(story, {
              pattern: kw.pattern,
              match_type: kw.match_type,
            });
            if (!matchedIn) continue;

            newlyMatchedIds.push(story.id);
            const title =
              story.title || stripHtmlToText(story.text).slice(0, 120) || `Item #${story.id}`;

            detectedEvents.push({
              entity_type: "keyword",
              entity_id: kw.pattern,
              event_type: "keyword_match",
              dedup_key: `keyword:${kw.id}:item:${story.id}`,
              event_data: {
                keyword_id: kw.id,
                pattern: kw.pattern,
                match_type: kw.match_type,
                matched_in: matchedIn,
                item_id: story.id,
                title,
                url: story.url,
                by: story.by,
                score: story.score ?? 0,
              },
              notification: {
                title: `🔎 ${kw.match_type === "domain" ? kw.pattern : `"${kw.pattern}"`} on HN`,
                body: title,
                url: `https://news.ycombinator.com/item?id=${story.id}`,
              },
            });
          }

          if (detectedEvents.length > 0) {
            const delivery = await deliverEventsToWatchers(
              env,
              [kw.user_id],
              detectedEvents,
              settingsCache,
              now,
              dryRun,
              result.preview,
            );
            result.events_created += delivery.eventsCreated;
            result.pushes_sent += delivery.pushesSent;
            result.pushes_suppressed_quiet_hours += delivery.suppressedQuiet;
            result.stale_subscriptions_removed += delivery.staleRemoved;
          }

          if (!dryRun && (newlyMatchedIds.length > 0 || !kw.last_checked_at)) {
            await updateKeywordMatchedIds(env.DB, kw.id, [...prevMatched, ...newlyMatchedIds]);
          }
        } catch (err) {
          result.errors.push(
            `keyword:${kw.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    if (!dryRun) {
      await recordCronRunFinish(env.DB, runId, {
        status: "ok",
        users_checked: result.users_checked,
        items_checked: result.items_checked,
        keywords_checked: result.keywords_checked,
        events_created: result.events_created,
        pushes_sent: result.pushes_sent,
        error: result.errors.length > 0 ? result.errors.join("; ").slice(0, 500) : null,
      });
    }

    return result;
  } catch (err) {
    result.status = "error";
    const msg = err instanceof Error ? err.message : String(err);
    result.errors.push(msg);
    if (!dryRun) {
      await recordCronRunFinish(env.DB, runId, {
        status: "error",
        users_checked: result.users_checked,
        items_checked: result.items_checked,
        keywords_checked: result.keywords_checked,
        events_created: result.events_created,
        pushes_sent: result.pushes_sent,
        error: msg.slice(0, 500),
      });
    }
    return result;
  }
}
