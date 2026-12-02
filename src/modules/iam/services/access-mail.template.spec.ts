import {
  lengthOf,
  reachOf,
  renderAccessRequestMail,
  renderGrantMail,
  requestAnswerLink,
} from './access-mail.template';
import { AccessRequestEntity } from '../entities/access-request.entity';

const request = {
  id: '9644bbb0-e8ab-46fc-b352-0f23ec42b16c',
  requesterEmail: 'op@support.example',
  scopeLabel: 'application shop-api',
  reason: 'Checkout fails with a <database> error since this morning',
  durationMinutes: 45,
  createdAt: new Date('2026-12-02T13:16:00Z'),
} as AccessRequestEntity;

describe('the mail that asks for data', () => {
  const mail = renderAccessRequestMail(request, {
    dashboardUrl: 'https://app.acme.example',
    lapsesAt: new Date('2026-12-03T13:16:00Z'),
  });

  it('says who asks for what, on which installation, in the subject', () => {
    expect(mail.subject).toBe(
      '[acme.example] Access request: op@support.example asks for application shop-api',
    );
  });

  it('links to the request itself, picked out on the page where it is answered', () => {
    const link =
      'https://app.acme.example/management/access/temporary?request=9644bbb0-e8ab-46fc-b352-0f23ec42b16c';
    expect(mail.html).toContain(`href="${link}"`);
    expect(mail.html).toContain('Answer the request');
    expect(mail.text).toContain(`Answer the request: ${link}`);
    expect(mail.html.indexOf('Answer the request')).toBeLessThan(
      mail.html.indexOf('Or from a terminal'),
    );
  });

  it('reads the length as asked, the reason escaped, and when it lapses', () => {
    expect(mail.html).toContain('45 min');
    expect(mail.html).toContain('&lt;database&gt;');
    expect(mail.html).not.toContain('<database>');
    expect(mail.text).toContain(
      'flui iam access approve 9644bbb0-e8ab-46fc-b352-0f23ec42b16c',
    );
    expect(mail.text).toMatch(
      /Lapses\s+3 Dec 2026, 13:16 UTC if nobody answers/,
    );
  });

  it('still says how to answer when the dashboard address is unknown', () => {
    const bare = renderAccessRequestMail(request, { lapsesAt: new Date() });
    expect(requestAnswerLink(request.id, null)).toBeNull();
    expect(bare.subject.startsWith('Access request:')).toBe(true);
    expect(bare.html).not.toContain('href=');
    expect(bare.text).toContain('Answer it from a terminal:');
  });
});

describe('the mails about temporary access', () => {
  it('names who, which role, how far and until when', () => {
    const mail = renderGrantMail(
      'granted',
      {
        principalRef: 'op@support.example',
        scopeType: 'selector',
        scopeRef: null,
        selector: { slugs: ['shop-api'], clusterId: 'c1' },
        expiresAt: new Date('2026-12-02T15:00:00Z'),
        grantedBy: 'owner@acme.example',
      },
      {
        dashboardUrl: 'https://app.acme.example',
        role: 'Viewer',
        summary:
          'op@support.example was given Viewer access until 2 Dec 2026, 15:00 UTC.',
        subject: 'Temporary access granted to op@support.example',
      },
    );
    expect(mail.subject).toBe(
      '[acme.example] Temporary access granted to op@support.example',
    );
    expect(mail.text).toMatch(/Reach\s+application shop-api/);
    expect(mail.text).toMatch(/Given by\s+owner@acme.example/);
    expect(mail.html).toContain(
      'href="https://app.acme.example/management/access/temporary"',
    );
  });

  it('describes every kind of reach', () => {
    expect(
      reachOf({ scopeType: 'global', scopeRef: null, selector: null }),
    ).toBe('the whole installation');
    expect(
      reachOf({
        scopeType: 'selector',
        scopeRef: null,
        selector: { project: 'shop' },
      }),
    ).toBe('project shop');
  });

  it('prints lengths the way they are asked', () => {
    expect(lengthOf(45)).toBe('45 min');
    expect(lengthOf(120)).toBe('2 h');
    expect(lengthOf(90)).toBe('1 h 30 min');
  });
});
