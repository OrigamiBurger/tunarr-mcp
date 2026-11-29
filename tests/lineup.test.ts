import { afterEach, describe, expect, it, vi } from "vitest";
import { TunarrClient } from "../src/client.js";

const MOCK_BASE = "http://test.example.com:3033";

function createClient(): TunarrClient {
  return new TunarrClient({ baseUrl: MOCK_BASE });
}

interface CapturedPost {
  path: string;
  body: Record<string, unknown>;
}

/**
 * Mock fetch for the addShowToChannel flow. Returns the given episodes for
 * the season descendants endpoint and captures the POST body to the channel
 * programming endpoint.
 */
function mockAddShowFetch(
  episodes: Array<Record<string, unknown>>,
  captured: CapturedPost[],
) {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const path = url.replace(MOCK_BASE, "").split("?")[0];

    if (path === "/api/programming/shows/show-1") {
      return new Response(
        JSON.stringify({ uuid: "show-1", title: "Test Show", type: "show", identifiers: [] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (path === "/api/programming/shows/show-1/seasons") {
      return new Response(
        JSON.stringify([{ uuid: "season-1", title: "Season 1", index: 1 }]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (path === "/api/programs/season-1/descendants") {
      return new Response(JSON.stringify(episodes), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (path === "/api/channels/chan-1/programming" && (!init || init.method === "GET" || init.method === undefined)) {
      return new Response(JSON.stringify({ lineup: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (path === "/api/channels/chan-1/programming" && init?.method === "POST") {
      captured.push({
        path,
        body: JSON.parse(String(init.body)) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ error: `No mock for ${path}` }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  });
}

function lineupIds(captured: CapturedPost[]): string[] {
  const post = captured.find((c) => c.path === "/api/channels/chan-1/programming");
  if (!post) return [];
  const lineup = post.body.lineup as Array<{ id: string }>;
  return lineup.map((item) => item.id);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("addShowToChannel lineUp ordering", () => {
  it("keeps season/episode order for lineUp: ordered", async () => {
    const captured: CapturedPost[] = [];
    mockAddShowFetch(
      [{ id: "ep-1" }, { id: "ep-2" }, { id: "ep-3" }],
      captured,
    );
    const client = createClient();
    await client.addShowToChannel("chan-1", "show-1", { lineUp: "ordered" });
    expect(lineupIds(captured)).toEqual(["ep-1", "ep-2", "ep-3"]);
  });

  it("shuffles the lineup for lineUp: random", async () => {
    const captured: CapturedPost[] = [];
    mockAddShowFetch(
      [{ id: "ep-1" }, { id: "ep-2" }, { id: "ep-3" }],
      captured,
    );
    // Force a deterministic Fisher-Yates shuffle: Math.random() === 0
    // i=2,j=0 → [ep-3,ep-2,ep-1]; i=1,j=0 → [ep-2,ep-3,ep-1]
    vi.spyOn(Math, "random").mockReturnValue(0);
    const client = createClient();
    await client.addShowToChannel("chan-1", "show-1", { lineUp: "random" });
    expect(lineupIds(captured)).toEqual(["ep-2", "ep-3", "ep-1"]);
  });

  it("sorts by air date for lineUp: chronological", async () => {
    const captured: CapturedPost[] = [];
    mockAddShowFetch(
      [
        { id: "ep-late", airDate: "2026-06-01" },
        { id: "ep-early", airDate: "2026-01-01" },
        { id: "ep-mid", airDate: "2026-03-01" },
      ],
      captured,
    );
    const client = createClient();
    await client.addShowToChannel("chan-1", "show-1", { lineUp: "chronological" });
    expect(lineupIds(captured)).toEqual(["ep-early", "ep-mid", "ep-late"]);
  });

  it("keeps order for lineUp: next (same as ordered)", async () => {
    const captured: CapturedPost[] = [];
    mockAddShowFetch(
      [{ id: "ep-1" }, { id: "ep-2" }],
      captured,
    );
    const client = createClient();
    await client.addShowToChannel("chan-1", "show-1", { lineUp: "next" });
    expect(lineupIds(captured)).toEqual(["ep-1", "ep-2"]);
  });
});
