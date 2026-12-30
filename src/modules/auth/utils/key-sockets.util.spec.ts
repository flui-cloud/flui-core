import {
  closeSocketsOfKey,
  closeSocketsOfOwner,
  followKey,
  trackKeySockets,
} from './key-sockets.util';

function namespace() {
  const rooms = new Map<string, Set<string>>();
  const open = new Set<string>();
  const server = {
    in: (room: string) => ({
      disconnectSockets: (close: boolean) => {
        expect(close).toBe(true);
        for (const id of rooms.get(room) ?? []) open.delete(id);
      },
    }),
  };
  const socket = (id: string) => {
    open.add(id);
    return {
      join: (room: string) =>
        rooms.set(room, (rooms.get(room) ?? new Set()).add(id)),
    };
  };
  return { server, socket, open };
}

describe('the sockets a key opened', () => {
  it('are closed on every gateway, and only those', () => {
    const [one, two] = [namespace(), namespace()];
    trackKeySockets(one.server as never);
    trackKeySockets(two.server as never);
    followKey(one.socket('a') as never, 'k1', 'u1');
    followKey(two.socket('b') as never, 'k1', 'u1');
    followKey(two.socket('c') as never, 'k2', 'u1');
    followKey(two.socket('d') as never, 'k3', 'u2');
    one.socket('session');

    closeSocketsOfKey('k1');
    expect([...one.open]).toEqual(['session']);
    expect([...two.open]).toEqual(['c', 'd']);
    closeSocketsOfOwner('u1');
    expect([...two.open]).toEqual(['d']);
  });

  it('do not stop a key from being closed when a gateway fails', () => {
    trackKeySockets({
      in: () => {
        throw new Error('down');
      },
    } as never);
    const last = namespace();
    trackKeySockets(last.server as never);
    followKey(last.socket('a') as never, 'k9', 'u9');
    expect(() => closeSocketsOfKey('k9')).not.toThrow();
    expect(last.open.size).toBe(0);
  });
});
