// The door's fallback for the sign-in rules on the single sign-on screen: Studio's own screen has none, so this draws nothing. The rules
// themselves (lib/cms/signOnRules.ts) are enforced the same in every edition; what an edition adds is the card that sets them.
export default function EditionSsoRules(_props: { tenant: string; refresh?: number }) {
  return null;
}
