// Real Node's timers module just re-exports the same setTimeout/
// setInterval/clearTimeout/clearInterval that are already bare globals
// (in both real Node and this project) - require("timers") exists for
// code that wants to be explicit about where these come from, not
// because the globals stop working without it. Nothing new here at all,
// on purpose.
module.exports = { setTimeout, setInterval, clearTimeout, clearInterval };
