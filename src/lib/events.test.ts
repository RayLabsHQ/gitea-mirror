/**
 * Live update events against an in-memory database. mock.module is
 * process-wide in bun, so this file runs in its own process.
 */
import { describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as schema from "@/lib/db/schema";
import { runsIsolated } from "@/tests/isolated";

const isolated = runsIsolated(import.meta.path);

describe.skipIf(!isolated)("live update events", async () => {
  const sqlite = new Database(":memory:");
  const folder = join(process.cwd(), "drizzle");
  const journal = JSON.parse(readFileSync(join(folder, "meta", "_journal.json"), "utf8")) as { entries: { tag: string }[] };
  for (const { tag } of journal.entries) {
    for (const statement of readFileSync(join(folder, `${tag}.sql`), "utf8").split("--> statement-breakpoint")) {
      if (statement.trim()) sqlite.run(statement);
    }
  }
  sqlite.run("INSERT INTO users (id, email, username, name) VALUES ('u', 'u@example.com', 'u', 'User')");
  mock.module("@/lib/db", () => ({ ...schema, db: drizzle({ client: sqlite }) }));
  const { getNewEvents, publishEvent } = await import("./events");

  const channel = "mirror-status:u";
  const publish = (n: number, deduplicationKey?: string) =>
    publishEvent({ userId: "u", channel, payload: { n }, deduplicationKey });
  /** One open stream: each read continues where its last one ended. */
  const openStream = async (replaySeconds = 0) => {
    let position: number | undefined;
    const read = async () => {
      const next = await getNewEvents({ userId: "u", channel, after: position, replaySeconds });
      position = next.position;
      return next.events.map((event) => (event.payload as { n: number }).n);
    };
    return { first: await read(), read };
  };

  test("every open stream gets every event, once", async () => {
    const one = await openStream();
    const two = await openStream();
    await publish(1);
    await publish(2);
    expect(await one.read()).toEqual([1, 2]);
    expect(await two.read()).toEqual([1, 2]);
    expect(await one.read()).toEqual([]);
  });

  test("a stream that opens sends the last seconds, not what is older", async () => {
    sqlite.run("UPDATE events SET created_at = unixepoch() - 60");
    await publish(3);
    expect((await openStream(15)).first).toEqual([3]);
  });

  test("goes on after the events are cleared", async () => {
    const stream = await openStream();
    sqlite.run("DELETE FROM events");
    await publish(4);
    expect(await stream.read()).toEqual([4]);
  });

  test("the same event is stored once within a few seconds, and again later", async () => {
    const stream = await openStream();
    await publish(5, "key");
    await publish(6, "key");
    expect(await stream.read()).toEqual([5]);
    sqlite.run("UPDATE events SET created_at = unixepoch() - 60");
    await publish(7, "key");
    expect(await stream.read()).toEqual([7]);
  });
});
