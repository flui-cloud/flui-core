import {
  afterFailureLines,
  destroyPath,
  leftAtProviderLines,
  removeAnywayRefusal,
} from './cluster-removal';

describe('removing a cluster from the command line', () => {
  it('asks for an ordinary deletion unless told to remove it anyway', () => {
    expect(destroyPath('c-1', false)).toBe('/infrastructure/clusters/c-1');
    expect(destroyPath('c-1', true)).toBe(
      '/infrastructure/clusters/c-1?removeAnyway=true',
    );
  });

  it('keeps --remove-anyway for a cluster whose deletion failed', () => {
    expect(removeAnywayRefusal('shop', 'deletion_failed')).toBeNull();
    expect(removeAnywayRefusal('shop', 'ready')).toContain(
      'flui cluster destroy shop',
    );
  });

  it('says how to go on after a failure', () => {
    const text = afterFailureLines('shop').join('\n');
    expect(text).toContain('flui cluster destroy shop\n');
    expect(text).toContain('flui cluster destroy shop --remove-anyway');
  });

  it('names what stayed at the provider, and only then', () => {
    expect(leftAtProviderLines(undefined).join()).toContain('been removed');
    const text = leftAtProviderLines([
      { kind: 'server', name: 'shop-master', id: '42', status: 'running' },
      { kind: 'volume', name: 'fsn1:7' },
    ]).join('\n');
    expect(text).toContain('Server shop-master (42)');
    expect(text).toContain('Disk fsn1:7');
    expect(text).not.toContain('been removed');
  });
});
