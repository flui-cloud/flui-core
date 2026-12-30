import { holesOf } from '../../core/copy-text.core';
import type { CopyVariable } from '../../core/copy-variables.core';
import type { StackSnapshot } from '../../core/stack-snapshot.core';

/** Whole words of a name, as people write them. */
const KINDS: Array<[what: string, words: RegExp]> = [
  [
    'email',
    /^(?:E?MAIL|E?MAILS|MAILER|SMTP|SENDGRID|MAILGUN|MAILJET|MAILCHIMP|MANDRILL|POSTMARK|RESEND|BREVO|SPARKPOST)$/,
  ],
  [
    'payments',
    /^(?:PAYMENTS?|STRIPE|PAYPAL|ADYEN|BRAINTREE|MOLLIE|KLARNA|RAZORPAY|PADDLE)$/,
  ],
  ['webhooks', /^WEBHOOKS?$/],
];

const kindOf = (name: string): string | undefined => {
  const words = name
    .slice(0, 256)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toUpperCase()
    .split(/[^A-Z0-9]/);
  return KINDS.find(([, known]) => words.some((w) => known.test(w)))?.[0];
};

/** It may lead out of the copy: it has a value, and is not another part of it, nor what the stack shares, nor made anew. */
const isOfAnother = ({ text, original }: CopyVariable): boolean =>
  (!!original && original.why !== 'waiting') ||
  (!!text && !holesOf(text).some((hole) => hole.put !== 'variable'));

/** The settings that are, by their names, for services outside that act on people. Null when none is. */
export function outsideServicesIn({
  components,
}: Pick<StackSnapshot, 'components'>): string | null {
  const found = components.flatMap(({ label, variables }) =>
    variables.filter(isOfAnother).flatMap(({ name }) => {
      const kind = kindOf(name);
      return kind ? [`${name} of "${label}" (${kind})`] : [];
    }),
  );
  return found.length ? found.join(', ') : null;
}
