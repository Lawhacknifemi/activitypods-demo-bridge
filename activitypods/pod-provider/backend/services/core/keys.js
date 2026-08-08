const path = require('path');
const crypto = require('crypto');
const { KeysService } = require('@semapps/crypto');
const { MIME_TYPES } = require('@semapps/mime-types');

// Base58 / Multibase encoding constants for secp256k1
const BASE58_CHARS = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const SECP256K1_MULTICODEC = Buffer.from([0xe7, 0x01]);

function toBase58(buf) {
  if (buf.length === 0) return "";
  let num = BigInt("0x" + buf.toString("hex"));
  let result = "";
  while (num > 0n) {
    result = BASE58_CHARS[Number(num % 58n)] + result;
    num /= 58n;
  }
  for (let i = 0; i < buf.length && buf[i] === 0; i++) {
    result = "1" + result;
  }
  return result;
}

function secp256k1PubkeyToMultibase(compressedKeyBytes) {
  return "z" + toBase58(Buffer.concat([SECP256K1_MULTICODEC, compressedKeyBytes]));
}

function getCompressedPublicKey(publicKeyPem) {
  const pubKey = crypto.createPublicKey(publicKeyPem);
  const der = pubKey.export({ type: "spki", format: "der" });
  const raw = der.slice(-65);
  if (raw[0] !== 0x04) throw new Error("Expected uncompressed EC point (0x04 prefix)");
  const x = raw.slice(1, 33);
  const y = raw.slice(33, 65);
  const prefix = (y[31] & 1) === 0 ? 0x02 : 0x03;
  return Buffer.concat([Buffer.from([prefix]), x]);
}

module.exports = {
  mixins: [KeysService],
  settings: {
    podProvider: true
  },
  actions: {
    /**
     * Generate secp256k1 keypair for ATProto signing/provisioning.
     * Persists in the keys container.
     */
    generateSecp256k1Key: {
      params: {
        webId: { type: 'string' },
        attachToWebId: { type: 'boolean', default: false },
        publishKey: { type: 'boolean', default: false }
      },
      async handler(ctx) {
        const { webId, attachToWebId, publishKey } = ctx.params;

        // Generate keypair
        const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
          namedCurve: 'secp256k1',
          privateKeyEncoding: {
            type: 'pkcs8',
            format: 'pem'
          },
          publicKeyEncoding: {
            type: 'spki',
            format: 'pem'
          }
        });

        // Compute multibase public key
        const compressed = getCompressedPublicKey(publicKey);
        const publicKeyMultibase = secp256k1PubkeyToMultibase(compressed);

        const keyObject = {
          // BUGFIX: the jws-2020 context alone doesn't define terms for
          // publicKeyPem/privateKeyPem/owner (only e.g. publicKeyJwk), so
          // those properties were silently dropped during JSON-LD expansion
          // before ever reaching the triplestore — every secp256k1 key ever
          // generated persisted with no key material at all. The @vocab
          // fallback gives every otherwise-unmapped property a real,
          // consistent predicate URI so nothing gets silently discarded.
          // Fine for this internal-only key storage, which never needs to
          // interoperate with external JSON-LD consumers.
          '@context': ['https://w3id.org/security/suites/jws-2020/v1', { '@vocab': 'https://atproto.com/ns#' }],
          '@type': ['urn:secp256k1-key', 'https://w3id.org/security#VerificationMethod'],
          publicKeyPem: publicKey,
          privateKeyPem: privateKey,
          publicKeyMultibase,
          owner: webId,
          controller: webId
        };

        // Post key pair to keys.container
        const keyUri = await ctx.call('keys.container.post', {
          webId,
          resource: keyObject,
          contentType: MIME_TYPES.JSON
        });
        keyObject.id = keyUri;

        // Publish and attach if requested
        if (publishKey || attachToWebId) {
          const publicKeyUri = await ctx.call('keys.publishPublicKeyLocally', {
            keyObject,
            keyId: keyUri,
            webId
          });
          keyObject['rdfs:seeAlso'] = publicKeyUri;

          if (attachToWebId) {
            await ctx.call('keys.attachPublicKeyToWebId', {
              webId,
              keyObject
            });
          }
        }

        return {
          keyRef: keyUri,
          publicKeyPem: publicKey,
          privateKeyPem: privateKey,
          publicKeyMultibase,
          publicKeyRef: keyObject['rdfs:seeAlso'] || null
        };
      }
    },

    /**
     * Get secp256k1 keypair by its keyRef URI.
     */
    getAtprotoKeyPair: {
      params: {
        keyRef: { type: 'string' }
      },
      async handler(ctx) {
        const { keyRef } = ctx.params;
        const webId = ctx.meta.webId || 'system';

        const keyObject = await ctx.call('keys.container.get', {
          resourceUri: keyRef,
          accept: MIME_TYPES.JSON,
          webId
        });

        // BUGFIX: ldp.resource.get frames the response using the caller's
        // resolved default context (jsonld.context.get()), not necessarily
        // the @vocab this key was written under (see
        // generateSecp256k1Key's @vocab comment) — passing an explicit
        // jsonContext override here did not change that in practice, so
        // rather than depend on framing/compaction behavior, read both the
        // short-form (in case framing ever does compact them) and the
        // full-URI form the fields actually come back as today.
        const pick = (short, full) => keyObject[short] ?? keyObject[full];
        const privateKeyPem = pick('privateKeyPem', 'https://atproto.com/ns#privateKeyPem');
        const publicKeyPem = pick('publicKeyPem', 'https://atproto.com/ns#publicKeyPem');
        const publicKeyMultibase = pick('publicKeyMultibase', 'https://atproto.com/ns#publicKeyMultibase');

        const types = keyObject['@type'] || keyObject.type || [];
        const isAtprotoKey = Array.isArray(types) ? types.includes('urn:secp256k1-key') : types === 'urn:secp256k1-key';
        if (!isAtprotoKey) {
          throw new Error(`Key ${keyRef} is not a valid ATProto secp256k1 key`);
        }

        return {
          keyRef,
          privateKeyPem,
          publicKeyPem,
          publicKeyMultibase,
          // Compatibility fields (keys.getAtprotoKeyPair returns both PEM versions)
          privateKey: privateKeyPem,
          publicKey: publicKeyPem
        };
      }
    }
  }
};
