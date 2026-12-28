import { mailDomainPublished } from './mail.outcome';

const answer = (over: object = {}) => ({
  domain: 'example.com',
  verified: false,
  canWrite: true,
  published: ['TXT example.com'],
  outstanding: [],
  ...over,
});

describe('a sending domain', () => {
  it('is done when its records are in place, checked or not', () => {
    expect(mailDomainPublished(answer()).state).toBe('succeeded');
    expect(mailDomainPublished(answer({ verified: true })).says).toBe(
      'example.com is ready to send mail.',
    );
  });

  it('is not done while a record is missing', () => {
    expect(
      mailDomainPublished(answer({ outstanding: [{}], error: 'SPF: refused' })),
    ).toMatchObject({
      state: 'failed',
      says: 'example.com was registered, but 1 DNS record could not be written: SPF: refused',
    });
    expect(
      mailDomainPublished(answer({ canWrite: false, outstanding: [{}, {}] }))
        .says,
    ).toContain('Add 2 DNS records where the domain is managed');
  });

  it('does not guess without an answer', () => {
    expect(mailDomainPublished(null).state).toBe('uncertain');
  });
});
