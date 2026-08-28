// Real Node's path module, at a much smaller scale: no Windows
// separator handling (POSIX "/" only), no symlink resolution, no
// handling of a path that climbs above the root. Pure string
// manipulation - no native binding needed for any of it, unlike
// net/fs/os, since there's no actual OS interaction involved in
// deciding what a path string *means*, only in what you do with it
// afterward.
//
// prelude.js's require() has its own small inline copy of the
// join/normalize logic here (__resolvePath) rather than requiring this
// module itself - require() has to work before any built-in module can
// be loaded through it in the first place, so it can't depend on one.
// Duplicated on purpose, not an oversight.

function normalize(p) {
  const isAbsolute = p.startsWith("/");
  const parts = p.split("/");
  const out = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length && out[out.length - 1] !== "..") out.pop();
      else if (!isAbsolute) out.push("..");
    } else {
      out.push(part);
    }
  }
  const joined = out.join("/");
  if (isAbsolute) return "/" + joined;
  return joined || ".";
}

function join(...parts) {
  return normalize(parts.filter((p) => p.length > 0).join("/"));
}

function dirname(p) {
  const idx = p.lastIndexOf("/");
  if (idx === -1) return ".";
  if (idx === 0) return "/";
  return p.slice(0, idx);
}

function basename(p, ext) {
  const idx = p.lastIndexOf("/");
  let base = idx === -1 ? p : p.slice(idx + 1);
  if (ext && base.endsWith(ext) && base !== ext) base = base.slice(0, -ext.length);
  return base;
}

function extname(p) {
  const base = basename(p);
  const idx = base.lastIndexOf(".");
  if (idx <= 0) return ""; // no dot, or a dotfile like ".gitignore" (idx===0) - neither counts as an extension
  return base.slice(idx);
}

// Real Node's path.resolve walks its arguments right-to-left, stopping
// as soon as it hits one that's already absolute, and falls back to
// process.cwd() if none of them were - same here, using __entryDir
// (this project's closest equivalent) as that fallback.
function resolve(...parts) {
  let resolved = "";
  let isAbsolute = false;
  for (let i = parts.length - 1; i >= 0 && !isAbsolute; i--) {
    const part = parts[i];
    if (!part) continue;
    resolved = part + "/" + resolved;
    isAbsolute = part.startsWith("/");
  }
  if (!isAbsolute) {
    resolved = (typeof __entryDir !== "undefined" ? __entryDir : ".") + "/" + resolved;
  }
  return normalize(resolved);
}

module.exports = { join, normalize, dirname, basename, extname, resolve, sep: "/" };
