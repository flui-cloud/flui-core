import { UserEventsGateway } from './user-events.gateway';

const PERSON = { userId: 'u', email: 'u@acme.com', roles: {}, isAdmin: true };
const KEY = { ...PERSON, temporaryInstancesOnly: true };

/** The room of a person carries alerts on every application that person sees. */
describe('the events of a person, for a key limited to temporary instances', () => {
  const gateway = new UserEventsGateway({} as never);

  it('does not let the key into the room of its own owner', () => {
    const socket = (user: object) => ({
      id: 's',
      data: { user },
      join: jest.fn(),
      emit: jest.fn(),
    });
    const key = socket(KEY);
    expect(() =>
      gateway.handleSubscribe({ userId: 'u' }, key as never),
    ).toThrow('follows only its instances');
    expect(key.join).not.toHaveBeenCalled();

    const person = socket(PERSON);
    gateway.handleSubscribe({ userId: 'u' }, person as never);
    expect(person.join).toHaveBeenCalledWith('user:u');
  });

  it('does not take the key for the person looking', async () => {
    const online = (...users: object[]) => {
      gateway.server = {
        fetchSockets: async () => users.map((user) => ({ data: { user } })),
      } as never;
      return gateway.connectedUsers();
    };
    expect(await online(KEY)).toEqual([]);
    expect(await online(KEY, PERSON)).toEqual([PERSON]);
  });
});
