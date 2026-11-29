export type CosConfig = {
  secretId: string;
  secretKey: string;
  bucket: string;
  region: string;
  keyPrefix: string;
};

type CosEnv = Record<string, string | undefined>;

export function readCosConfig(
  env: CosEnv = process.env,
): CosConfig | null {
  const secretId = env.COS_SECRET_ID?.trim() ?? "";
  const secretKey = env.COS_SECRET_KEY?.trim() ?? "";
  const bucket = env.COS_BUCKET?.trim() ?? "";
  const region = env.COS_REGION?.trim() ?? "";
  const keyPrefix = (env.COS_KEY_PREFIX?.trim() || "agent").replace(/^\/+|\/+$/g, "");
  if (!secretId || !secretKey || !bucket || !region) {
    return null;
  }
  return { secretId, secretKey, bucket, region, keyPrefix };
}

export function requireCosConfig(
  env: CosEnv = process.env,
): CosConfig {
  const config = readCosConfig(env);
  if (!config) {
    throw new Error(
      "COS_BUCKET, COS_REGION, COS_SECRET_ID and COS_SECRET_KEY are required for agent history",
    );
  }
  return config;
}
