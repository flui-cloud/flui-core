import { whyNotReleased } from './executor-errors';

describe('why a release did not work, for people', () => {
  const at = 'Timeout waiting for Deployment/api-c0d3x1 to be ready after';

  it('keeps what is written for them', () => {
    expect(
      whyNotReleased(`${at} 9 minutes: shop:1 was still downloading.`),
    ).toBe('shop:1 was still downloading.');
    const limit =
      'Your area has reached its memory limit. Remove something you no longer need, or ask for less.';
    expect(whyNotReleased(`StatefulSet/db cannot start: ${limit}`)).toBe(limit);
    const rules = 'It was not started because the network rules are not there.';
    expect(whyNotReleased(rules)).toBe(rules);
  });

  it.each([
    `${at} 60000ms`,
    'Deployment/api cannot start: pods "api-1" is forbidden: violates PodSecurity',
    'HTTP-Code: 403 Message: secrets is forbidden in the namespace i-shop',
    'connect ECONNREFUSED 10.0.0.4:6443',
    null,
  ])('says nothing of the cluster itself: %s', (message) => {
    expect(whyNotReleased(message)).not.toMatch(
      /Deployment|pods|forbidden|namespace|HTTP|10\.0|ms\b/,
    );
  });
});
