import { describe, expect, it, vi } from "vitest";
import { SandboxConfigError, SandboxProviderError } from "../errors";
import { GENERAL_TIER } from "../tiers";
import type { ProviderCreateInput } from "../types";
import { chmod, mkdtemp, stat } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { DockerSandboxProvider, controlPlanePathForHost, envValueFromContainerEnv, loosenMountForRuntimeUser, passwordFromContainerEnv, type DockerRunner } from "./docker";

const baseConfig = {
  network: "innoscale-sandbox",
  endpointMode: "network" as const,
  pathMap: [{ from: "/research", to: "/data/innoscale/research" }],
  enforceDiskQuota: false,
  isolation: "required" as const,
};

function input(extra: Partial<ProviderCreateInput> = {}): ProviderCreateInput {
  return {
    sandboxId: "sbx_abc",
    userId: "u1",
    sessionId: "s1",
    workspaceId: "w1",
    workspacePath: "/research/u1/proj",
    tier: GENERAL_TIER,
    runtime: { pinId: "v1", image: "innoscale-opencode-runtime:v1", port: 4096, healthPath: "/" },
    env: { INNOSCALE_RELAY_TOKEN: "t" },
    ...extra,
  };
}

/** Fake `docker` that answers the calls the provider makes. */
function fakeDocker(overrides: Partial<Record<string, (args: string[]) => string>> = {}) {
  const calls: string[][] = [];
  const run: DockerRunner = async (args) => {
    calls.push(args);
    const handler = overrides[args[0]];
    if (handler) return handler(args);
    switch (args[0]) {
      case "network":
        return '{"icc":"false","isolated":"1"}';
      case "create":
        return "containerid\n";
      case "inspect":
        return args.includes("{{.State.Running}}") ? "true\n" : "172.30.0.5\n";
      case "port":
        return "127.0.0.1:49153\n";
      default:
        return "";
    }
  };
  return { run, calls };
}

describe("DockerSandboxProvider", () => {
  it("starts one labelled, resource-limited container with the workspace bind-mounted", async () => {
    const docker = fakeDocker();
    const probe = vi.fn(async () => true);
    const provider = new DockerSandboxProvider({ config: baseConfig, run: docker.run, probe });

    const instance = await provider.create(input());

    expect(instance).toEqual({ providerRef: "innoscale-sbx_abc", endpoint: "http://172.30.0.5:4096" });
    const runArgs = docker.calls.find((c) => c[0] === "create")!;
    const flag = (name: string) => runArgs[runArgs.indexOf(name) + 1];
    expect(flag("--cpus")).toBe("4");
    expect(flag("--memory")).toBe("8192m");
    expect(flag("--network")).toBe("innoscale-sandbox");
    expect(flag("--mount")).toBe("type=bind,source=/data/innoscale/research/u1/proj,target=/workspace");
    expect(runArgs).toContain("innoscale.sandbox.id=sbx_abc");
    expect(runArgs).toContain("innoscale.sandbox.network=innoscale-sandbox");
    expect(runArgs).toContain("INNOSCALE_RELAY_TOKEN=t");
    expect(runArgs).toContain("no-new-privileges");
    expect(runArgs).toContain("--init");
    expect(runArgs.at(-1)).toBe("innoscale-opencode-runtime:v1");
    expect(probe).toHaveBeenCalledWith("http://172.30.0.5:4096/", undefined);
  });

  it("places restored runtime state before starting the container", async () => {
    const docker = fakeDocker();
    const binaryCalls: Array<{ args: string[]; input?: Buffer }> = [];
    const runBinary = vi.fn(async (args: string[], options?: { input?: Buffer }) => {
      binaryCalls.push({ args, input: options?.input });
      return { stdout: Buffer.alloc(0), stderr: "", exitCode: 0 };
    });
    const provider = new DockerSandboxProvider({ config: baseConfig, run: docker.run, runBinary, probe: async () => true });
    const state = Buffer.from("tar");

    await provider.create(input({ initialState: state }));

    expect(binaryCalls).toEqual([{ args: ["cp", "-", "innoscale-sbx_abc:/"], input: state }]);
    const order = docker.calls.map((c) => c[0]);
    expect(order.indexOf("create")).toBeLessThan(order.indexOf("start"));
    // cp happened between create and start: start is issued only after runBinary resolved.
    expect(runBinary).toHaveBeenCalledTimes(1);
  });

  it("fails the create and removes the container when the state copy fails", async () => {
    const docker = fakeDocker();
    const runBinary = vi.fn(async () => ({ stdout: Buffer.alloc(0), stderr: "no space left", exitCode: 1 }));
    const provider = new DockerSandboxProvider({ config: baseConfig, run: docker.run, runBinary, probe: async () => true });
    await expect(provider.create(input({ initialState: Buffer.from("x") }))).rejects.toThrow(/no space left/);
    expect(docker.calls.some((c) => c[0] === "start")).toBe(false);
    expect(docker.calls).toContainEqual(["rm", "--force", "--volumes", "innoscale-sbx_abc"]);
  });

  it("runs commands inside the sandbox with binary-safe output", async () => {
    const runBinary = vi.fn(async () => ({ stdout: Buffer.from([0, 255]), stderr: "", exitCode: 0 }));
    const provider = new DockerSandboxProvider({ config: baseConfig, run: fakeDocker().run, runBinary });
    const result = await provider.exec("innoscale-sbx_abc", ["sh", "-c", "true"], { input: Buffer.from("in") });
    expect(result.stdout).toEqual(Buffer.from([0, 255]));
    expect(runBinary).toHaveBeenCalledWith(
      ["exec", "--interactive", "innoscale-sbx_abc", "sh", "-c", "true"],
      { input: Buffer.from("in"), timeoutMs: 120_000 },
    );
  });

  it("adds the 10 GiB disk quota when enabled", async () => {
    const docker = fakeDocker();
    const provider = new DockerSandboxProvider({ config: { ...baseConfig, enforceDiskQuota: true }, run: docker.run, probe: async () => true });
    await provider.create(input());
    const runArgs = docker.calls.find((c) => c[0] === "create")!;
    expect(runArgs[runArgs.indexOf("--storage-opt") + 1]).toBe("size=10G");
  });

  it("publishes the port on loopback in published mode", async () => {
    const docker = fakeDocker();
    const provider = new DockerSandboxProvider({ config: { ...baseConfig, endpointMode: "published" }, run: docker.run, probe: async () => true });
    const instance = await provider.create(input());
    expect(instance.endpoint).toBe("http://127.0.0.1:49153");
    expect(docker.calls.find((c) => c[0] === "create")).toContain("127.0.0.1::4096");
  });

  it("refuses workspace paths outside the path map or with ..", async () => {
    const provider = new DockerSandboxProvider({ config: baseConfig, run: fakeDocker().run, probe: async () => true });
    await expect(provider.create(input({ workspacePath: "/etc" }))).rejects.toBeInstanceOf(SandboxConfigError);
    expect(() => provider.hostPathFor("/research/../etc")).toThrow(SandboxConfigError);
    expect(provider.hostPathFor("/research/u1/a")).toBe("/data/innoscale/research/u1/a");
    expect(() => provider.hostPathFor("/researchers/x")).toThrow(SandboxConfigError);
  });

  it("removes the container when the runtime never becomes healthy", async () => {
    const docker = fakeDocker();
    const provider = new DockerSandboxProvider({ config: baseConfig, run: docker.run, probe: async () => false, healthIntervalMs: 1 });
    const controller = new AbortController();
    const pending = provider.create(input(), controller.signal);
    setTimeout(() => controller.abort(), 20);

    await expect(pending).rejects.toBeInstanceOf(SandboxProviderError);
    expect(docker.calls).toContainEqual(["rm", "--force", "--volumes", "innoscale-sbx_abc"]);
  });

  it("treats destroying a missing container as done", async () => {
    const docker = fakeDocker({
      rm: () => {
        throw new Error("docker rm failed: Error: No such container: innoscale-sbx_x");
      },
    });
    const provider = new DockerSandboxProvider({ config: baseConfig, run: docker.run });
    await expect(provider.destroy("innoscale-sbx_x")).resolves.toBeUndefined();
  });

  it("refuses a network that was not prepared by sandbox-network.sh", async () => {
    const docker = fakeDocker({ network: () => '{"icc":"true","isolated":""}' });
    const provider = new DockerSandboxProvider({ config: baseConfig, run: docker.run, probe: async () => true });
    await expect(provider.create(input())).rejects.toThrow(/not an isolated sandbox network/);
    expect(docker.calls.some((c) => c[0] === "create")).toBe(false);
  });

  it("creates an icc-off network when isolation is off and the network is missing", async () => {
    const docker = fakeDocker({
      network: (args) => {
        if (args[1] === "inspect") throw new Error("No such network");
        return "id\n";
      },
    });
    const provider = new DockerSandboxProvider({ config: { ...baseConfig, isolation: "off" }, run: docker.run, probe: async () => true });
    await provider.create(input());
    expect(docker.calls).toContainEqual([
      "network", "create", "--opt", "com.docker.network.bridge.enable_icc=false", "--label", "innoscale.sandbox=1", "innoscale-sandbox",
    ]);
  });

  it("lists labelled containers scoped to this network for reconciliation", async () => {
    const docker = fakeDocker({
      ps: () =>
        "innoscale-sbx_a\trunning\tsbx_a\t2026-12-25 04:00:00 +0000 UTC\ninnoscale-sbx_b\texited\t\t\n",
    });
    const provider = new DockerSandboxProvider({ config: baseConfig, run: docker.run });
    await expect(provider.list()).resolves.toEqual([
      {
        providerRef: "innoscale-sbx_a",
        running: true,
        sandboxId: "sbx_a",
        createdAt: "2026-12-25T04:00:00.000Z",
      },
      { providerRef: "innoscale-sbx_b", running: false, sandboxId: null },
    ]);
    expect(docker.calls).toContainEqual([
      "ps", "--all",
      "--filter", "label=innoscale.sandbox=1",
      "--filter", "label=innoscale.sandbox.network=innoscale-sandbox",
      "--format", '{{.Names}}\t{{.State}}\t{{.Label "innoscale.sandbox.id"}}\t{{.CreatedAt}}',
    ]);
  });

  it("reads the password the container was started with, not a later one", async () => {
    const docker = fakeDocker({
      inspect: () =>
        "PATH=/usr/bin\nOPENCODE_SERVER_PASSWORD=legacy\nOPENCODE_PASSWORD=baked=secret\nINNOSCALE_SANDBOX_ID=sbx_a\n",
    });
    const provider = new DockerSandboxProvider({ config: baseConfig, run: docker.run });

    await expect(provider.runtimePassword("innoscale-sbx_a")).resolves.toBe("baked=secret");
    await expect(provider.runtimePassword("innoscale-sbx_a")).resolves.toBe("baked=secret");

    const inspects = docker.calls.filter((c) => c[0] === "inspect");
    expect(inspects).toHaveLength(1);
  });

  it("reads one baked env value and ignores a blank one", () => {
    const text = "INNOSCALE_RELAY_KEY=relay-key\nINNOSCALE_RELAY_BASE_URL=\nPATH=/bin\n";
    expect(envValueFromContainerEnv(text, "INNOSCALE_RELAY_KEY")).toBe("relay-key");
    expect(envValueFromContainerEnv(text, "INNOSCALE_RELAY_BASE_URL")).toBeNull();
    expect(envValueFromContainerEnv(text, "MISSING")).toBeNull();
  });

  it("falls back to the legacy password name and to nothing", () => {
    expect(passwordFromContainerEnv("OPENCODE_SERVER_PASSWORD=legacy\n")).toBe("legacy");
    expect(passwordFromContainerEnv("OPENCODE_PASSWORD=\nPATH=/bin\n")).toBeNull();
    expect(passwordFromContainerEnv("")).toBeNull();
  });

  it("reports a stopped container as not alive", async () => {
    const docker = fakeDocker({ inspect: () => "false\n" });
    const provider = new DockerSandboxProvider({ config: baseConfig, run: docker.run, probe: async () => true });
    await expect(provider.isAlive("innoscale-sbx_a", "http://x:4096")).resolves.toBe(false);
  });

  it("runs as root only for Windows host bind mounts when isolation is off", async () => {
    const winDocker = fakeDocker();
    const winProvider = new DockerSandboxProvider({
      config: {
        ...baseConfig,
        isolation: "off",
        pathMap: [{ from: "/research", to: "C:/Users/demo/workspace" }],
      },
      run: winDocker.run,
      probe: async () => true,
    });
    await winProvider.create(input());
    const winArgs = winDocker.calls.find((c) => c[0] === "create")!;
    expect(winArgs[winArgs.indexOf("--user") + 1]).toBe("0:0");

    const posixDocker = fakeDocker();
    const posixProvider = new DockerSandboxProvider({
      config: { ...baseConfig, isolation: "off" },
      run: posixDocker.run,
      probe: async () => true,
    });
    await posixProvider.create(input());
    expect(posixDocker.calls.find((c) => c[0] === "create")!).not.toContain("--user");

    const strictDocker = fakeDocker();
    const strictProvider = new DockerSandboxProvider({
      config: {
        ...baseConfig,
        isolation: "required",
        pathMap: [{ from: "/research", to: "C:/Users/demo/workspace" }],
      },
      run: strictDocker.run,
      probe: async () => true,
    });
    await strictProvider.create(input());
    expect(strictDocker.calls.find((c) => c[0] === "create")!).not.toContain("--user");
  });

  it("maps a host workspace back to the control-plane mount and opens it for the runtime uid", async () => {
    expect(controlPlanePathForHost("D:/InnoScale/workspace/users/u1", [{ from: "/research", to: "D:/InnoScale/workspace" }])).toBe("/research/users/u1");
    expect(controlPlanePathForHost("/data/other", [{ from: "/research", to: "/data/innoscale/research" }])).toBeNull();
    const dir = await mkdtemp(join(tmpdir(), "sandbox-mount-"));
    await chmod(dir, 0o700);
    await loosenMountForRuntimeUser(dir, [{ from: dir, to: dir }]);
    const mode = (await stat(dir)).mode & 0o777;
    // Windows reports a chmod 0777 directory as 0666. Inside the Linux api container it is 0777.
    expect(mode & 0o200).toBe(0o200);
    if (process.platform !== "win32") expect(mode).toBe(0o777);
  });

  it("wires optional snapshot simulation only when snapshotMode is enabled", async () => {
    const defaultProvider = new DockerSandboxProvider({ config: baseConfig, run: fakeDocker().run });
    expect(defaultProvider.snapshotState).toBeUndefined();

    const failAuthProvider = new DockerSandboxProvider({
      config: { ...baseConfig, snapshotMode: "fail_auth" },
      run: fakeDocker().run,
    });
    await expect(failAuthProvider.snapshotState!("innoscale-sbx_a")).rejects.toThrow(/AuthFailure\.UnauthorizedOperation/);

    const failQuotaProvider = new DockerSandboxProvider({
      config: { ...baseConfig, snapshotMode: "fail_quota" },
      run: fakeDocker().run,
    });
    await expect(failQuotaProvider.snapshotState!("innoscale-sbx_a")).rejects.toThrow(/LimitExceeded\.SandboxSnapshot/);

    const okProvider = new DockerSandboxProvider({
      config: { ...baseConfig, snapshotMode: "mock_ok" },
      run: fakeDocker().run,
    });
    await expect(okProvider.snapshotState!("innoscale-sbx_a")).resolves.toMatchObject({ kind: "docker-mock-snapshot" });
  });
});
