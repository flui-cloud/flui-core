import { ConnectionGuide } from '../../module-host/contract.generated';

export const OVH_CONNECTION_GUIDE: ConnectionGuide = {
  needs: 'You need a Public Cloud project with a payment method.',
  steps: [
    {
      title: 'Create a user for Flui',
      why: 'Flui signs in as a user of the project, which you can delete at any time. OVHcloud shows the password once.',
      do: [
        {
          text: 'Open your Public Cloud project, **Project Management**, then **Users**.',
          link: {
            label: 'Open OVHcloud',
            url: 'https://www.ovh.com/manager/#/public-cloud/',
          },
        },
        {
          text: 'Press **Create a user**, type **flui** as the description and choose the role **Administrator**.',
        },
        {
          text: 'Press **Create** and copy the password.',
        },
        {
          text: 'Close the window and copy the name of the user from the list.',
        },
      ],
      shows: {
        where: 'Project Management › Users',
        rows: [
          {
            name: 'User name',
            value: 'user-…',
            mark: 'copy',
          },
          {
            name: 'Password',
            value: 'Shown once',
            mark: 'copy',
          },
          {
            name: 'Description',
            value: 'flui',
            mark: 'not',
          },
        ],
      },
      fields: ['accessKey', 'secretKey'],
    },
  ],
  checks: {
    accessKey: {
      pattern: '^user-\\S+$',
      example: 'user-EXAMPLE1234',
      mistakes: [
        {
          pattern: '@',
          says: 'This is the login of your OVHcloud account. Copy the name of the user, which starts with user-.',
        },
        {
          pattern: '^[a-z]{2}\\d+-ovh$',
          says: 'This is the login of your OVHcloud account. Copy the name of the user, which starts with user-.',
        },
      ],
    },
  },
  remove: 'Delete the user flui in the Public Cloud project.',
};
