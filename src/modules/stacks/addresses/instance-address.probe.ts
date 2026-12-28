import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as https from 'node:https';
import {
  checkServerIdentity,
  type PeerCertificate,
  type TLSSocket,
} from 'node:tls';
import { signInPage } from '../../authz/utils/sign-in-page.util';

export interface AddressAnswer {
  /** `sign_in`: a visitor nobody knows is sent to sign in. `refused`: they were turned away. `open`: something else answered them. `none`: nothing usable yet. */
  got: 'sign_in' | 'refused' | 'open' | 'none';
  certificate: boolean;
}

export interface AddressAsked {
  host: string;
  path: string;
  /** Where the cluster takes traffic. Asked there and not by name: a resolver may remember that the name did not exist. */
  server: string;
  endpointId: string;
  /** False for an authority nobody trusts, used for trials: only the name is checked. */
  trusted: boolean;
}

const TIMEOUT_MS = 10_000;

/** What a visitor without a session gets, asked as a browser would. */
@Injectable()
export class InstanceAddressProbe {
  protected readonly port: number = 443;

  constructor(private readonly config: ConfigService) {}

  ask(asked: AddressAsked): Promise<AddressAnswer> {
    return new Promise((resolve) => {
      const nothing = () => resolve({ got: 'none', certificate: false });
      const request = https.get(
        {
          host: asked.server,
          port: this.port,
          servername: asked.host,
          path: asked.path,
          headers: { host: asked.host, accept: 'text/html' },
          agent: false,
          timeout: TIMEOUT_MS,
          // Judged below: until it is issued the proxy shows one of its own, and the answer counts all the same.
          rejectUnauthorized: false,
        },
        (response) => {
          const socket = response.socket as TLSSocket;
          const certificate = holds(asked, socket);
          response.resume();
          resolve({
            got: meaningOf(
              { page: signInPage(this.config), endpointId: asked.endpointId },
              response.statusCode ?? 0,
              response.headers.location,
            ),
            certificate,
          });
        },
      );
      request.on('timeout', () => request.destroy());
      request.on('error', nothing);
    });
  }
}

function holds({ host, trusted }: AddressAsked, socket: TLSSocket): boolean {
  if (trusted) return socket.authorized;
  const shown: PeerCertificate = socket.getPeerCertificate();
  return !!shown.subject && !checkServerIdentity(host, shown);
}

export interface SignIn {
  page: string;
  endpointId: string;
}

/**
 * The page to sign in is the dashboard's and names the route it is for, so no
 * application can be mistaken for it. A missing page or an error may come from
 * the proxy before it has read the route: nothing is known yet.
 */
export function meaningOf(
  signIn: SignIn,
  status: number,
  location: string | undefined,
): AddressAnswer['got'] {
  if (status >= 300 && status < 400) {
    return isSignIn(location, signIn) ? 'sign_in' : 'open';
  }
  if (status === 403) return 'refused';
  return status >= 200 && status < 300 ? 'open' : 'none';
}

function isSignIn(
  location: string | undefined,
  { page, endpointId }: SignIn,
): boolean {
  try {
    const url = new URL(location ?? '');
    const expected = new URL(page);
    return (
      url.origin === expected.origin &&
      url.pathname === expected.pathname &&
      url.searchParams.get('route') === endpointId
    );
  } catch {
    return false;
  }
}
