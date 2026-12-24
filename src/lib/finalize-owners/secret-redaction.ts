import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const SECRET_STEM_PATTERN =
  "(?:[A-Za-z0-9_-]*[_-])?(?:access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|api[_-]?key|client[_-]?secret|service[_-]?role[_-]?key|private[_-]?key|signing[_-]?key|auth[_-]?token|bearer[_-]?token|session[_-]?id|csrf[_-]?token|password|token|secret)";
const HEADER_SECRET_KEYS =
  "authorization|set[_-]?cookie|cookie|x-api-key|x-auth-token|x-access-token|apikey";
const SECRET_KEY_PATTERN = `${SECRET_STEM_PATTERN}|${HEADER_SECRET_KEYS}`;
const SENSITIVE_KEY_EXACT_RE = new RegExp(`^(?:${SECRET_KEY_PATTERN})$`, "iu");
const JSON_KEY_OCCURRENCE_RE = /"((?:[^"\\]|\\.)*)"\s*:/gu;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isSensitiveKeyName(key: string): boolean {
  const trimmed = key.trim();
  if (SENSITIVE_KEY_EXACT_RE.test(trimmed)) return true;
  const normalized = trimmed
    .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .replaceAll("-", "_")
    .toLowerCase();
  return SENSITIVE_KEY_EXACT_RE.test(normalized);
}

const JSON_SECRET_RE = new RegExp(
  `("(?:${SECRET_KEY_PATTERN})"\\s*:\\s*")((?:[^"\\\\]|\\\\.)*)(")`,
  "giu",
);
const TRUNCATED_JSON_SECRET_RE = new RegExp(
  `("(?:${SECRET_KEY_PATTERN})"\\s*:\\s*")((?:[^"\\\\]|\\\\.)*)$`,
  "giu",
);
const JSON_ARRAY_SECRET_RE = new RegExp(
  `("(?:${SECRET_KEY_PATTERN})"\\s*:\\s*\\[)([^\\]]*)(\\])`,
  "giu",
);
const ESCAPED_JSON_SECRET_RE = new RegExp(
  `(\\\\"(?:${SECRET_KEY_PATTERN})\\\\"\\s*:\\s*\\\\")((?:[^"\\\\]|\\\\(?!"))*)(\\\\")`,
  "giu",
);
const AUTH_SCHEME_ASSIGN_RE =
  /\b(authorization)(\s*[:=]\s*)(?!\s*\[REDACTED\])(?:bearer|basic|token)\s+[A-Za-z0-9._~+/=-]+/giu;
const COOKIE_HEADER_RE =
  /\b((?:set-cookie|cookie)\s*:\s*)(?!\s*\[REDACTED\][\t ]*(?:[\r\n]|$))[^\r\n]+/giu;
const API_KEY_HEADER_RE =
  /\b((?:x-api-key|api-key|x-auth-token|x-access-token|apikey)\s*[:=]\s*)(?!\s*(?:"\[REDACTED\]"|'\[REDACTED\]'|\[REDACTED\]))(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,&;'"}\]]+)/giu;
const COOKIE_ASSIGN_RE =
  /\b(set-cookie|cookie)(\s*=\s*)(?!\s*(?:"\[REDACTED\]"|'\[REDACTED\]'|\[REDACTED\]))(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,&;'"]+)/giu;
const ASSIGNMENT_KEY_SEP_RE = /(?<![A-Za-z0-9_-])([A-Za-z][A-Za-z0-9_-]{1,63})(\s*[:=]\s*)/gu;
const ASSIGNMENT_VALUE_RE =
  /^(?!\s*(?:"\[REDACTED\]"|'\[REDACTED\]'|\[REDACTED\]))(?:(?:bearer|basic|token)\s+(?!\[REDACTED\])(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,&;'"]+)|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,&;'"]+)/iu;
const CLI_FLAG_INLINE_SECRET_RE =
  /(^|[\s'"])(--?[A-Za-z][A-Za-z0-9_-]{1,63}=)(?!\s*(?:"\[REDACTED\]"|'\[REDACTED\]'|\[REDACTED\]))(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,&;'"]+)/gu;
const CLI_FLAG_SEPARATED_HEAD_RE = /(?<=^|[\s'"])(--?[A-Za-z][A-Za-z0-9_-]{1,63})(\s+)/gu;
const CLI_FLAG_VALUE_RE =
  /^(?!\s*(?:"\[REDACTED\]"|'\[REDACTED\]'|\[REDACTED\]|-))(?:(?:bearer|basic|token)\s+(?!\[REDACTED\])(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,&;'"]+)|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,&;'"]+)/iu;

function isSensitiveCliFlag(flagToken: string): boolean {
  const stripped = flagToken.replace(/^-+/u, "");
  return Boolean(stripped) && isSensitiveKeyName(stripped);
}

function redactSensitiveAssignments(text: string): string {
  let out = "";
  let cursor = 0;
  ASSIGNMENT_KEY_SEP_RE.lastIndex = 0;
  let match = ASSIGNMENT_KEY_SEP_RE.exec(text);
  while (match !== null) {
    const key = match[1];
    const sep = match[2];
    const valueStart = match.index + match[0].length;
    if (isSensitiveKeyName(key)) {
      const valMatch = ASSIGNMENT_VALUE_RE.exec(text.slice(valueStart));
      if (valMatch) {
        out += `${text.slice(cursor, match.index)}${key}${sep}[REDACTED]`;
        cursor = valueStart + valMatch[0].length;
        ASSIGNMENT_KEY_SEP_RE.lastIndex = cursor;
      }
    }
    match = ASSIGNMENT_KEY_SEP_RE.exec(text);
  }
  return cursor === 0 ? text : `${out}${text.slice(cursor)}`;
}

function redactSensitiveSeparatedCliFlags(text: string): string {
  let out = "";
  let cursor = 0;
  CLI_FLAG_SEPARATED_HEAD_RE.lastIndex = 0;
  let match = CLI_FLAG_SEPARATED_HEAD_RE.exec(text);
  while (match !== null) {
    const flag = match[1];
    const ws = match[2];
    const valueStart = match.index + match[0].length;
    if (isSensitiveCliFlag(flag)) {
      const valMatch = CLI_FLAG_VALUE_RE.exec(text.slice(valueStart));
      if (valMatch) {
        out += `${text.slice(cursor, match.index)}${flag}${ws}[REDACTED]`;
        cursor = valueStart + valMatch[0].length;
        CLI_FLAG_SEPARATED_HEAD_RE.lastIndex = cursor;
      }
    }
    match = CLI_FLAG_SEPARATED_HEAD_RE.exec(text);
  }
  return cursor === 0 ? text : `${out}${text.slice(cursor)}`;
}

function redactTextLinePatterns(value: string, references: readonly string[]): string {
  let text = value;
  for (const reference of references.filter(Boolean)) {
    text = text.replaceAll(reference, "[REDACTED]");
  }
  text = text
    .replace(JSON_SECRET_RE, (match, prefix: string, secret: string, suffix: string) =>
      secret === "[REDACTED]" ? match : `${prefix}[REDACTED]${suffix}`,
    )
    .replace(TRUNCATED_JSON_SECRET_RE, (match, prefix: string, secret: string) =>
      secret === "[REDACTED]" || !secret ? match : `${prefix}[REDACTED]`,
    )
    .replace(JSON_ARRAY_SECRET_RE, (match, prefix: string, inner: string, suffix: string) => {
      const redactedInner = inner.replace(/"((?:[^"\\]|\\.)*)"/gu, (item, secret: string) =>
        secret === "[REDACTED]" ? item : '"[REDACTED]"',
      );
      return redactedInner === inner ? match : `${prefix}${redactedInner}${suffix}`;
    })
    .replace(ESCAPED_JSON_SECRET_RE, (match, prefix: string, secret: string, suffix: string) =>
      secret === "[REDACTED]" ? match : `${prefix}[REDACTED]${suffix}`,
    )
    .replace(AUTH_SCHEME_ASSIGN_RE, "$1$2[REDACTED]")
    .replace(COOKIE_HEADER_RE, "$1[REDACTED]")
    .replace(API_KEY_HEADER_RE, "$1[REDACTED]")
    .replace(COOKIE_ASSIGN_RE, "$1$2[REDACTED]")
    .replace(CLI_FLAG_INLINE_SECRET_RE, (match, lead: string, flagEq: string) =>
      isSensitiveCliFlag(flagEq.slice(0, -1)) ? `${lead}${flagEq}[REDACTED]` : match,
    );
  text = redactSensitiveSeparatedCliFlags(text);
  text = redactSensitiveAssignments(text);
  return text
    .replace(
      /\b(https?:\/\/)(?!:?\[REDACTED\](?::\[REDACTED\])?@)([^/\s:@]*)(?::([^/\s@]*))?@/giu,
      (match, scheme: string, user: string, pass?: string) => {
        if (!user && !pass) return match;
        if (pass !== undefined) {
          return user ? `${scheme}[REDACTED]:[REDACTED]@` : `${scheme}:[REDACTED]@`;
        }
        return `${scheme}[REDACTED]@`;
      },
    )
    .replace(/\bBearer\s+(?!\s*\[REDACTED\])[A-Za-z0-9._~+/=-]+/giu, "Bearer [REDACTED]")
    .replace(/\bsb_secret_[A-Za-z0-9._-]{8,}\b/gu, "[REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/gu, "[REDACTED]");
}

export function redactArgv(argv: readonly string[], references: readonly string[] = []): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const eq = token.indexOf("=");
    if (token.startsWith("-") && eq > 1 && isSensitiveCliFlag(token.slice(0, eq))) {
      out.push(`${token.slice(0, eq)}=[REDACTED]`);
      continue;
    }
    if (token.startsWith("-") && eq < 0 && isSensitiveCliFlag(token) && i + 1 < argv.length) {
      if (
        /^(?:bearer|basic|token)$/iu.test(argv[i + 1]) &&
        i + 2 < argv.length &&
        !argv[i + 2].startsWith("-")
      ) {
        out.push(token, "[REDACTED]");
        i += 2;
      } else {
        out.push(token, "[REDACTED]");
        i += 1;
      }
      continue;
    }
    out.push(redactCredentialText(token, references));
  }
  return out;
}

export function formatRedactedCommandDisplay(
  executable: string,
  argv: readonly string[],
  references: readonly string[] = [],
): string {
  return redactArgv([executable, ...argv], references)
    .map((part) => (/^[A-Za-z0-9_./:@%+=,-]+$/u.test(part) ? part : JSON.stringify(part)))
    .join(" ");
}

function sanitizeJsonValue(
  node: unknown,
  references: readonly string[],
  insideSensitiveKey: boolean,
): { value: unknown; changed: boolean } {
  if (typeof node === "string") {
    if (insideSensitiveKey) {
      return node === "[REDACTED]"
        ? { value: node, changed: false }
        : { value: "[REDACTED]", changed: true };
    }
    const redacted = redactCredentialText(node, references);
    return redacted === node ? { value: node, changed: false } : { value: redacted, changed: true };
  }
  if (insideSensitiveKey && (typeof node === "number" || typeof node === "boolean")) {
    return { value: "[REDACTED]", changed: true };
  }
  if (Array.isArray(node)) {
    let changed = false;
    const next: unknown[] = [];
    for (let i = 0; i < node.length; i += 1) {
      const item = node[i];
      if (
        !insideSensitiveKey &&
        typeof item === "string" &&
        item.startsWith("-") &&
        !item.includes("=") &&
        isSensitiveCliFlag(item) &&
        i + 1 < node.length &&
        typeof node[i + 1] === "string"
      ) {
        const nextTok = node[i + 1];
        const thirdTok = i + 2 < node.length ? node[i + 2] : null;
        if (
          typeof nextTok === "string" &&
          /^(?:bearer|basic|token)$/iu.test(nextTok) &&
          typeof thirdTok === "string" &&
          !thirdTok.startsWith("-")
        ) {
          next.push(item, "[REDACTED]");
          changed = true;
          i += 2;
          continue;
        }
        next.push(item, "[REDACTED]");
        if (nextTok !== "[REDACTED]") changed = true;
        i += 1;
        continue;
      }
      const res = sanitizeJsonValue(item, references, insideSensitiveKey);
      if (res.changed) changed = true;
      next.push(res.value);
    }
    return changed ? { value: next, changed: true } : { value: node, changed: false };
  }
  if (isPlainRecord(node)) {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(node)) {
      const redactedKey = redactTextLinePatterns(key, references);
      if (redactedKey !== key) changed = true;
      const sensitive = insideSensitiveKey || isSensitiveKeyName(key) || redactedKey !== key;
      const res = sanitizeJsonValue(entry, references, sensitive);
      if (res.changed) changed = true;
      next[redactedKey] = res.value;
    }
    if (
      typeof next.executable === "string" &&
      Array.isArray(next.argv) &&
      next.argv.every((entry): entry is string => typeof entry === "string") &&
      typeof next.display === "string"
    ) {
      const derivedDisplay = formatRedactedCommandDisplay(next.executable, next.argv, references);
      if (next.display !== derivedDisplay) {
        next.display = derivedDisplay;
        changed = true;
      }
    }
    return changed ? { value: next, changed: true } : { value: node, changed: false };
  }
  return { value: node, changed: false };
}

function decodeJsonUnicodeEscapes(text: string): string {
  return text.replace(/\\u([0-9a-fA-F]{4})/gu, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

function countJsonKeyStats(text: string): { total: number; sensitive: number } {
  let total = 0;
  let sensitive = 0;
  for (const match of text.matchAll(JSON_KEY_OCCURRENCE_RE)) {
    total += 1;
    if (isSensitiveKeyName(decodeJsonUnicodeEscapes(match[1]))) sensitive += 1;
  }
  return { total, sensitive };
}

function tryRedactJsonDocument(value: string, references: readonly string[]): string | null {
  const trimmed = value.trim();
  if (!(
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  )) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    const res = sanitizeJsonValue(parsed, references, false);
    const serialized = JSON.stringify(res.value);
    const rawStats = countJsonKeyStats(value);
    const serStats = countJsonKeyStats(serialized);
    const droppedSensitiveKey = serStats.sensitive < rawStats.sensitive;
    const droppedSecretBearingDup =
      serStats.total < rawStats.total && redactTextLinePatterns(value, references) !== value;
    if (res.changed || droppedSensitiveKey || droppedSecretBearingDup) return serialized;
    return value;
  } catch {
    return null;
  }
}

export function redactCredentialText(value: string, references: readonly string[] = []): string {
  const jsonDoc = tryRedactJsonDocument(value, references);
  if (jsonDoc !== null) return jsonDoc;
  if (value.includes("\n")) {
    return value
      .split(/(\r?\n)/u)
      .map((part, index) =>
        index % 2 === 1
          ? part
          : (tryRedactJsonDocument(part, references) ?? redactTextLinePatterns(part, references)),
      )
      .join("");
  }
  return redactTextLinePatterns(value, references);
}

export function containsSecretMaterial(value: string, secrets: readonly string[] = []): boolean {
  return redactCredentialText(value, secrets) !== value;
}

export function redactDiagnosticValue(value: unknown, references: readonly string[] = []): unknown {
  return sanitizeJsonValue(value, references, false).value;
}

export function writePrivateRedactedLog(
  filePath: string,
  text: string,
  references: readonly string[] = [],
): { detected: boolean; bytes: number; sha256: string } {
  const redacted = redactCredentialText(text, references);
  const detected = redacted !== text;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, redacted, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") fs.chmodSync(filePath, 0o600);
  const buf = Buffer.from(redacted, "utf8");
  return {
    detected,
    bytes: buf.byteLength,
    sha256: createHash("sha256").update(buf).digest("hex"),
  };
}

export function formatRedactedCliError(
  message: string,
  stdout: string,
  stderr: string,
  references: readonly string[] = [],
  maxStreamChars = 2048,
): string {
  const clip = (stream: string): string => {
    if (!stream) return "";
    const redacted = redactCredentialText(stream, references);
    return redacted.length > maxStreamChars
      ? `${redacted.slice(0, maxStreamChars)}\n...[truncated]`
      : redacted;
  };
  const safeStdout = clip(stdout);
  const safeStderr = clip(stderr);
  return [
    message,
    safeStdout ? `stdout:\n${safeStdout}` : "",
    safeStderr ? `stderr:\n${safeStderr}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export const ACCEPTED_VERIFY_CHECK_KEYS = [
  "role",
  "table",
  "id",
  "version",
  "row_index",
  "path",
  "status",
  "exact_version",
  "latest_version",
  "local_payload_sha256",
  "remote_payload_sha256",
  "remote_user_id",
  "remote_state_code",
] as const;

export const ACCEPTED_VERIFY_REPORT_KEYS = [
  "schema",
  "schema_version",
  "command",
  "mode",
  "environment",
  "input_path",
  "input_sha256",
  "dataset_type",
  "root_policy",
  "compare_root_payload",
  "target_user_id",
  "state_code",
  "reference_intent",
  "reference_intent_file",
] as const;

export const ACCEPTED_VERIFY_FILE_KEYS = ["input", "reference_intent"] as const;

export function pickAllowlistedRecord(
  obj: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (obj[key] !== undefined) out[key] = obj[key];
  }
  return out;
}
