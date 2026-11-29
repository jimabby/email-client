const { isLoopbackHost } = require('./hostGuard');
const { isLoopback } = require('./rateLimit');

/**
 * Should the served page carry the API token?
 *
 * The page that bootstraps window.__HERMES_TOKEN__ cannot sit behind apiAuth —
 * it is what hands the desktop UI its credential. So it may only ever go to the
 * desktop app's own window.
 *
 * "A loopback socket and a loopback Host header" used to be the whole test,
 * and it is not enough on a server: nginx on the same machine with its default
 * `proxy_set_header Host $proxy_host` connects from 127.0.0.1 and sends
 * `Host: 127.0.0.1:3001`, so every remote visitor would have received the
 * master token. The Electron shell, and only the shell, starts the backend
 * with HERMES_DESKTOP_SHELL=1; a server deployment never sets it, so a browser
 * reaching a deployed backend always gets the token prompt instead.
 */
function shouldInjectToken(req, env = process.env) {
  if (!env.API_TOKEN || env.HERMES_DESKTOP_SHELL !== '1') return false;
  return isLoopback(req) && isLoopbackHost(req.headers?.host);
}

module.exports = { shouldInjectToken };
