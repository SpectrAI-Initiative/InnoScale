import useSWR from "swr";
import { Header } from "@/components/layout/header";
import { Button } from "@/components/ui/button";
import { ConfirmDialog, useConfirmDialog } from "@/components/ui/confirm-dialog";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { fetcher } from "@/lib/fetcher";
import type { PublicUser } from "@/types/auth";
import { useState } from "react";

export function UserManagementClient() {
  const { data, mutate, isLoading } = useSWR<{
    users: PublicUser[];
    singleAdmin: boolean;
  }>(
    "/api/admin/users",
    fetcher,
  );
  const { data: billing, mutate: mutateBilling } = useSWR<{
    suspensions: Array<{ userId: string; suspendedAt: string; suspendedReason: string | null }>;
  }>("/api/admin/billing/suspensions", fetcher);
  const [error, setError] = useState("");
  const confirm = useConfirmDialog();
  const singleAdmin = data?.singleAdmin ?? false;
  const suspensions = new Map((billing?.suspensions ?? []).map((row) => [row.userId, row]));

  async function request(path: string, init: RequestInit) {
    const res = await fetch(path, {
      ...init,
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        ...(init.headers || {}),
      },
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(payload.error || "Request failed");
    }
    return payload;
  }

  async function updateUser(userId: string, updates: Record<string, unknown>) {
    setError("");
    try {
      await request("/api/admin/users", {
        method: "PATCH",
        body: JSON.stringify({ userId, ...updates }),
      });
      mutate();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update user");
    }
  }

  /**
   * A suspended billing account cannot use compute whatever its balance; its
   * running sandboxes are stopped (after a checkpoint) when it is suspended.
   */
  async function setBillingSuspended(userId: string, suspended: boolean) {
    let reason = "";
    if (suspended) {
      reason = window.prompt("Reason for suspending billing (kept in the billing ledger, not shown to the user):")?.trim() ?? "";
      if (!reason) return;
    }
    setError("");
    try {
      await request("/api/admin/billing/suspension", {
        method: "PATCH",
        body: JSON.stringify({ userId, suspended, reason }),
      });
      mutateBilling();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update billing");
    }
  }

  async function deleteUser(userId: string) {
    const ok = await confirm.ask({
      title: "Delete user",
      description: `Delete ${userId} and transfer all of their data to your admin account?`,
      details: ["The user's workspaces, sessions and billing history move to your account.", "This action cannot be undone."],
      confirmLabel: "Delete user",
      cancelLabel: "Cancel",
      tone: "destructive",
    });
    if (!ok) return;
    setError("");
    try {
      await request("/api/admin/users", {
        method: "DELETE",
        body: JSON.stringify({ userId }),
      });
      mutate();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete user");
    }
  }

  const users = data?.users ?? [];

  return (
    <div className="min-h-screen bg-background">
      <Header />
      <main className="mx-auto max-w-6xl space-y-6 px-4 py-8">
        <div>
          <h1 className="text-2xl font-semibold">User management</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Accounts are created in Keycloak. Here you only manage business roles and access.
          </p>
        </div>

        <Card>
          <CardHeader>
            <CardTitle>Identity provider</CardTitle>
            <CardDescription>
              Register and reset passwords in Keycloak. First successful OIDC login creates the local business user.
            </CardDescription>
          </CardHeader>
        </Card>

        {error && <p className="text-sm text-destructive">{error}</p>}

        <Card>
          <CardHeader>
            <CardTitle>Users</CardTitle>
            <CardDescription>{isLoading ? "Loading users..." : `${users.length} account(s)`}</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-b text-left text-muted-foreground">
                  <tr>
                    <th className="py-2 pr-4 font-medium">User</th>
                    <th className="py-2 pr-4 font-medium">Role</th>
                    <th className="py-2 pr-4 font-medium">Active</th>
                    <th className="py-2 pr-4 font-medium">Billing</th>
                    <th className="py-2 pr-4 font-medium">Last login</th>
                    <th className="py-2 text-right font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {users.map((user) => (
                    <tr key={user.id} className="border-b last:border-0">
                      <td className="py-3 pr-4">
                        <div className="font-medium">{user.name}</div>
                        <div className="text-muted-foreground">{user.email}</div>
                      </td>
                      <td className="py-3 pr-4">
                        {singleAdmin ? (
                          <Badge variant={user.role === "admin" ? "default" : "secondary"}>
                            {user.role === "admin" ? "Admin" : "User"}
                          </Badge>
                        ) : (
                          <Select value={user.role} onValueChange={(value) => updateUser(user.id, { role: value })}>
                            <SelectTrigger className="w-28">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="user">User</SelectItem>
                              <SelectItem value="admin">Admin</SelectItem>
                            </SelectContent>
                          </Select>
                        )}
                      </td>
                      <td className="py-3 pr-4">
                        <div className="flex items-center gap-2">
                          <Switch
                            checked={user.isActive}
                            disabled={singleAdmin && user.role === "admin"}
                            onCheckedChange={(checked) => updateUser(user.id, { isActive: checked })}
                          />
                          <Badge variant={user.isActive ? "secondary" : "outline"}>
                            {user.isActive ? "Active" : "Disabled"}
                          </Badge>
                        </div>
                      </td>
                      <td className="py-3 pr-4">
                        {(() => {
                          const suspension = suspensions.get(user.id);
                          return (
                            <div className="flex items-center gap-2">
                              <Badge
                                variant={suspension ? "outline" : "secondary"}
                                title={suspension ? `${new Date(suspension.suspendedAt).toLocaleString()} · ${suspension.suspendedReason ?? ""}` : undefined}
                              >
                                {suspension ? "Suspended" : "Active"}
                              </Badge>
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => setBillingSuspended(user.id, !suspension)}
                              >
                                {suspension ? "Resume billing" : "Suspend billing"}
                              </Button>
                            </div>
                          );
                        })()}
                      </td>
                      <td className="py-3 pr-4 text-muted-foreground">
                        {user.lastLoginAt ? new Date(user.lastLoginAt).toLocaleString() : "Never"}
                      </td>
                      <td className="py-3 text-right">
                        <Button
                          variant="destructive"
                          size="sm"
                          disabled={singleAdmin && user.role === "admin"}
                          onClick={() => deleteUser(user.id)}
                        >
                          Delete
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      </main>
      <ConfirmDialog state={confirm.state} onClose={confirm.close} />
    </div>
  );
}
