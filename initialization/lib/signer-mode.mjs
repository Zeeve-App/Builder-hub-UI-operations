export function optionalEnv(env, names, defaultValue = "") {
  const candidates = Array.isArray(names) ? names : [names];
  for (const name of candidates) {
    const value = env[name];
    if (value !== undefined && String(value).trim() !== "") return String(value).trim();
  }
  return defaultValue;
}

export function buildCastSignerCommandLines({ privateKeyVariable = "$PRIVATE_KEY" } = {}) {
  return [`  --private-key ${privateKeyVariable}`];
}
