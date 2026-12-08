import { ProviderUserDto, UserMappingDto } from '@agentdesk/contracts';
import { ids } from './ids';

// Every fixture is parsed by the contracts schema it stands for, so a drift in the contract fails here, not on screen.

const mappingId = (n: number) => `a1000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const created = (n: number) => new Date(Date.UTC(2026, 9, 1, 9, 0, 0) + n * 3_600_000).toISOString();

const mapping = (n: number, providerUserId: string, label: string, userId: string, name: string, handle: string) => ({
  id: mappingId(n),
  connectionId: ids.connection.harbor,
  providerUserId,
  label,
  userId,
  user: { name, handle },
  createdAt: created(n),
});

/** The GitHub connection of org harbor-labs: four people mapped, as the Provider users boards show them. */
export const userMappingFixtures: UserMappingDto[] = UserMappingDto.array().parse([
  mapping(1, '4120938', 'kim-hale', 'user-kim', 'Kim Hale', 'kim-hale'),
  mapping(2, '5530121', 'jordan-wu', 'user-jordan', 'Jordan Wu', 'jordan-wu'),
  mapping(3, '6671804', 'mira-chen', 'user-mira', 'Mira Chen', 'mira-chen'),
  mapping(4, '7100342', 'lee-park-dev', 'user-lee', 'Lee Park', 'lee-park'),
]);

/** 26 mappings: with 20 to a page the second page shows 21 to 26 (`ProviderUsersPaged`). */
export const pagedUserMappingFixtures: UserMappingDto[] = UserMappingDto.array().parse(
  Array.from({ length: 26 }, (_, i) =>
    mapping(
      100 + i,
      String(8_000_000 + i),
      `teammate-${i + 1}`,
      `user-teammate-${i + 1}`,
      `Teammate ${i + 1}`,
      `teammate-${i + 1}`,
    ),
  ),
);

/** What a GitHub connection lists: people, then the accounts a mapping can never name (BR-8, BR-9). */
export const providerUserFixtures: ProviderUserDto[] = ProviderUserDto.array().parse([
  { providerUserId: '4120938', login: 'kim-hale', displayName: 'Kim Hale' },
  { providerUserId: '5530121', login: 'jordan-wu', displayName: 'Jordan Wu' },
  { providerUserId: '6671804', login: 'mira-chen', displayName: 'Mira Chen' },
  { providerUserId: '7100342', login: 'lee-park-dev', displayName: 'Lee Park' },
  { providerUserId: '9022417', login: 'priya-n', displayName: 'Priya Natarajan' },
  { providerUserId: '9150633', login: 'dana-lee', displayName: 'Dana Lee' },
  { providerUserId: '49699333', login: 'dependabot', displayName: 'Dependabot' },
  { providerUserId: '80211456', login: 'agentdesk-bot', displayName: 'Agent Desk app' },
  { providerUserId: '10137', login: 'ghost', displayName: 'Deleted user' },
  // More members than the directory's 50-user cap, so the picker's cap is observable (TC-2.1).
  ...Array.from({ length: 55 }, (_, i) => ({
    providerUserId: String(3000100 + i),
    login: `member-${String(i + 1).padStart(2, '0')}`,
    displayName: `Member ${i + 1}`,
  })),
]);

/** The ids of `providerUserFixtures` that cannot be mapped, and the reason the server gives for each. */
export const unmappableProviderUsers: Record<string, string> = {
  '49699333': 'Bot account',
  '80211456': 'App account',
  '10137': 'Deleted user',
};
