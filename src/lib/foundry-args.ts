export type ParsedScalar = boolean | number | string;

export type ParsedArgs = {
  _: string[];
  [key: string]: ParsedScalar | ParsedScalar[];
};

export interface ParseArgsOptions {
  /** When set, only these camelCase option names coerce "true"/"false" to booleans; all other values remain strings. */
  booleanFlags?: ReadonlySet<string>;
}

export function parseScalar(value: unknown): ParsedScalar {
  const text = String(value ?? "").trim();
  if (text === "true") return true;
  if (text === "false") return false;
  if (/^-?\d+$/u.test(text)) return Number(text);
  return text.replace(/^["']|["']$/gu, "");
}

function parseOptionValue(
  key: string,
  value: unknown,
  booleanFlags: ReadonlySet<string> | undefined,
): ParsedScalar {
  if (!booleanFlags) return parseScalar(value);
  const text = String(value ?? "").trim();
  if (booleanFlags.has(key)) {
    if (text === "true") return true;
    if (text === "false") return false;
  }
  return text.replace(/^["']|["']$/gu, "");
}

export function parseArgs(
  argv: readonly string[],
  parseOptions: ParseArgsOptions = {},
): ParsedArgs {
  const { booleanFlags } = parseOptions;
  const options: ParsedArgs = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) {
      options._.push(arg);
      continue;
    }
    const eqIndex = arg.indexOf("=", 2);
    const rawKey = eqIndex === -1 ? arg.slice(2) : arg.slice(2, eqIndex);
    const inlineValue = eqIndex === -1 ? undefined : arg.slice(eqIndex + 1);
    const key = rawKey.replace(/-([a-z])/gu, (_, letter: string) => letter.toUpperCase());
    const value = inlineValue ?? argv[index + 1];
    if (inlineValue === undefined && value && !String(value).startsWith("--")) {
      index += 1;
    }
    const parsed =
      inlineValue !== undefined || (value && !String(value).startsWith("--"))
        ? parseOptionValue(key, value, booleanFlags)
        : true;
    if (Object.hasOwn(options, key)) {
      options[key] = Array.isArray(options[key])
        ? [...options[key], parsed]
        : [options[key], parsed];
    } else {
      options[key] = parsed;
    }
  }
  return options;
}
