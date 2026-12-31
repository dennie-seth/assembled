import { describe, it, expect } from "vitest";
import { parseStrictJson } from "../../src/runner/codexStrictJson.js";

describe("parseStrictJson", () => {
  it("reads ordinary JSON exactly like JSON.parse", () => {
    const text = '{"a":[1,2.5,-3e2,true,false,null,"x\\n\\u00e9"],"b":{"c":{}},"d":[]}';
    expect(parseStrictJson(text)).toEqual(JSON.parse(text));
  });

  it("refuses a name that appears twice in the same object, at every level", () => {
    expect(() => parseStrictJson('{"a":1,"a":2}')).toThrow(/duplicate/i);
    expect(() => parseStrictJson('{"x":{"a":1,"a":2}}')).toThrow(/duplicate/i);
    expect(() => parseStrictJson('[{"a":1,"a":2}]')).toThrow(/duplicate/i);
  });

  it("compares decoded names, so \\u006f is the same as o", () => {
    expect(() => parseStrictJson('{"outcome":1,"\\u006futcome":2}')).toThrow(/duplicate/i);
  });

  it("allows the same name in different objects", () => {
    expect(parseStrictJson('{"a":{"k":1},"b":{"k":2}}')).toEqual({ a: { k: 1 }, b: { k: 2 } });
  });

  it("marks a duplicate-name error so callers can tell it from a syntax error", () => {
    let dup;
    let syntax;
    try {
      parseStrictJson('{"a":1,"a":2}');
    } catch (err) {
      dup = err;
    }
    try {
      parseStrictJson('{"a":');
    } catch (err) {
      syntax = err;
    }
    expect(dup.duplicateKey).toBe(true);
    expect(syntax.duplicateKey).not.toBe(true);
  });

  it.each(['{"a":', '{"a":1,}', "[1,2", '{"a" 1}', "", "  ", "{} x", "01", '"\\x"', "'a'", "NaN"])("refuses invalid JSON %j", (text) => {
    expect(() => parseStrictJson(text)).toThrow();
  });

  it("keeps a __proto__ name as an own property, not a prototype change", () => {
    const value = parseStrictJson('{"__proto__":{"polluted":true}}');
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(value, "__proto__")).toBe(true);
    expect({}.polluted).toBeUndefined();
  });

  it("allows surrounding whitespace", () => {
    expect(parseStrictJson(' \n{"a":1}\t ')).toEqual({ a: 1 });
  });
});
