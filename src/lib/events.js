// A minimal EventEmitter. Real Node's lib/events.js is a lot more
// (multiple listeners per event already handled here, but real Node
// also has removeListener, a max-listener warning, and special handling
// when an 'error' event has no listener) - this covers just on()/emit(),
// enough for what lib/net.js needs.
class EventEmitter {
  constructor() {
    this._listeners = {};
  }
  on(event, fn) {
    (this._listeners[event] = this._listeners[event] || []).push(fn);
    return this;
  }
  emit(event, ...args) {
    for (const fn of this._listeners[event] || []) fn(...args);
  }
}

module.exports = { EventEmitter };
