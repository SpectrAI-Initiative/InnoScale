"use client";

import { useTranslations } from "next-intl";
import React, { useId, useState } from "react";
import {
  Terminal,
  FileText,
  Pencil,
  FolderOpen,
  Search,
  ChevronDown,
  ChevronRight,
  Loader2,
  Check,
  AlertCircle,
  BookOpen,
} from "lucide-react";

// AI SDK v6 ToolUIPart: type is "tool-{name}" or "dynamic-tool",
// properties are flat: toolCallId, state, input, output, errorText
export interface ToolInvocationPart {
  type: string;
  toolCallId: string;
  toolName?: string; // only present on "dynamic-tool" parts
  state: string;
  input?: unknown;
  output?: unknown;
  errorText?: string;
}

export function getToolNameFromPart(part: ToolInvocationPart): string {
  if (part.toolName) return part.toolName; // dynamic-tool
  if (part.type.startsWith("tool-")) return part.type.slice(5);

  // Fallback for unexpected tool part structures to aid debugging
  console.warn(
    "[agent-panel] Unexpected tool part structure encountered in getToolNameFromPart:",
    part,
  );
  return "unknown";
}

const TOOL_ICONS: Record<string, React.ReactNode> = {
  getSkillInstructions: <BookOpen className="h-3.5 w-3.5" />,
  bash: <Terminal className="h-3.5 w-3.5" />,
  readFile: <FileText className="h-3.5 w-3.5" />,
  writeFile: <Pencil className="h-3.5 w-3.5" />,
  listDirectory: <FolderOpen className="h-3.5 w-3.5" />,
  grep: <Search className="h-3.5 w-3.5" />,
  kubectl: <Terminal className="h-3.5 w-3.5" />,
  submitK8sJob: <Terminal className="h-3.5 w-3.5" />,
  prepareK8sJob: <Terminal className="h-3.5 w-3.5" />,
  runK8sJob: <Terminal className="h-3.5 w-3.5" />,
  waitForK8sJob: <Terminal className="h-3.5 w-3.5" />,
  collectK8sJobLogs: <Terminal className="h-3.5 w-3.5" />,
  cleanupK8sJob: <Terminal className="h-3.5 w-3.5" />,
};

function getToolSummary(toolName: string, args?: Record<string, unknown>): string {
  if (!args) return "";
  switch (toolName) {
    case "bash":
      return String(args.command || "");
    case "readFile":
      return String(args.filePath || "");
    case "writeFile":
      return String(args.filePath || "");
    case "listDirectory":
      return String(args.dirPath || ".");
    case "grep":
      return `${args.pattern || ""}${args.include ? ` (${args.include})` : ""}`;
    case "getSkillInstructions":
      return args.slug ? `/${String(args.slug)}` : "";
    case "kubectl":
      return String(args.subcommand || "");
    case "submitK8sJob":
      return `${args.jobName || ""}${args.gpuCount ? ` (${args.gpuCount} GPUs)` : ""}`;
    case "prepareK8sJob":
      return `prepare ${args.jobName || args.generateName || args.profileId || ""}`;
    case "runK8sJob":
      return `run ${args.jobName || args.generateName || args.profileId || ""}`;
    case "waitForK8sJob":
      return `wait ${args.jobName || ""}`;
    case "collectK8sJobLogs":
      return `logs ${args.jobName || ""}`;
    case "cleanupK8sJob":
      return `cleanup ${args.jobName || ""}`;
    default:
      return JSON.stringify(args);
  }
}

/**
 * 远程 Agent 常把执行失败的命令也标记成 output-available（显示"完成"），
 * 但实际结果里带了 Exit code != 0 / error / not found 等信号。
 * 这里做「软失败」识别，确保用户能看到步骤真的失败了。
 */
export function detectToolFailure(
  toolName: string,
  state: string,
  output: unknown
): { failed: boolean; reason: string } {
  if (state === "output-error") return { failed: true, reason: "" };
  if (!output || typeof output !== "object") return { failed: false, reason: "" };
  const result = output as Record<string, unknown>;

  // 1) 明确的非零退出码
  const exitCode = Number(result.exitCode ?? result.exit_code ?? 0);
  if (Number.isFinite(exitCode) && exitCode !== 0) {
    return { failed: true, reason: `命令退出码 ${exitCode}（非 0 表示执行失败）` };
  }
  // 2) 显式 success:false / error 字段
  if (result.success === false) {
    return { failed: true, reason: String(result.error || result.message || "步骤返回失败") };
  }
  if (typeof result.error === "string" && result.error.trim()) {
    return { failed: true, reason: result.error };
  }
  // 3) 常见命令行失败信号（stderr / stdout）
  const haystack = [result.stderr, result.stdout, result.output, result.logs]
    .filter((v): v is string => typeof v === "string")
    .join("\n");
  const failPattern = /(command not found|\bnot found\b|No such file or directory|Permission denied|Traceback \(most recent call last\)|ModuleNotFoundError|\bERROR:\b|error: command failed|non-zero exit code)/i;
  const match = haystack.match(failPattern);
  if (match) {
    const line = haystack.split("\n").find((l) => failPattern.test(l))?.trim() || match[0];
    return { failed: true, reason: line };
  }
  return { failed: false, reason: "" };
}

function renderToolResult(
  toolName: string,
  result: Record<string, unknown>
): React.ReactNode {
  switch (toolName) {
    case "bash": {
      const stdout = String(result.stdout || "");
      const stderr = String(result.stderr || "");
      const exitCode = Number(result.exitCode ?? 0);
      return (
        <div className="space-y-1">
          {stdout && (
            <pre className="whitespace-pre-wrap text-agent-foreground leading-relaxed">
              {stdout}
            </pre>
          )}
          {stderr && (
            <pre className="whitespace-pre-wrap text-agent-error leading-relaxed">
              {stderr}
            </pre>
          )}
          {exitCode !== 0 && (
            <div className="text-agent-error">Exit code: {exitCode}</div>
          )}
        </div>
      );
    }
    case "readFile":
      return (
        <pre className="whitespace-pre-wrap text-agent-foreground leading-relaxed">
          {String(result.content || "")}
        </pre>
      );
    case "writeFile":
      return (
        <div className="text-agent-success">
          Wrote {String(result.bytesWritten || 0)} bytes to{" "}
          {String(result.path || "")}
        </div>
      );
    case "listDirectory": {
      const entries = (result.entries || []) as Array<{
        name: string;
        type: string;
        size: number;
      }>;
      return (
        <div className="space-y-0.5">
          {entries.map((e, i) => (
            <div key={i} className="flex gap-2">
              <span
                className={
                  e.type === "directory" ? "text-agent-accent" : "text-agent-foreground"
                }
              >
                {e.type === "directory" ? "📁" : "📄"} {e.name}
              </span>
              {e.type === "file" && (
                <span className="text-agent-muted">
                  {e.size > 1024
                    ? `${(e.size / 1024).toFixed(1)}KB`
                    : `${e.size}B`}
                </span>
              )}
            </div>
          ))}
          {Number(result.total || 0) > entries.length && (
            <div className="text-agent-muted">
              ... and {Number(result.total) - entries.length} more
            </div>
          )}
        </div>
      );
    }
    case "grep":
      return (
        <pre className="whitespace-pre-wrap text-agent-foreground leading-relaxed">
          {String(result.matches || "No matches found")}
        </pre>
      );
    case "kubectl": {
      const kStdout = String(result.stdout || "");
      const kStderr = String(result.stderr || "");
      const kExitCode = Number(result.exitCode ?? 0);
      return (
        <div className="space-y-1">
          {kStdout && (
            <pre className="whitespace-pre-wrap text-agent-foreground leading-relaxed">
              {kStdout}
            </pre>
          )}
          {kStderr && (
            <pre className="whitespace-pre-wrap text-agent-error leading-relaxed">
              {kStderr}
            </pre>
          )}
          {kExitCode !== 0 && (
            <div className="text-agent-error">Exit code: {kExitCode}</div>
          )}
        </div>
      );
    }
    case "submitK8sJob": {
      const success = Boolean(result.success);
      const sStdout = String(result.stdout || "");
      const sStderr = String(result.stderr || "");
      return (
        <div className="space-y-1">
          <div className={success ? "text-agent-success" : "text-agent-error"}>
            {success ? "Job submitted successfully" : "Job submission failed"}
            {result.jobName ? ` — ${String(result.jobName)}` : ""}
          </div>
          {sStdout && (
            <pre className="whitespace-pre-wrap text-agent-foreground leading-relaxed">
              {sStdout}
            </pre>
          )}
          {sStderr && (
            <pre className="whitespace-pre-wrap text-agent-error leading-relaxed">
              {sStderr}
            </pre>
          )}
          {result.error != null && (
            <div className="text-agent-error">{String(result.error)}</div>
          )}
        </div>
      );
    }
    case "collectJobResults": {
      const crSuccess = Boolean(result.success);
      const crLogs = String(result.logs || "");
      const crJobStatus = result.jobStatus as Record<string, unknown> | undefined;
      return (
        <div className="space-y-1">
          <div className={crSuccess ? "text-agent-success" : "text-agent-error"}>
            {crSuccess ? "Results collected" : "Failed to collect results"}
            {result.jobName ? ` — ${String(result.jobName)}` : ""}
          </div>
          {crJobStatus && (
            <div className="text-agent-muted text-xs">
              Active: {String(crJobStatus.active ?? 0)} | Succeeded: {String(crJobStatus.succeeded ?? 0)} | Failed: {String(crJobStatus.failed ?? 0)}
            </div>
          )}
          {crLogs && (
            <pre className="whitespace-pre-wrap text-agent-foreground leading-relaxed max-h-[400px] overflow-y-auto overflow-x-hidden">
              {crLogs}
            </pre>
          )}
          {result.logsError ? (
            <pre className="whitespace-pre-wrap text-agent-error leading-relaxed">
              {String(result.logsError)}
            </pre>
          ) : null}
        </div>
      );
    }
    case "prepareK8sJob": {
      const success = Boolean(result.success);
      const review = result.review as Record<string, unknown> | undefined;
      return (
        <div className="space-y-1">
          <div className={success ? "text-agent-success" : "text-agent-error"}>
            {success ? "Job prepared" : "Job preparation failed"}
            {result.jobName ? ` — ${String(result.jobName)}` : ""}
          </div>
          {result.namespace ? (
            <div className="text-agent-muted text-xs">
              Namespace: {String(result.namespace)}
            </div>
          ) : null}
          {review ? (
            <div className="text-agent-muted text-xs">
              {review.command ? `Command: ${String(review.command)}` : "Review ready"}
              {review.resources ? " | Resources configured" : ""}
            </div>
          ) : null}
          {result.jobSpecHash ? (
            <div className="text-agent-muted text-xs">
              Hash: <span className="font-mono">{String(result.jobSpecHash)}</span>
            </div>
          ) : null}
          {result.error != null && (
            <div className="text-agent-error">{String(result.error)}</div>
          )}
        </div>
      );
    }
    case "runK8sJob": {
      const success = Boolean(result.success);
      return (
        <div className="space-y-1">
          <div className={success ? "text-agent-success" : "text-agent-error"}>
            {success ? "Job submitted" : "Job submission blocked or failed"}
            {result.jobName ? ` — ${String(result.jobName)}` : ""}
          </div>
          {result.namespace ? (
            <div className="text-agent-muted text-xs">
              Namespace: {String(result.namespace)}
            </div>
          ) : null}
          {result.error != null && (
            <div className="text-agent-error">{String(result.error)}</div>
          )}
        </div>
      );
    }
    case "waitForK8sJob": {
      return (
        <div className="space-y-1">
          <div className={result.status === "failed" ? "text-agent-error" : "text-agent-success"}>
            Status: {String(result.status || "unknown")}
          </div>
          {result.reason ? (
            <div className="text-agent-muted text-xs">
              Reason: {String(result.reason)}
            </div>
          ) : null}
          {result.message ? (
            <pre className="whitespace-pre-wrap text-agent-foreground leading-relaxed">
              {String(result.message)}
            </pre>
          ) : null}
        </div>
      );
    }
    case "collectK8sJobLogs": {
      const logs = String(result.logs || "");
      return (
        <div className="space-y-1">
          {result.podName ? (
            <div className="text-agent-muted text-xs">
              Pod: {String(result.podName)}
            </div>
          ) : null}
          {logs ? (
            <pre className="whitespace-pre-wrap text-agent-foreground leading-relaxed max-h-[400px] overflow-y-auto overflow-x-hidden">
              {logs}
            </pre>
          ) : null}
          {result.logsError ? (
            <pre className="whitespace-pre-wrap text-agent-error leading-relaxed">
              {String(result.logsError)}
            </pre>
          ) : null}
        </div>
      );
    }
    case "cleanupK8sJob": {
      const success = Boolean(result.success);
      return (
        <div className="space-y-1">
          <div className={success ? "text-agent-success" : "text-agent-error"}>
            {success ? "Job deleted" : "Job cleanup blocked or failed"}
            {result.jobName ? ` — ${String(result.jobName)}` : ""}
          </div>
          {result.output ? (
            <pre className="whitespace-pre-wrap text-agent-foreground leading-relaxed">
              {String(result.output)}
            </pre>
          ) : null}
          {result.error != null && (
            <div className="text-agent-error">{String(result.error)}</div>
          )}
        </div>
      );
    }
    default:
      return (
        <pre className="whitespace-pre-wrap text-agent-foreground">
          {JSON.stringify(result, null, 2)}
        </pre>
      );
  }
}

function ToolCallBlockImpl({ part }: { part: ToolInvocationPart }) {
  const t = useTranslations("agent");

  const toolName = getToolNameFromPart(part);
  const args = part.input as Record<string, unknown> | undefined;
  const icon = TOOL_ICONS[toolName] || <Terminal className="h-3.5 w-3.5" />;
  const summary = getToolSummary(toolName, args);
  const toolLabelKey = `toolLabels.${toolName}`;
  const toolLabel = t.has(toolLabelKey) ? t(toolLabelKey) : null;
  const isDone = part.state === "output-available";
  const result = part.output as Record<string, unknown> | undefined;
  // 软失败识别：即使 state 是 output-available（远程 Agent 误标"完成"），
  // 只要结果里有非零退出码 / error 信号，也判定为失败并告知用户。
  const softFail = detectToolFailure(toolName, part.state, part.output);
  const isError = part.state === "output-error" || softFail.failed;
  const isRunning = !isDone && !isError;
  const [expandedOverride, setExpanded] = useState<boolean | null>(null);
  const expanded = expandedOverride ?? isError;
  const detailsId = useId();

  return (
    <div className="my-0.5 min-w-0 text-[11px] text-muted-foreground">
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        aria-expanded={expanded}
        aria-controls={expanded ? detailsId : undefined}
        className="flex min-h-7 w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left focus-visible:outline-ring"
      >
        <span className={`flex shrink-0 items-center ${isError ? "text-destructive" : "text-muted-foreground"}`} aria-hidden="true">
          {isRunning ? <Loader2 className="size-3.5 animate-spin" /> : icon}
        </span>
        <span className="max-w-[45%] shrink-0 truncate font-normal text-muted-foreground" title={toolName}>
          {toolLabel ?? toolName}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground" title={summary}>{summary}</span>
        {isError ? (
          <span className="flex shrink-0 items-center gap-1 text-destructive"><AlertCircle className="size-3" />失败</span>
        ) : isRunning ? (
          <span className="shrink-0 text-muted-foreground">运行中</span>
        ) : (
          <Check className="size-3 shrink-0 text-muted-foreground" aria-label="完成" />
        )}
        {expanded
          ? <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          : <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
      </button>

      {expanded && (
        <div id={detailsId} className="ml-4 min-w-0 space-y-2 break-words border-l border-border py-1.5 pl-3 pr-2 text-[11px] leading-relaxed">
          {/* Tool-specific rendering */}
          {toolName === "bash" && args && (
            <div className="text-agent-success">$ {String(args.command)}</div>
          )}
          {toolName === "readFile" && args && (
            <div className="text-agent-muted">
              Reading: {String(args.filePath)}
            </div>
          )}
          {toolName === "writeFile" && args && (
            <div className="text-agent-muted">
              Writing: {String(args.filePath)}
            </div>
          )}
          {toolName === "grep" && args && (
            <div className="text-agent-muted">
              Pattern: {String(args.pattern)}
              {args.include ? ` | Include: ${String(args.include)}` : null}
            </div>
          )}
          {toolName === "kubectl" && args && (
            <div className="text-agent-success">
              $ {args.useVcctl ? "vcctl" : "kubectl"} {String(args.subcommand)}
              {!args.useVcctl && args.namespace ? ` -n ${String(args.namespace)}` : ""}
            </div>
          )}
          {toolName === "submitK8sJob" && args && (
            <div className="text-agent-muted space-y-0.5">
              <div>Job: <span className="text-agent-accent">{String(args.jobName)}</span> | Image: <span className="text-agent-foreground">{String(args.image || "default")}</span> | GPUs: <span className="text-agent-purple">{String(args.gpuCount || 4)}</span></div>
              <div className="text-agent-success">$ {String(args.command)}</div>
            </div>
          )}
          {toolName === "collectJobResults" && args && (
            <div className="text-agent-muted space-y-0.5">
              <div>📋 Collecting results for: <span className="text-agent-accent">{String(args.jobName)}</span></div>
              {args.namespace ? <div>Namespace: <span className="text-agent-foreground">{String(args.namespace)}</span></div> : null}
            </div>
          )}
          {[
            "prepareK8sJob",
            "runK8sJob",
            "waitForK8sJob",
            "collectK8sJobLogs",
            "cleanupK8sJob",
          ].includes(toolName) && args && (
            <div className="text-agent-muted space-y-0.5">
              {args.profileId ? <div>Profile: <span className="text-agent-accent">{String(args.profileId)}</span></div> : null}
              {args.jobName ? <div>Job: <span className="text-agent-accent">{String(args.jobName)}</span></div> : null}
              {args.namespace ? <div>Namespace: <span className="text-agent-foreground">{String(args.namespace)}</span></div> : null}
              {args.image ? <div>Image: <span className="text-agent-foreground">{String(args.image)}</span></div> : null}
              {args.command ? (
                <div className="text-agent-success">
                  $ {Array.isArray(args.command)
                    ? args.command.map(String).join(" ")
                    : String(args.command)}
                </div>
              ) : null}
            </div>
          )}

          {/* Error —— 醒目的失败告知条：明确告诉用户「这一步没成功」并给出原因 */}
          {isError && (
            <div className="tool-fail-notice">
              <div className="tool-fail-title">
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                <span>这一步执行失败{toolLabel ? `：${toolLabel}` : `（${toolName}）`}</span>
              </div>
              {part.errorText || softFail.reason ? (
                <div className="tool-fail-reason">{part.errorText || softFail.reason}</div>
              ) : (
                <div className="tool-fail-reason">该步骤未成功完成，Agent 会尝试其它方式继续；若最终无法完成，请检查环境或重试。</div>
              )}
            </div>
          )}

          {/* Result —— 软失败时已用失败告知条呈现原因，不再重复渲染原始结果 */}
          {isDone && result && !isError && (
            <div className="max-h-[300px] overflow-y-auto overflow-x-hidden">
              {renderToolResult(toolName, result)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// 流式增量只改变当前步骤，已完成的工具块应跳过重渲染，
// 避免长任务执行期间反复解析/绘制历史输出造成主线程卡顿。
export const ToolCallBlock = React.memo(ToolCallBlockImpl);
