/**
 * T-0460: a small JSON decoder that refuses a name appearing twice in the same object, at every
 * level. `JSON.parse` keeps the LAST of two equal names, so `{"outcome":"CHANGES_REQUESTED",
 * "outcome":"PASS"}` would read as PASS. A reviver cannot help: it runs after the earlier value
 * is already gone. Names are compared after decoding, so `"\u006futcome"` equals `"outcome"`.
 *
 * Errors: a repeated name throws an error with `duplicateKey: true`; any other fault is a plain
 * SyntaxError. Callers must not treat a decoder error as "stray text to skip".
 */

const WS = new Set([" ", "\t", "\n", "\r"]);
const ESCAPES = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

function syntaxError(message, pos) {
  return new SyntaxError(`${message} at position ${pos}`);
}

const PLAIN_WHOLE_NUMBER_RE = /^(?:0|[1-9][0-9]*)$/;

/**
 * True for a number as WRITTEN that is a plain whole number: `0`, or digits without a leading
 * zero. No sign (so no `-0`), no fraction and no exponent. `500000.00000000001` reads as 500000
 * and `-1e-400` as -0 once decoded, so only the text can tell them from a plain number.
 */
export function isPlainWholeNumberText(raw) {
  return typeof raw === "string" && PLAIN_WHOLE_NUMBER_RE.test(raw);
}

/**
 * `options.rawNumbers`: a WeakMap that is filled with, for every object that has number members,
 * `{ name: "<number as written>" }`. Numbers are still returned as numbers; the side table is how
 * a caller checks the written form of the few fields where it matters.
 */
export function parseStrictJson(text, { rawNumbers = null } = {}) {
  const src = String(text);
  let pos = 0;
  let lastNumberText = null;

  const skipWs = () => {
    while (pos < src.length && WS.has(src[pos])) pos += 1;
  };

  const parseString = () => {
    // src[pos] is the opening quote
    pos += 1;
    let out = "";
    for (;;) {
      if (pos >= src.length) throw syntaxError("unterminated string", pos);
      const ch = src[pos];
      if (ch === '"') {
        pos += 1;
        return out;
      }
      if (ch === "\\") {
        const next = src[pos + 1];
        if (next === "u") {
          const hex = src.slice(pos + 2, pos + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw syntaxError("bad unicode escape", pos);
          out += String.fromCharCode(parseInt(hex, 16));
          pos += 6;
        } else if (next !== undefined && Object.prototype.hasOwnProperty.call(ESCAPES, next)) {
          out += ESCAPES[next];
          pos += 2;
        } else {
          throw syntaxError("bad escape", pos);
        }
        continue;
      }
      if (ch < " ") throw syntaxError("control character in string", pos);
      out += ch;
      pos += 1;
    }
  };

  const NUMBER_RE = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
  const parseNumber = () => {
    NUMBER_RE.lastIndex = pos;
    const match = NUMBER_RE.exec(src);
    if (!match) throw syntaxError("bad number", pos);
    pos += match[0].length;
    lastNumberText = match[0];
    return Number(match[0]);
  };

  const parseLiteral = (word, value) => {
    if (src.startsWith(word, pos)) {
      pos += word.length;
      return value;
    }
    throw syntaxError("unexpected token", pos);
  };

  const parseValue = () => {
    skipWs();
    const ch = src[pos];
    if (ch === "{") return parseObject();
    if (ch === "[") return parseArray();
    if (ch === '"') return parseString();
    if (ch === "t") return parseLiteral("true", true);
    if (ch === "f") return parseLiteral("false", false);
    if (ch === "n") return parseLiteral("null", null);
    if (ch === "-" || (ch >= "0" && ch <= "9")) return parseNumber();
    throw syntaxError("unexpected token", pos);
  };

  const parseArray = () => {
    pos += 1;
    const out = [];
    skipWs();
    if (src[pos] === "]") {
      pos += 1;
      return out;
    }
    for (;;) {
      out.push(parseValue());
      skipWs();
      if (src[pos] === ",") {
        pos += 1;
        continue;
      }
      if (src[pos] === "]") {
        pos += 1;
        return out;
      }
      throw syntaxError("expected , or ]", pos);
    }
  };

  const parseObject = () => {
    pos += 1;
    const out = {};
    const seen = new Set();
    skipWs();
    if (src[pos] === "}") {
      pos += 1;
      return out;
    }
    for (;;) {
      skipWs();
      if (src[pos] !== '"') throw syntaxError("expected a name", pos);
      const name = parseString();
      if (seen.has(name)) {
        const err = new SyntaxError(`duplicate name "${name}" in one object`);
        err.duplicateKey = true;
        throw err;
      }
      seen.add(name);
      skipWs();
      if (src[pos] !== ":") throw syntaxError("expected :", pos);
      pos += 1;
      const value = parseValue();
      if (rawNumbers && typeof value === "number") {
        let table = rawNumbers.get(out);
        if (!table) {
          table = {};
          rawNumbers.set(out, table);
        }
        Object.defineProperty(table, name, { value: lastNumberText, enumerable: true, writable: true, configurable: true });
      }
      // defineProperty so a "__proto__" name stays an own property and never changes the prototype
      Object.defineProperty(out, name, { value, enumerable: true, writable: true, configurable: true });
      skipWs();
      if (src[pos] === ",") {
        pos += 1;
        continue;
      }
      if (src[pos] === "}") {
        pos += 1;
        return out;
      }
      throw syntaxError("expected , or }", pos);
    }
  };

  const value = parseValue();
  skipWs();
  if (pos < src.length) throw syntaxError("unexpected trailing text", pos);
  return value;
}
