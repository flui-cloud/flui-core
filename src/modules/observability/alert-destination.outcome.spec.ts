import { testAlertSent } from './alert-destination.outcome';

it('says whether the test alert arrived, and why not', () => {
  expect(testAlertSent({ ok: true, status: 200 }).state).toBe('succeeded');
  expect(
    testAlertSent({ ok: false, status: null, error: 'timed out' }),
  ).toEqual({
    state: 'failed',
    reason: 'not_delivered',
    says: 'The test alert was not delivered: timed out',
  });
  expect(testAlertSent({ ok: false, status: 404 }).says).toContain(
    'it answered 404',
  );
  expect(testAlertSent(null).state).toBe('failed');
});
