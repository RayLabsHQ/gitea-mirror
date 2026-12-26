import { expect, test } from "bun:test";
import { runSideBySide } from "./side-by-side";

/** Jobs that end when told to, and the names of those running. */
function setup(jobs: Array<{ name: string; items: string[]; alone?: boolean }>) {
  const running = new Set<string>();
  const ends = new Map<string, () => void>();
  const all = runSideBySide(
    jobs.map(({ name, items, alone = false }) => ({
      items: new Set(items),
      alone,
      run: () => {
        running.add(name);
        return new Promise<void>((resolve) => ends.set(name, () => (running.delete(name), resolve())));
      },
    })),
    2,
  );
  const end = async (name: string) => {
    ends.get(name)!();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    return [...running];
  };
  return { all, running, end };
}

test("two at a time, and jobs that share a repository one after the other", async () => {
  const { all, running, end } = setup([
    { name: "a", items: ["1", "2"] },
    { name: "b", items: ["2", "3"] },
    { name: "c", items: ["3"] },
    { name: "d", items: ["4"] },
  ]);
  // b shares 2 with a, and c shares 3 with b, which came first.
  expect([...running]).toEqual(["a", "d"]);
  expect(await end("d")).toEqual(["a"]);
  expect(await end("a")).toEqual(["b"]);
  expect(await end("b")).toEqual(["c"]);
  expect(await end("c")).toEqual([]);
  await all;
});

test("a job on its last resume starts last, with nothing beside it", async () => {
  const { all, running, end } = setup([
    { name: "last-1", items: ["1"], alone: true },
    { name: "last-2", items: ["2"], alone: true },
    { name: "a", items: ["3"] },
  ]);
  expect([...running]).toEqual(["a"]);
  expect(await end("a")).toEqual(["last-1"]);
  expect(await end("last-1")).toEqual(["last-2"]);
  await end("last-2");
  await all;
});
