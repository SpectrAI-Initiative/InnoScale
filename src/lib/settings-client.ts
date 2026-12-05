/** Client-facing subset of GET /api/settings used by workspace panels. */
export type ClientAppSettings = {
  llmProvider?: string;
  llmModel?: string;
  contextMode?: string;
  maxMode?: boolean;
  hasAIKey?: boolean;
  configuredProviders?: string[];
  remoteModelProxy?: boolean;
  workspaceRoots?: string[];
  defaultBrowsePath?: string;
};
