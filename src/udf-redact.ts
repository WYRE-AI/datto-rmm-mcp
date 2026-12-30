/**
 * Hides chosen Datto RMM user-defined fields (UDFs) in every tool result.
 *
 * UDFs are free-form device fields that scripts often use for things that should not be
 * handed to every caller of a read tool: licence keys, recovery or BIOS passwords, and
 * similar. `DATTO_HIDDEN_UDFS` lists the UDF numbers to hide, comma or space separated
 * (example: `3,4,28`). An empty UDF stays as it is; one with a value shows as "[hidden]",
 * so the caller can still see that it is set. Unset or empty hides nothing.
 *
 * ONE PLACE. mcp-server.ts passes every tools/call result, errors included, through
 * redactToolResult before it is returned, so a new tool cannot forget it. It covers:
 * - `udfN` fields at any depth of structuredContent and of text that is JSON;
 * - "udfN: value" and "udfN=value" in any other text (alert messages, job output, vendor
 *   error text), to the end of the line when the value is not quoted;
 * - the hidden value itself elsewhere in the same result, when that result also holds
 *   the UDF (for example a device record with an alert message that repeats it).
 *
 * LIMIT. Free text that holds a hidden value without naming its UDF, in a result that has
 * no device record, cannot be recognised: a script that prints the bare value to stdout
 * still shows it.
 *
 * FAILS CLOSED. An entry that is not a UDF number is an error, not skipped, and no tool
 * runs until it is fixed: skipping it would show a field the operator meant to hide.
 *
 * Writes are handled separately: `datto_set_device_udf` refuses to write a listed UDF
 * (refuseHiddenUdfs in udf.ts).
 */

import type { ToolResultLike } from "./untrusted-content.js";

export const HIDDEN = "[hidden]";

/** Shorter values are not searched for in other text: "1" or "yes" would match everywhere. */
const MIN_VALUE_CHARS = 4;

/**
 * UDF keys ("udf3", "udf28", ...) to hide, from DATTO_HIDDEN_UDFS.
 *
 * @throws Error when an entry is not a UDF number from 1 to 300. The entry is not repeated.
 */
export function hiddenUdfKeys(env: Record<string, string | undefined> = process.env): Set<string> {
  const keys = new Set<string>();
  const items = (env.DATTO_HIDDEN_UDFS ?? "").split(/[\s,;]+/).filter((item) => item !== "");
  items.forEach((item, i) => {
    const m = /^(?:udf)?(\d{1,3})$/i.exec(item);
    const n = m ? Number(m[1]) : 0;
    if (n < 1 || n > 300) {
      throw new Error(
        `DATTO_HIDDEN_UDFS is not valid: entry ${i + 1} is not a UDF number from 1 to 300 (example: 3,4,28). ` +
          "No tool runs until it is fixed, because a field meant to be hidden could be shown."
      );
    }
    keys.add(`udf${n}`);
  });
  return keys;
}

const isSet = (v: unknown): boolean => v !== null && v !== undefined && v !== "";

/** Adds the values of the listed UDFs found anywhere in `value` to `found`. */
function collectHiddenValues(value: unknown, keys: ReadonlySet<string>, found: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectHiddenValues(item, keys, found);
  } else if (value && typeof value === "object") {
    for (const [k, child] of Object.entries(value)) {
      if (keys.has(k.toLowerCase())) {
        const text = typeof child === "string" || typeof child === "number" ? String(child) : "";
        if (text.length >= MIN_VALUE_CHARS && text !== HIDDEN) found.add(text);
      } else {
        collectHiddenValues(child, keys, found);
      }
    }
  }
}

/** Hides "udfN: value" / "udfN=value" for the listed UDFs, and the given values, in free text. */
function redactText(text: string, keys: ReadonlySet<string>, values: ReadonlySet<string>): string {
  let out = text;
  if (/udf/i.test(out)) {
    const numbers = [...keys].map((k) => k.slice(3)).join("|");
    // Name, optional closing quote (escaped or not), : or =, then: null on its own (at the end of the line
    // or of its JSON field, so the rest of the line is still searched), a quoted value (escaped and doubled
    // quotes belong to it), or the rest of the line.
    const named = new RegExp(`(\\budf0*(?:${numbers})(?!\\d)\\\\*["']?[ \\t]*[:=][ \\t]*)(null(?=[ \\t]*(?:$|,[ \\t]*\\\\*"[\\w.-]+\\\\*"[ \\t]*:|[}\\]]+(?:[\\s,"]|$)))|"(?:[^"\\\\\\r\\n]|\\\\.|"")*"(?!["\\w])|'(?:[^'\\\\\\r\\n]|\\\\.|'')*'(?!['\\w])|[^\\r\\n]+)`, "gim");
    out = out.replace(named, (whole, name: string, value: string) => {
      if (/^(?:""|''|null)$/i.test(value.trim())) return whole;
      return `${name}${value.startsWith('"') ? `"${HIDDEN}"` : HIDDEN}`;
    });
  }
  // Longest first, so a value that contains another is replaced whole.
  for (const value of [...values].sort((a, b) => b.length - a.length)) out = out.split(value).join(HIDDEN);
  return out;
}

/** A copy of `value` with the listed UDFs hidden at any depth. The input is not changed. */
function redactValue(value: unknown, keys: ReadonlySet<string>, values: ReadonlySet<string>): unknown {
  if (typeof value === "string") return redactText(value, keys, values);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, keys, values));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, child]) => [
        k,
        keys.has(k.toLowerCase()) ? (isSet(child) ? HIDDEN : child) : redactValue(child, keys, values),
      ])
    );
  }
  return value;
}

function parseJson(text: string): unknown {
  if (!/^\s*[[{]/.test(text)) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * The single point where hidden UDFs are removed from a tool result: its text blocks, its
 * structuredContent and its error text. Runs before the untrusted-content markers.
 */
export function redactToolResult<T extends ToolResultLike>(result: T, keys: ReadonlySet<string>): T {
  if (keys.size === 0) return result;
  const content = Array.isArray(result.content) ? result.content : [];
  const parsed = content.map((block) =>
    block.type === "text" && typeof block.text === "string" ? parseJson(block.text) : undefined
  );
  const values = new Set<string>();
  collectHiddenValues(result.structuredContent, keys, values);
  for (const value of parsed) collectHiddenValues(value, keys, values);

  const out: ToolResultLike = { ...result };
  if (Array.isArray(result.content)) {
    out.content = content.map((block, i) => {
      if (block.type !== "text" || typeof block.text !== "string") return block;
      if (parsed[i] === undefined) return { ...block, text: redactText(block.text, keys, values) };
      const redacted = redactValue(parsed[i], keys, values);
      // Text with nothing to hide is returned exactly as it was.
      if (JSON.stringify(redacted) === JSON.stringify(parsed[i])) return block;
      return { ...block, text: JSON.stringify(redacted, null, 2) };
    });
  }
  if (result.structuredContent !== undefined) {
    out.structuredContent = redactValue(result.structuredContent, keys, values);
  }
  return out as T;
}
