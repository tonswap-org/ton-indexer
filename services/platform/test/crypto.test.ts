import { createCipheriv, randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { decrypt, encrypt } from '../src/crypto.js';

const key = randomBytes(32), value = { endpoint: 'https://fcm.googleapis.com/fcm/send/dummy', keys: { auth: 'dummy' } };

it('decrypts what it encrypted and refuses every shortened, extended or changed value', () => {
  const stored = encrypt(value, key), bytes = Buffer.from(stored, 'base64');
  expect(decrypt(stored, key)).toEqual(value);
  for (let length = 0; length < bytes.length; length++)
    expect(() => decrypt(bytes.subarray(0, length).toString('base64'), key), `${length} bytes`).toThrow();
  expect(() => decrypt(Buffer.concat([bytes, Buffer.alloc(1)]).toString('base64'), key)).toThrow();
  for (let index = 0; index < bytes.length; index++) {
    const changed = Buffer.from(bytes); changed[index]! ^= 1 << index % 8;
    expect(() => decrypt(changed.toString('base64'), key), `byte ${index}`).toThrow();
  }
  expect(() => decrypt(stored, randomBytes(32))).toThrow();
});
it.each([4, 8, 12, 13, 14, 15])('never verifies a value against a tag of only %i bytes', length => {
  // The stored value decides how long the tag is when the cipher does not: 32 bits can be guessed, 128 cannot.
  const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, nonce); cipher.final();
  const short = Buffer.concat([nonce, cipher.getAuthTag().subarray(0, length)]).toString('base64');
  expect(() => decrypt(short, key)).toThrow(expect.objectContaining({ code: 'ERR_CRYPTO_INVALID_AUTH_TAG' }));
});
