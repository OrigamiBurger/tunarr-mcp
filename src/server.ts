import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { TunarrClient } from "./client.js";
import type { TunarrMcpConfig } from "./config.js";
import { z } from "zod";
import {
  registerAllTools,
  registerDiscoveryTools,
  type CategoryDef,
} from "./tools/tool-discovery.js";
import { registerChannelsTools } from "./tools/channels.js";
import { registerCustomShowsTools } from "./tools/custom-shows.js";
import { registerFillerListsTools } from "./tools/filler-lists.js";
import { registerGuideTools } from "./tools/guide.js";
import { registerMediaSourcesTools } from "./tools/media-sources.js";
import { registerProgramsTools } from "./tools/programs.js";
import { registerSessionsTools } from "./tools/sessions.js";
import { registerSettingsTools } from "./tools/settings.js";
import { registerSemanticTools } from "./tools/semantic.js";
import { registerSmartCollectionsTools } from "./tools/smart-collections.js";
import { registerStreamingTools } from "./tools/streaming.js";
import { registerSystemTools } from "./tools/system.js";
import { registerTrashTools } from "./tools/trash.js";

export const SERVER_NAME = "tunarr-mcp";
export const SERVER_VERSION = "1.0.0";

/**
 * Server-level instructions sent to MCP clients during initialization.
 * Describes the Tunarr domain model and how its entities relate, so agents
 * can plan multi-tool workflows without trial and error.
 */
export const SERVER_INSTRUCTIONS = `
Tunarr is a self-hosted IPTV server that turns media libraries into linear TV
channels. How the entities relate:

- Media sources (Plex, Jellyfin, Emby, or local paths) are the origin of all
  content. Programs are mirrored from media sources and addressed either by
  their Tunarr-internal UUID or by an external ID (IMDb "tt...", "tmdb:123").
- Channels are the primary entity. Each channel has a schedule/lineup built
  from programs, custom shows, filler lists, or smart collections.
- Custom shows aggregate programs across media sources into one user-defined
  show. Filler lists are named pools of programs used to pad gaps between
  scheduled items (a channel references them via its fillerCollections
  configuration). Smart collections are keyword/filter-based dynamic program
  groupings that can be used wherever a lineup source is needed.
- The guide (EPG, exposed as XMLTV) is generated from channel schedules; after
  changing lineups, a guide refresh task may be required (list_tasks, then
  run_task).
- Sessions are live viewers/stream connections per channel; streaming tools
  expose M3U playlists, the XMLTV guide URL, and per-channel stream URLs for
  players such as VLC or Kodi.
- Deleted programs move to the trash before permanent cleanup; the trash tools
  (list_trash, get_trash_status, clear_trash) let you inspect it and, only when
  explicitly asked, empty it.

Typical flows:
- Discover content: list_media_sources -> search_shows / lookup_program /
  lookup_by_external_id / batch_lookup_programs.
- Build a channel: use create_channel_from_show (single call — resolves show, creates channel, populates lineup). Use includeAllSeasons=true to add every season, or seasonId for a specific one. Optionally set groupTitle and guideFlexTitle.
- Extend a channel: use add_show_to_channel to append a show's episodes without disturbing existing content. Same season control options.
- Maintain: list_tasks + run_task for guide refreshes and metadata updates.

Safety: tools named create_/update_/scan_/run_ modify Tunarr state; tools
named delete_ permanently remove data. Three tools are destructive and
irreversible — clear_channel_schedule (wipes a channel's schedule),
clear_trash (permanently deletes all trashed programs), and
clear_channels_m3u_cache (invalidates the shared playlist cache) — confirm
with the user before calling them. Read-only tools never modify state.
All IDs are opaque strings; fetch them with the corresponding list_/get_
tools first. Responses are returned as JSON (or raw M3U/XMLTV text for
playlist tools).

Semantic tools (recommended entry points):
- create_channel_from_show(channelName, showId, { includeAllSeasons?, seasonId?, lineUp?, groupTitle?, guideFlexTitle? }) — one-call channel creation
- add_show_to_channel(channelId, showId, { includeAllSeasons?, seasonId?, lineUp? }) — append a show to an existing channel
- list_show_seasons(showId) — discover available seasons with UUIDs
- search_shows(query, { mediaSourceId?, limit? }) — find shows by title/keyword
- list_transcode_configs() — see available encoding configs for channel creation
`.trim();

export interface TunarrMcpServerHandle {
  server: McpServer;
  client: TunarrClient;
}

// ──────────────────────────────────────────────────────
// Category definitions (used by tool-discovery)
// ──────────────────────────────────────────────────────

const CATEGORIES: CategoryDef[] = [
  {
    name: "channels",
    description: "Create and manage TV channels — lineups, schedules, fillers, and programming.",
    register: registerChannelsTools,
    tools: [
      "list_channels",
      "get_channel",
      "create_channel",
      "update_channel",
      "delete_channel",
      "get_channel_schedule",
      "get_channel_programs",
      "get_channel_lineup",
      "get_channel_now_playing",
      "get_channel_programming",
      "get_channel_fallbacks",
      "get_channel_native_playback",
      "list_channel_lineups",
      "add_program_to_channel",
      "add_schedule_slot",
      "add_schedule_time_slot",
      "bulk_add_fillers",
      "clear_channel_schedule",
    ],
  },
  {
    name: "media_sources",
    description: "Connect and manage Plex, Jellyfin, and Emby libraries as Tunarr media sources.",
    register: registerMediaSourcesTools,
    tools: [
      "list_media_sources",
      "get_media_source",
      "create_media_source",
      "update_media_source",
      "delete_media_source",
      "scan_media_source",
      "get_media_source_status",
      "list_source_libraries",
      "get_library_status",
      "get_media_library",
      "list_library_programs",
      "plex_libraries",
      "plex_item_children",
      "plex_collections",
      "plex_playlists",
      "plex_user_playlists",
      "plex_search",
      "plex_filters",
      "plex_tags",
      "jellyfin_library_genres",
      "jellyfin_library_items",
      "jellyfin_user_libraries",
      "emby_library_items",
      "emby_user_libraries",
      "add_library_to_source",
    ],
  },
  {
    name: "programs",
    description: "Search, look up, and inspect TV shows, episodes, seasons, and program metadata.",
    register: registerProgramsTools,
    tools: [
      "lookup_program",
      "lookup_by_external_id",
      "get_program_children",
      "batch_lookup_programs",
      "get_show_details",
      "get_season_details",
      "list_show_seasons",
      "get_program_grouping",
      "batch_lookup_program_groupings",
      "get_program_facets",
      "search_programs",
      "get_program_artwork",
      "get_program_descendants",
      "get_program_external_link",
      "get_program_stream_details",
      "get_credit",
      "get_credit_artwork",
    ],
  },
  {
    name: "custom_shows",
    description: "Create and manage custom shows that aggregate programs across media sources.",
    register: registerCustomShowsTools,
    tools: [
      "list_custom_shows",
      "get_custom_show",
      "create_custom_show",
      "update_custom_show",
      "delete_custom_show",
      "list_custom_show_programs",
    ],
  },
  {
    name: "filler_lists",
    description: "Manage named pools of programs used to fill scheduling gaps (commercials, interstitials).",
    register: registerFillerListsTools,
    tools: [
      "list_filler_lists",
      "get_filler_list",
      "create_filler_list",
      "update_filler_list",
      "delete_filler_list",
      "list_filler_list_programs",
    ],
  },
  {
    name: "smart_collections",
    description: "Create keyword/filter-based dynamic program groupings for flexible channel content.",
    register: registerSmartCollectionsTools,
    tools: [
      "list_smart_collections",
      "get_smart_collection",
      "create_smart_collection",
      "update_smart_collection",
      "delete_smart_collection",
    ],
  },
  {
    name: "settings",
    description: "Configure Tunarr system settings — FFmpeg, HDHomeRun, Plex, XMLTV, and transcode configs.",
    register: registerSettingsTools,
    tools: [
      "get_settings",
      "update_ffmpeg_settings",
      "update_hdhr_settings",
      "update_plex_settings",
      "update_xmltv_settings",
      "get_transcode_configs",
      "create_transcode_config",
      "update_transcode_config",
    ],
  },
  {
    name: "sessions",
    description: "Inspect and manage active streaming sessions and viewers per channel.",
    register: registerSessionsTools,
    tools: ["list_sessions", "get_channel_sessions", "delete_channel_sessions"],
  },
  {
    name: "guide",
    description: "View EPG/XMLTV guide status, channels, and last refresh times.",
    register: registerGuideTools,
    tools: [
      "get_guide_status",
      "list_guide_channels",
      "get_guide_channel",
      "get_xmltv_last_refresh",
      "get_guide_debug",
    ],
  },
  {
    name: "streaming",
    description: "Access M3U playlists, XMLTV guide URLs, per-channel streams, and ETV playout diagnostics.",
    register: registerStreamingTools,
    tools: [
      "get_m3u_playlist",
      "get_xmltv_playlist",
      "get_channel_stream_url",
      "get_channel_stream",
      "get_channel_m3u8",
      "get_channel_ts",
      "get_channel_item_stream",
      "get_ffmpeg_playlist",
      "get_etv_channel_diagnostics",
      "get_etv_playout_item",
      "get_etv_transcode_compatibility",
      "clear_channels_m3u_cache",
    ],
  },
  {
    name: "system",
    description: "System health, version info, FFmpeg encoders, background tasks, and diagnostics.",
    register: registerSystemTools,
    tools: ["get_system_health", "get_version", "get_ffmpeg_info", "list_tasks", "run_task", "get_system_state"],
  },
  {
    name: "trash",
    description: "Manage the program trash — list deleted items, check status, and permanently clear.",
    register: registerTrashTools,
    tools: ["list_trash", "get_trash_status", "clear_trash"],
  },
  {
    name: "semantic",
    description: "High-level semantic operations — create channels from shows, search shows, list seasons.",
    register: registerSemanticTools,
    tools: [
      "create_channel_from_show",
      "add_show_to_channel",
      "get_episode_list",
      "search_shows",
      "list_transcode_configs",
    ],
  },
];

// ──────────────────────────────────────────────────────
// Core tool registration (deferred mode only)
// ──────────────────────────────────────────────────────

/** Register only the core tools that the LLM needs immediately. */
function registerCoreTools(server: McpServer, client: TunarrClient): void {
  // Semantic core entry points (subset of semantic.ts)
  server.registerTool(
    "create_channel_from_show",
    {
      description:
        "Create a TV channel backed by a show and attach its episodes as the channel's lineup in a single call. Pass a show UUID (get it via list_show_seasons or search_shows) and a channel name. By default adds the first season; use `includeAllSeasons` to add every season, or `seasonId` for a specific season. Returns the created channel, resolved show info, and the new channel id.",
      annotations: { readOnlyHint: false },
      inputSchema: {
        channelName: z.string().describe("The name of the channel to create"),
        showId: z.string().describe("Show UUID — get it via list_show_seasons(showId) or search_shows(query). Do not pass a title string; the API requires a UUID."),
        channelId: z.string().optional().describe("Channel UUID to create; a random id is generated when omitted"),
        channelNumber: z.number().optional().describe("Channel number in the guide (defaults to 0)"),
        groupTitle: z.string().optional().describe("Group title for organizing channels in the guide (defaults to channelName)"),
        guideFlexTitle: z.string().optional().describe("Guide flex title shown during flex time gaps"),
        transcodeConfigId: z.string().optional().describe("Transcode config to use; defaults to the first available config"),
        lineUp: z
          .enum(["ordered", "chronological", "random", "next"])
          .optional()
          .describe("Order in which episodes are placed in the lineup (default: ordered)"),
        seasonId: z.string().optional().describe("Specific season UUID to add; mutually exclusive with includeAllSeasons"),
        includeAllSeasons: z.boolean().optional().describe("Add every season of the show (overrides seasonId)"),
      },
    },
    async (args: Record<string, unknown>) => {
      const result = await client.createChannelFromShow(
        (args.channelId as string) ?? "",
        args.channelName as string,
        args.showId as string,
        {
          channelNumber: args.channelNumber as number | undefined,
          transcodeConfigId: args.transcodeConfigId as string | undefined,
          lineUp: (args.lineUp as "ordered" | "chronological" | "random" | "next") ?? undefined,
          seasonId: args.seasonId as string | undefined,
          includeAllSeasons: args.includeAllSeasons as boolean | undefined,
          groupTitle: args.groupTitle as string | undefined,
          guideFlexTitle: args.guideFlexTitle as string | undefined,
        },
      );
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                createdChannel: result.createdChannel,
                resolvedShow: result.resolvedShow,
                channelId: result.channelId,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerTool(
    "add_show_to_channel",
    {
      description:
        "Attach a show's episodes to an existing channel without disturbing its current lineup. By default adds the first season; use `includeAllSeasons` to add every season, or `seasonId` for a specific season. Pass the target channel id and a show UUID (get it via list_show_seasons or search_shows). Returns the attached lineup result and resolved show info.",
      annotations: { readOnlyHint: false },
      inputSchema: {
        channelId: z.string().describe("The channel id to attach the show to"),
        showId: z.string().describe("Show UUID — get it via list_show_seasons(showId) or search_shows(query). Do not pass a title string; the API requires a UUID."),
        lineUp: z
          .enum(["ordered", "chronological", "random", "next"])
          .optional()
          .describe("Order in which episodes are placed in the lineup (default: ordered)"),
        seasonId: z.string().optional().describe("Specific season UUID to add; mutually exclusive with includeAllSeasons"),
        includeAllSeasons: z.boolean().optional().describe("Add every season of the show (overrides seasonId)"),
      },
    },
    async (args: Record<string, unknown>) => {
      const result = await client.addShowToChannel(
        args.channelId as string,
        args.showId as string,
        {
          lineUp: (args.lineUp as "ordered" | "chronological" | "random" | "next") ?? undefined,
          seasonId: args.seasonId as string | undefined,
          includeAllSeasons: args.includeAllSeasons as boolean | undefined,
        },
      );
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                attached: result.attached,
                resolvedShow: result.resolvedShow,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerTool(
    "search_shows",
    {
      description:
        "Search for TV shows by title or keyword. Unlike the generic search_programs tool, this is optimized for show discovery and returns only show-type results with their titles, IDs, and external identifiers (TMDb, IMDb, TVDb). Pass a query string to find shows; use mediaSourceId to restrict to a specific library.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        query: z.string().describe("Search query — a show title or keyword, e.g. 'Addams Family'"),
        mediaSourceId: z.string().optional().describe("Only search within this media source (get IDs via list_media_sources)"),
        limit: z.number().int().min(1).max(50).optional().describe("Maximum results to return (default: 10)"),
      },
    },
    async (args: Record<string, unknown>) => {
      const raw = await client.searchPrograms({
        query: { query: args.query as string },
        mediaSourceId: args.mediaSourceId as string | undefined,
        page: 1,  // Tunarr API bug: page 0 always returns [] even when hits exist
        limit: (args.limit as number) ?? 10,
        expandParents: true,
      });
      // The API returns a paginated object; extract the items array.
      // Handle both { results: [...] } and raw array responses.
      const items = Array.isArray(raw)
        ? raw
        : (raw as Record<string, unknown>)?.results ?? [];
      const shows = (items as Record<string, unknown>[])
        .filter((r) => (r.type as string) === "show")
        .map((r) => ({
          id: (r.uuid as string) ?? "",
          title: (r.title as string) ?? "",
          type: (r.type as string) ?? "",
          year: (r.year as number) ?? 0,
          externalId: (r.externalId as string) ?? "",
        })) ?? [];
      return {
        content: [{ type: "text", text: JSON.stringify(shows, null, 2) }],
      };
    },
  );

  // Programs core tool
  server.registerTool(
    "list_show_seasons",
    {
      description:
        "List all seasons of a TV show with their IDs. Pass a show UUID (get it via search_shows) to get its available seasons. Required before adding specific seasons to channels via create_channel_from_show or add_show_to_channel.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        showId: z.string().describe("Show UUID — get it via search_shows(query). Do not pass a title string; the API requires a UUID."),
      },
    },
    async ({ showId }: Record<string, unknown>) => {
      const seasons = await client.listShowSeasonsSummary(showId as string);
      return {
        content: [{ type: "text", text: JSON.stringify(seasons, null, 2) }],
      };
    },
  );

  // System core tool
  server.registerTool(
    "list_tasks",
    {
      description:
        "List the background tasks available in Tunarr, including guide refreshes, metadata updates, and maintenance operations. Use this to obtain the task IDs required by run_task, for example to refresh the guide after changing channel lineups. This is a read-only lookup that returns the array of tasks and their details as JSON.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      const tasks = await client.listTasks();
      return {
        content: [{ type: "text", text: JSON.stringify(tasks, null, 2) }],
      };
    },
  );

  // Channels core tool
  server.registerTool(
    "list_channels",
    {
      description:
        "List all TV channels configured in Tunarr. This is the first tool to call whenever you need channel IDs or UUIDs — every other channel tool requires an ID obtained from this list (or from get_channel). Call it before any read tool (get_channel, get_channel_schedule, get_channel_programming) and before any write tool (create_channel, update_channel, delete_channel, add_program_to_channel, add_schedule_slot, clear_channel_schedule, bulk_add_fillers). This is a read-only lookup and returns the full array of channel objects as JSON.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      const channels = await client.getChannels();
      return {
        content: [{ type: "text", text: JSON.stringify(channels, null, 2) }],
      };
    },
  );
}

// ──────────────────────────────────────────────────────
// Server factory
// ──────────────────────────────────────────────────────

/**
 * Build a fully configured MCP server that is not yet connected to any transport.
 * Shared by the stdio entry point (src/index.ts) and the Streamable HTTP server
 * (src/http.ts), which creates one instance per MCP session.
 *
 * In deferred mode (TUNARR_MCP_MODE=deferred, default), only core tools + meta-tools
 * are registered at connect time (~2-3k tokens). Other categories load on demand via
 * search_tools() and enable_tools().
 *
 * In all mode (TUNARR_MCP_MODE=all), every tool is registered immediately (~20-35k tokens,
 * same as before the change).
 */
export function createTunarrMcpServer(
  config: TunarrMcpConfig,
  options: { name?: string; version?: string } = {},
): TunarrMcpServerHandle {
  const client = new TunarrClient({
    baseUrl: config.tunarrUrl,
    apiKey: config.apiKey,
  });

  const server = new McpServer(
    { name: options.name ?? SERVER_NAME, version: options.version ?? SERVER_VERSION },
    { instructions: SERVER_INSTRUCTIONS },
  );

  if (config.mcpMode === "all") {
    // Legacy mode: register everything immediately
    registerAllTools(server, client, CATEGORIES);
  } else {
    // Deferred mode: core tools + meta-tools only
    registerDiscoveryTools(server, client, CATEGORIES, registerCoreTools);
  }

  return { server, client };
}
