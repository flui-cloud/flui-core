import { ConnectionGuide } from '../../module-host/contract.generated';

export const HETZNER_CONNECTION_GUIDE: ConnectionGuide = {
  needs: 'You need a project in Hetzner Cloud. Flui sees only that project.',
  steps: [
    {
      title: 'Create the token',
      why: 'Hetzner shows it once, so copy it before leaving the page.',
      do: [
        {
          text: 'Open your project, then **Security** and **API tokens**.',
          link: {
            label: 'Open Hetzner Console',
            url: 'https://console.hetzner.com/',
          },
        },
        {
          text: 'Press **Generate API token**, type **flui** and choose **Read & Write**.',
        },
        {
          text: 'Copy the token.',
        },
      ],
      shows: {
        where: 'Security › API tokens › Generate API token',
        rows: [
          {
            name: 'Read',
            mark: 'not',
          },
          {
            name: 'Read & Write',
            mark: 'copy',
          },
          {
            name: 'API token',
            value: '64 characters',
            mark: 'copy',
          },
        ],
      },
      fields: ['apiKey'],
    },
  ],
  checks: {
    apiKey: {
      pattern: '^[A-Za-z0-9]{64}$',
      mistakes: [
        {
          pattern: '^\\S{1,63}$',
          says: 'A token has 64 characters. Copy it again.',
        },
      ],
    },
  },
  remove: 'Delete the token flui in the project.',
};
