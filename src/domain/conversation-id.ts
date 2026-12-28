const uuid = /[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/i;
const openCodeId = /ses_[\da-z]+/i;

// The ID that an agent gave its conversation. Agents record it as it is or with something around it,
// such as codex:ID, claude_code/ID, local_ID or ID:part, and a UUID in any case. OpenCode tells its
// IDs apart by case.
export function conversationId(recorded: string) {
  return (
    uuid.exec(recorded)?.[0].toLowerCase() ??
    openCodeId.exec(recorded)?.[0] ??
    recorded.replace(/^local_/, '').replace(/:.*$/s, '')
  );
}
