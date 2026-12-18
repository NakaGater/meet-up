/**
 * A stand-in for AWS KMS in tests: `Encrypt` and `Decrypt` of the real client's commands, done with real
 * authenticated encryption (AES-256-GCM, one random key per key id), the encryption context being the
 * additional authenticated data, as in KMS. So what the tests see is what KMS would do: a ciphertext
 * says nothing of its plaintext, and it decrypts only under the key AND the exact context it was
 * encrypted with (`InvalidCiphertextException` otherwise; `IncorrectKeyException` for another key id).
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { DecryptCommand, EncryptCommand, type KMSClient } from '@aws-sdk/client-kms';

function named(name: string): Error {
  const error = new Error(`${name}: refused`);
  error.name = name;
  return error;
}

const aad = (context: Record<string, string> | undefined): Buffer =>
  Buffer.from(JSON.stringify(Object.entries(context ?? {}).sort(([a], [b]) => a.localeCompare(b))));

export interface KmsCall {
  operation: 'Encrypt' | 'Decrypt';
  keyId: string | undefined;
  context: Record<string, string> | undefined;
}

export class FakeKms {
  private readonly keys = new Map<string, Buffer>();
  /** Every request, in order (without plaintext or ciphertext). */
  readonly calls: KmsCall[] = [];
  /** Set to make every request fail with it. */
  failure: Error | undefined;
  /** Set to make `Encrypt` / `Decrypt` answer with exactly this instead. */
  answer: Record<string, unknown> | undefined;

  constructor(...keyIds: string[]) {
    for (const keyId of keyIds) this.keys.set(keyId, randomBytes(32));
  }

  /** The fake, typed as the client the adapter takes. */
  get client(): KMSClient {
    return this as unknown as KMSClient;
  }

  private keyOf(keyId: string | undefined): Buffer {
    const key = this.keys.get(keyId ?? '');
    if (key === undefined) throw named('NotFoundException');
    return key;
  }

  async send(command: unknown): Promise<Record<string, unknown>> {
    if (command instanceof EncryptCommand) {
      const { KeyId, Plaintext, EncryptionContext } = command.input;
      this.calls.push({ operation: 'Encrypt', keyId: KeyId, context: EncryptionContext });
      if (this.failure) throw this.failure;
      if (this.answer) return this.answer;
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', this.keyOf(KeyId), iv);
      cipher.setAAD(aad(EncryptionContext));
      const body = Buffer.concat([cipher.update(Plaintext as Uint8Array), cipher.final()]);
      // Like KMS, the blob itself says which key it was made with.
      const header = Buffer.from(`${KeyId}\n`);
      return { KeyId, CiphertextBlob: new Uint8Array(Buffer.concat([header, iv, cipher.getAuthTag(), body])) };
    }
    if (command instanceof DecryptCommand) {
      const { KeyId, CiphertextBlob, EncryptionContext } = command.input;
      this.calls.push({ operation: 'Decrypt', keyId: KeyId, context: EncryptionContext });
      if (this.failure) throw this.failure;
      if (this.answer) return this.answer;
      const blob = Buffer.from(CiphertextBlob as Uint8Array);
      const split = blob.indexOf('\n');
      if (split < 0) throw named('InvalidCiphertextException');
      const madeWith = blob.subarray(0, split).toString();
      if (KeyId !== undefined && KeyId !== madeWith) throw named('IncorrectKeyException');
      const rest = blob.subarray(split + 1);
      try {
        const decipher = createDecipheriv('aes-256-gcm', this.keyOf(madeWith), rest.subarray(0, 12));
        decipher.setAAD(aad(EncryptionContext));
        decipher.setAuthTag(rest.subarray(12, 28));
        return { KeyId: madeWith, Plaintext: new Uint8Array(Buffer.concat([decipher.update(rest.subarray(28)), decipher.final()])) };
      } catch {
        throw named('InvalidCiphertextException');
      }
    }
    throw new Error('FakeKms: unsupported command');
  }
}
