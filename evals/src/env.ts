export const gatewayEnvKeys = [
  "CLOUDFLARE_API_KEY",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_GATEWAY_ID",
] as const;

export type GatewayEnvKey = (typeof gatewayEnvKeys)[number];

export type GatewayEnv = {
  apiKey: string;
  accountId: string;
  gatewayId: string;
};

export function missingGatewayEnv(env: NodeJS.ProcessEnv = process.env): GatewayEnvKey[] {
  return gatewayEnvKeys.filter((key) => !env[key]);
}

export function readGatewayEnv(env: NodeJS.ProcessEnv = process.env): GatewayEnv {
  const missing = missingGatewayEnv(env);
  if (missing.length > 0) {
    throw new Error(`missing Cloudflare gateway env: ${missing.join(", ")}`);
  }

  return {
    apiKey: env.CLOUDFLARE_API_KEY!,
    accountId: env.CLOUDFLARE_ACCOUNT_ID!,
    gatewayId: env.CLOUDFLARE_GATEWAY_ID!,
  };
}

export function gatewayBaseUrl(env: GatewayEnv): string {
  return `https://gateway.ai.cloudflare.com/v1/${env.accountId}/${env.gatewayId}/compat`;
}
