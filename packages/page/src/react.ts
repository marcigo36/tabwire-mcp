import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import type { PageTool, Tabwire, TabwireState } from "./tabwire";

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
  return useSyncExternalStore(subscribe, () => tw.getState(), () => tw.getState());
}

/**
 * Registers a tool while the component is mounted. `execute` always sees the
 * latest render's closure; the tool is re-registered only when its declared
 * shape (name, description, schema, flags) changes.
 */
export function useTabwireTool<Args = any>(tw: Tabwire, tool: PageTool<Args>): void {
  const latest = useRef(tool);
  latest.current = tool;
  const { execute: _execute, ...shape } = tool;
  const key = JSON.stringify(shape);

  useEffect(() => {
    return tw.registerTool<Args>({ ...shape, execute: (args, ctx) => latest.current.execute(args, ctx) });
    // `key` captures every declared field of the tool.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tw, key]);
}
