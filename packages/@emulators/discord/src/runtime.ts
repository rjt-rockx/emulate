import type { Store } from "@emulators/core";
import { DiscordEventBus } from "./gateway/dispatcher.js";
import type { GatewayServer } from "./gateway/server.js";

/**
 * Per-store event bus shared between `register()` (which wires the REST routes) and `upgrade()`
 * (which starts the Gateway WebSocket). Keyed by the `Store` in a WeakMap so it survives
 * `store.reset()` (which only clears collections/data) and is garbage-collected with the store.
 */
export interface DiscordRuntime {
  bus: DiscordEventBus;
  /** Created on the first WebSocket upgrade. */
  gateway?: GatewayServer;
}

const runtimes = new WeakMap<Store, DiscordRuntime>();

export function getDiscordRuntime(store: Store): DiscordRuntime {
  let rt = runtimes.get(store);
  if (!rt) {
    rt = { bus: new DiscordEventBus() };
    runtimes.set(store, rt);
  }
  return rt;
}

export async function clearDiscordRuntime(store: Store): Promise<void> {
  const rt = runtimes.get(store);
  runtimes.delete(store);
  rt?.bus.clear();
  await rt?.gateway?.close();
}
