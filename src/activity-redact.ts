/**
 * Hides credential-like values and UDF values in Activity Log `details`.
 *
 * `details` is a free-form JSON object that Datto fills per action: it can hold job
 * variables, changed settings and user-defined field (UDF) values, so a password or key
 * typed into one of them would otherwise reach every caller of the read tool. A value is
 * replaced with "[hidden]" when:
 * - its field name looks like a credential (password, secret, token, API key, ...);
 * - its field is a UDF (`udf3`, `device.udf3`, `udf.value`); names and numbers of UDFs stay;
 * - it sits beside a name field that looks like either ({"name": "AdminPassword", "value": ...});
 * - it follows such a name inside text ("password=...", "-Token ..."), through all its lines.
 *
 * Values that are themselves JSON text are parsed and treated the same way. This works on
 * names: a secret stored under an unrelated name, with nothing to mark it, is not recognised.
 */

export const HIDDEN = "[hidden]";

const CREDENTIAL =
  "pass(?:word|wd|phrase|code)s?|pwd|secrets?|tokens?|credentials?|authorization|bearer|(?:api|access|private|recovery|license|licence|product|encryption|shared)[ _.-]?keys?";
const CREDENTIAL_NAME_RE = new RegExp(CREDENTIAL, "i");
const UDF_NAME_RE = /(?:^|[^a-z])udf(?:[^a-z]|$)|user[ _.-]?defined[ _.-]?field/i;
/** Fields that say which UDF or credential changed, not what it holds. */
const LABEL_NAME_RE = /(?:^|[ _.-])(?:name|label|id|uid|number|index|type)$/i;
/** Fields that hold the name of a name/value pair, and those that hold its value. */
const PAIR_NAME_RE = /(?:^|[ _.-])(?:name|key|label|variable|field)$/i;
const PAIR_VALUE_RE = /value|(?:^|[ _.-])(?:old|new|from|to|before|after|data|content)$/i;

/**
 * name: value, name=value, or -name value. A value quoted on one line ends at its closing quote
 * (escaped and doubled quotes belong to it). Any other value runs to the end of the text: a PEM
 * key or a multi-line secret has no reliable end, and hiding too much is the safe mistake.
 */
const TEXT_RE = new RegExp(
  `((?:[\\w.-]*(?:${CREDENTIAL})[\\w.-]*|\\b(?:[\\w-]+\\.)*udf[ _]?\\d+)\\\\*["']?[ \\t]*[:=][ \\t]*|(?:^|\\s)--?[\\w-]*(?:${CREDENTIAL})[\\w-]*[ \\t]+)("(?:[^"\\\\\\r\\n]|\\\\.|"")*"(?!["\\w])|'(?:[^'\\\\\\r\\n]|\\\\.|'')*'(?!['\\w])|(?=\\s*\\S)[\\s\\S]+)`,
  "gi"
);

function isSensitiveName(name: string): boolean {
  return (CREDENTIAL_NAME_RE.test(name) || UDF_NAME_RE.test(name.replace(/\d+/g, ""))) && !LABEL_NAME_RE.test(name);
}

/** Hides what follows a credential or UDF name inside text. */
function redactText(text: string): string {
  return text.replace(TEXT_RE, (_whole, name: string) => `${name}${HIDDEN}`);
}

/** Hides everything in a value but keeps empty values and true/false, which hold no secret. */
function hide(value: unknown): unknown {
  return value === null || value === undefined || value === "" || typeof value === "boolean" ? value : HIDDEN;
}

/** A copy of `value` with credential-like and UDF values hidden, at any depth. */
export function redactActivityDetails(value: unknown): unknown {
  if (typeof value === "string") {
    if (/^\s*[[{]/.test(value)) {
      try {
        return JSON.stringify(redactActivityDetails(JSON.parse(value)));
      } catch {
        // Not JSON (or cut short): treated as text below.
      }
    }
    return redactText(value);
  }
  if (Array.isArray(value)) return value.map(redactActivityDetails);
  if (!value || typeof value !== "object") return value;

  const entries = Object.entries(value);
  // The part of a pair's field names before "name" / "value", so "variable.name" marks only "variable.*".
  const group = (key: string): string => key.slice(0, Math.max(key.lastIndexOf("."), 0)).toLowerCase();
  const marked = new Set(
    entries
      .filter(
        ([k, v]) =>
          PAIR_NAME_RE.test(k) &&
          typeof v === "string" &&
          (CREDENTIAL_NAME_RE.test(v) || UDF_NAME_RE.test(v.replace(/\d+/g, "")))
      )
      .map(([k]) => group(k))
  );
  return Object.fromEntries(
    entries.map(([k, v]) => [
      k,
      isSensitiveName(k) || (PAIR_VALUE_RE.test(k) && marked.has(group(k))) ? hide(v) : redactActivityDetails(v),
    ])
  );
}
