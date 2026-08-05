import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";

function expandUserPath(path) {
  const text = String(path || "").trim();
  if (text === "~") return homedir();
  if (text.startsWith("~/")) return resolve(homedir(), text.slice(2));
  return text;
}

function envValue(env, names) {
  const candidates = Array.isArray(names) ? names : [names];
  for (const name of candidates) {
    const value = env?.[name];
    if (value !== undefined && String(value).trim() !== "") {
      return { name, value: String(value).trim() };
    }
  }
  return null;
}

function normalizePrivateKey(raw, label) {
  let text = String(raw || "").replace(/^\uFEFF/, "").trim();
  if (!text) throw new Error(`${label} is empty.`);

  const assignment = text.match(/^(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=\s*(.+)$/s);
  if (assignment) text = assignment[1].trim();

  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    text = text.slice(1, -1).trim();
  }

  const match = text.match(/^(?:0x)?[0-9a-fA-F]{64}$/);
  if (!match) {
    throw new Error(`${label} must be 0x followed by exactly 64 hexadecimal characters, or bare 64-character hex.`);
  }
  return text.startsWith("0x") || text.startsWith("0X") ? `0x${text.slice(2)}` : `0x${text}`;
}

function readPrivateKeyFromFile(filePath, { baseDir = process.cwd(), label = "private key file" } = {}) {
  const expanded = expandUserPath(filePath);
  const absolutePath = isAbsolute(expanded) ? expanded : resolve(baseDir, expanded);
  let content;
  try {
    content = readFileSync(absolutePath, "utf8");
  } catch (error) {
    throw new Error(`Could not read ${label} at ${absolutePath}.`, { cause: error });
  }

  const meaningfulLines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  if (meaningfulLines.length === 0) {
    throw new Error(`${label} at ${absolutePath} does not contain a private key.`);
  }
  if (meaningfulLines.length > 1) {
    throw new Error(`${label} at ${absolutePath} must contain exactly one non-comment private-key line.`);
  }
  return normalizePrivateKey(meaningfulLines[0], `${label} ${absolutePath}`);
}

export function loadPrivateKeyFromEnvOrFile({
  env = process.env,
  valueNames = "PRIVATE_KEY",
  fileNames = "PRIVATE_KEY_FILE",
  label = "PRIVATE_KEY",
  baseDir = process.cwd(),
  required = true,
} = {}) {
  const direct = envValue(env, valueNames);
  if (direct) return normalizePrivateKey(direct.value, direct.name);

  const file = envValue(env, fileNames);
  if (file) {
    return readPrivateKeyFromFile(file.value, {
      baseDir,
      label: file.name,
    });
  }

  if (!required) return "";
  const valueList = (Array.isArray(valueNames) ? valueNames : [valueNames]).join(" or ");
  const fileList = (Array.isArray(fileNames) ? fileNames : [fileNames]).join(" or ");
  throw new Error(`Missing ${label}: set ${valueList} or ${fileList}.`);
}

export function loadPChainPrivateKeyFromEnvOrFile({
  env = process.env,
  baseDir = process.cwd(),
} = {}) {
  return loadPrivateKeyFromEnvOrFile({
    env,
    valueNames: ["P_CHAIN_PRIVATE_KEY", "PCHAIN_PRIVATE_KEY", "PRIVATE_KEY"],
    fileNames: ["P_CHAIN_PRIVATE_KEY_FILE", "PCHAIN_PRIVATE_KEY_FILE", "PRIVATE_KEY_FILE"],
    label: "P_CHAIN_PRIVATE_KEY/PRIVATE_KEY",
    baseDir,
  });
}
