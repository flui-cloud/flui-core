import { ImageEntity } from '../entities/image.entity';
import { ImageRepository } from './image.repository';

describe('ImageRepository.save', () => {
  it('saves an entity instance, so a new row gets its id from the insert hook', async () => {
    const repo = {
      create: jest.fn((v: Partial<ImageEntity>) =>
        Object.assign(new ImageEntity(), v),
      ),
      save: jest.fn(async (v: ImageEntity) => {
        if (v instanceof ImageEntity) v.generateId();
        return v;
      }),
    };
    const images = new ImageRepository(repo as never);

    const saved = await images.save({
      appId: '2d2b7dcb-4fc7-48ce-887e-6829527c5b13',
      imageRef: 'registry.example/apps/2d2b7dcb:90b4a04',
      commitSha: '',
      branch: '',
      fluiTags: [],
      isCurrentlyDeployed: false,
    });

    expect(repo.save.mock.calls[0][0]).toBeInstanceOf(ImageEntity);
    expect(saved.id).toMatch(/^[0-9a-f-]{36}$/);
  });
});
