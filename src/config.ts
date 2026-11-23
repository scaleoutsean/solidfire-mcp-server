export interface SolidFireConfig {
  clusterHost: string;
  clusterPort: number;
  nodeHost?: string;
  nodePort: number;
  username: string;
  password: string;
  apiVersion: string;
  rootCaCert?: string;
  rejectUnauthorized: boolean;
  requestTimeoutMs: number;
}

function required(
  environment: NodeJS.ProcessEnv,
  name: string,
): string {
  const value = environment[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable ${name}.`);
  }
  return value;
}

function port(environment: NodeJS.ProcessEnv, name: string, fallback: number) {
  const raw = environment[name];
  const parsed = raw === undefined ? fallback : Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`${name} must be an integer between 1 and 65535.`);
  }
  return parsed;
}

export function loadSolidFireConfig(
  environment: NodeJS.ProcessEnv = process.env,
): SolidFireConfig {
  const insecure = environment.SOLIDFIRE_INSECURE_TLS === "true";
  if (environment.SOLIDFIRE_INSECURE_TLS && !insecure) {
    throw new Error("SOLIDFIRE_INSECURE_TLS must be the literal value true or unset.");
  }

  const nodeHost = environment.SF_NODE_HOST?.trim();
  const timeout = environment.SF_REQUEST_TIMEOUT_MS
    ? Number.parseInt(environment.SF_REQUEST_TIMEOUT_MS, 10)
    : 30_000;
  if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 120_000) {
    throw new Error("SF_REQUEST_TIMEOUT_MS must be between 1000 and 120000.");
  }

  return {
    clusterHost: required(environment, "SF_HOST"),
    clusterPort: port(environment, "SF_PORT", 443),
    ...(nodeHost ? { nodeHost } : {}),
    nodePort: port(environment, "SF_NODE_PORT", 442),
    username: required(environment, "SF_USERNAME"),
    password: required(environment, "SF_PASSWORD"),
    apiVersion: required(environment, "SF_API_VERSION"),
    ...(environment.SF_ROOT_CA_CERT?.trim()
      ? { rootCaCert: environment.SF_ROOT_CA_CERT.trim() }
      : {}),
    rejectUnauthorized: !insecure,
    requestTimeoutMs: timeout,
  };
}
