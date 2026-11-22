/**
 * Deferred tool registration: category registry, tool summaries, and meta-tools.
 *
 * When TUNARR_MCP_MODE=deferred (default), only core tools + these meta-tools are
 * registered at connect time. The LLM discovers other categories via search_tools()
 * and activates them with enable_tools().
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { TunarrClient } from "../client.js";
import { z } from "zod";

// ──────────────────────────────────────────────────────
// Type definitions
// ──────────────────────────────────────────────────────

export type RegisterFn = (server: McpServer, client: TunarrClient) => void;

export interface CategoryDef {
  name: string;
  description: string;
  register: RegisterFn;
  tools: string[];
}

export interface ToolCard {
  name: string;
  summary: string;
  category: string;
  args_brief: string;
}

// ──────────────────────────────────────────────────────
// Core tools — always registered, even in deferred mode
// ──────────────────────────────────────────────────────

export const CORE_TOOLS = new Set([
  // semantic (core entry points)
  "create_channel_from_show",
  "add_show_to_channel",
  "list_show_seasons",
  "search_shows",
  // system (diagnostics + tasks)
  "list_tasks",
  // channels (lookup — needed for most workflows)
  "list_channels",
]);

// ──────────────────────────────────────────────────────
// Tool summaries — one-line descriptions for search results
// ──────────────────────────────────────────────────────

const TOOL_SUMMARIES: Record<string, string> = {
  // channels (18)
  list_channels: "List all configured TV channels and their IDs",
  get_channel: "Get full configuration of a single channel by ID",
  create_channel: "Create a new TV channel in Tunarr",
  update_channel: "Update a channel's name, number, or group title",
  delete_channel: "Permanently delete a channel and all its data",
  get_channel_schedule: "Get the time-slot schedule configuration for a channel",
  get_channel_programs: "List all programs in a channel's lineup source",
  get_channel_lineup: "Get the compiled ordered sequence of program slots a channel plays",
  get_channel_now_playing: "See what is currently playing on a channel right now",
  get_channel_programming: "Get full programming + schedule config for a channel",
  get_channel_fallbacks: "Get fallback programs that play during flex gaps",
  get_channel_native_playback: "Get native playback/stream info for a channel",
  list_channel_lineups: "List compiled lineups across all channels at once",
  add_program_to_channel: "Add shows, seasons, or episodes to a channel's lineup",
  add_schedule_slot: "Add a scheduling slot (random/weighted rotation) to a channel",
  add_schedule_time_slot: "Add a fixed time-of-day schedule entry to a channel",
  bulk_add_fillers: "Attach filler lists to multiple channels at once",
  clear_channel_schedule: "Permanently remove all schedule slots from a channel",

  // media_sources (25)
  list_media_sources: "List all configured media sources (Plex, Jellyfin, Emby)",
  get_media_source: "Get details of a single media source by ID",
  create_media_source: "Create a new media source connection",
  update_media_source: "Update credentials or settings of a media source",
  delete_media_source: "Permanently remove a media source",
  scan_media_source: "Scan a media source for new or changed content",
  get_media_source_status: "Check the sync/status health of a media source",
  list_source_libraries: "List libraries available within a media source",
  get_library_status: "Get sync status of a specific library",
  get_media_library: "Get full details of a media source library",
  list_library_programs: "List all programs in a media library",
  plex_libraries: "List all Plex libraries on the server",
  plex_item_children: "Get child items (episodes, seasons) under a Plex item",
  plex_collections: "List Plex collections/playlists",
  plex_playlists: "List Plex playlists",
  plex_user_playlists: "List user-defined Plex playlists",
  plex_search: "Search content within a Plex library",
  plex_filters: "Get available filter options for Plex search",
  plex_tags: "List Plex tag categories",
  jellyfin_library_genres: "List genres in a Jellyfin library",
  jellyfin_library_items: "Browse items in a Jellyfin library",
  jellyfin_user_libraries: "List all Jellyfin user libraries",
  emby_library_items: "Browse items in an Emby library",
  emby_user_libraries: "List all Emby user libraries",
  add_library_to_source: "Add a specific library to an existing media source",

  // programs (17)
  lookup_program: "Look up a program by its Tunarr UUID",
  lookup_by_external_id: "Find a program by external ID (IMDb, TMDb, TVDb)",
  get_program_children: "Get child items (episodes/seasons) of a show or movie",
  batch_lookup_programs: "Look up multiple programs by UUID in one call",
  get_show_details: "Get detailed metadata for a TV show",
  get_season_details: "Get metadata and episode list for a season",
  list_show_seasons: "List all seasons of a show with their IDs",
  get_program_grouping: "Get grouping info (series, collection) for a program",
  batch_lookup_program_groupings: "Look up groupings for multiple programs at once",
  get_program_facets: "Get faceted metadata (genres, tags, ratings) for a program",
  search_programs: "Search all programs across media sources by keyword",
  get_program_artwork: "Get poster/backdrop artwork URLs for a program",
  get_program_descendants: "Get all descendants (seasons, episodes) of a show",
  get_program_external_link: "Get external links (TMDb, IMDb pages) for a program",
  get_program_stream_details: "Get streaming/encoding details for a program",
  get_credit: "Get cast/crew credit info for a program",
  get_credit_artwork: "Get headshot artwork for a cast/crew member",

  // custom_shows (6)
  list_custom_shows: "List all user-created custom shows",
  get_custom_show: "Get details of a single custom show",
  create_custom_show: "Create a new custom show aggregating programs",
  update_custom_show: "Update the name or programs in a custom show",
  delete_custom_show: "Permanently delete a custom show",
  list_custom_show_programs: "List all programs in a custom show",

  // filler_lists (6)
  list_filler_lists: "List all named filler program pools",
  get_filler_list: "Get details of a single filler list",
  create_filler_list: "Create a new filler list to fill scheduling gaps",
  update_filler_list: "Update the programs in a filler list",
  delete_filler_list: "Permanently delete a filler list",
  list_filler_list_programs: "List all programs in a filler list",

  // smart_collections (5)
  list_smart_collections: "List all smart collections (dynamic program groupings)",
  get_smart_collection: "Get details of a single smart collection",
  create_smart_collection: "Create a keyword-based dynamic program collection",
  update_smart_collection: "Update the filter criteria of a smart collection",
  delete_smart_collection: "Permanently delete a smart collection",

  // settings (8)
  get_settings: "Get all Tunarr system settings",
  update_ffmpeg_settings: "Update FFmpeg encoding configuration",
  update_hdhr_settings: "Update HDHomeRun tuner/EPG settings",
  update_plex_settings: "Update Plex integration settings",
  update_xmltv_settings: "Update XMLTV guide generation settings",
  get_transcode_configs: "List all transcode configurations for channels",
  create_transcode_config: "Create a new transcode/encoding configuration",
  update_transcode_config: "Update an existing transcode configuration",

  // sessions (3)
  list_sessions: "List all active streaming sessions across channels",
  get_channel_sessions: "List active sessions on a specific channel",
  delete_channel_sessions: "Force-disconnect all viewers on a channel",

  // guide (5)
  get_guide_status: "Check the health and generation status of the EPG/XMLTV guide",
  list_guide_channels: "List all channels in the generated guide",
  get_guide_channel: "Get guide entry details for a specific channel",
  get_xmltv_last_refresh: "Get the timestamp of the last XMLTV guide refresh",
  get_guide_debug: "Get debug info about guide generation issues",

  // streaming (12)
  get_m3u_playlist: "Get the shared M3U playlist URL for all channels",
  get_xmltv_playlist: "Get the XMLTV guide URL",
  get_channel_stream_url: "Get a streamable URL for a channel",
  get_channel_stream: "Stream a channel directly (proxy)",
  get_channel_m3u8: "Get the M3U8 playlist for a specific channel",
  get_channel_ts: "Stream TS segments for a channel",
  get_channel_item_stream: "Stream a specific program/item within a channel",
  get_ffmpeg_playlist: "Get an FFmpeg-compatible playlist for a channel",
  get_etv_channel_diagnostics: "Get detailed diagnostics for a channel's ETV stream",
  get_etv_playout_item: "Get details of a specific playout item in ETV",
  get_etv_transcode_compatibility: "Check transcode compatibility for a channel",
  clear_channels_m3u_cache: "Invalidate the shared M3U playlist cache",

  // system (6) — some overlap with core tools below
  get_system_health: "Get overall system health status for all subsystems",
  get_version: "Get Tunarr, FFmpeg, and Node.js version info",
  get_ffmpeg_info: "List available FFmpeg encoders and hardware acceleration support",
  list_tasks: "List background tasks (guide refresh, metadata updates) with their IDs",
  run_task: "Manually trigger a background task by its ID",
  get_system_state: "Get a comprehensive system state snapshot (memory, processes, config)",

  // trash (3)
  list_trash: "List programs currently in the trash",
  get_trash_status: "Get trash size and item count",
  clear_trash: "Permanently delete all trashed programs",

  // semantic (5) — also core tools below
  create_channel_from_show: "One-call channel creation from a show with seasons",
  add_show_to_channel: "Append a show's episodes to an existing channel",
  get_episode_list: "List episodes for a show or specific season",
  search_shows: "Search for TV shows by title or keyword",
  list_transcode_configs: "List available transcode configurations for channel creation",
};

// ──────────────────────────────────────────────────────
// Internal state: tracks which categories have been enabled
// ──────────────────────────────────────────────────────

const enabledCategories = new Set<string>();

/** @returns Whether the given category has been enabled. */
export function isCategoryEnabled(category: string): boolean {
  return enabledCategories.has(category);
}

/** Get all registered categories. */
export function getAllCategories(): CategoryDef[] {
  return [..._categories.values()];
}

// Categories are populated by registerDiscoveryTools (called from server.ts)
const _categories = new Map<string, CategoryDef>();

function addCategory(cat: CategoryDef): void {
  _categories.set(cat.name, cat);
}

/** @returns the category definition for a name, or undefined. */
function getCategory(name: string): CategoryDef | undefined {
  return _categories.get(name);
}

// ──────────────────────────────────────────────────────
// Helper functions
// ──────────────────────────────────────────────────────

/** Build a compact "tool card" for search results. */
function makeToolCard(toolName: string, category: string): ToolCard {
  const summary = TOOL_SUMMARIES[toolName] ?? "No description available";
  return { name: toolName, summary, category, args_brief: "" };
}

/** Search across all tool names and summaries. */
function searchAllTools(query: string): ToolCard[] {
  const lower = query.toLowerCase();
  const results: ToolCard[] = [];

  for (const [toolName, summary] of Object.entries(TOOL_SUMMARIES)) {
    if (
      toolName.toLowerCase().includes(lower) ||
      summary.toLowerCase().includes(lower)
    ) {
      let category = "unknown";
      for (const cat of _categories.values()) {
        if (cat.tools.includes(toolName)) {
          category = cat.name;
          break;
        }
      }
      results.push(makeToolCard(toolName, category));
    }
  }

  return results;
}

// ──────────────────────────────────────────────────────
// Internal: enable a category on the server
// ──────────────────────────────────────────────────────

function enableCategoryInternal(
  categoryName: string,
  server: McpServer,
  client: TunarrClient,
): void {
  const cat = getCategory(categoryName);
  if (!cat) return;
  if (enabledCategories.has(categoryName)) return; // idempotent
  cat.register(server, client);
  enabledCategories.add(categoryName);
}

// ──────────────────────────────────────────────────────
// Public: register meta-tools and optionally core tools
// ──────────────────────────────────────────────────────

/**
 * Register the meta-tools (search_tools, enable_tools, list_categories).
 * Optionally also registers core tools immediately.
 * Call this from createTunarrMcpServer during startup.
 */
export function registerDiscoveryTools(
  server: McpServer,
  client: TunarrClient,
  categories: CategoryDef[],
  registerCoreTools?: RegisterFn,
): void {
  // Populate the category registry
  for (const cat of categories) {
    addCategory(cat);
  }

  // Register core tools if provided
  if (registerCoreTools) {
    registerCoreTools(server, client);
  }

  // ── search_tools ────────────────────────────────────────
  server.registerTool(
    "search_tools",
    {
      description:
        "Search across all available tools by keyword or regex. Returns matching tool cards with name, summary, category, and brief args. Use this to discover tools when you need functionality not immediately visible in your tool list.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        query: z.string().describe("Keyword or regex to search tool names and summaries (e.g. 'filler', 'channel', 'plex')"),
      },
    },
    async ({ query }) => {
      const results = searchAllTools(query);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                mode: "deferred",
                total_matches: results.length,
                tools: results,
                hint: results.length > 0
                  ? `Found ${results.length} matching tool(s). Use enable_tools with a category name or tool names to activate them.`
                  : "No tools matched. Try broader keywords or check spelling.",
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  // ── enable_tools ────────────────────────────────────────
  server.registerTool(
    "enable_tools",
    {
      description:
        "Enable a category of tools or specific tool names, making them available for use. Pass a single category name (e.g. 'channels', 'filler_lists') or a comma-separated list of tool names. Once enabled, those tools remain active for the rest of the session. Idempotent — calling again has no effect.",
      annotations: { readOnlyHint: false },
      inputSchema: {
        targets: z.array(z.string()).describe("Category names (e.g. 'channels') or individual tool names (e.g. 'list_channels,create_channel')"),
      },
    },
    async ({ targets }) => {
      const enabled: string[] = [];
      const alreadyEnabled: string[] = [];
      const notFound: string[] = [];

      for (const target of targets) {
        const trimmed = target.trim();
        // Check if it's a category name
        const cat = getCategory(trimmed);
        if (cat) {
          if (enabledCategories.has(trimmed)) {
            alreadyEnabled.push(trimmed);
          } else {
            enableCategoryInternal(trimmed, server, client);
            enabled.push(trimmed);
          }
          continue;
        }

        // Check if it's a tool name — find its category and enable that category
        let toolCategory: string | null = null;
        for (const [catName, catDef] of _categories.entries()) {
          if (catDef.tools.includes(trimmed)) {
            toolCategory = catName;
            break;
          }
        }

        if (toolCategory) {
          if (enabledCategories.has(toolCategory)) {
            alreadyEnabled.push(trimmed);
          } else {
            enableCategoryInternal(toolCategory, server, client);
            enabled.push(`${trimmed} (via category '${toolCategory}')`);
          }
        } else {
          notFound.push(trimmed);
        }
      }

      const result: Record<string, string[]> = {};
      if (enabled.length > 0) result.enabled = enabled;
      if (alreadyEnabled.length > 0) result.already_enabled = alreadyEnabled;
      if (notFound.length > 0) result.not_found = notFound;

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                mode: "deferred",
                enabled_categories: [...enabledCategories],
                ...result,
                hint: enabled.length > 0
                  ? "Tools are now available. They will persist for the rest of this session."
                  : notFound.length > 0
                    ? `Could not find: ${notFound.join(", ")}. Use search_tools to discover valid names.`
                    : "All targets were already enabled.",
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  // ── list_categories (bonus meta-tool) ───────────────────
  server.registerTool(
    "list_categories",
    {
      description:
        "List all available tool categories with their descriptions and the number of tools in each. Use this to get an overview of what's available before searching or enabling.",
      annotations: { readOnlyHint: true },
      inputSchema: {},
    },
    async () => {
      const categories = [..._categories.values()].map((cat) => ({
        name: cat.name,
        description: cat.description,
        tool_count: cat.tools.length,
        enabled: isCategoryEnabled(cat.name),
        tools: cat.tools,
      }));

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                mode: "deferred",
                total_categories: categories.length,
                total_tools: categories.reduce((sum, c) => sum + c.tool_count, 0),
                enabled_count: categories.filter((c) => c.enabled).length,
                categories,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );
}

/**
 * Register all tools immediately (used when TUNARR_MCP_MODE=all).
 * Calls every registerXTools function.
 */
export function registerAllTools(
  server: McpServer,
  client: TunarrClient,
  categories: CategoryDef[],
): void {
  for (const cat of categories) {
    enabledCategories.add(cat.name);
    cat.register(server, client);
  }
}
