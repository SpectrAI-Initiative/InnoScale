import { getObjectBytes, putObjectBytes } from "../../../../../src/lib/storage/cos-client";
import type { CosConfig } from "../../../../../src/lib/storage/cos-config";

/** Where checkpoint objects live. COS in deployments; memory in tests. */
export interface BlobStore {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<Buffer | null>;
}

/** Uses the environment's agent-history bucket and CAM user (daily / prod are separate). */
export class CosBlobStore implements BlobStore {
  constructor(private readonly config: CosConfig) {}

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    await putObjectBytes(this.config, key, body, contentType);
  }

  get(key: string): Promise<Buffer | null> {
    return getObjectBytes(this.config, key);
  }
}

export class MemoryBlobStore implements BlobStore {
  readonly objects = new Map<string, { body: Buffer; contentType: string }>();

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    this.objects.set(key, { body: Buffer.from(body), contentType });
  }

  async get(key: string): Promise<Buffer | null> {
    const object = this.objects.get(key);
    return object ? Buffer.from(object.body) : null;
  }
}
