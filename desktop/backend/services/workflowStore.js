const fs = require('fs');
const path = require('path');
const secrets = require('./secretStore');
const file = path.join(process.env.HERMES_DATA_DIR || path.join(__dirname, '..'), 'workflows.json');
let state;
function read() {
  if (!state) state = fs.existsSync(file) ? JSON.parse(secrets.openText(fs.readFileSync(file))) : {};
  return state;
}
function update(fn) {
  const next = structuredClone(read());
  const result = fn(next);
  const fd = fs.openSync(file + '.tmp', 'w', 0o600);
  try { fs.writeFileSync(fd, secrets.sealText(JSON.stringify(next))); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(file + '.tmp', file); state = next;
  return result;
}
module.exports = { read, update };
