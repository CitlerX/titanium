import { NUMBERS, SYSTEM_LIMIT, THINKING } from '../public/params.js';
import { UserError } from './errors.js';

// Keeps only known settings with values in range.
export function cleanParams(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  if (input.thinking !== undefined && input.thinking !== 'auto') {
    if (!Object.hasOwn(THINKING, input.thinking)) throw new UserError(400, 'Unknown thinking level.');
    out.thinking = input.thinking;
  }
  if (typeof input.system === 'string' && input.system.trim()) {
    if (input.system.length > SYSTEM_LIMIT) throw new UserError(400, `Keep the system prompt under ${SYSTEM_LIMIT} characters.`);
    out.system = input.system;
  }
  for (const [name, { label, min, max, step }] of Object.entries(NUMBERS)) {
    const value = input[name];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'number' || !(value >= min && value <= max) || (step === 1 && !Number.isInteger(value))) {
      throw new UserError(400, `${label} must be ${step === 1 ? 'a whole number' : 'a number'} from ${min} to ${max}.`);
    }
    out[name] = value;
  }
  for (const name of ['tools', 'chrome']) if (input[name] === true) out[name] = true;
  return out;
}

export const BUDGET = { low: 512, medium: 2048 }; // tokens of reasoning

// Many models ignore effort levels, so those get a cap on reasoning tokens instead.
export function thinkingOptions(level, caps) {
  const { reasoning_effort_levels: known = [], reasoning_effort_rejected: rejected = [] } = caps;
  if (level === 'off') return rejected.includes('none') ? { thinking_budget_tokens: 0 } : { reasoning_effort: 'none' };
  if (known.includes(level)) return { reasoning_effort: level };
  return BUDGET[level] ? { thinking_budget_tokens: BUDGET[level] } : {};
}
