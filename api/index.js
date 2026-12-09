'use strict';
const { handler } = require('../server');
module.exports = (req, res) => handler(req, res).catch((e) => {
  console.error(e);
  if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
  res.end('Internal error');
});
