import { installCommandFor } from './owned-host-install';

describe('installCommandFor', () => {
  const issued =
    'curl -fsSL --retry 20 "https://api.example.com/x" | sudo bash';

  it('drops sudo for root, which a minimal image may not have', () => {
    expect(installCommandFor(issued, 'root')).toBe(
      'curl -fsSL --retry 20 "https://api.example.com/x" | bash',
    );
  });

  it('keeps sudo for any other user', () => {
    expect(installCommandFor(issued, 'ubuntu')).toBe(issued);
  });
});
