import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { createDiscordTestApp } from "../helpers.js";

const spec = JSON.parse(readFileSync(new URL("./openapi.json", import.meta.url), "utf8")) as {
  paths: Record<string, Record<string, unknown>>;
};
const METHODS = new Set(["get", "post", "put", "patch", "delete"]);

/** Documented endpoints left out on purpose. */
const NOT_IMPLEMENTED = [
  // Subscriptions to a single occurrence of a recurring event are not modelled.
  "GET /guilds/{guild_id}/scheduled-events/{guild_scheduled_event_id}/{guild_scheduled_event_exception_id}/users",
  // Social SDK endpoints for game publishers' servers, not bots.
  "PUT /partner-sdk/dms/{user_id_1}/{user_id_2}/messages/{message_id}/moderation-metadata",
  "POST /partner-sdk/provisional-accounts/unmerge",
  "POST /partner-sdk/provisional-accounts/unmerge/bot",
  "POST /partner-sdk/token",
  "POST /partner-sdk/token/bot",
];

describe("documented endpoints", () => {
  it("have a route", () => {
    const { app } = createDiscordTestApp();
    const missing = Object.entries(spec.paths).flatMap(([path, operations]) =>
      Object.keys(operations)
        .filter((method) => METHODS.has(method))
        .map((method) => method.toUpperCase())
        .filter((method) => !app.matchedRoute(method, `/api/v10${path.replace(/\{[^}]+\}/g, "1")}`))
        .map((method) => `${method} ${path}`),
    );
    expect(missing).toEqual(NOT_IMPLEMENTED);
  });
});
