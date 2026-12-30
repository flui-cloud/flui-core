import { ConnectionGuide } from '../../module-host/contract.generated';

export const SCALEWAY_CONNECTION_GUIDE: ConnectionGuide = {
  needs:
    'You need to be the owner or an administrator of the organization in Scaleway.',
  steps: [
    {
      title: 'Create an application',
      why: 'Flui signs in as an application of its own, which you can delete at any time.',
      do: [
        {
          text: 'Open **IAM**, then **Applications**, press **Create application** and type **flui**.',
          link: {
            label: 'Open Scaleway IAM',
            url: 'https://console.scaleway.com/iam/api-keys',
          },
        },
        {
          text: 'Open **Policies**, press **Create policy** and choose the application **flui** as its principal.',
        },
        {
          text: 'Add a rule for your project with the permissions marked here, then press **Create policy**.',
        },
      ],
      shows: {
        where: 'Create policy › Permission sets',
        rows: [
          {
            name: 'InstancesFullAccess',
            mark: 'copy',
          },
          {
            name: 'BlockStorageFullAccess',
            mark: 'copy',
          },
          {
            name: 'VPCFullAccess',
            mark: 'copy',
          },
          {
            name: 'PrivateNetworksFullAccess',
            mark: 'copy',
          },
          {
            name: 'IPAMReadOnly',
            mark: 'copy',
          },
          {
            name: 'SSHKeysFullAccess',
            mark: 'copy',
          },
          {
            name: 'DomainsDNSFullAccess',
            value: 'For domains',
          },
          {
            name: 'ObjectStorageFullAccess',
            value: 'For backups',
          },
        ],
      },
    },
    {
      title: 'Create its key',
      why: 'Scaleway shows the secret once, so copy it before leaving the page.',
      do: [
        {
          text: 'Open **API keys**, press **Generate API key** and choose the application **flui**.',
          link: {
            label: 'Open Scaleway IAM',
            url: 'https://console.scaleway.com/iam/api-keys',
          },
        },
        {
          text: 'Choose how long it lasts and your project, then press **Generate API key**.',
        },
        {
          text: 'Copy the two values.',
        },
      ],
      shows: {
        where: 'API keys › Generate API key',
        rows: [
          {
            name: 'Access Key ID',
            value: 'SCW…',
            mark: 'copy',
          },
          {
            name: 'Secret Key',
            value: '1a2b…',
            mark: 'copy',
          },
          {
            name: 'Project ID',
            mark: 'not',
          },
        ],
      },
      fields: ['accessKey', 'secretKey'],
    },
  ],
  checks: {
    accessKey: {
      pattern: '^SCW[A-Z0-9]{17}$',
      example: 'SCWXXXXXXXXXXXXXXXXX',
      mistakes: [
        {
          pattern: '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$',
          says: 'This is the secret key, or an ID. The access key starts with SCW.',
        },
      ],
    },
    secretKey: {
      pattern: '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$',
      example: '00000000-0000-0000-0000-000000000000',
      mistakes: [
        {
          pattern: '^SCW',
          says: 'This is the access key. The secret is the longer one, next to it.',
        },
      ],
    },
  },
  remove: 'Delete the application flui in Scaleway IAM.',
};
