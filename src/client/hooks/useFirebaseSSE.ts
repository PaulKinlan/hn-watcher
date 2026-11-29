import { useEffect, useRef, useState } from "react";
import { diffItem, diffUser } from "../../shared/diff";
import { fetchItem, HN_API_BASE } from "../../shared/hn-api";
import type {
  DetectedEvent,
  HNItem,
  HNUser,
  WatchedItemRecord,
  WatchedUserRecord,
} from "../../shared/types";

const MAX_SSE_CONNECTIONS = 5;

export interface SSEStatus {
  activeStreams: number;
  connectedStreams: number;
}

export function useFirebaseSSE(
  watchedUsers: WatchedUserRecord[],
  watchedItems: WatchedItemRecord[],
  onEvents: (events: DetectedEvent[]) => void,
): SSEStatus {
  const sourcesRef = useRef<Map<string, EventSource>>(new Map());
  const snapshotsRef = useRef<Map<string, HNUser | HNItem>>(new Map());
  const connectedSetRef = useRef<Set<string>>(new Set());
  const onEventsRef = useRef(onEvents);
  onEventsRef.current = onEvents;

  const [status, setStatus] = useState<SSEStatus>({ activeStreams: 0, connectedStreams: 0 });

  const userKey = watchedUsers.map((u) => u.username).join(",");
  const itemKey = watchedItems.map((i) => i.item_id).join(",");

  useEffect(() => {
    const sources = sourcesRef.current;
    const snapshots = snapshotsRef.current;
    const connectedSet = connectedSetRef.current;

    const allEntries: Array<{ key: string; type: "user" | "item"; id: string }> = [
      ...watchedUsers.map((u) => ({ key: `user:${u.username}`, type: "user" as const, id: u.username })),
      ...watchedItems.map((i) => ({
        key: `item:${i.item_id}`,
        type: "item" as const,
        id: String(i.item_id),
      })),
    ];

    const active = allEntries.slice(0, MAX_SSE_CONNECTIONS);
    const desiredKeys = new Set(active.map((e) => e.key));

    const updateCounts = () => {
      setStatus({
        activeStreams: sources.size,
        connectedStreams: connectedSet.size,
      });
    };

    for (const [key, es] of sources) {
      if (!desiredKeys.has(key)) {
        es.close();
        sources.delete(key);
        snapshots.delete(key);
        connectedSet.delete(key);
      }
    }

    for (const entry of active) {
      if (sources.has(entry.key)) continue;

      const url =
        entry.type === "user"
          ? `${HN_API_BASE}/user/${encodeURIComponent(entry.id)}.json`
          : `${HN_API_BASE}/item/${entry.id}.json`;

      const es = new EventSource(url);

      const processSnapshot = async (prev: HNUser | HNItem | undefined, next: HNUser | HNItem | null) => {
        if (!next) return;
        snapshots.set(entry.key, next);
        if (!prev) return;

        if (entry.type === "user") {
          const prevUser = prev as HNUser;
          const nextUser = next as HNUser;
          const detected = await diffUser(
            entry.id,
            {
              karma: prevUser.karma,
              submitted_ids: prevUser.submitted ?? [],
              about: prevUser.about ?? "",
            },
            nextUser,
            fetchItem,
          );
          if (detected.length > 0) onEventsRef.current(detected);
        } else {
          const prevItem = prev as HNItem;
          const nextItem = next as HNItem;
          const detected = await diffItem(
            Number(entry.id),
            {
              score: prevItem.score,
              descendants: prevItem.descendants,
              text: prevItem.text,
              kids: prevItem.kids ?? [],
            },
            nextItem,
            fetchItem,
          );
          if (detected.length > 0) onEventsRef.current(detected);
        }
      };

      es.addEventListener("put", async (e) => {
        connectedSet.add(entry.key);
        updateCounts();
        try {
          const parsed = JSON.parse((e as MessageEvent).data) as { data: HNUser | HNItem | null };
          const prev = snapshots.get(entry.key);
          await processSnapshot(prev, parsed.data);
        } catch {
          // Ignore malformed SSE frame
        }
      });

      es.addEventListener("patch", async (e) => {
        connectedSet.add(entry.key);
        updateCounts();
        try {
          const parsed = JSON.parse((e as MessageEvent).data) as {
            path: string;
            data: Record<string, unknown>;
          };
          const prev = snapshots.get(entry.key);
          if (!prev) return;
          const updated = { ...prev } as Record<string, unknown>;
          if (parsed.path === "/") {
            Object.assign(updated, parsed.data);
          } else {
            const key = parsed.path.replace(/^\//, "");
            updated[key] = parsed.data;
          }
          await processSnapshot(prev, updated as unknown as HNUser | HNItem);
        } catch {
          // Ignore malformed SSE patch
        }
      });

      es.onerror = () => {
        connectedSet.delete(entry.key);
        updateCounts();
      };

      sources.set(entry.key, es);
    }

    updateCounts();

    return () => {
      for (const [, es] of sources) {
        es.close();
      }
      sources.clear();
      connectedSet.clear();
    };
  }, [userKey, itemKey]);

  return status;
}
