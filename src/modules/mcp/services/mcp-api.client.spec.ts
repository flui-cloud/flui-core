import type { Request } from 'express';
import {
  INSTALL_FLUI_URL,
  SANDBOX_SIGN_IN_REQUIRED_MESSAGE,
} from '../../sandbox/constants/sandbox-visitor';
import {
  AGENT_STANDING_REFUSAL_PREFIX,
  standingRefusalMessage,
} from '../../action-cycle/action-cycle.core';
import {
  McpApiClient,
  McpApiError,
  credentialFromRequest,
  hasCredential,
} from './mcp-api.client';
import {
  AGENT_SURFACE_HEADER,
  agentSurfaceOf,
} from '../../auth/utils/actor-surface';

/**
 * The credential seam of strada B.
 *
 * Two claims are load-bearing and both are asserted here rather than described:
 * that nothing on this path MINTS a credential (whatever authenticated the
 * inbound request is what goes back out, byte for byte), and that a refusal
 * which came from a guard stays distinguishable from every other failure once
 * HTTP has flattened it into a status and a sentence.
 */
describe('McpApiClient — the caller carries the caller credential', () => {
  describe('credentialFromRequest', () => {
    it('forwards the Authorization header verbatim and invents nothing', () => {
      const req = {
        headers: { authorization: 'Bearer abc.def.ghi' },
      } as unknown as Request;

      const credential = credentialFromRequest(req);

      expect(credential.authorization).toBe('Bearer abc.def.ghi');
      expect(credential.sessionCookie).toBeUndefined();
      expect(hasCredential(credential)).toBe(true);
    });

    it('picks the session cookie out of the Cookie header, and nothing else', () => {
      const req = {
        headers: { cookie: 'other=keep-out; flui_session=jwt-value; a=b' },
      } as unknown as Request;

      const credential = credentialFromRequest(req);

      expect(credential.sessionCookie).toBe('jwt-value');
      // The point of reading one cookie rather than replaying the header: an
      // unrelated cookie has no business travelling to a Flui route.
      expect(JSON.stringify(credential)).not.toContain('keep-out');
    });

    it('reports no credential rather than substituting one', () => {
      const credential = credentialFromRequest({
        headers: {},
      } as unknown as Request);

      expect(hasCredential(credential)).toBe(false);
      expect(credential.authorization).toBeUndefined();
    });
  });

  /**
   * The one hop the surface has to survive.
   *
   * A tool reaches the product by calling this very process over loopback, and
   * until now only the credential travelled. The credential says *who*; it
   * cannot say that a model wrote these arguments — and for the portal's
   * assistant, whose credential is the person's own browser session, that is
   * the entire question the action cycle needs answered.
   */
  describe('the surface travels with the credential', () => {
    const sent = async (surface?: 'mcp' | 'assistant') => {
      const client = new McpApiClient({ get: () => undefined } as never);
      const request = jest.fn().mockResolvedValue({ status: 200, data: {} });
      (client as unknown as { http: { request: unknown } }).http = { request };
      await client
        .for({ authorization: 'Bearer t' }, surface)
        .post('/applications/app-1/deploy');
      return (request.mock.calls[0][0] as { headers: Record<string, string> })
        .headers;
    };

    it('declares the assistant, and the far side can check it is us', async () => {
      const headers = await sent('assistant');
      expect(agentSurfaceOf(headers)).toBe('assistant');
    });

    it('declares the MCP server the same way', async () => {
      expect(agentSurfaceOf(await sent('mcp'))).toBe('mcp');
    });

    it("declares nothing for a caller that is not a tool — the person's own", async () => {
      // The decision route is reached on exactly such a caller. Declaring a
      // surface there would make the assistant able to answer its own request.
      const headers = await sent();
      expect(headers[AGENT_SURFACE_HEADER]).toBeUndefined();
      expect(headers.Authorization).toBe('Bearer t');
    });
  });

  describe('a surface that forwarded nothing', () => {
    it('fails loudly instead of falling back to an in-process call', async () => {
      const client = new McpApiClient({ get: () => undefined } as never);

      // No fallback on purpose: a tool that quietly stopped going through the
      // guards would look exactly like one that still did.
      await expect(
        client.for({}).get('/applications/a1'),
      ).rejects.toMatchObject({ code: 'MCP_NO_FORWARDED_CREDENTIAL' });
    });
  });

  describe('McpApiError.agentMessage — the behavioural note HTTP would have lost', () => {
    const err = (status: number, detail = 'nope', code?: string) =>
      new McpApiError(status, detail, 'GET', '/applications/a1', code);

    it('names a 403 as access control, NOT as a scope, and says not to retry', () => {
      const message = err(
        403,
        "Not allowed to app:read on application 'other'",
      ).agentMessage;

      expect(message).toContain('Refused by Flui access control (HTTP 403)');
      expect(message).toContain('NOT a scope problem');
      expect(message).toMatch(/Do NOT retry/);
      expect(err(403).isAccessRefusal).toBe(true);
    });

    /**
     * The half of A9 the assistant closed for itself and left open here.
     *
     * A settled "no" arrives as a plain 403. Without its own branch it fell
     * through to the access-control sentence above, which tells a coding agent
     * that somebody has to grant a permission — so the agent goes and asks the
     * person who has just declined to grant themselves permission to be
     * overruled. Nothing on the wire separates the two cases; the code does.
     */
    it('tells a settled refusal apart from an access-control refusal', () => {
      const denied = err(
        403,
        'The person refused this.',
        'ACTION_PROPOSAL_DENIED',
      ).agentMessage;

      expect(denied).toContain(AGENT_STANDING_REFUSAL_PREFIX);
      expect(denied).toContain('NOTHING was changed');
      expect(denied).not.toContain('Refused by Flui access control');
      expect(denied).not.toContain('has to be granted first');
    });

    /**
     * One sentence, two surfaces. The chat reads `standingRefusalMessage`
     * directly; the MCP host reads `agentMessage`. Pinned as equality rather
     * than as "both mention a refusal", because the failure this closes was
     * precisely two surfaces answering the same fact differently.
     */
    it('says exactly what the chat says about the same refusal', () => {
      const detail =
        '(HTTP 403) on GET /applications/a1: The person refused this.';
      expect(
        err(403, 'The person refused this.', 'ACTION_PROPOSAL_DENIED')
          .agentMessage,
      ).toBe(standingRefusalMessage(detail));
    });

    /** The same sentence, on the surface a coding agent reads. */
    it('carries what the action would do, when the route declared it', () => {
      const waiting = new McpApiError(
        403,
        'needs a person',
        'POST',
        '/infrastructure/clusters',
        'ACTION_PROPOSAL_PENDING',
        undefined,
        {
          proposalId: 'p1',
          action: 'POST /infrastructure/clusters',
          sentence: 'create a new cluster at a cloud provider',
          offersAlways: false,
          estimateWithheld: false,
          consequence: 'Servers are bought at the provider and billed.',
        },
      ).agentMessage;

      expect(waiting).toContain(
        'If allowed: Servers are bought at the provider and billed.',
      );
    });

    it('keeps the machine-readable code when the API sent one', () => {
      expect(
        err(403, 'fenced off', 'SANDBOX_ROUTE_FORBIDDEN').agentMessage,
      ).toContain('[code: SANDBOX_ROUTE_FORBIDDEN]');
    });

    it('explains a 401 as the caller own credential, never as a Flui one', () => {
      const message = err(401, 'jwt expired').agentMessage;

      // The honest answer to the expiry case: Flui cannot refresh somebody
      // else's token, so it says so instead of pretending to recover.
      expect(message).toContain('YOUR OWN credential and never mints one');
      expect(message).toMatch(/fresh credential/);
      expect(err(401).isAccessRefusal).toBe(false);
    });

    it('tells a visitor’s agent the demo is read-only, not to get a new credential', () => {
      const message = err(
        401,
        SANDBOX_SIGN_IN_REQUIRED_MESSAGE,
        'SANDBOX_SIGN_IN_REQUIRED',
      ).agentMessage;

      expect(message).toContain('Read-only demo (HTTP 401)');
      expect(message).toContain('NOTHING was changed');
      expect(message).toContain(INSTALL_FLUI_URL);
      expect(message).toContain('Do NOT retry');
      expect(message).not.toMatch(/sign in/i);
      expect(message).not.toMatch(/fresh credential/);
    });

    it('tells a guest\u2019s agent a section is not in the trial, not to ask for access', () => {
      const message = err(
        403,
        'Not available in the free trial',
        'SANDBOX_NOT_IN_TRIAL',
      ).agentMessage;

      expect(message).toContain('Not in the free trial (HTTP 403)');
      expect(message).toContain('Do NOT retry and do NOT ask for access');
      expect(message).toContain(INSTALL_FLUI_URL);
      expect(message).not.toContain('has to be granted');
    });

    it('tells an agent a trial limit is a limit, not a permission to ask for', () => {
      const message = err(
        403,
        'code-server needs a 10 GiB volume, and a volume in the trial holds at most 8 GiB, so it cannot be installed here. It runs on your own Flui installation.',
        'SANDBOX_DOES_NOT_FIT',
      ).agentMessage;

      expect(message).toContain('Beyond what the free trial allows');
      expect(message).toContain('needs a 10 GiB volume');
      expect(message).toContain('remove nothing without their go-ahead');
      expect(message).not.toContain('has to be granted');
    });

    it('tells an agent a full trial passes, without a retry loop', () => {
      const message = err(
        503,
        'The trial has no room for umami right now.',
        'SANDBOX_TRIAL_FULL',
      ).agentMessage;

      expect(message).toContain('The trial is full right now (HTTP 503)');
      expect(message).toContain('do NOT retry it in a loop');
      expect(message).not.toMatch(/At most ONE retry/);
    });

    it('tells a 404 apart from a refusal: look it up, do not retry the id', () => {
      const message = err(404, 'Application not found').agentMessage;
      expect(message).toContain('Not found (HTTP 404)');
      expect(message).toMatch(/look it up first/);
    });

    it('allows exactly one retry on a platform-side failure', () => {
      expect(err(502, 'bad gateway').agentMessage).toMatch(/At most ONE retry/);
    });

    it('warns that a call which never answered MAY still have been applied', () => {
      const timeout = new McpApiError(
        undefined,
        'timeout of 120000ms exceeded',
        'PATCH',
        '/applications/a1/replicas',
        undefined,
        'timeout of 120000ms exceeded',
      );

      expect(timeout.agentMessage).toMatch(/MAY still have been applied/);
      expect(timeout.isAccessRefusal).toBe(false);
    });
  });
});
