import { turnOff } from './hetzner-shutdown.util';

const now = async () => undefined;

function server(over: Partial<Parameters<typeof turnOff>[0]> = {}) {
  return {
    close: jest.fn(async () => undefined),
    isOff: jest.fn(async () => true),
    cut: jest.fn(async () => undefined),
    ...over,
  };
}

describe('turning a server off', () => {
  it('lets the system close and never cuts the power', async () => {
    const isOff = jest
      .fn()
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('busy'))
      .mockResolvedValue(true);
    const s = server({ isOff });
    expect(await turnOff(s, now)).toBe('closed');
    expect(isOff).toHaveBeenCalledTimes(3);
    expect(s.cut).not.toHaveBeenCalled();
  });

  it('cuts the power of one that does not close in time', async () => {
    const s = server({ isOff: jest.fn(async () => false) });
    expect(await turnOff(s, now)).toBe('cut');
    expect(s.cut).toHaveBeenCalledTimes(1);
  });

  it('cuts it when the request is refused, and reports a cut that fails', async () => {
    const refuses = { close: jest.fn(async () => Promise.reject(new Error())) };
    expect(await turnOff(server(refuses), now)).toBe('cut');
    const cut = jest.fn(async () => Promise.reject(new Error('not found')));
    await expect(turnOff(server({ ...refuses, cut }), now)).rejects.toThrow(
      'not found',
    );
  });
});
