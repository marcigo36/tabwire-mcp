import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";

/** useLayoutEffect in the browser; plain useEffect during server rendering, where layout effects warn. */
const useBrowserLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;
import type { PageTool, Tabwire, TabwireState } from "./tabwire.js";

/**
 * The connection state, re-rendering on change.
 *
 * ```tsx
 * const { status, connector } = useTabwire(tw);
 * return <button onClick={() => tw.openConnectDialog()}>{status === "connected" ? "AI connected" : "Connect AI"}</button>;
 * ```
 */
export function useTabwire(tw: Tabwire): TabwireState {
  const subscribe = useCallback((onChange: () => void) => tw.subscribe(onChange), [tw]);
  // What a server renders: it has no localStorage, so it never knows this browser's relay or enrollment.
  // Hydration uses the same, then switches to the browser's real state.
  const serverState = useMemo<TabwireState>(() => {
    const relay = tw.relayIsFixed ? tw.relay : undefined;
    return relay ? { status: "needs-enrollment", relay } : { status: "needs-relay" };
  }, [tw]);
  return useSyncExternalStore(subscribe, () => tw.getState(), () => serverState);
}

/**
 * Registers a tool while the component is mounted. `execute` always sees the
 * latest render's closure; the tool is re-registered only when its declared
 * shape (name, description, schema, flags) changes.
 */
export function useTabwireTool<Args = any>(tw: Tabwire, tool: PageTool<Args>): void {
  const latest = useRef(tool);
  // Updated after render commits, not during it: a render React throws away must not leak its closure.
  useBrowserLayoutEffect(() => {
    latest.current = tool;
  });
  const { execute: _execute, ...shape } = tool;
  const key = JSON.stringify(shape);

  useEffect(() => {
    return tw.registerTool<Args>({ ...shape, execute: (args, ctx) => latest.current.execute(args, ctx) });
    // `key` captures every declared field of the tool.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tw, key]);
}
