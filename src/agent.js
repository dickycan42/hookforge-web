'use strict';
/* Single-connection undici dispatcher: PO tokens are IP-bound, and
 * serverless egress NAT pools rotate IPs between requests. Routing
 * mint + player calls through one keep-alive connection keeps the
 * egress IP consistent for the whole resolve. Skipped when a proxy
 * env is set (undici ignores proxy env; local dev only). */
let dispatcher = null;
function getDispatcher() {
  if (dispatcher === null) {
    if (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY) {
      dispatcher = undefined;
    } else {
      try {
        const { Agent } = require('undici');
        dispatcher = new Agent({ connections: 1, keepAliveTimeout: 30000, keepAliveMaxTimeout: 60000 });
      } catch { dispatcher = undefined; }
    }
  }
  return dispatcher;
}
module.exports = { getDispatcher };
