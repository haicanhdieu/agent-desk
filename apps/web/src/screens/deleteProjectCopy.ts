import { DEFAULT_PROVIDER_NAME } from '@/mocks/connection';

/** What deleting a project removes; shown by the Agent & settings Danger zone and the project list's confirmation. */
export const deleteProjectBodyFor = (provider: string) =>
  `Removes rules, run history and the stored credential. Skills stay in the repo. The ${provider} App stays installed until you remove it on ${provider}.`;

/** The same text for the default provider; screens that know the project's provider call `deleteProjectBodyFor`. */
export const deleteProjectBody = deleteProjectBodyFor(DEFAULT_PROVIDER_NAME);
