import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const ags = readFileSync("apps/api/src/broker/providers/ags.ts");
assert.equal(createHash("sha256").update(ags).digest("hex"),
  "b4aa04fee31372d8432bf08effb0e8291bdb1418c6686262ffde1d382133bcec",
  "AGS isolation provider changed, review before publishing");

for (const [env, ip] of [["pre2", "172.17.16.6"], ["pre3", "172.17.16.12"]]) {
  const lines = readFileSync("config/secrets/docker." + env + ".env", "utf8").split(/\r?\n/);
  const origin = "https://" + env + ".innoscale.cn";
  for (const [name, expected] of Object.entries({
    CONTROL_PLANE_ENV: env,
    HOST_WORKSPACE_PATH: "/data/innoscale-" + env + "/research",
    AUTH_OIDC_REDIRECT_URI: origin + "/api/auth/oidc/callback",
    AUTH_OIDC_AUTHORIZE_URL: origin + "/auth/realms/innoscale/protocol/openid-connect/auth",
    AUTH_OIDC_ISSUER: "https://innoscale.cn/auth/realms/innoscale",
    SANDBOX_RELAY_BASE_URL: "http://" + ip + ":8787/relay/v1",
    SANDBOX_AGS_TOOL_NAME: "innoscale-opencode-2-4-3-" + env,
    SANDBOX_RUNTIME_PIN: "2.4.3",
  })) {
    assert.deepEqual(lines.filter(line => line.startsWith(name + "=")), [name + "=" + expected]);
  }
  assert(lines.includes("# ssm-secret=innoscale-docker-" + env));
}
