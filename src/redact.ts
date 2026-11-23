const REDACTED_KEYS = new Set([
  "authorization",
  "initiatorsecret",
  "password",
  "targetsecret",
]);

export function redactSensitiveValues(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveValues(item));
  }

  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [
        key,
        REDACTED_KEYS.has(key.toLocaleLowerCase("en-US"))
          ? "<redacted>"
          : redactSensitiveValues(child),
      ]),
    );
  }

  return value;
}
