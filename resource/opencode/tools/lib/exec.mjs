#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";

export class CommandError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "CommandError";
    Object.assign(this, details);
  }
}

function describe(command, args) {
  return [command, ...args].join(" ");
}

function tail(text, lines = 40) {
  return (text ?? "").trimEnd().split("\n").slice(-lines).join("\n");
}

/**
 * Runs a command and fails on a non-zero exit. Output streams to the terminal unless `capture` is set.
 * Returns `{ status, stdout, stderr }`.
 */
export function run(command, args, options = {}) {
  const { cwd, env, capture = false, allowFailure = false, input } = options;
  const merged = { ...process.env };
  for (const [key, value] of Object.entries(env ?? {})) {
    if (value !== undefined) merged[key] = value;
  }
  const result = spawnSync(command, args, {
    cwd,
    env: merged,
    encoding: "utf8",
    stdio: capture ? ["pipe", "pipe", "pipe"] : input === undefined ? "inherit" : ["pipe", "inherit", "inherit"],
    input,
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
  });
  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  const stderr = typeof result.stderr === "string" ? result.stderr : "";
  if (result.error) {
    throw new CommandError(`${describe(command, args)} could not start: ${result.error.message}`, {
      command,
      stderr: result.error.message,
    });
  }
  if (result.status !== 0 && !allowFailure) {
    const detail = tail(stderr) || tail(stdout);
    throw new CommandError(
      `${describe(command, args)} exited with status ${result.status}${detail ? `\n${detail}` : ""}`,
      { command, status: result.status, stderr },
    );
  }
  return { status: result.status, stdout, stderr };
}

export function git(args, options = {}) {
  return run("git", args, options);
}

/** Runs git and returns trimmed stdout. */
export function gitText(args, options = {}) {
  return git(args, { ...options, capture: true }).stdout.trim();
}

/** Environment that stops git from discovering a repository above `directory`. */
export function detachedFromRepo(directory) {
  return { GIT_CEILING_DIRECTORIES: path.resolve(directory).split(path.sep).join("/") };
}
