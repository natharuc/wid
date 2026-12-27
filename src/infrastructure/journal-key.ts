import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants, copyFile, link, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { optionalRegularFile } from './private-network-directory.js';

const keyPattern = /^[A-Za-z0-9_-]{43}$/;

const existing = (error: NodeJS.ErrnoException) => {
  if (error.code !== 'EEXIST') throw error;
};
// The file appears complete or not at all, and never replaces another key.
const publishOnce = (source: string, target: string) =>
  link(source, target).catch((error: NodeJS.ErrnoException) =>
    // Some file systems have no links.
    error.code === 'EEXIST'
      ? undefined
      : copyFile(source, target, constants.COPYFILE_EXCL).catch(existing),
  );

const proofOf = (key: string, challenge: string) =>
  createHmac('sha256', key).update(`wid-service-proof-v1:${challenge}`).digest('base64url');
const equal = (left: string, right: string) => {
  const [a, b] = [Buffer.from(left), Buffer.from(right)];
  return a.length === b.length && timingSafeEqual(a, b);
};

class InvalidKeyError extends Error {}

// The key lives beside the journal. Whoever can read one can read the other, so the local
// service answers only programs that already have access to the data directory.
export class JournalKey {
  private key: string | undefined;
  private readonly path: string;

  constructor(private readonly directory: string) {
    this.path = join(directory, 'journal.key');
  }

  async read() {
    if (this.key) return this.key;
    const content = await optionalRegularFile(this.path, 128);
    if (content === undefined) return undefined;
    const key = content.trim();
    if (!keyPattern.test(key))
      throw new InvalidKeyError(
        `The local key in ${this.path} is invalid. Restart WID to create another one.`,
      );
    this.key = key;
    return key;
  }

  // Only the service creates the key. An agent can run inside an app that keeps new files to
  // itself, and a key created there would never match.
  async provision() {
    const current = await this.read().catch(async (error) => {
      if (!(error instanceof InvalidKeyError)) throw error;
      // Something outside of WID damaged it, for example a power failure.
      await rename(this.path, `${this.path}.invalid`);
    });
    if (current) return current;
    await mkdir(this.directory, { recursive: true });
    const complete = `${this.path}.${randomUUID()}.tmp`;
    try {
      await writeFile(complete, `${randomBytes(32).toString('base64url')}\n`, {
        flag: 'wx',
        mode: 0o600,
        flush: true,
      });
      await publishOnce(complete, this.path);
    } finally {
      await rm(complete, { force: true });
    }
    const key = await this.read();
    if (!key) throw new Error('Could not create the local journal key.');
    return key;
  }

  async authorizes(header: string | undefined) {
    const submitted = header?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
    return !!submitted && equal(submitted, await this.provision());
  }

  // Shows that the service holds this key, so a program can check it before sending anything.
  async prove(challenge: string) {
    return proofOf(await this.provision(), challenge);
  }

  async accepts(challenge: string, proof: unknown) {
    const key = await this.read();
    // A service from before 0.12 has no key, and there is nothing to compare.
    return !key || (typeof proof === 'string' && equal(proof, proofOf(key, challenge)));
  }
}
