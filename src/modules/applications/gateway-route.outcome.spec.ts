import { routeRemoved } from './gateway-route.outcome';

it('does not call an address removed while the cluster may still answer on it', () => {
  expect(routeRemoved({ clusterCleaned: true }).state).toBe('succeeded');
  expect(routeRemoved({ clusterCleaned: false }).state).toBe('failed');
});
