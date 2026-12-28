jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { ApplicationDeployService } from './application-deploy.service';
import { ApplicationSourceType } from '../enums/application-source-type.enum';
import { ApplicationStatus } from '../enums/application-status.enum';

const app = {
  id: 'db',
  name: 'umami-db',
  slug: 'umami-db',
  clusterId: 'c',
  status: ApplicationStatus.PENDING,
  sourceType: ApplicationSourceType.DOCKER_IMAGE,
  sourceConfig: { type: 'docker_image', imageRef: 'postgres:16' },
  labels: {},
};

function serviceWithQueue() {
  const add = jest.fn();
  const service = Object.assign(
    Object.create(ApplicationDeployService.prototype),
    {
      logger: { log: jest.fn(), warn: jest.fn() },
      applicationService: {
        findById: jest.fn(async () => app),
        updateStatus: jest.fn(),
      },
      applicationRepository: { update: jest.fn(async () => ({ affected: 1 })) },
      operationRepository: {
        findOne: jest.fn(async () => null),
        create: jest.fn((o: object) => o),
        save: jest.fn(async (o: object) => ({ ...o, id: 'op' })),
      },
      deployQueue: { add },
    },
  ) as ApplicationDeployService;
  return { service, add };
}

describe('the deploy of a stack component', () => {
  const pending = [
    {
      id: 'pending:app',
      resources: { cpu: { request: '100m' }, memory: { request: '256Mi' } },
    },
  ];

  it('carries the components still to come to the job that fits it into its area', async () => {
    const { service, add } = serviceWithQueue();
    await service.triggerDeployWithImage('db', 'postgres:16', 'u', {
      pendingSiblings: pending,
    });
    expect(add.mock.calls[0][1].pendingSiblings).toEqual(pending);
  });

  it('carries nothing extra when there is nothing to come', async () => {
    const { service, add } = serviceWithQueue();
    await service.triggerDeployWithImage('db', 'postgres:16', 'u', {
      pendingSiblings: [],
    });
    expect(add.mock.calls[0][1]).not.toHaveProperty('pendingSiblings');
  });
});
