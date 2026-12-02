/**
 * Track G: React bindings for the live connection (C11).
 *
 * <RealtimeProvider orgId> opens one socket per tab for the company and closes it when the
 * company changes or the provider unmounts. Every hook here works without a provider too
 * (it just never hears anything), so pages don't have to care whether realtime is mounted.
 */
import { useQueryClient, type QueryKey } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { EMPTY_SNAPSHOT, LiveConnection, liveUrl, type LiveEvent, type LiveSnapshot } from "./connection";
import type { LiveMember, RowChange } from "./protocol";

const LiveContext = createContext<LiveConnection | null>(null);

export function RealtimeProvider({ orgId, children }: { orgId: string; children: React.ReactNode }) {
  const [conn, setConn] = useState<LiveConnection | null>(null);
  useEffect(() => {
    const c = new LiveConnection(liveUrl(orgId));
    c.start();
    setConn(c);
    return () => {
      c.stop();
      setConn(null);
    };
  }, [orgId]);
  return <LiveContext.Provider value={conn}>{children}</LiveContext.Provider>;
}

const noopSubscribe = () => () => undefined;
const emptySnapshot = () => EMPTY_SNAPSHOT;

/** Connection status, this tab's connection id, and everyone here (one entry per tab). */
export function useLiveState(): LiveSnapshot {
  const conn = useContext(LiveContext);
  return useSyncExternalStore(conn?.subscribeState ?? noopSubscribe, conn?.getSnapshot ?? emptySnapshot);
}

/** People here, one entry per person (their tabs merged), you first. */
export function usePresence(): { status: LiveSnapshot["status"]; people: (LiveMember & { you: boolean })[] } {
  const { status, you, members } = useLiveState();
  const people = useMemo(() => {
    const mine = members.find((m) => m.conn === you)?.userId;
    const byUser = new Map<string, LiveMember & { you: boolean }>();
    for (const m of members) if (!byUser.has(m.userId)) byUser.set(m.userId, { ...m, you: m.userId === mine });
    return [...byUser.values()].sort((a, b) => Number(b.you) - Number(a.you) || a.name.localeCompare(b.name));
  }, [members, you]);
  return { status, people };
}

/** Other tabs' focused rows: row id -> who is on it. Your own tab is left out. */
export function useRowCursors(): Map<string, LiveMember[]> {
  const { you, members } = useLiveState();
  return useMemo(() => {
    const out = new Map<string, LiveMember[]>();
    for (const m of members) {
      if (m.conn === you || !m.rowId) continue;
      const list = out.get(m.rowId);
      if (list) list.push(m);
      else out.set(m.rowId, [m]);
    }
    return out;
  }, [members, you]);
}

/** Tell the others which row this tab is on. Cleared on unmount. */
export function useShareCursor(rowId: string | null) {
  const conn = useContext(LiveContext);
  useEffect(() => {
    conn?.setCursor(rowId);
  }, [conn, rowId]);
  useEffect(() => () => conn?.setCursor(null), [conn]);
}

export type TopicEvent = { t: "change"; actorId: string | null; rows: RowChange[] } | { t: "resync" };

/**
 * Hear changes on a topic (e.g. "transactions"), and `resync` when events may have been
 * missed. The handler may change every render; only the latest one is called.
 */
export function useLiveEvents(topic: string, handler: (e: TopicEvent) => void) {
  const conn = useContext(LiveContext);
  const latest = useRef(handler);
  useEffect(() => {
    latest.current = handler;
  });
  useEffect(() => {
    if (!conn) return;
    return conn.onEvent((e: LiveEvent) => {
      if (e.t === "resync") latest.current(e);
      else if (e.topic === topic) latest.current({ t: "change", actorId: e.actorId, rows: e.rows });
    });
  }, [conn, topic]);
}

/**
 * The simple way to go live: refetch `queryKey` (a prefix is fine) whenever anything on
 * `topic` changes, or after a reconnect. Bursts are coalesced into one refetch.
 */
export function useLiveInvalidate(topic: string, queryKey: QueryKey, delayMs = 250) {
  const qc = useQueryClient();
  const keyJson = JSON.stringify(queryKey);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  useLiveEvents(topic, () => {
    timer.current ??= setTimeout(() => {
      timer.current = null;
      void qc.invalidateQueries({ queryKey: JSON.parse(keyJson) as QueryKey });
    }, delayMs);
  });
}
