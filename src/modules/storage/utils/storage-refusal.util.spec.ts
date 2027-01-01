import { storageRefusal } from './storage-refusal.util';

const answered = (httpStatusCode: number, name = 'Unknown') =>
  Object.assign(new Error('UnknownError'), {
    name,
    $metadata: { httpStatusCode },
  });

describe('why a storage did not open', () => {
  it.each([
    [answered(403), 'refused these keys'],
    [answered(404), 'there is no bucket shelf'],
    [answered(301), 'in another region'],
    [answered(503), 'answered 503'],
  ])('has words for an answer without any', (error, said) => {
    expect(storageRefusal(error, 'shelf')).toContain(said);
  });

  it('has words where the error only repeats its name', () => {
    const error = Object.assign(new Error('NotFound'), {
      name: 'NotFound',
      $metadata: { httpStatusCode: 404 },
    });
    expect(storageRefusal(error, 'shelf')).toContain('there is no bucket');
  });

  it('leaves the words of the storage as they are', () => {
    const error = Object.assign(new Error('The bucket is frozen'), {
      $metadata: { httpStatusCode: 403 },
    });
    expect(storageRefusal(error, 'shelf')).toBe('The bucket is frozen');
  });
});
