/**
 * Project Types
 *
 * Projects are workspace-scoped collections that group sessions, working directory,
 * and shared assets/context for a body of work. Modeled after Codex/Cowork Projects.
 *
 * File structure:
 * {workspaceRootPath}/projects/{projectSlug}/
 *   ├── config.json   - Project settings
 *   └── assets/       - Uploaded files (PDFs, images, text)
 */

/**
 * One Kanban column in a project's custom board layout.
 *
 * When a project defines `kanbanColumns`, that array is the *full ordered set*
 * of board columns for the single-project view. Each column carries a stable
 * `id` (reused as the persisted `kanbanColumn` placement value on sessions) and
 * a user-authored `name` (not translated, like the project name itself).
 */
export interface KanbanColumnDef {
  /** Stable slug, generated once and never reused after delete. The built-in seed reuses 'todo' | 'in-progress' | 'done' so existing placement survives the first customization. */
  id: string;
  /** User-facing label, shown verbatim (no i18n — user-authored). */
  name: string;
  /** Status auto-applied when a card is dropped here (per-project; replaces the global drop-status atom in project views). */
  dropStatusId?: string;
  /** Optional header accent (hex, e.g. "#6366f1"). */
  color?: string;
}

/**
 * Main project configuration (stored in config.json)
 */
export interface ProjectConfig {
  id: string;
  slug: string;
  name: string;
  /** Short description shown in lists/detail header */
  description?: string;
  /** Absolute path bound to this project; new sessions inherit it when not overridden */
  workingDirectory?: string;
  /** Free-form text injected into the system prompt as project context */
  details?: string;
  /** Optional color theme ID for project-branded UI */
  colorTheme?: string;
  /** Optional accent color (hex, e.g. "#6366f1") shown on bound sessions in the SessionList */
  color?: string;
  createdAt: number;
  updatedAt: number;
  /** Set when project is archived (hidden from sidebar but kept on disk) */
  archivedAt?: number;
  /** User opt-in for on-demand PRO search of project conversation logs. No prompt injection. */
  historySearchEnabled?: boolean;
  /** Per-project Kanban columns. Absent → the board uses the default 3 columns. */
  kanbanColumns?: KanbanColumnDef[];
  /** Virtual project-tree group id (L1 root directory or nested subgroup). Null/absent = standalone top-level project. */
  groupId?: string | null;
  /** Manual sort order within its parent group (or top-level root). */
  sortOrder?: number;
  /** Whether the project is pinned to the top of its directory navigator. */
  pinned?: boolean;
  /** Whether the project is starred/favorited. */
  starred?: boolean;
}

/**
 * Virtual project directory group (stored in {workspaceRootPath}/projects/groups.json).
 *
 * Groups only organize projects visually in the UI. Project directories on disk
 * always stay flat under {workspaceRootPath}/projects/{projectSlug}/.
 */
export interface ProjectGroup {
  id: string;
  name: string;
  /** Parent group ID, or null/undefined for a top-level root directory (Level 1 in left sidebar). */
  parentId?: string | null;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * Workspace-scoped project tree metadata (stored in {workspaceRootPath}/projects/groups.json).
 */
export interface ProjectTreeMetadata {
  version: 1;
  groups: ProjectGroup[];
  /** Ordered list of session IDs pinned to the top of the navigator. */
  pinnedSessionIds: string[];
  /** Ordered list of session IDs marked as favorite/starred. */
  starredSessionIds: string[];
}

export interface CreateProjectGroupInput {
  name: string;
  parentId?: string | null;
}

export interface UpdateProjectGroupPatch {
  name?: string;
  parentId?: string | null;
  sortOrder?: number;
}

export interface ProjectTreeReorderItem {
  kind: 'group' | 'project';
  id: string;
  /** Target parent group ID (null = top-level root directory or standalone project). */
  parentId: string | null;
  sortOrder: number;
}

/** Maximum nesting depth for virtual project directory groups (L1 root -> L2 subgroup -> L3 subgroup). */
export const MAX_PROJECT_GROUP_DEPTH = 3;

/**
 * Project asset (resolved at read time from the assets folder)
 */
export interface ProjectAsset {
  filename: string;
  sizeBytes: number;
  mimeType: string;
  uploadedAt: number;
  /** Absolute path on disk; resolved at read time, never persisted in config */
  absolutePath: string;
}

/**
 * Project creation input (without auto-generated fields)
 */
export interface CreateProjectInput {
  name: string;
  description?: string;
  /** Absolute folder. Required: a project cannot be created without one. */
  workingDirectory: string;
  details?: string;
  colorTheme?: string;
  color?: string;
  /** Optional initial virtual directory group ID. */
  groupId?: string | null;
}

/**
 * Fully loaded project (config + folder paths)
 */
export interface LoadedProject {
  config: ProjectConfig;
  /** Absolute path to project folder */
  folderPath: string;
  /** Absolute path to project assets folder */
  assetsPath: string;
  /** Absolute path to workspace folder */
  workspaceRootPath: string;
  /** Workspace this project belongs to (derived from basename of workspaceRootPath) */
  workspaceId: string;
}

/**
 * Project context shape used for system-prompt injection.
 * Decoupled from ProjectConfig so prompt builders can be tested in isolation.
 */
export interface ProjectPromptContext {
  name: string;
  description?: string;
  details?: string;
  assetsPath: string;
  /** Lightweight manifest of reference files (newest-first); bodies are read on-demand. */
  assets: { filename: string; mimeType: string; sizeBytes: number }[];
  /** Absolute path to MEMORY.md when this session opted into shared project memory. */
  memoryPath?: string;
  /** MEMORY.md content, already capped by loadProjectMemory. */
  memoryContent?: string;
}
