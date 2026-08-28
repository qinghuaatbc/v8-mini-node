// Real Node has two URL APIs: the modern WHATWG URL class (spec-
// compliant, handles every edge case of what counts as a valid URL) and
// the older url.parse() function (simpler, long deprecated in real
// Node). This implements only the latter, and only a regex-based subset
// of it - not the full URL spec (no IPv6 host brackets, no
// percent-encoding validation, no relative URL resolution). Picked over
// the modern class specifically because it's dramatically less work for
// dramatically less capability lost, for what a learning project
// actually needs from it.
const querystring = require("querystring");

const URL_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*:)\/\/(?:([^@]*)@)?([^:/?#]*)(?::(\d+))?([^?#]*)(\?[^#]*)?(#.*)?$/;

function parse(urlString, parseQueryString) {
  const match = URL_RE.exec(urlString);
  if (!match) {
    throw new Error(
      `url.parse: could not parse '${urlString}' - only a subset of URL syntax is supported here`
    );
  }
  const [, protocol, auth, hostname, port, path, search, hash] = match;
  return {
    protocol,
    auth: auth || null,
    hostname,
    port: port || null,
    host: port ? `${hostname}:${port}` : hostname,
    pathname: path || "/",
    search: search || "",
    query: parseQueryString ? querystring.parse(search || "") : (search ? search.slice(1) : ""),
    hash: hash || "",
    href: urlString,
  };
}

module.exports = { parse };
