import { Flags } from '@oclif/core';
import {
  DEFAULT_NAME_SERVERS,
  NameServersChoice,
  PROVIDER_NAME_SERVERS,
  READY_NAME_SERVERS,
  describeNameServers,
  parseNameServers,
  wrongChoice,
} from 'src/modules/infrastructure/clusters/utils/name-servers.core';

export const nameServersFlag = Flags.string({
  description:
    'Who answers when the servers and their applications look up a name: ' +
    READY_NAME_SERVERS.map(
      (one) => `"${one.id}" (${one.servers.join(', ')})`,
    ).join(', ') +
    `, "${PROVIDER_NAME_SERVERS}" for the ones the provider gives, or up to three ` +
    "addresses separated by commas, such as a company's own. " +
    `Default: ${READY_NAME_SERVERS[0].id}. Change them later with \`flui dns resolvers\`.`,
});

/** What was asked for, or why it cannot be. */
export function chosenWith(
  text: string | undefined,
  provider?: string,
): { choice: NameServersChoice } | { wrong: string } {
  const choice =
    text === undefined ? DEFAULT_NAME_SERVERS : parseNameServers(text);
  const wrong = wrongChoice(choice, provider);
  return wrong ? { wrong } : { choice };
}

export { describeNameServers };
