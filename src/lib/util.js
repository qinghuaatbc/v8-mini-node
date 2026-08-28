// Two of real Node's util exports, the two actually reached for
// constantly elsewhere in real code: format() (printf-style
// substitution, what console.log itself is built on in real Node - not
// here, our console.log is just print()) and promisify() (wraps a
// (..., (err, result) => {}) style callback function into one returning
// a real Promise).
//
// promisify is this project's first use of Promise at all - and needs
// zero new C++ for it, since Promise is a plain ECMAScript builtin V8
// provides on its own (same "V8 gives you this for free" category as
// eval() - nothing about Promise construction/resolution touches
// anything outside pure JS). fs.readFile's (err, data) callback
// convention exists specifically so something like this can wrap it:
//   const readFileAsync = util.promisify(require("fs").readFile);
//   const data = await readFileAsync("./foo.js");

function format(fmt, ...args) {
  const stringify = (v) => (typeof v === "string" ? v : JSON.stringify(v));
  if (typeof fmt !== "string") {
    return [fmt, ...args].map(stringify).join(" ");
  }
  let i = 0;
  const formatted = fmt.replace(/%[sdj%]/g, (token) => {
    if (token === "%%") return "%";
    if (i >= args.length) return token;
    const arg = args[i++];
    if (token === "%s") return stringify(arg);
    if (token === "%d") return String(Number(arg));
    return JSON.stringify(arg); // %j
  });
  const rest = args.slice(i);
  return rest.length ? formatted + " " + rest.map(stringify).join(" ") : formatted;
}

function promisify(fn) {
  return function (...args) {
    return new Promise((resolve, reject) => {
      fn(...args, (err, result) => {
        if (err) reject(err instanceof Error ? err : new Error(err));
        else resolve(result);
      });
    });
  };
}

module.exports = { format, promisify };
