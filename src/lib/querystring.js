// Pure JS, no native binding at all - built entirely on
// encodeURIComponent/decodeURIComponent, which (like eval, JSON, and
// Promise elsewhere in this project) are plain ECMAScript builtins V8
// already provides, nothing to register from main.cc.

function parse(qs) {
  const result = {};
  if (!qs) return result;
  if (qs.startsWith("?")) qs = qs.slice(1);
  for (const pair of qs.split("&")) {
    if (!pair) continue;
    const eq = pair.indexOf("=");
    const key = decodeURIComponent(eq === -1 ? pair : pair.slice(0, eq));
    const value = eq === -1 ? "" : decodeURIComponent(pair.slice(eq + 1).replace(/\+/g, " "));
    if (Object.prototype.hasOwnProperty.call(result, key)) {
      // A repeated key becomes an array, matching real Node - "a=1&a=2" -> {a: ["1","2"]}
      result[key] = Array.isArray(result[key]) ? [...result[key], value] : [result[key], value];
    } else {
      result[key] = value;
    }
  }
  return result;
}

function stringify(obj) {
  const parts = [];
  for (const key of Object.keys(obj)) {
    const values = Array.isArray(obj[key]) ? obj[key] : [obj[key]];
    for (const v of values) {
      parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(v));
    }
  }
  return parts.join("&");
}

module.exports = { parse, stringify };
