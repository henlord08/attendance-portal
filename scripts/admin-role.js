const { getAuth } = require('firebase-admin/auth');
const { initializeFirebase } = require('../lib/firebase');

async function main() {
  const [action, uid] = process.argv.slice(2);
  if (!['grant', 'revoke'].includes(action) || !uid) {
    throw new Error('Usage: npm run admin:role -- <grant|revoke> <Firebase Auth UID>');
  }

  const auth = getAuth(initializeFirebase());
  const user = await auth.getUser(uid);
  const claims = { ...user.customClaims };
  if (action === 'grant') {
    claims.admin = true;
  } else {
    delete claims.admin;
  }

  await auth.setCustomUserClaims(uid, claims);
  if (action === 'revoke') await auth.revokeRefreshTokens(uid);
  console.log(`Administrator access ${action === 'grant' ? 'granted' : 'revoked'} for account ${uid}.`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
