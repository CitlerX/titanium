// The settings a chat can carry. Used by the browser to draw the form and by the server to check it.
export const THINKING = { auto: 'Auto', off: 'Off', low: 'Low', medium: 'Medium', high: 'High' };
export const SYSTEM_LIMIT = 20_000;
export const NUMBERS = {
  temperature: { label: 'Temperature', hint: 'Higher is more creative, lower is more predictable.', min: 0, max: 2, step: 0.05 },
  max_tokens: { label: 'Longest answer', hint: 'In tokens, reasoning included.', min: 1, max: 1_000_000, step: 1 },
  top_p: { label: 'Top P', hint: 'Only consider the most likely words, up to this total probability.', min: 0, max: 1, step: 0.01 },
  top_k: { label: 'Top K', hint: 'Only consider this many of the most likely words.', min: 0, max: 1000, step: 1 },
  min_p: { label: 'Min P', hint: 'Skip words this much less likely than the best one.', min: 0, max: 1, step: 0.01 },
  repeat_penalty: { label: 'Repeat penalty', hint: 'Above 1 discourages repetition.', min: 0.5, max: 2, step: 0.01 },
  presence_penalty: { label: 'Presence penalty', hint: 'Above 0 encourages new topics.', min: -2, max: 2, step: 0.05 },
  frequency_penalty: { label: 'Frequency penalty', hint: 'Above 0 discourages words already used often.', min: -2, max: 2, step: 0.05 },
  seed: { label: 'Seed', hint: 'The same number gives the same answer again.', min: 0, max: 4294967295, step: 1 },
};
// What Whisper can be told to listen for.
export const LANGUAGES = {
  auto: 'Detect (slower)', da: 'Danish', en: 'English', ar: 'Arabic', zh: 'Chinese', nl: 'Dutch', fi: 'Finnish', fr: 'French', de: 'German', it: 'Italian',
  ja: 'Japanese', no: 'Norwegian', pl: 'Polish', pt: 'Portuguese', es: 'Spanish', sv: 'Swedish', tr: 'Turkish', uk: 'Ukrainian',
};
