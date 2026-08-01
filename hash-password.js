#!/usr/bin/env node
// Generates a salted scrypt hash for use as AUTH_PASSWORD_HASH.
//
// Usage:
//   node scripts/hash-password.js "your-strong-password"
//
// Then set the printed value as an environment variable on the server, e.g.
// in the systemd unit (see scripts/bootstrap_ubuntu_ec2.sh):
//   Environment=AUTH_USERNAME=admin
//   Environment=AUTH_PASSWORD_HASH=<printed value>
//
// Never commit the plain-text password or the hash to git.

const crypto = require('crypto');

const password = process.argv[2];

if (!password) {
  console.error('Usage: node scripts/hash-password.js "<password>"');
  process.exit(1);
}

if (password.length < 8) {
  console.error('Choose a password with at least 8 characters.');
  process.exit(1);
}

const salt = crypto.randomBytes(16).toString('hex');
const hash = crypto.scryptSync(password, salt, 64).toString('hex');

console.log(`${salt}:${hash}`);
