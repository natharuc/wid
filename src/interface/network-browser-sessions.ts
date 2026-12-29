import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Socket } from 'node:net';
import type { TcpPeerEndpoints } from '../infrastructure/windows-peer-owner.js';

const lifetimeMs = 30 * 60_000;
const maximumConcurrentProofs = 3;

export class NetworkBrowserSessions {
  private readonly signingKey = randomBytes(32);
  private pendingProofs = 0;

  constructor(
    private readonly verifyPeer: (peer: TcpPeerEndpoints) => Promise<boolean>,
    private readonly now = Date.now,
  ) {}

  async open(socket: Socket, authority: string) {
    const { localAddress, localPort, remoteAddress, remotePort } = socket;
    if (socket.destroyed || !localAddress || !localPort || !remoteAddress || !remotePort)
      return { state: 'denied' } as const;
    if (this.pendingProofs >= maximumConcurrentProofs) return { state: 'busy' } as const;

    this.pendingProofs++;
    try {
      const authorized = await this.verifyPeer({
        localAddress,
        localPort,
        remoteAddress,
        remotePort,
      });
      if (!authorized || socket.destroyed) return { state: 'denied' } as const;
      const claim = `${this.now() + lifetimeMs}.${randomBytes(16).toString('base64url')}`;
      const token = `wid-browser.${claim}.${this.sign(authority, claim)}`;
      return { state: 'open', token } as const;
    } catch {
      // Windows gave no answer about this browser, which is not a refusal.
      return { state: 'unchecked' } as const;
    } finally {
      this.pendingProofs--;
    }
  }

  authorizes(authorization: string | undefined, authority: string) {
    const match = authorization?.match(/^Bearer wid-browser\.(\d{13})\.([\w-]{22})\.([\w-]{43})$/);
    if (!match) return false;
    const [, expiresAt, nonce, signature] = match;
    const remaining = Number(expiresAt) - this.now();
    if (remaining <= 0 || remaining > lifetimeMs) return false;
    const expected = this.sign(authority, `${expiresAt}.${nonce}`);
    return timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
  }

  private sign(authority: string, claim: string) {
    return createHmac('sha256', this.signingKey)
      .update(authority)
      .update('\0')
      .update(claim)
      .digest('base64url');
  }
}
