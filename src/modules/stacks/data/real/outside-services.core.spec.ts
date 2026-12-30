import type { CopyVariable } from '../../core/copy-variables.core';
import type { StackSnapshot } from '../../core/stack-snapshot.core';
import { outsideServicesIn } from './outside-services.core';

const snapshot = (
  components: Record<string, Array<Partial<CopyVariable>>>,
): Pick<StackSnapshot, 'components'> =>
  ({
    components: Object.entries(components).map(([label, variables]) => ({
      label,
      variables,
    })),
  }) as never;
const named = (...names: string[]) =>
  outsideServicesIn(
    snapshot({ api: names.map((name) => ({ name, text: 'x.example.com' })) }),
  );

describe('settings that send email, take payments or call a webhook', () => {
  it.each([
    ['SMTP_HOST', 'email'],
    ['MAIL_URL', 'email'],
    ['SENDGRID_API_KEY', 'email'],
    ['mailgunDomain', 'email'],
    ['STRIPE_SECRET_KEY', 'payments'],
    ['PAYPAL_CLIENT_ID', 'payments'],
    ['PAYMENTS_URL', 'payments'],
    ['SLACK_WEBHOOK_URL', 'webhooks'],
    ['WEBHOOKS_SECRET', 'webhooks'],
  ])('%s is known by its name', (name, what) => {
    expect(named(name)).toBe(`${name} of "api" (${what})`);
  });

  it.each(['DATABASE_URL', 'MAILBOX_LIMIT', 'STRIPED_TABLES'])(
    '%s is not one of them',
    (name) => expect(named(name)).toBeNull(),
  );

  it('leaves out what is empty and what is part of the stack or shared by it', () => {
    const found = outsideServicesIn(
      snapshot({
        api: [
          { name: 'STRIPE_KEY', original: { why: 'secret' } } as never,
          { name: 'SMTP_PASSWORD', text: '' },
          {
            name: 'MAIL_HOST',
            text: { $text: [{ put: 'shared', dependency: 'mail', after: '' }] },
          },
          { name: 'WEBHOOK_SECRET', draws: {} } as never,
          { name: 'WEBHOOK_KEY', linked: { app: 'a' } } as never,
        ],
        worker: [{ name: 'SMTP_HOST', text: 'smtp.example.com' }],
      }),
    );
    expect(found).toBe(
      'STRIPE_KEY of "api" (payments), SMTP_HOST of "worker" (email)',
    );
  });
});
