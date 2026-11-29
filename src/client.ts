import type {
  Channel,
  FfmpegInfo,
  GuideStatus,
  HealthEntry,
  LineupItem,
  MediaSource,
  SessionsMap,
  SmartCollection,
  SystemHealth,
  TerminalProgram,
  TranscodeConfig,
  VersionInfo,
} from "./types/tunarr.js";

function isJsonResponse(contentType?: string): boolean {
  return !!contentType?.includes("application/json");
}

/**
 * A Tunarr ProblemDetails-style validation entry. Tunarr (ASP.NET Core) returns
 * validation failures as a `details` array where each entry names the failing
 * field and the specific problem:
 *   { "field": "channel.number", "error": "Number must be greater than 0" }
 */
interface TunarrValidationDetail {
  field?: string;
  error?: string;
  attempted?: unknown;
}

/**
 * Tunarr's ASP.NET Core ProblemDetails envelope (subset). Only `status`,
 * `title`, `instance` and `details` are guaranteed to exist; the rest vary by
 * endpoint. Kept intentionally permissive so we can surface whatever Tunarr
 * sends back.
 */
interface TunarrProblemDetails {
  type?: string;
  title?: string;
  status?: number;
  instance?: string;
  details?: TunarrValidationDetail[];
  [key: string]: unknown;
}

/**
 * TunarrError carries the real error body Tunarr returned plus an
 * `actionableHint` — a human-readable, fix-oriented message that names the
 * failing field(s) and the expected shape, so a caller can correct the request
 * on the next attempt instead of seeing a bare "400 Bad Request". The message
 * still begins with `Tunarr request failed: <status> <statusText>` so callers
 * that match on that prefix keep working.
 */
class TunarrError extends Error {
  public status: number;
  public statusText: string;
  public body: unknown;
  public tunarrBody: TunarrProblemDetails | null;
  public actionableHint: string | null;

  constructor(
    message: string,
    status: number,
    statusText: string,
    body: unknown,
    actionableHint: string | null,
  ) {
    super(message);
    this.name = "TunarrError";
    this.status = status;
    this.statusText = statusText;
    this.body = body;
    this.tunarrBody =
      body && typeof body === "object" ? (body as TunarrProblemDetails) : null;
    this.actionableHint = actionableHint;
  }
}

/**
 * Build an actionable hint from Tunarr's ProblemDetails body. Tunarr encodes
 * the most useful fix information in `details` (one entry per failing field).
 * Returns null when there is nothing actionable to tell the caller.
 */
function buildActionableHint(
  status: number,
  body: unknown,
): { hint: string | null; details: TunarrValidationDetail[] } {
  const problem =
    body && typeof body === "object" ? (body as TunarrProblemDetails) : null;
  const details = Array.isArray(problem?.details) ? problem.details : [];

  if (details.length > 0) {
    const parts = details.map((d) => {
      const field = d.field ? `field "${d.field}"` : "the request";
      const attempted =
        d.attempted === undefined
          ? ""
          : ` (got ${JSON.stringify(d.attempted)})`;
      const error = d.error ? `: ${d.error}` : "";
      return `${field}${attempted}${error}`;
    });
    let hint = `Validation failed on ${parts.length === 1 ? "1 field" : `${parts.length} fields`}: ${parts.join("; ")}.`;
    if (problem?.title) {
      hint += ` Tunarr title: ${problem.title}.`;
    }
    return { hint, details };
  }

  // No structured details; surface Tunarr's own message/title if present so the
  // caller still gets something better than "Bad Request".
  let hint: string | null = null;
  const message =
    problem?.message ?? problem?.error ?? problem?.title ?? null;
  if (message) {
    hint = `Tunarr said: ${message}`;
  }
  return { hint, details };
}

async function responseToJson(res: Response): Promise<unknown> {
  const contentType = res.headers.get("content-type") ?? "";
  if (isJsonResponse(contentType)) {
    try {
      return await res.json();
    } catch {
      return null;
    }
  }
  // For non-JSON responses (e.g. 204 No Content), return null
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function ensureOk(res: Response): Promise<unknown> {
  if (!res.ok) {
    const body = await responseToJson(res);
    const { hint } = buildActionableHint(res.status, body);
    throw new TunarrError(
      `Tunarr request failed: ${res.status} ${res.statusText}${
        hint ? ` — ${hint}` : ""
      }`,
      res.status,
      res.statusText,
      body,
      hint,
    );
  }
  // 204 No Content — nothing to return
  if (res.status === 204) {
    return null;
  }
  return responseToJson(res);
}


type LineUpMode = "ordered" | "chronological" | "random" | "next";

/** Best-effort extraction of an episode's air/start date as a timestamp. */
function episodeDateMs(ep: Record<string, unknown>): number | null {
  const candidates: unknown[] = [
    ep.airDate, ep.startDate, ep.air_date, ep.start_time, ep.date,
    ep.airTime, ep.startTime, ep.airDateString, ep.startDateString,
  ];
  const prog = ep.program as Record<string, unknown> | undefined;
  if (prog && typeof prog === "object") {
    candidates.push(prog.airDate, prog.startDate, prog.air_date, prog.start_time, prog.date);
  }
  for (const c of candidates) {
    if (typeof c === "string" || typeof c === "number") {
      const t = Date.parse(String(c));
      if (!Number.isNaN(t)) return t;
    }
  }
  return null;
}

/** Fisher-Yates shuffle (returns a new array). */
function shuffle<T>(arr: T[]): T[] {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * Apply the requested lineup ordering to episode objects.
 * - "ordered"/"next": keep season/episode order (manual lineup appends at end).
 * - "chronological": sort ascending by air/start date when any dates are
 *   available; otherwise fall back to ordered.
 * - "random": Fisher-Yates shuffle.
 */
function orderEpisodes(
  episodes: Array<Record<string, unknown>>,
  lineUp: LineUpMode,
): Array<Record<string, unknown>> {
  if (lineUp === "random") return shuffle(episodes);
  if (lineUp === "chronological") {
    const dated = episodes.map((e) => ({ e, t: episodeDateMs(e) }));
    if (!dated.some((x) => x.t !== null)) return episodes;
    return dated
      .sort((a, b) => (a.t ?? Number.POSITIVE_INFINITY) - (b.t ?? Number.POSITIVE_INFINITY))
      .map((x) => x.e);
  }
  return episodes;
}

export class TunarrClient {
  private baseUrl: string;
  private apiKey?: string;

  constructor({
    baseUrl,
    apiKey,
  }: {
    /** Base URL of the Tunarr server, e.g. "http://tunarr:8409". Required. */
    baseUrl: string;
    /** Optional API key sent as `Authorization: Bearer <key>`. */
    apiKey?: string;
  }) {
    if (!baseUrl || !baseUrl.trim()) {
      throw new Error(
        "TunarrClient requires a baseUrl for the Tunarr server (TUNARR_URL)",
      );
    }
    // Strip trailing slash for consistent URL building
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.apiKey = apiKey?.trim() || undefined;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = { ...extra };
    if (this.apiKey) {
      headers["Authorization"] = `Bearer ${this.apiKey}`;
    }
    return headers;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const headers = this.headers({
      Accept: "application/json",
    });

    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    const res = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    return ensureOk(res) as Promise<T>;
  }

  // ─── Channels ─────────────────────────────────────────────────────────────

  async getChannels(): Promise<Channel[]> {
    return this.request<Channel[]>("GET", "/api/channels");
  }

  async getChannel(id: string): Promise<Channel> {
    return this.request<Channel>("GET", `/api/channels/${encodeURIComponent(id)}`);
  }

  async createChannel(body: Record<string, unknown>): Promise<Channel> {
    return this.request<Channel>("POST", "/api/channels", body);
  }

  async updateChannel(
    id: string,
    body: Record<string, unknown>,
  ): Promise<Channel> {
    return this.request<Channel>(
      "PUT",
      `/api/channels/${encodeURIComponent(id)}`,
      body,
    );
  }

  async deleteChannel(id: string): Promise<void> {
    await this.request<void>("DELETE", `/api/channels/${encodeURIComponent(id)}`);
  }

  // ─── Media Sources ────────────────────────────────────────────────────────

  async getMediaSources(): Promise<MediaSource[]> {
    return this.request<MediaSource[]>("GET", "/api/media-sources");
  }

  async getMediaSource(id: string): Promise<MediaSource> {
    return this.request<MediaSource>(
      "GET",
      `/api/media-sources/${encodeURIComponent(id)}`,
    );
  }

  async createMediaSource(body: Record<string, unknown>): Promise<MediaSource> {
    return this.request<MediaSource>("POST", "/api/media-sources", body);
  }

  async updateMediaSource(
    id: string,
    body: Record<string, unknown>,
  ): Promise<MediaSource> {
    return this.request<MediaSource>(
      "PUT",
      `/api/media-sources/${encodeURIComponent(id)}`,
      body,
    );
  }

  async deleteMediaSource(id: string): Promise<void> {
    await this.request<void>(
      "DELETE",
      `/api/media-sources/${encodeURIComponent(id)}`,
    );
  }

  async scanMediaSource(id: string): Promise<void> {
    await this.request<void>(
      "POST",
      `/api/media-sources/${encodeURIComponent(id)}/scan`,
    );
  }

  async getMediaSourceStatus(id: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/media-sources/${encodeURIComponent(id)}/status`,
    );
  }

  // ─── Programs ─────────────────────────────────────────────────────────────

  async listPrograms(id: string): Promise<TerminalProgram> {
    return this.request<TerminalProgram>(
      "GET",
      `/api/programs/${encodeURIComponent(id)}`,
    );
  }

  async getProgramChildren(id: string): Promise<unknown[]> {
    return this.request<unknown[]>(
      "GET",
      `/api/programs/${encodeURIComponent(id)}/children`,
    );
  }

  async batchLookupPrograms(externalIds: string[]): Promise<unknown> {
    return this.request<unknown>(
      "POST",
      "/api/programming/batch/lookup",
      { externalIds },
    );
  }

  async lookupProgramming(externalId: string): Promise<TerminalProgram> {
    return this.request<TerminalProgram>(
      "GET",
      `/api/programming/${encodeURIComponent(externalId)}`,
    );
  }

  // ─── Channel Schedule ─────────────────────────────────────────────────────

  async getChannelSchedule(channelId: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/channels/${encodeURIComponent(channelId)}/schedule`,
    );
  }

  // ─── Guide ────────────────────────────────────────────────────────────────

  async getGuideStatus(): Promise<GuideStatus> {
    return this.request<GuideStatus>("GET", "/api/guide/status");
  }

  async getGuideChannels(): Promise<unknown[]> {
    return this.request<unknown[]>("GET", "/api/guide/channels");
  }

  async getGuideChannel(id: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/guide/channels/${encodeURIComponent(id)}`,
    );
  }

  // ─── Sessions ─────────────────────────────────────────────────────────────

  async getSessions(): Promise<SessionsMap> {
    return this.request<SessionsMap>("GET", "/api/sessions");
  }

  async getSession(channelId?: string): Promise<unknown[]> {
    if (channelId) {
      return this.request<unknown[]>(
        "GET",
        `/api/channels/${encodeURIComponent(channelId)}/sessions`,
      );
    }
    const all = await this.getSessions();
    // Flatten: merge all channel sessions into a single array
    return Object.values(all).flat();
  }

  async deleteSessions(channelId: string): Promise<void> {
    await this.request<void>(
      "DELETE",
      `/api/channels/${encodeURIComponent(channelId)}/sessions`,
    );
  }

  // ─── System ───────────────────────────────────────────────────────────────

  async getSystemHealth(): Promise<SystemHealth> {
    return this.request<SystemHealth>("GET", "/api/system/health");
  }

  async getVersion(): Promise<VersionInfo> {
    return this.request<VersionInfo>("GET", "/api/version");
  }

  async getFfmpegInfo(): Promise<FfmpegInfo> {
    return this.request<FfmpegInfo>("GET", "/api/ffmpeg-info");
  }

  // ─── Settings (generic) ───────────────────────────────────────────────────

  async getSettings(type: string): Promise<unknown> {
    return this.request<unknown>(`GET`, `/api/${type}-settings`);
  }

  async updateSettings(
    type: string,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    return this.request<unknown>(`PUT`, `/api/${type}-settings`, body);
  }

  // ─── Transcode Configs ────────────────────────────────────────────────────

  async getTranscodeConfigs(): Promise<TranscodeConfig[]> {
    return this.request<TranscodeConfig[]>("GET", "/api/transcode_configs");
  }

  async createTranscodeConfig(
    body: Record<string, unknown>,
  ): Promise<TranscodeConfig> {
    return this.request<TranscodeConfig>(
      "POST",
      "/api/transcode_configs",
      body,
    );
  }

  async updateTranscodeConfig(
    id: string,
    body: Record<string, unknown>,
  ): Promise<TranscodeConfig> {
    return this.request<TranscodeConfig>(
      "PUT",
      `/api/transcode_configs/${encodeURIComponent(id)}`,
      body,
    );
  }

  async deleteTranscodeConfig(id: string): Promise<void> {
    await this.request<void>(
      "DELETE",
      `/api/transcode_configs/${encodeURIComponent(id)}`,
    );
  }

  // ─── Custom Shows ─────────────────────────────────────────────────────────

  async getCustomShows(): Promise<unknown[]> {
    return this.request<unknown[]>("GET", "/api/custom-shows");
  }

  async getCustomShow(id: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/custom-shows/${encodeURIComponent(id)}`,
    );
  }

  async createCustomShow(body: Record<string, unknown>): Promise<unknown> {
    return this.request<unknown>("POST", "/api/custom-shows", body);
  }

  async updateCustomShow(
    id: string,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    return this.request<unknown>(
      "PUT",
      `/api/custom-shows/${encodeURIComponent(id)}`,
      body,
    );
  }

  async deleteCustomShow(id: string): Promise<void> {
    await this.request<void>(
      "DELETE",
      `/api/custom-shows/${encodeURIComponent(id)}`,
    );
  }

  // ─── Filler Lists ─────────────────────────────────────────────────────────

  async getFillerLists(): Promise<unknown[]> {
    return this.request<unknown[]>("GET", "/api/filler-lists");
  }

  async getFillerList(id: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/filler-lists/${encodeURIComponent(id)}`,
    );
  }

  async createFillerList(body: Record<string, unknown>): Promise<unknown> {
    return this.request<unknown>("POST", "/api/filler-lists", body);
  }

  async updateFillerList(
    id: string,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    return this.request<unknown>(
      "PUT",
      `/api/filler-lists/${encodeURIComponent(id)}`,
      body,
    );
  }

  async deleteFillerList(id: string): Promise<void> {
    await this.request<void>(
      "DELETE",
      `/api/filler-lists/${encodeURIComponent(id)}`,
    );
  }

  // ─── Smart Collections ────────────────────────────────────────────────────

  async getSmartCollections(): Promise<SmartCollection[]> {
    return this.request<SmartCollection[]>("GET", "/api/smart_collections");
  }

  async getSmartCollection(id: string): Promise<SmartCollection> {
    return this.request<SmartCollection>(
      "GET",
      `/api/smart_collections/${encodeURIComponent(id)}`,
    );
  }

  async createSmartCollection(
    body: Record<string, unknown>,
  ): Promise<SmartCollection> {
    return this.request<SmartCollection>(
      "POST",
      "/api/smart_collections",
      body,
    );
  }

  async updateSmartCollection(
    id: string,
    body: Record<string, unknown>,
  ): Promise<SmartCollection> {
    return this.request<SmartCollection>(
      "PUT",
      `/api/smart_collections/${encodeURIComponent(id)}`,
      body,
    );
  }

  async deleteSmartCollection(id: string): Promise<void> {
    await this.request<void>(
      "DELETE",
      `/api/smart_collections/${encodeURIComponent(id)}`,
    );
  }

  // ─── Streaming URLs ─────────────────────────────────────────────────────────

  async getM3uPlaylist(): Promise<string> {
    const url = `${this.baseUrl}/api/channels.m3u`;
    const res = await fetch(url, {
      headers: this.headers({ Accept: "text/plain" }),
    });
    if (!res.ok) {
      throw new TunarrError(
        `Tunarr request failed: ${res.status} ${res.statusText}`,
        res.status,
        res.statusText,
        null,
        null,
      );
    }
    return res.text();
  }

  async getXmltvPlaylist(): Promise<string> {
    const url = `${this.baseUrl}/api/xmltv.xml`;
    const res = await fetch(url, {
      headers: this.headers({ Accept: "text/plain" }),
    });
    if (!res.ok) {
      throw new TunarrError(
        `Tunarr request failed: ${res.status} ${res.statusText}`,
        res.status,
        res.statusText,
        null,
        null,
      );
    }
    return res.text();
  }

  async getChannelStreamUrl(id: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/channels/${encodeURIComponent(id)}/stream`,
    );
  }

  // ─── System State & Tasks ──────────────────────────────────────────────────

  async getSystemState(): Promise<unknown> {
    return this.request<unknown>("GET", "/api/system/state");
  }

  async listTasks(): Promise<unknown[]> {
    return this.request<unknown[]>("GET", "/api/tasks");
  }

  async runTask(taskId: string): Promise<unknown> {
    return this.request<unknown>(
      "POST",
      `/api/tasks/${encodeURIComponent(taskId)}/run`,
    );
  }

  // ─── Channels: Programs & Schedule ────────────────────────────────────────

  async getChannelPrograms(id: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/channels/${encodeURIComponent(id)}/programs`,
    );
  }

  async getChannelLineup(id: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/channels/${encodeURIComponent(id)}/lineup`,
    );
  }

  async getChannelNowPlaying(id: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/channels/${encodeURIComponent(id)}/now_playing`,
    );
  }

  async getChannelProgramming(id: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/channels/${encodeURIComponent(id)}/programming`,
    );
  }

  /** Get the set of program IDs already present in a channel's lineup. */
  async getExistingProgramIds(channelId: string): Promise<Set<string>> {
    const programming = await this.getChannelProgramming(channelId);
    const p = programming as Record<string, unknown>;
    const lineup = (p.lineup ?? []) as Array<Record<string, unknown>>;
    return new Set(lineup.map((item) => String(item.id)).filter(Boolean));
  }

  async getChannelFallbacks(id: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/channels/${encodeURIComponent(id)}/fallbacks`,
    );
  }

  async getChannelNativePlayback(id: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/channels/${encodeURIComponent(id)}/native-playback`,
    );
  }

  async listChannelLineups(): Promise<unknown> {
    return this.request<unknown>("GET", "/api/channels/all/lineups");
  }

  async addProgramToChannel(
    id: string,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    return this.request<unknown>(
      "POST",
      `/api/channels/${encodeURIComponent(id)}/programming`,
      body,
    );
  }

  async addScheduleSlot(
    channelId: string,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    return this.request<unknown>(
      "POST",
      `/api/channels/${encodeURIComponent(channelId)}/schedule-slots`,
      body,
    );
  }

  async addScheduleTimeSlot(
    channelId: string,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    return this.request<unknown>(
      "POST",
      `/api/channels/${encodeURIComponent(channelId)}/schedule-time-slots`,
      body,
    );
  }

  async bulkAddFillers(body: Record<string, unknown>): Promise<unknown> {
    return this.request<unknown>("POST", "/api/channels/bulk/fillers", body);
  }

  async clearChannelSchedule(id: string): Promise<void> {
    await this.request<void>(
      "DELETE",
      `/api/channels/${encodeURIComponent(id)}/schedule`,
    );
  }

  // ─── Semantic (task-oriented) helpers ─────────────────────────────────────
  // These orchestrate multiple raw endpoints behind a single, goal-oriented
  // method so callers don't have to assemble Tunarr DTO contracts directly.


  /**
   * Resolve a show by UUID, external ID (IMDb/TMDb/TVDB), or free-text title.
   * Returns an array of matching show summaries with their Tunarr-internal IDs.
   */
  async resolveShow(
    id: string,
  ): Promise<{ id: string; title: string; type: string; externalId?: string }[]> {
    const show = await this.getShowDetails(id);
    if (!show || typeof show !== "object") {
      return [];
    }
    const s = show as Record<string, unknown>;
    const identifiers = Array.isArray(s.identifiers)
      ? (s.identifiers as Array<{ type?: string; id?: string }>)
      : [];
    return [
      {
        id: (s.uuid as string) ?? id,
        title: (s.title as string) ?? "Unknown",
        type: (s.type as string) ?? "show",
        externalId:
          (identifiers.find((i) => i.type === "tmdb")?.id as string) ??
          (s.externalId as string),
      },
    ];
  }

  /**
   * List all seasons of a show, returning each season's UUID, title, and number.
   * Useful for choosing which season(s) to add to a channel lineup.
   */
  async listShowSeasonsSummary(
    showId: string,
  ): Promise<{ uuid: string; title: string; index: number }[]> {
    const seasons = await this.listShowSeasons(showId);
    if (!Array.isArray(seasons)) return [];
    return (seasons as Record<string, unknown>[])
      .map((s) => ({
        uuid: (s.uuid as string) ?? "",
        title: (s.title as string) ?? `Season ${(s.index as number) ?? "?"}`,
        index: (s.index as number) ?? 0,
      }))
      .filter((s) => s.uuid);
  }

  /**
   * Create a channel backed by a show and attach its episodes as the channel's
   * initial lineup. By default adds all seasons; use `seasonId` to add only one season.
   * `lineUp` controls ordering: "ordered" (default) keeps season/episode order,
   * "chronological" sorts by air/start date when available, "random" shuffles,
   * and "next" is the same as "ordered" (episodes appended at the end).
   */
  async createChannelFromShow(
    channelId: string,
    channelName: string,
    showId: string,
    opts: {
      channelNumber?: number;
      transcodeConfigId?: string;
      lineUp?: "ordered" | "chronological" | "random" | "next";
      /** Specific season UUID to add. Omit to include all seasons. */
      seasonId?: string;
      /** Channel group title for grouping in the guide. Defaults to channelName. */
      groupTitle?: string;
      /** Guide flex title shown during flex time gaps. */
      guideFlexTitle?: string;
    } = {},
  ): Promise<{
    createdChannel: Record<string, unknown>;
    resolvedShow: { id: string; title: string; type: string };
    channelId: string;
  }> {
    const resolvedShow = await this.resolveShow(showId);
    if (resolvedShow.length === 0) {
      throw new Error(
        `Could not resolve show "${showId}" — verify the ID with get_show_details or lookup_program.`,
      );
    }

    const channelIdResolved = channelId || crypto.randomUUID();
    const transcodeConfigId =
      opts.transcodeConfigId ?? (await this.pickDefaultTranscodeConfigId());

    const createdChannel = await this.createChannel({
      type: "new",
      channel: {
        id: channelIdResolved,
        name: channelName,
        number: opts.channelNumber ?? 0,
        groupTitle: opts.groupTitle ?? channelName,
        guideFlexTitle: opts.guideFlexTitle,
        startTime: 0,
        duration: 12,
        stealth: false,
        disableFillerOverlay: false,
        guideMinimumDuration: 15,
        streamMode: "hls",
        subtitlesEnabled: true,
        useEtvNext: true,
        // Tunarr requires transcodeConfigId INSIDE the channel object;
        // sending it at the top level fails with "Bad Request".
        transcodeConfigId,
        offline: { mode: "pic" },
        icon: { path: "", width: 0, duration: 0, position: "bottom-right" },
      },
    });

    // Tunarr IGNORES the client-provided id and assigns its own; the create
    // response's `id` field is null. Read back the stored channel by name to
    // get the real UUID for the lineup POST.
    const storedChannels = (await this.getChannels()) as unknown as Array<
      Record<string, unknown>
    >;
    const stored = Array.isArray(storedChannels)
      ? storedChannels.find(
          (c) =>
            c.id === channelIdResolved || c.name === channelName,
        )
      : undefined;
    if (!stored || typeof stored.id !== "string" || !stored.id) {
      throw new Error(
        `Channel "${channelName}" was created but its id could not be read back from Tunarr.`,
      );
    }
    const realChannelId = stored.id as string;

    const lineUp = opts.lineUp ?? "ordered";

    // Collect all episodes to add, then deduplicate against existing lineup
    let allEpisodes: Array<Record<string, unknown>> = [];
    if (opts.seasonId) {
      // Add specific season only
      const episodes = await this.getProgramDescendants(opts.seasonId);
      if (Array.isArray(episodes)) {
        allEpisodes = episodes as Array<Record<string, unknown>>;
      }
    } else {
      // Default: all seasons' episodes
      const seasons = await this.listShowSeasonsSummary(showId);
      for (const season of seasons) {
        const episodes = await this.getProgramDescendants(season.uuid);
        if (Array.isArray(episodes)) {
          allEpisodes.push(...(episodes as Array<Record<string, unknown>>));
        }
      }
    }
    allEpisodes = allEpisodes.filter(
      (e) => e && typeof e.id === "string" && e.id,
    );
    // "next" is documented as same as "ordered" for the manual lineup approach:
    // episodes are appended at the end of the lineup.
    const orderedEpisodes = orderEpisodes(allEpisodes, lineUp);
    const allEpisodeIds = orderedEpisodes.map((e) => e.id as string);

    // Deduplicate against existing channel lineup
    const existingIds = await this.getExistingProgramIds(realChannelId);
    const newEpisodeIds = allEpisodeIds.filter((id) => !existingIds.has(id));

    if (newEpisodeIds.length > 0) {
      await this.addProgramToChannel(realChannelId, {
        type: "manual",
        lineup: newEpisodeIds.map((id) => ({
          type: "content" as const,
          id,
          duration: 12,
        })),
        append: false,
      });
    }

    return {
      createdChannel: { ...(createdChannel as Record<string, unknown>), id: realChannelId },
      resolvedShow: { id: resolvedShow[0].id, title: resolvedShow[0].title, type: resolvedShow[0].type },
      channelId: realChannelId,
    };
  }

  /**
   * Attach a show's episodes to an existing channel without disturbing its
   * current lineup. Uses append=true so episodes are added at the end.
   * By default adds all seasons; use `seasonId` to add only one season.
   * `lineUp` controls ordering: "ordered" (default) keeps season/episode order,
   * "chronological" sorts by air/start date when available, "random" shuffles,
   * and "next" is the same as "ordered" (episodes appended at the end).
   */
  async addShowToChannel(
    channelId: string,
    showId: string,
    opts: {
      lineUp?: "ordered" | "chronological" | "random" | "next";
      /** Specific season UUID to add. Omit to include all seasons. */
      seasonId?: string;
    } = {},
  ): Promise<{
    attached: Record<string, unknown>;
    resolvedShow: { id: string; title: string; type: string };
  }> {
    const resolvedShow = await this.resolveShow(showId);
    if (resolvedShow.length === 0) {
      throw new Error(
        `Could not resolve show "${showId}" — verify the ID with get_show_details or lookup_program.`,
      );
    }
    const lineUp = opts.lineUp ?? "ordered";

    let attached: Record<string, unknown> = {};
    // Collect all episodes to add, then deduplicate against existing lineup
    let allEpisodes: Array<Record<string, unknown>> = [];
    if (opts.seasonId) {
      const episodes = await this.getProgramDescendants(opts.seasonId);
      if (Array.isArray(episodes)) {
        allEpisodes = episodes as Array<Record<string, unknown>>;
      }
    } else {
      const seasons = await this.listShowSeasonsSummary(showId);
      for (const season of seasons) {
        const episodes = await this.getProgramDescendants(season.uuid);
        if (Array.isArray(episodes)) {
          allEpisodes.push(...(episodes as Array<Record<string, unknown>>));
        }
      }
    }
    allEpisodes = allEpisodes.filter(
      (e) => e && typeof e.id === "string" && e.id,
    );
    // "next" is documented as same as "ordered" for the manual lineup approach:
    // episodes are appended at the end of the lineup.
    const orderedEpisodes = orderEpisodes(allEpisodes, lineUp);
    const allEpisodeIds = orderedEpisodes.map((e) => e.id as string);

    // Deduplicate against existing channel lineup
    const existingIds = await this.getExistingProgramIds(channelId);
    const newEpisodeIds = allEpisodeIds.filter((id) => !existingIds.has(id));

    if (newEpisodeIds.length > 0) {
      attached = await this.addProgramToChannel(channelId, {
        type: "manual",
        lineup: newEpisodeIds.map((id) => ({
          type: "content" as const,
          id,
          duration: 12,
        })),
        append: true,
      }) as Record<string, unknown>;
    } else if (allEpisodeIds.length === 0) {
      // Fallback: show has no seasons — try adding the show ID itself (will likely fail on Tunarr, but preserves original behavior)
      attached = await this.addProgramToChannel(channelId, {
        type: "manual",
        lineup: [
          {
            type: "content" as const,
            id: resolvedShow[0].id,
            duration: 12,
          },
        ],
        append: true,
      }) as Record<string, unknown>;
    }

    return { attached, resolvedShow: { id: resolvedShow[0].id, title: resolvedShow[0].title, type: resolvedShow[0].type } };
  }

  /**
   * List the episodes that belong to a show. When a season id is supplied the
   * episodes for that season are returned; otherwise every season is resolved
   * and its episodes are returned.
   */
  async getEpisodeList(
    showId: string,
    seasonId?: string,
  ): Promise<unknown> {
    await this.resolveShow(showId);
    if (seasonId) {
      return this.getSeasonDetails(seasonId);
    }
    const seasons = await this.listShowSeasons(showId);
    if (Array.isArray(seasons) && seasons.length > 0) {
      const perSeason: unknown[] = [];
      for (const season of seasons) {
        const seasonUuid =
          (season as Record<string, unknown>).uuid as string | undefined;
        if (seasonUuid) {
          perSeason.push(await this.getSeasonDetails(seasonUuid));
        }
      }
      return perSeason;
    }
    return seasons;
  }

  private async pickDefaultTranscodeConfigId(): Promise<string> {
    const configs = await this.getTranscodeConfigs();
    if (Array.isArray(configs) && configs.length > 0) {
      return (configs[0] as { id?: string }).id ?? "";
    }
    return "";
  }

  // ─── Programs & Credits ───────────────────────────────────────────────────

  async getShowDetails(id: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/programming/shows/${encodeURIComponent(id)}`,
    );
  }

  async getSeasonDetails(id: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/programming/seasons/${encodeURIComponent(id)}`,
    );
  }

  async listShowSeasons(id: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/programming/shows/${encodeURIComponent(id)}/seasons`,
    );
  }

  async getProgramGrouping(id: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/program_groupings/${encodeURIComponent(id)}`,
    );
  }

  async batchLookupProgramGroupings(
    body: Record<string, unknown>,
  ): Promise<unknown> {
    return this.request<unknown>(
      "POST",
      "/api/program_groupings/batch/lookup",
      body,
    );
  }

  async getProgramFacets(facetName: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/programs/facets/${encodeURIComponent(facetName)}`,
    );
  }

  async searchPrograms(body: Record<string, unknown>): Promise<unknown> {
    return this.request<unknown>("POST", "/api/programs/search", body);
  }

  async getProgramArtwork(
    id: string,
    artworkType: string,
  ): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/programs/${encodeURIComponent(id)}/artwork/${encodeURIComponent(artworkType)}`,
    );
  }

  async getProgramDescendants(id: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/programs/${encodeURIComponent(id)}/descendants`,
    );
  }

  async getProgramExternalLink(id: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/programs/${encodeURIComponent(id)}/external-link`,
    );
  }

  async getProgramStreamDetails(id: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/programs/${encodeURIComponent(id)}/stream_details`,
    );
  }

  async getCredit(id: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/credits/${encodeURIComponent(id)}`,
    );
  }

  async getCreditArtwork(
    id: string,
    artworkType: string,
  ): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/credits/${encodeURIComponent(id)}/artwork/${encodeURIComponent(artworkType)}`,
    );
  }

  // ─── Media Libraries & Source Browsing ────────────────────────────────────

  async listSourceLibraries(id: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/media-sources/${encodeURIComponent(id)}/libraries`,
    );
  }

  async getLibraryStatus(
    mediaSourceId: string,
    libraryId: string,
  ): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/media-sources/${encodeURIComponent(mediaSourceId)}/${encodeURIComponent(libraryId)}/status`,
    );
  }

  async getMediaLibrary(libraryId: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/media-libraries/${encodeURIComponent(libraryId)}`,
    );
  }

  async listLibraryPrograms(libraryId: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/media-libraries/${encodeURIComponent(libraryId)}/programs`,
    );
  }

  async addLibraryToSource(
    id: string,
    libraryId: string,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    return this.request<unknown>(
      "PUT",
      `/api/media-sources/${encodeURIComponent(id)}/libraries/${encodeURIComponent(libraryId)}`,
      body,
    );
  }

  async plexLibraries(mediaSourceId: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/plex/${encodeURIComponent(mediaSourceId)}/libraries`,
    );
  }

  async plexItemChildren(
    mediaSourceId: string,
    itemId: string,
    parentType: string,
  ): Promise<unknown> {
    const params = new URLSearchParams({ parentType });
    return this.request<unknown>(
      "GET",
      `/api/plex/${encodeURIComponent(mediaSourceId)}/items/${encodeURIComponent(itemId)}/children?${params.toString()}`,
    );
  }

  async plexCollections(
    mediaSourceId: string,
    libraryId: string,
  ): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/plex/${encodeURIComponent(mediaSourceId)}/libraries/${encodeURIComponent(libraryId)}/collections`,
    );
  }

  async plexPlaylists(
    mediaSourceId: string,
    libraryId: string,
  ): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/plex/${encodeURIComponent(mediaSourceId)}/libraries/${encodeURIComponent(libraryId)}/playlists`,
    );
  }

  async plexUserPlaylists(mediaSourceId: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/plex/${encodeURIComponent(mediaSourceId)}/playlists`,
    );
  }

  async plexSearch(
    mediaSourceId: string,
    key: string,
    opts?: {
      searchParam?: string;
      offset?: number;
      limit?: number;
      parentType?: string;
    },
  ): Promise<unknown> {
    const params = new URLSearchParams({ key });
    if (opts) {
      if (opts.searchParam !== undefined) {
        params.set("searchParam", opts.searchParam);
      }
      if (opts.offset !== undefined) {
        params.set("offset", String(opts.offset));
      }
      if (opts.limit !== undefined) {
        params.set("limit", String(opts.limit));
      }
      if (opts.parentType !== undefined) {
        params.set("parentType", opts.parentType);
      }
    }
    return this.request<unknown>(
      "GET",
      `/api/plex/${encodeURIComponent(mediaSourceId)}/search?${params.toString()}`,
    );
  }

  async plexFilters(
    mediaSourceId: string,
    key: string,
  ): Promise<unknown> {
    const params = new URLSearchParams({ key });
    return this.request<unknown>(
      "GET",
      `/api/plex/${encodeURIComponent(mediaSourceId)}/filters?${params.toString()}`,
    );
  }

  async plexTags(
    mediaSourceId: string,
    libraryKey: string,
    itemKey: string,
  ): Promise<unknown> {
    const params = new URLSearchParams({ libraryKey, itemKey });
    return this.request<unknown>(
      "GET",
      `/api/plex/${encodeURIComponent(mediaSourceId)}/tags?${params.toString()}`,
    );
  }

  async jellyfinLibraryGenres(
    mediaSourceId: string,
    libraryId: string,
  ): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/jellyfin/${encodeURIComponent(mediaSourceId)}/libraries/${encodeURIComponent(libraryId)}/genres`,
    );
  }

  async jellyfinLibraryItems(
    mediaSourceId: string,
    libraryId: string,
  ): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/jellyfin/${encodeURIComponent(mediaSourceId)}/libraries/${encodeURIComponent(libraryId)}/items`,
    );
  }

  async jellyfinUserLibraries(mediaSourceId: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/jellyfin/${encodeURIComponent(mediaSourceId)}/user_libraries`,
    );
  }

  async embyLibraryItems(
    mediaSourceId: string,
    libraryId: string,
  ): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/emby/${encodeURIComponent(mediaSourceId)}/libraries/${encodeURIComponent(libraryId)}/items`,
    );
  }

  async embyUserLibraries(mediaSourceId: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/emby/${encodeURIComponent(mediaSourceId)}/user_libraries`,
    );
  }

  // ─── Custom Shows & Filler Lists ────────────────────────────────────────────

  async getCustomShowPrograms(id: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/custom-shows/${encodeURIComponent(id)}/programs`,
    );
  }

  async getFillerListPrograms(id: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/filler-lists/${encodeURIComponent(id)}/programs`,
    );
  }

  // ─── Trash ──────────────────────────────────────────────────────────────────

  async listTrash(): Promise<unknown> {
    return this.request<unknown>("GET", "/api/trash");
  }

  async getTrashStatus(): Promise<unknown> {
    return this.request<unknown>("GET", "/api/trash/status");
  }

  async clearTrash(): Promise<void> {
    await this.request<void>("DELETE", "/api/trash");
  }

  // ─── Guide ────────────────────────────────────────────────────────────────

  async getXmltvLastRefresh(): Promise<unknown> {
    return this.request<unknown>("GET", "/api/xmltv-last-refresh");
  }

  async getGuideDebug(): Promise<unknown> {
    return this.request<unknown>("GET", "/api/guide/debug");
  }

  // ─── Streaming (raw) ──────────────────────────────────────────────────────

  async getDirectChannelStreamUrl(id: string): Promise<string> {
    return `${this.baseUrl}/stream/channels/${encodeURIComponent(id)}`;
  }

  async getChannelM3u8(id: string): Promise<string> {
    const url = `${this.baseUrl}/stream/channels/${encodeURIComponent(id)}.m3u8`;
    const res = await fetch(url, {
      headers: this.headers({ Accept: "text/plain" }),
    });
    if (!res.ok) {
      throw new TunarrError(
        `Tunarr request failed: ${res.status} ${res.statusText}`,
        res.status,
        res.statusText,
        null,
        null,
      );
    }
    return res.text();
  }

  async getChannelTs(id: string): Promise<string> {
    const url = `${this.baseUrl}/stream/channels/${encodeURIComponent(id)}.ts`;
    const res = await fetch(url, {
      headers: this.headers({ Accept: "text/plain" }),
    });
    if (!res.ok) {
      throw new TunarrError(
        `Tunarr request failed: ${res.status} ${res.statusText}`,
        res.status,
        res.statusText,
        null,
        null,
      );
    }
    return res.text();
  }

  async getChannelItemStream(id: string, t: string): Promise<string> {
    const params = new URLSearchParams({ t });
    const url = `${this.baseUrl}/stream/channels/${encodeURIComponent(id)}/item-stream.ts?${params.toString()}`;
    const res = await fetch(url, {
      headers: this.headers({ Accept: "text/plain" }),
    });
    if (!res.ok) {
      throw new TunarrError(
        `Tunarr request failed: ${res.status} ${res.statusText}`,
        res.status,
        res.statusText,
        null,
        null,
      );
    }
    return res.text();
  }

  async getFfmpegPlaylist(channel: string, mode: string): Promise<string> {
    const params = new URLSearchParams({ channel, mode });
    const url = `${this.baseUrl}/ffmpeg/playlist?${params.toString()}`;
    const res = await fetch(url, {
      headers: this.headers({ Accept: "text/plain" }),
    });
    if (!res.ok) {
      throw new TunarrError(
        `Tunarr request failed: ${res.status} ${res.statusText}`,
        res.status,
        res.statusText,
        null,
        null,
      );
    }
    return res.text();
  }

  async getEtvChannelDiagnostics(id: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/etv/channels/${encodeURIComponent(id)}/diagnostics`,
    );
  }

  async getEtvPlayoutItem(): Promise<unknown> {
    return this.request<unknown>("GET", "/api/etv/playout-item");
  }

  async getEtvTranscodeCompatibility(id: string): Promise<unknown> {
    return this.request<unknown>(
      "GET",
      `/api/etv/transcode_configs/${encodeURIComponent(id)}/compatibility`,
    );
  }

  async clearChannelsM3uCache(): Promise<void> {
    await this.request<void>("DELETE", "/api/channels.m3u");
  }
}
