"use client";

import { FileText, X } from "lucide-react";
import { resolveWorkspacePreviewPath } from "@/lib/shell/conclusion-files";
import { getFileName } from "@/lib/utils";

export function WorkspaceAttachmentList({ paths, workspacePath, onOpenFile, onRemove }: {
  paths: string[];
  workspacePath: string;
  onOpenFile?: (path: string) => void;
  onRemove?: (path: string) => void;
}) {
  if (!paths.length) return null;

  return (
    <ul className="flex min-w-0 flex-wrap gap-2" aria-label="消息附件">
      {paths.map(path => {
        const name = getFileName(path);
        const filePath = resolveWorkspacePreviewPath(workspacePath, path);
        const href = `/api/files/raw?path=${encodeURIComponent(filePath)}`;
        return (
          <li key={path} className="flex min-w-0 max-w-full items-center rounded-lg border border-border bg-background text-foreground shadow-sm">
            <a
              href={href}
              download={name}
              onClick={event => {
                if (!onOpenFile || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                event.preventDefault();
                onOpenFile(path);
              }}
              className="flex min-w-0 items-center gap-2 rounded-lg px-2.5 py-2 text-xs font-medium hover:bg-accent focus-visible:outline-ring"
              title={onOpenFile ? `预览 ${name}` : `下载 ${name}`}
            >
              <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="truncate">{name}</span>
            </a>
            {onRemove && <button
              type="button"
              className="mr-1 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
              aria-label={`移除附件 ${name}`}
              onClick={() => onRemove(path)}
            ><X className="size-3.5" /></button>}
          </li>
        );
      })}
    </ul>
  );
}
