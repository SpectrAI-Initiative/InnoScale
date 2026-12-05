import { getOidcConfig, validateEndpoint } from "./config";

export async function deleteOneIdIdentity(identity: { issuer: string; subject: string }) {
  const config = getOidcConfig();
  const clientId = process.env.AUTH_ONEID_USER_ADMIN_CLIENT_ID;
  const clientSecret = process.env.AUTH_ONEID_USER_ADMIN_CLIENT_SECRET;
  if (!config || config.issuer !== identity.issuer || !clientId || !clientSecret || !/^[a-zA-Z0-9_-]+$/.test(identity.subject)) {
    throw new Error("OneID user administration is unavailable for this identity");
  }
  const tokenUrl = validateEndpoint(config.endpoints?.token ?? `${config.issuer}/protocol/openid-connect/token`, config.allowHttp);
  const match = tokenUrl.pathname.match(/^(.*)\/realms\/([A-Za-z0-9_-]+)\/protocol\/openid-connect\/token$/);
  if (!match) throw new Error("Invalid OneID realm endpoint");
  const tokenResponse = await fetch(tokenUrl, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret }),
    signal: AbortSignal.timeout(8000), redirect: "error",
  });
  if (!tokenResponse.ok) throw new Error("OneID user administration authentication failed");
  const token = (await tokenResponse.json() as { access_token?: string }).access_token;
  if (!token) throw new Error("OneID user administration authentication failed");
  const userUrl = new URL(`${match[1]}/admin/realms/${match[2]}/users/${identity.subject}`, tokenUrl.origin);
  const response = await fetch(userUrl, {
    method: "DELETE", headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8000), redirect: "error",
  });
  if (response.status !== 204 && response.status !== 404) throw new Error("OneID rejected user deletion");
}
