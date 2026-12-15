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

export interface UiButtonActionMeta {
  entity: string;
  action: string;
}

export const UI_BUTTON_ACTIONS = {
  "workspace.create.open": { entity: "workspace", action: "open_create" },
  "workspace.create.submit": { entity: "workspace", action: "create" },
  "workspace.switch": { entity: "workspace", action: "switch" },
  "workspace.rename": { entity: "workspace", action: "rename" },
  "workspace.delete": { entity: "workspace", action: "delete" },

  "session.agent.create": { entity: "agent_session", action: "create" },
  "session.agent.select": { entity: "agent_session", action: "select" },
  "session.agent.rename": { entity: "agent_session", action: "rename" },
  "session.agent.delete": { entity: "agent_session", action: "delete" },

  "session.research.create": { entity: "research_session", action: "create" },
  "session.research.select": { entity: "research_session", action: "select" },
  "session.research.rename": { entity: "research_session", action: "rename" },
  "session.research.delete": { entity: "research_session", action: "delete" },

  "runtime.continue": { entity: "runtime", action: "continue" },
  "runtime.retry": { entity: "runtime", action: "retry" },
  "runtime.quota.switch_session": { entity: "runtime", action: "switch_session" },
  "runtime.billing.recharge": { entity: "runtime", action: "recharge" },
  "runtime.billing.retry": { entity: "runtime", action: "retry" },

  "checkpoint.approve": { entity: "checkpoint", action: "approve" },
  "checkpoint.revise": { entity: "checkpoint", action: "revise" },
  "checkpoint.branch": { entity: "checkpoint", action: "branch" },
  "checkpoint.reject": { entity: "checkpoint", action: "reject" },
  "checkpoint.stop": { entity: "checkpoint", action: "stop" },

  "nav.skills.open": { entity: "navigation", action: "open_skills" },
  "nav.library.open": { entity: "navigation", action: "open_library" },
  "nav.agent.back": { entity: "navigation", action: "back_agent" },

  "preview.path.copy": { entity: "preview", action: "copy_path" },
  "preview.file.open": { entity: "preview", action: "open_file" },
  "preview.share": { entity: "preview", action: "share" },
  "preview.close": { entity: "preview", action: "close" },

  "skill.toggle": { entity: "skill", action: "toggle" },
  "skill.translate": { entity: "skill", action: "translate" },

  "library.search": { entity: "library", action: "search" },
  "library.ai_search": { entity: "library", action: "ai_search" },
  "library.summary.generate": { entity: "library", action: "summarize" },
  "library.ideate": { entity: "library", action: "ideate" },
  "library.discuss": { entity: "library", action: "discuss" },
  "library.article.open_source": { entity: "library", action: "open_source" },

  "auth.logout": { entity: "auth", action: "logout" },
} as const satisfies Record<string, UiButtonActionMeta>;

export type UiButtonActionId = keyof typeof UI_BUTTON_ACTIONS;

export function isUiButtonActionId(value: string): value is UiButtonActionId {
  return Object.hasOwn(UI_BUTTON_ACTIONS, value);
}

export function isUiZone(value: string): value is UiZone {
  return (UI_ZONES as readonly string[]).includes(value);
}
