"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AuthShell } from "@/components/auth/auth-shell";
import { GuestHome } from "./guest-home";
import { normalizeWorkspaceBrowseSettings, type WorkspaceBrowseSettingsResponse } from "@/lib/workspace-settings";

const DEFAULT_WORKSPACE = "我的空间";

async function createFirstWorkspace() {
  const settings = await fetch("/api/settings", { cache: "no-store" });
  if (!settings.ok) throw new Error("暂时无法读取工作空间目录。");
  const data: WorkspaceBrowseSettingsResponse = await settings.json();
  const [root] = normalizeWorkspaceBrowseSettings(data).workspaceRoots;
  if (!root) throw new Error("没有可用的工作空间目录。");

  const folderPath = `${root.replace(/[\\/]+$/, "")}/${DEFAULT_WORKSPACE}`;
  const headers = { "Content-Type": "application/json" };
  const dir = await fetch("/api/files/mkdir", { method: "POST", headers, body: JSON.stringify({ path: folderPath }) });
  if (!dir.ok) throw new Error("暂时无法创建默认工作空间目录。");
  const response = await fetch("/api/workspaces", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: DEFAULT_WORKSPACE, folderPath }),
  });
  if (response.status === 409) {
    // A concurrent tab may have created the same workspace already.
    const list = await fetch("/api/workspaces", { cache: "no-store" });
    if (list.ok) {
      const workspaces: { id: string; name: string }[] = await list.json();
      const existing = workspaces.find(({ name }) => name === DEFAULT_WORKSPACE);
      if (existing) return existing.id;
    }
  }
  if (!response.ok) throw new Error("暂时无法创建默认工作空间。");
  const { id } = await response.json() as { id?: string };
  if (!id) throw new Error("创建后未找到工作空间。");
  return id;
}

export function FirstWorkspaceEntry() {
  const request = useRef<Promise<string> | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    request.current ??= createFirstWorkspace();
    void request.current.then((id) => {
      if (active) window.location.replace(`/workspace/${encodeURIComponent(id)}`);
    }).catch((failure: unknown) => {
      if (active) setError(failure instanceof Error ? failure.message : "工作空间准备失败，请重试。");
    });
    return () => { active = false; };
  }, [attempt]);

  return (
    <>
      <div inert><GuestHome /></div>
      <AuthShell overlay labelledBy="workspace-entry-title">
        <h1 className="lgs-title" id="workspace-entry-title">准备工作空间</h1>
      {error ? (
        <>
          <p role="alert">{error}</p>
          <button className="gld-primary" type="button" onClick={() => {
            request.current = null;
            setError("");
            setAttempt((value) => value + 1);
          }}>重试</button>
          <Link className="workspace-entry-link" href="/">返回工作空间列表</Link>
        </>
      ) : <p role="status">正在准备你的第一个工作空间…</p>}
      </AuthShell>
    </>
  );
}
