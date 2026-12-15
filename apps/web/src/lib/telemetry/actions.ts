export const UI_ZONES = [
  "rail",
  "header",
  "runtime",
  "deep_research",
  "preview",
  "skills",
  "library",
  "auth",
] as const;

export type UiZone = (typeof UI_ZONES)[number];

export const UI_BUTTON_ACTION_IDS = [
  "workspace.create.open",
  "workspace.create.submit",
  "workspace.switch",
  "workspace.rename",
  "workspace.delete",
  "session.agent.create",
  "session.agent.select",
  "session.agent.rename",
  "session.agent.delete",
  "session.research.create",
  "session.research.select",
  "session.research.rename",
  "session.research.delete",
  "runtime.continue",
  "runtime.retry",
  "runtime.quota.switch_session",
  "runtime.billing.recharge",
  "runtime.billing.retry",
  "checkpoint.approve",
  "checkpoint.revise",
  "checkpoint.branch",
  "checkpoint.reject",
  "checkpoint.stop",
  "nav.skills.open",
  "nav.library.open",
  "nav.agent.back",
  "preview.path.copy",
  "preview.file.open",
  "preview.share",
  "preview.close",
  "skill.toggle",
  "skill.translate",
  "library.search",
  "library.ai_search",
  "library.summary.generate",
  "library.ideate",
  "library.discuss",
  "library.article.open_source",
  "auth.logout",
] as const;

export type UiButtonActionId = (typeof UI_BUTTON_ACTION_IDS)[number];

const ACTION_SET: ReadonlySet<string> = new Set(UI_BUTTON_ACTION_IDS);
const ZONE_SET: ReadonlySet<string> = new Set(UI_ZONES);

export function isUiButtonActionId(value: string): value is UiButtonActionId {
  return ACTION_SET.has(value);
}

export function isUiZone(value: string): value is UiZone {
  return ZONE_SET.has(value);
}
