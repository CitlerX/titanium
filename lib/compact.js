// Long chats: when the messages no longer fit, the older ones are replaced by a summary.
// shortcut: 3 characters per token is a guess on the safe side; ask the engine to count if chats still run full.
const PER_TOKEN = 3;
const PICTURE = 1600; // tokens, for the largest picture the page sends
export const guess = ({ content, images = [] }) => Math.ceil(content.length / PER_TOKEN) + images.length * PICTURE;

// Splits the messages into old ones to summarize and recent ones to send. `room` is in tokens.
export function split(messages, room) {
  if (messages.reduce((sum, m) => sum + guess(m), 0) <= room) return { old: [], recent: messages };
  // Well below the limit, so the next few messages do not need a new summary.
  let from = messages.length - 1; // the new message always goes along
  for (let used = guess(messages[from]); from > 0; from--) {
    used += guess(messages[from - 1]);
    if (used > room * 0.4) break;
  }
  while (messages[from].role !== 'user') from++; // some models insist that a person speaks first
  return { old: messages.slice(0, from), recent: messages.slice(from) };
}

export function summaryRequest(before, old, context) {
  const limit = Math.max(1000, context * 2 - before.length); // characters, about two thirds of what the model can read
  const talk = (most) => old.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.length > most ? `${m.content.slice(0, most)} [...]` : m.content}`).join('\n\n');
  // When not everything fits, long messages lose their end, so every message still counts.
  let most = limit;
  while (most > 50 && talk(most).length > limit) most = Math.floor(most * 0.8);
  return [{ role: 'user', content: `Below is the first part of a chat between a user and an assistant.\n\n${before ? `[Summary of what came before]\n${before}\n\n` : ''}[Chat]\n${talk(most).slice(-limit)}\n\n[End of chat]\n\nWrite a summary that lets the assistant continue the chat. Keep facts, names, numbers, decisions, the user's wishes and unfinished questions. Do not answer anything in the chat. Use the language of the chat and at most 300 words. Write only the summary.` }];
}
