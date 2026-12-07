#!/usr/bin/env node
/**
 * Host dev loop for the current architecture: Vite SPA (apps/web) and
 * Fastify control plane (apps/api). Does not start Next.js.
 *
 * The product stack (gateway, Keycloak, cloud MySQL) still starts with
 * scripts/docker-up-local.ps1 or scripts/docker-up-local.sh.
 * API listens on 8787; the SPA on 5173 and proxies /api there.
 */

import { spawn } from "node:child_process";

const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
const services = [
  { name: "api", args: ["--prefix", "apps/api", "run", "dev"] },
  { name: "web", args: ["--prefix", "apps/web", "run", "dev"] },
];

let shuttingDown = false;
const children = [];

function stop(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
    }
  }
  setTimeout(() => process.exit(code), 100);
}

for (const service of services) {
  const child = spawn(npmCmd, service.args, {
    stdio: "inherit",
    env: process.env,
    shell: process.platform === "win32",
  });
  child.on("exit", (code, signal) => {
    if (shuttingDown) return;
    const exitCode = signal ? 1 : (code ?? 1);
    if (exitCode !== 0) {
      console.error(`[${service.name}] exited (${signal ?? code})`);
    }
    stop(exitCode);
  });
  children.push(child);
}

process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));
