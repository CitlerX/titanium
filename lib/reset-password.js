// For someone who is locked out: node lib/reset-password.js you@example.com
// Whoever can run this can already read the database, so it asks for nothing more.
import { randomBytes } from 'node:crypto';
import { resetPassword } from './auth.js';
import { all, get } from './db.js';

const email = (process.argv[2] ?? '').trim().toLowerCase();
const user = get('SELECT id FROM users WHERE email = ?', email);
if (!user) {
  console.error(`${email ? `There is no account with ${email}.` : 'Write the email of the account: node lib/reset-password.js you@example.com'}\nAccounts here: ${all('SELECT email FROM users').map((u) => u.email).join(', ') || 'none'}`);
  process.exit(1);
}
const password = randomBytes(9).toString('base64url');
await resetPassword(user.id, password);
console.log(`New password for ${email}: ${password}\nSign in with it, then choose your own in Settings, Profile.`);
