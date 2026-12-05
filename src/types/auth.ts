export interface PublicUser {
  id: string;
  email: string;
  name: string;
  avatar?: string | null;
  role: "admin" | "user";
  isActive: boolean;
  lastLoginAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type AuthMode = "local" | "disabled";

export type AuthRole = "admin" | "user";

/** Transport-agnostic: the Next routes and the control plane share this shape. */
export interface AuthContext {
  user: PublicUser;
  session: {
    id: string;
    expiresAt: string;
  };
  token: string;
}

export interface AuthMeResponse {
  user: PublicUser;
  session: {
    expiresAt: string;
  };
  authMode: AuthMode;
  isAuthDisabled: boolean;
}
