/**
 * Projects Module
 *
 * Public exports for project management.
 */

export type {
  ProjectConfig,
  ProjectAsset,
  CreateProjectInput,
  LoadedProject,
  ProjectPromptContext,
  ProjectGroup,
  ProjectTreeMetadata,
  CreateProjectGroupInput,
  UpdateProjectGroupPatch,
  ProjectTreeReorderItem,
} from './types.ts';

export { MAX_PROJECT_GROUP_DEPTH } from './types.ts';

export {
  PROJECT_GROUPS_FILENAME,
  getProjectGroupsPath,
  createEmptyProjectTreeMetadata,
  getProjectGroupDepth,
  isProjectGroupDescendant,
  getProjectGroupSubtreeHeight,
  validateGroupReparent,
  loadProjectTreeMetadata,
  saveProjectTreeMetadata,
  createProjectGroup,
  updateProjectGroup,
  disbandProjectGroup,
  reorderProjectTree,
  setProjectTreeSessionPinned,
  setProjectTreeSessionStarred,
} from './groups.ts';

export {
  // Path utilities
  ensureProjectsDir,
  ensureProjectAssetsDir,
  getWorkspaceProjectsPath,
  getProjectPath,
  getProjectAssetsPath,
  getProjectMemoryPath,
  MEMORY_FILENAME,
  // Config operations
  loadProjectConfig,
  saveProjectConfig,
  // Memory operations
  loadProjectMemory,
  // Load operations
  loadProject,
  loadProjectById,
  loadProjectPromptContext,
  loadWorkspaceProjects,
  // Create/update/delete
  generateProjectSlug,
  createProject,
  updateProject,
  deleteProject,
  projectExists,
  // Asset operations
  listProjectAssets,
  uploadProjectAsset,
  deleteProjectAsset,
  sanitizeAssetFilename,
} from './storage.ts';

export type { UploadProjectAssetInput } from './storage.ts';

export {
  folderNameFromPath,
  suggestProjectNameFromFolder,
  createProjectBlocker,
  projectWorkingDirectorySaveIssue,
  requireCreateProjectFields,
  applyWorkingDirectoryPatch,
  isProjectConversation,
  requiredProjectConversationDirectory,
  resolveCreatedWorkingDirectory,
  projectConversationDirectoryUpdates,
} from './working-directory.ts';
export type { ProjectConversationIdentity } from './working-directory.ts';
