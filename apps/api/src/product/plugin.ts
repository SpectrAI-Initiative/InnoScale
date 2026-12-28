import type { FastifyPluginAsync } from "fastify";
import { adminUsersPlugin } from "./admin-users";
import { agentSessionsPlugin } from "./agent-sessions-plugin";
import { authPlugin } from "./auth-plugin";
import { billingUsagePlugin } from "./billing-usage-plugin";
import { deepResearchPlugin } from "./deep-research";
import { filesPlugin } from "./files-plugin";
import type { ProductRouteOptions } from "./http";
import { paperStudyPlugin } from "./paper-study";
import { settingsPlugin } from "./settings-plugin";
import { skillsPlugin } from "./skills";
import { translatePlugin } from "./translate";
import { userProfilePlugin } from "./user-profile";
import { workspacesPlugin } from "./workspaces-plugin";

/** SPA product routes that used to live on the Next server. */
export const productPlugin: FastifyPluginAsync<ProductRouteOptions> = async (app, options) => {
  await app.register(authPlugin, options);
  await app.register(billingUsagePlugin, options);
  await app.register(userProfilePlugin, options);
  await app.register(workspacesPlugin, options);
  await app.register(filesPlugin, options);
  await app.register(settingsPlugin, options);
  await app.register(agentSessionsPlugin, options);
  await app.register(skillsPlugin, options);
  await app.register(translatePlugin, options);
  await app.register(deepResearchPlugin, options);
  await app.register(paperStudyPlugin, options);
  await app.register(adminUsersPlugin, options);
};
