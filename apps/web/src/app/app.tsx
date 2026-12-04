import { Route, Routes } from "react-router";
import { AgentRuntimeProvider } from "@/features/agent-runtime/agent-runtime-provider";
import { AuthSync } from "./auth-sync";
import { RequireAuth } from "./require-auth";
import { AppProviders } from "./providers";
import { AdminUsersPage } from "@/pages/admin-users-page";
import { HomePage } from "@/pages/home-page";
import { LoginPage } from "@/pages/login-page";
import { NotFoundPage } from "@/pages/not-found-page";
import { RegisterPage } from "@/pages/register-page";
import { WorkspacePage } from "@/pages/workspace-page";

/** Route tree. `/login` and `/register` are the public paths of src/lib/auth/constants.ts. */
export function App() {
  return (
    <AppProviders>
      <AgentRuntimeProvider>
        {/* Before the routes: an ended session must be noticed wherever the user is. */}
        <AuthSync />
        <Routes>
          <Route
            path="/"
            element={
              <RequireAuth>
                <HomePage />
              </RequireAuth>
            }
          />
          <Route path="/login" element={<LoginPage />} />
          <Route path="/register" element={<RegisterPage />} />
          <Route
            path="/admin/users"
            element={
              <RequireAuth>
                <AdminUsersPage />
              </RequireAuth>
            }
          />
          <Route
            path="/workspace/:workspaceId"
            element={
              <RequireAuth>
                <WorkspacePage />
              </RequireAuth>
            }
          />
          <Route path="*" element={<NotFoundPage />} />
        </Routes>
      </AgentRuntimeProvider>
    </AppProviders>
  );
}
