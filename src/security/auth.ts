// Default-deny: both the user AND the chat must be allowlisted. Empty lists deny everything
// (config validation already refuses to start with empty lists; this is the second line).
export interface Allowlist {
  users: ReadonlySet<string>;
  chats: ReadonlySet<string>;
}

export function makeAllowlist(users: string[], chats: string[]): Allowlist {
  return { users: new Set(users), chats: new Set(chats) };
}

export function isAuthorized(a: Allowlist, userId: number | undefined, chatId: number | undefined): boolean {
  if (userId === undefined || chatId === undefined) return false;
  return a.users.has(String(userId)) && a.chats.has(String(chatId));
}
