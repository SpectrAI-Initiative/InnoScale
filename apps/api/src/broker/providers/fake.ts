import type {
  LiveProviderInstance,
  ProviderCreateInput,
  ProviderInstance,
  ProviderName,
  RuntimeImage,
  SandboxProvider,
} from "../types";

/**
 * In-memory provider for tests and for control-plane work before a real
 * runtime exists. `failNext` / `hang` script failures.
 */
export class FakeSandboxProvider implements SandboxProvider {
  readonly name: ProviderName;
  readonly instances = new Map<string, { sandboxId: string; running: boolean; input: ProviderCreateInput }>();
  readonly created: ProviderCreateInput[] = [];
  readonly destroyed: string[] = [];
  /** Set in tests that need commands inside the sandbox (checkpoints). */
  exec?: SandboxProvider["exec"];
  snapshotState?: SandboxProvider["snapshotState"];
  dropState?: SandboxProvider["dropState"];
  stateAvailable?: SandboxProvider["stateAvailable"];
  failNext = 0;
  hang = false;
  createDelayMs = 0;
  private counter = 0;

  constructor(name: ProviderName = "docker", private readonly supportsPause = true) {
    this.name = name;
    if (!supportsPause) {
      this.pause = undefined;
      this.resume = undefined;
    }
  }

  async create(input: ProviderCreateInput, signal?: AbortSignal): Promise<ProviderInstance> {
    this.created.push(input);
    if (this.hang) {
      await new Promise<void>((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    }
    if (this.createDelayMs) await new Promise((r) => setTimeout(r, this.createDelayMs));
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new Error("fake create failure");
    }
    const providerRef = `fake-${++this.counter}`;
    this.instances.set(providerRef, { sandboxId: input.sandboxId, running: true, input });
    return { providerRef, endpoint: `http://${providerRef}:${input.runtime.port}` };
  }

  async destroy(providerRef: string): Promise<void> {
    this.destroyed.push(providerRef);
    this.instances.delete(providerRef);
  }

  async list(): Promise<LiveProviderInstance[]> {
    return [...this.instances.entries()].map(([providerRef, i]) => ({
      providerRef,
      sandboxId: i.sandboxId,
      running: i.running,
    }));
  }

  async isAlive(providerRef: string): Promise<boolean> {
    return this.instances.get(providerRef)?.running === true;
  }

  async bakedEnv(providerRef: string, key: string): Promise<string | null> {
    const value = this.instances.get(providerRef)?.input.env[key];
    return value ? value : null;
  }

  pause? = async (providerRef: string): Promise<void> => {
    const instance = this.instances.get(providerRef);
    if (!instance) throw new Error("no such instance");
    instance.running = false;
  };

  resume? = async (providerRef: string, runtime: RuntimeImage): Promise<ProviderInstance> => {
    const instance = this.instances.get(providerRef);
    if (!instance) throw new Error("no such instance");
    instance.running = true;
    return { providerRef, endpoint: `http://${providerRef}:${runtime.port}` };
  };

  /** Simulate the instance dying underneath the broker. */
  kill(providerRef: string): void {
    const instance = this.instances.get(providerRef);
    if (instance) instance.running = false;
  }
}
