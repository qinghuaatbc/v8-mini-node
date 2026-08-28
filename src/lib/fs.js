// Real Node's fs module exposes both async (callback) and sync variants
// of most operations. Same split here, at a much smaller scale: both
// are thin re-exports of native bindings from main.cc, under the names
// real Node code would actually expect (readFile/readFileSync) rather
// than the underscore-prefixed internal names those bindings are
// registered under (_readFile/__readFileSync) - this file exists to
// bridge exactly that naming gap, same as real Node's own lib/fs.js
// mostly bridges JS-facing ergonomics onto a thinner native layer.
module.exports = {
  readFile: _readFile,
  readFileSync: __readFileSync,
};
