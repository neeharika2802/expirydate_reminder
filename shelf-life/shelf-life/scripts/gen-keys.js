// Prints a fresh JWT secret and a VAPID key pair (for web push). No dependencies.
//   npm run keys
const crypto = require('crypto');

const b64u = (buf) => Buffer.from(buf).toString('base64url');

function vapid() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pub = publicKey.export({ format: 'jwk' });
  const prv = privateKey.export({ format: 'jwk' });
  const uncompressed = Buffer.concat([Buffer.from([4]), Buffer.from(pub.x, 'base64url'), Buffer.from(pub.y, 'base64url')]);
  return { publicKey: b64u(uncompressed), privateKey: prv.d };
}

module.exports = { vapid, jwtSecret: () => crypto.randomBytes(48).toString('base64url') };

if (require.main === module) {
  const k = vapid();
  console.log(`JWT_SECRET=${module.exports.jwtSecret()}`);
  console.log(`VAPID_PUBLIC_KEY=${k.publicKey}`);
  console.log(`VAPID_PRIVATE_KEY=${k.privateKey}`);
}
