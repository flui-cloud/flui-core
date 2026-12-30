import {
  browserTable,
  choiceTable,
  overviewLines,
  securityInDashboard,
  topicTable,
} from './account-view';

const view = {
  profile: {
    userName: 'ada',
    email: 'ada@example.com',
    emailVerified: false,
    firstName: 'Ada',
    lastName: 'Lovelace',
    displayName: null,
  },
  security: {
    password: false,
    totp: true,
    passkeys: [{ id: 'p-1', name: 'Mac', ready: true }],
    securityKeys: [],
    links: [
      {
        idpId: 'idp-gh',
        provider: 'GitHub',
        externalUserId: 'gh-1',
        externalUserName: 'ada',
      },
    ],
  },
  limits: { guest: true, canUnlink: false },
};

describe('account view', () => {
  it('shows the profile, what signs in and the ids the remove commands take', () => {
    const text = overviewLines(view).join('\n');
    expect(text).toContain('Name          Ada Lovelace');
    expect(text).toContain('(not verified)');
    expect(text).toContain('none (you sign in with a linked account)');
    expect(text).toContain('Authenticator on');
    expect(text).toContain('p-1  Mac');
    expect(text).toContain('GitHub (ada)  idp-gh gh-1');
    expect(text).toContain('stays linked');
  });

  it('sends a security change to the dashboard, naming why', () => {
    const text = securityInDashboard('your password');
    expect(text).toContain('Changes to your password');
    expect(text).toContain('Account page of the dashboard');
    expect(text).toContain('API key');
  });

  it('says of each browser whether it shows notifications', () => {
    const browser = {
      id: 'b-1',
      device: 'Safari on iPhone',
      createdAt: '2026-12-27T10:00:00Z',
      lastSeenAt: '2026-12-27T11:00:00Z',
      expiresAt: '2027-01-26T10:00:00Z',
    };
    const [header, first, second] = browserTable([
      { ...browser, notifications: true },
      { ...browser, notifications: false },
    ]).split('\n');
    expect(header).toContain('NOTIFICATIONS');
    expect(first).toMatch(/2026-12-27 11:00\s+on$/);
    expect(second).toMatch(/off$/);
  });

  it('lists what was chosen, by name', () => {
    const lines = choiceTable([
      { about: 'project', id: 'p1', name: 'Lab', level: 'nothing' },
    ]).split('\n');
    expect(lines.at(-1)?.split(/\s{2,}/)).toEqual([
      'project',
      'Lab',
      'nothing',
    ]);
  });

  it('says of each kind of news where it reaches the person', () => {
    const topic = { onlyWarnings: false, devices: true };
    const text = topicTable({
      emailAvailable: true,
      emailWarnings: false,
      solved: 'inbox',
      topics: [
        { ...topic, topic: 'questions', label: 'Questions waiting for you' },
        {
          topic: 'sign-in-attempts',
          label: 'Failed sign-ins to servers',
          devices: false,
          byEmail: 'daily',
          onlyWarnings: true,
        },
      ],
    });
    expect(text).toMatch(/questions .* on +-/);
    expect(text).toMatch(/off +once a day, but warnings are not emailed/);
    expect(text).toContain('When it is solved: only in the Inbox');
    expect(text).not.toContain('no email set up');
  });
});
