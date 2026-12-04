import { getPool } from "@/lib/db";
import { createMysqlOidcRepository } from "./mysql-repository";
import type { Identity, Transaction } from "./protocol";

export interface OidcRepository {
  save(tx: Transaction): Promise<void>;
  consume(stateHash: string, bindingHash: string): Promise<Transaction | null>;
  resolve(identity: Identity): Promise<{ id: string; role: "user" | "admin"; needsNickname: boolean }>;
}

// MySQL adapter via mysql2 pool. Protocol/HTTP code depends only on OidcRepository.
export const oidcRepository: OidcRepository = createMysqlOidcRepository(getPool());
