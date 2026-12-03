import Fastify, { type FastifyRequest } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AUTH_SESSION_COOKIE,
  AUTH_SESSION_SIGNATURE_COOKIE,
} from "@/lib/auth/constants";
import { ANONYMOUS_AUTH_CONTEXT } from "@/lib/auth/mode";
import { signSessionToken } from "@/lib/auth/session-signature";
import type { AuthContext } from "@/types/auth";
import {
  authenticateRequest,
  createRequestAuthenticator,
  readVerifiedSessionToken,
} from "./auth";

const originalAuthMode = process.env.AUTH_MODE;

afterEach(() => {
  if (originalAuthMode === undefined) {
    delete process.env.AUTH_MODE;
  } else {
    process.env.AUTH_MODE = originalAuthMode;
  }
});

const alice: AuthContext = {
  user: {
    id: "user-alice",
    email: "alice@example.com",
    name: "Alice",
    role: "user",
    isActive: true,
    lastLoginAt: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  },
  session: { id: "sess-alice", expiresAt: "2027-01-01T00:00:00.000Z" },
  token: "token-alice",
};

function cookieHeader(parts: Record<string, string | undefined>): string {
  return Object.entries(parts)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

/** A real Fastify request path: the route resolves the caller like production code will. */
async function whoami(
  authenticate: (request: FastifyRequest) => Promise<AuthContext | null>,
  cookie?: string,
): Promise<string | null> {
  const app = Fastify();
  app.get("/whoami", async (request) => ({
    userId: (await authenticate(request))?.user.id ?? null,
  }));
  const response = await app.inject({
    method: "GET",
    url: "/whoami",
    headers: cookie ? { cookie } : {},
  });
  await app.close();
  return response.json<{ userId: string | null }>().userId;
}

const token = "token-alice";
const signature = signSessionToken(token);

/** Models the database lookup with auth enabled: only a known token resolves to a user. */
const lookupWithAuth = () =>
  vi.fn(async (given: string | null | undefined): Promise<AuthContext | null> =>
    given === token ? alice : null,
  );

describe("readVerifiedSessionToken", () => {
  it("returns the token when the signature cookie matches", () => {
    const header = cookieHeader({
      [AUTH_SESSION_COOKIE]: token,
      [AUTH_SESSION_SIGNATURE_COOKIE]: signature,
    });

    expect(readVerifiedSessionToken(header)).toBe(token);
  });

  it("returns null when a cookie is missing or the signature is wrong", () => {
    expect(readVerifiedSessionToken(undefined)).toBeNull();
    expect(
      readVerifiedSessionToken(cookieHeader({ [AUTH_SESSION_COOKIE]: token })),
    ).toBeNull();
    expect(
      readVerifiedSessionToken(cookieHeader({ [AUTH_SESSION_SIGNATURE_COOKIE]: signature })),
    ).toBeNull();
    expect(
      readVerifiedSessionToken(
        cookieHeader({
          [AUTH_SESSION_COOKIE]: token,
          [AUTH_SESSION_SIGNATURE_COOKIE]: signSessionToken("another-token"),
        }),
      ),
    ).toBeNull();
  });
});

describe("createRequestAuthenticator", () => {
  it("answers null without a lookup when the cookies do not prove a session", async () => {
    process.env.AUTH_MODE = "local";
    const lookup = lookupWithAuth();

    const authenticate = createRequestAuthenticator(lookup);
    expect(await whoami(authenticate)).toBeNull();
    expect(await whoami(authenticate, cookieHeader({ [AUTH_SESSION_COOKIE]: token }))).toBeNull();
    expect(
      await whoami(
        authenticate,
        cookieHeader({
          [AUTH_SESSION_COOKIE]: token,
          [AUTH_SESSION_SIGNATURE_COOKIE]: "forged",
        }),
      ),
    ).toBeNull();
    expect(lookup).not.toHaveBeenCalled();
  });

  it("resolves a proven token through the lookup", async () => {
    process.env.AUTH_MODE = "local";
    const lookup = lookupWithAuth();

    const userId = await whoami(
      createRequestAuthenticator(lookup),
      cookieHeader({
        [AUTH_SESSION_COOKIE]: token,
        [AUTH_SESSION_SIGNATURE_COOKIE]: signature,
      }),
    );

    expect(userId).toBe("user-alice");
    expect(lookup).toHaveBeenCalledExactlyOnceWith(token);
  });

  it("ignores the cookies with AUTH_MODE=disabled and leaves the session to the lookup", async () => {
    process.env.AUTH_MODE = "disabled";
    // With auth disabled the real lookup answers the anonymous context for any input.
    const lookup = vi.fn(async (): Promise<AuthContext | null> => alice);

    const authenticate = createRequestAuthenticator(lookup);

    expect(await whoami(authenticate)).toBe("user-alice");
    expect(await whoami(authenticate, `${AUTH_SESSION_COOKIE}=x; ${AUTH_SESSION_SIGNATURE_COOKIE}=forged`)).toBe(
      "user-alice",
    );
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(lookup).toHaveBeenCalledWith(null);
  });
});

describe("authenticateRequest", () => {
  it("answers the anonymous context with AUTH_MODE=disabled, without cookies", async () => {
    process.env.AUTH_MODE = "disabled";

    expect(await whoami(authenticateRequest)).toBe(ANONYMOUS_AUTH_CONTEXT.user.id);
  });
});
