import type { CredentialType } from '@agentdesk/contracts';
import type { AgentKindView } from '@/mocks/types';

/**
 * The setup guide of an agent kind for the credential choice on show (null is no sign-in), and the choice's name for
 * the dialog title when the kind has more than one choice. Each choice has its own guide.
 */
export function agentGuideOf(
  cap: AgentKindView | undefined,
  type: CredentialType | null,
): { guide: string | undefined; choice: string | undefined } {
  if (cap === undefined) return { guide: undefined, choice: undefined };
  const typeInfo = cap.credentialTypes.find((t) => t.type === type);
  const choices = cap.credentialTypes.length + (cap.credentialOptional ? 1 : 0);
  return {
    guide: type === null ? cap.noCredentialGuide : typeInfo?.guide,
    choice: choices > 1 ? (type === null ? 'No sign-in' : typeInfo?.label) : undefined,
  };
}
