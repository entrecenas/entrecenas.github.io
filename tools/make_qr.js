// Print the QR Code module matrix for a text as JSON (rows of 0/1).
// Uses the QR encoder that ships inside npm (qrcode-terminal), so nothing is installed.
// Usage: node make_qr.js <text> [L|M|Q|H]
const path = require('path');
const vendor = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'node_modules',
  'qrcode-terminal', 'vendor', 'QRCode');
const QRCode = require(vendor);
const QRErrorCorrectLevel = require(path.join(vendor, 'QRErrorCorrectLevel'));

const text = process.argv[2];
const level = (process.argv[3] || 'M').toUpperCase();
const qr = new QRCode(-1, QRErrorCorrectLevel[level]);   // -1: smallest version that fits
qr.addData(text);
qr.make();
const size = qr.getModuleCount();
const rows = [];
for (let r = 0; r < size; r++) {
  const row = [];
  for (let c = 0; c < size; c++) row.push(qr.isDark(r, c) ? 1 : 0);
  rows.push(row);
}
process.stdout.write(JSON.stringify({ text, level, size, version: (size - 17) / 4, rows }));
