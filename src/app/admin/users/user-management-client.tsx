"use client";

import { CreditGrantForm } from "./credit-grant-form";
import useSWR from "swr";
import { Header } from "@/components/layout/header";
import { Input } from "@/components/ui/input";
import { Search } from "lucide-react";
import { Button } from "@/components/ui/button";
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
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const singleAdmin = data?.singleAdmin ?? false;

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

  async function deleteUser(userId: string) {
    if (!window.confirm("Delete this user and transfer their data to your admin account?")) {
      return;
    }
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
  const search = query.trim().toLowerCase();
  const visibleUsers = search
    ? users.filter(user => [user.email, user.id].some(value => value.toLowerCase().includes(search)))
    : users;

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
            <div className="mb-4 flex flex-wrap items-center gap-3">
              <label className="relative block w-full max-w-sm">
                <span className="sr-only">按登录邮箱或业务用户 ID 搜索</span>
                <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
                <Input type="search" value={query} onChange={event => setQuery(event.target.value)}
                  placeholder="搜索登录邮箱或业务用户 ID" className="pl-9" />
              </label>
              {search && <span className="text-xs text-muted-foreground" role="status">找到 {visibleUsers.length} 个账号</span>}
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-b text-left text-muted-foreground">
                  <tr>
                    <th className="py-2 pr-4 font-medium">User</th>
                    <th className="py-2 pr-4 font-medium">Role</th>
                    <th className="py-2 pr-4 font-medium">Active</th>
                    <th className="py-2 pr-4 font-medium">Last login</th>
                    <th className="py-2 text-right font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {!isLoading && search && visibleUsers.length === 0 && (
                    <tr><td colSpan={5} className="py-8 text-center text-muted-foreground">没有匹配的账号</td></tr>
                  )}
                  {visibleUsers.map((user) => (
                    <tr key={user.id} className="border-b last:border-0">
                      <td className="py-3 pr-4">
                        <div className="font-medium">{user.name}</div>
                        <div className="text-muted-foreground">{user.email}</div>
                        <div className="mt-1 text-xs text-muted-foreground">用户 ID <code className="select-all">{user.id}</code></div>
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
                      <CreditGrantForm userId={user.id} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      </main>
    </div>
  );
}
