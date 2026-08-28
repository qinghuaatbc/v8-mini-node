// Pure JS, runs once, before the user's own script - see main.cc's
// kBootstrapSource. This is the "lib/internal/bootstrap/*.js" idea from
// the Node conversation: set up the module system itself before any
// user code runs. Unlike lib/net.js or lib/fs.js (real built-in
// *modules*, only reachable via require()), everything this file
// defines is a bare global, because it has to be: nothing else could
// load lib/net.js or lib/fs.js in the first place without require()
// existing first, and console is a true global in real Node too (never
// needs its own require("console"), unlike net/fs/os).

// console.log/info are just print itself, not a wrapper around it -
// same variadic "join every argument with a space" behavior for free.
// console.error/warn go to stderr (via the native _printErr) rather
// than stdout, matching real Node - specifically so
// `v8_mini_node script.js > out.log` doesn't silently swallow
// warnings/errors along with everything else redirected to stdout.
const console = {
  log: print,
  info: print,
  error: _printErr,
  warn: _printErr,
};

// ---------------------------------------------------------------
// require() - a CommonJS module loader, the same shape Oak's own
// runtime/loader.js implements (wrap a file's source in a function
// receiving module/exports/require, execute it, return module.exports).
// The one real difference: Oak runs *inside* real Node and uses
// vm.runInContext() to get that wrapper function compiled and run in an
// isolated global scope. We're one level further down - we ARE the
// engine host - so there's no vm module to reach for; new Function(...)
// is doing the exact same "turn a source string into a callable
// function" job, just via the plain JS mechanism instead of a Node API.
//
// Two module sources: relative paths ("./x"/"../x") read a real file
// off disk via _readFileSync; bare specifiers ("net", "fs", "events")
// look up __builtinSources, an object main.cc populates from
// src/lib/*.js before this file even runs (see main.cc's comment where
// it's built) - this mirrors real Node's own precedence (a built-in
// module name is checked before ever touching the filesystem). No
// node_modules resolution for anything else, unlike real require()/
// Oak's own - Oak can lean on real Node's require() to get npm packages
// for free; nothing here provides that.
// ---------------------------------------------------------------

const __moduleCache = {};
const __builtinCache = {};
// A stack, not a single variable, specifically because require() is
// synchronous and can recurse (a required file requiring another file
// itself, before the first call returns) - push/pop around each load
// keeps every nested require() resolving relative to the file that
// actually called it, not whichever file happened to call require()
// first.
const __dirStack = [typeof __entryDir !== "undefined" ? __entryDir : "."];

function __dirnameOf(path) {
  const idx = path.lastIndexOf("/");
  return idx === -1 ? "." : path.slice(0, idx);
}

// Minimal join + "." / ".." collapsing - not a real path library (no
// symlink resolution, no Windows separators, no handling of a path that
// somehow climbs above the root). Good enough for a learning project's
// own relative requires.
function __resolvePath(fromDir, relativeId) {
  const joined = fromDir + "/" + relativeId;
  const isAbsolute = joined.startsWith("/");
  const parts = joined.split("/");
  const out = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return (isAbsolute ? "/" : "") + out.join("/");
}

// Takes an already-created (and, importantly, already-cached - see both
// call sites below) module object rather than creating its own, so a
// circular require can find that same object mid-load and read whatever
// partial module.exports it has built up so far, instead of a
// throwaway placeholder that later gets swapped out from under it.
function __runModule(module, source, filename, dirname) {
  __dirStack.push(dirname);
  try {
    const wrapper = new Function("module", "exports", "require", "__filename", "__dirname", source);
    wrapper(module, module.exports, require, filename, dirname);
  } finally {
    __dirStack.pop();
  }
}

function require(id) {
  // Built-in module (no filesystem involved at all) - checked first,
  // matching real Node's own precedence: a file named net.js sitting
  // next to you does NOT shadow require("net").
  if (!id.startsWith("./") && !id.startsWith("../")) {
    if (__builtinCache[id]) return __builtinCache[id].exports;
    if (typeof __builtinSources !== "undefined" && __builtinSources[id] !== undefined) {
      const module = { exports: {} };
      __builtinCache[id] = module;  // cache before running - see __runModule's comment
      __runModule(module, __builtinSources[id], `<builtin:${id}>`, ".");
      return module.exports;
    }
    throw new Error(
      `require('${id}'): not found - no node_modules resolution, and ` +
      `no built-in module named '${id}' (this isn't real Node)`
    );
  }

  // Relative path - a real file.
  const fromDir = __dirStack[__dirStack.length - 1];
  let path = __resolvePath(fromDir, id);
  if (!path.endsWith(".js")) path += ".js";

  if (__moduleCache[path]) return __moduleCache[path].exports;
  const module = { exports: {} };
  __moduleCache[path] = module;  // cache before running - see __runModule's comment

  const source = __readFileSync(path);
  __runModule(module, source, path, __dirnameOf(path));
  return module.exports;
}
