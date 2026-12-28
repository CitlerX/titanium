import { all, get, run } from './db.js';
import { UserError } from './errors.js';
import { isOn } from './plugins.js';

// Jobs the model does by itself at a set time, while Titanium is running.
const text = (description) => ({ type: 'string', description });
const MOST = 20; // tasks for one person
const LEAST = 15; // minutes between two runs
const LONGEST = 60; // minutes one run may take

const shown = (ms) => new Date(ms).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const clock = (time) => {
  const [, hour, minute] = /^(\d{1,2}):(\d{2})$/.exec(time) ?? [];
  if (!(hour < 24 && minute < 60)) throw new Error('Give the time as HH:MM, such as 08:30.');
  return [Number(hour), Number(minute)];
};

// When a task runs next, after `now`. The calendar does the counting, so 08:00 stays 08:00 when summer time begins or ends.
export function nextRun({ kind, time, minutes }, now) {
  if (kind === 'once') return Number(time);
  if (kind === 'every') return now + minutes * 60_000;
  const [hour, minute] = clock(time);
  const day = new Date(now);
  for (let i = 0; ; i++) {
    const at = new Date(day.getFullYear(), day.getMonth(), day.getDate() + i, hour, minute);
    if (at > now && (kind === 'daily' || (at.getDay() !== 0 && at.getDay() !== 6))) return at.getTime();
  }
}

// What the model wrote, checked and in the form it is kept: `time` is HH:MM, or the moment itself for once.
export function readPlan({ kind, time, minutes }, now) {
  if (!['once', 'every', 'daily', 'weekdays'].includes(kind)) throw new Error('The kind must be once, every, daily or weekdays.');
  const count = Number(minutes);
  if (kind === 'every') {
    if (!Number.isInteger(count) || count < LEAST || count > 525_600) throw new Error(`Give minutes, a whole number of at least ${LEAST}.`);
    return { kind, time: '', minutes: count };
  }
  const given = String(time ?? '').trim();
  if (kind !== 'once') {
    clock(given);
    return { kind, time: given.padStart(5, '0'), minutes: 0 };
  }
  if (!given && count > 0 && count <= 525_600) return { kind, time: String(now + count * 60_000), minutes: 0 };
  if (/^\d{1,2}:\d{2}$/.test(given)) return { kind, time: String(nextRun({ kind: 'daily', time: given }, now)), minutes: 0 };
  const [, year, month, day, at] = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}:\d{2})$/.exec(given) ?? [];
  if (!year) throw new Error(`Give the time as YYYY-MM-DD HH:MM or HH:MM, or give minutes from now. It is now ${shown(now)}.`);
  const moment = new Date(year, month - 1, day, ...clock(at));
  if (moment.getMonth() !== month - 1 || moment.getDate() !== Number(day)) throw new Error('That date does not exist.');
  if (moment <= now) throw new Error(`That time is over. It is now ${shown(now)}.`);
  return { kind, time: String(moment.getTime()), minutes: 0 };
}

const when = ({ kind, time, minutes }) => ({ once: () => `Once, ${shown(Number(time))}`, every: () => `Every ${minutes} minutes`, daily: () => `Every day at ${time}`, weekdays: () => `Monday to Friday at ${time}` })[kind]();

let current = null; // { id, user, abort } of the run that is going on
const asked = new Set(); // tasks a person wants to run now, whatever their time

export const listTasks = (userId) => all('SELECT * FROM tasks WHERE user_id = ? ORDER BY id', userId).map((t) => ({
  id: t.id, name: t.name, job: t.job, model: t.model, when: when(t), next: t.next, last: t.last, paused: !!t.paused,
  running: current?.id === t.id, off: !isOn('tasks'),
  waiting: isOn('tasks') && current?.id !== t.id && (asked.has(t.id) || (!t.paused && t.next !== null && t.next <= Date.now())),
  chat: get('SELECT id FROM chats WHERE id = ? AND user_id = ?', t.chat_id, userId)?.id ?? null,
}));

const own = (id, userId) => {
  const task = get('SELECT * FROM tasks WHERE id = ? AND user_id = ?', Number(id) || 0, userId);
  if (!task) throw new UserError(404, 'That task does not exist.');
  return task;
};
const stop = (id) => { asked.delete(id); if (current?.id === id) current.abort.abort(); };

export function runNow(id, userId) {
  const task = own(id, userId);
  if (!isOn('tasks')) throw new UserError(409, 'Scheduled tasks are turned off. Turn them on under Plugins in the menu first.');
  asked.add(task.id);
  look();
}
export function pauseTask(id, userId, paused) {
  const task = own(id, userId);
  run('UPDATE tasks SET paused = ?, next = ? WHERE id = ?', paused ? 1 : 0, task.next === null || paused ? task.next : nextRun(task, Date.now()), task.id);
  if (paused) stop(task.id);
}
export function deleteTask(id, userId) {
  const task = own(id, userId);
  run('DELETE FROM tasks WHERE id = ?', task.id);
  stop(task.id);
}
// For an account that is no longer admin, or is gone. The tasks stay paused if it becomes admin again.
export function stopTasks(userId) {
  run('UPDATE tasks SET paused = 1 WHERE user_id = ?', userId);
  for (const { id } of all('SELECT id FROM tasks WHERE user_id = ?', userId)) asked.delete(id);
  if (current?.user === userId) current.abort.abort();
}

// When the plugin is turned off. The tasks themselves stay as they are.
export function stopAllTasks() {
  asked.clear();
  current?.abort.abort(new UserError(409, 'The task was stopped, because scheduled tasks were turned off.'));
}

let free = () => false; // whether nobody uses a model
let answer; // does the work, see main.js

const due = () => all(`SELECT tasks.* FROM tasks JOIN users ON users.id = user_id WHERE role = 'admin' ORDER BY next`)
  .find((t) => asked.has(t.id) || (!t.paused && t.next !== null && t.next <= Date.now()));

// Starts the task whose turn it is. One at a time, and never while someone uses a model.
async function look() {
  if (current || !free() || !isOn('tasks')) return;
  const task = due();
  if (!task) return;
  const now = Date.now();
  const abort = new AbortController();
  current = { id: task.id, user: task.user_id, abort };
  asked.delete(task.id);
  // Set before the work, and counted from now: what was missed while the computer was off runs once, not many times.
  if (task.next !== null && task.next <= now) run('UPDATE tasks SET next = ? WHERE id = ?', task.kind === 'once' ? null : nextRun(task, now), task.id);
  run('UPDATE tasks SET last = ? WHERE id = ?', now, task.id);
  // A run that was forgotten would keep all others waiting.
  const late = setTimeout(() => abort.abort(new UserError(504, `It took longer than ${LONGEST} minutes and was stopped.`)), LONGEST * 60_000);
  try {
    await answer(task, abort.signal, (chat) => run('UPDATE tasks SET chat_id = ? WHERE id = ?', chat, task.id));
  } catch (e) {
    console.error(e);
  } finally {
    clearTimeout(late);
    current = null;
  }
  setImmediate(tick); // the next one may be waiting
}
const tick = () => look().catch(console.error);

export function startTasks(isFree, work) {
  free = isFree;
  answer = work;
  setInterval(tick, 5000).unref(); // the clock is looked at each time, so a computer that slept catches up
}

export const TASK_TOOLS = {
  schedule_task: { extra: true, description: 'Let the model do a job by itself later, or again and again. The user is not there then, so the job must say everything that is needed.',
    parameters: { name: text('A few words'), job: text('What to do, written as a full message to yourself'), kind: { type: 'string', enum: ['once', 'every', 'daily', 'weekdays'], description: 'weekdays is Monday to Friday' },
      time: text('HH:MM for daily and weekdays. YYYY-MM-DD HH:MM for once.'), minutes: { type: 'integer', description: `For every: minutes between runs, at least ${LEAST}. For once, without a time: minutes from now.` } }, optional: ['time', 'minutes'],
    run: async (a, signal, { userId, model, params }) => {
      const [name, job] = [a.name, a.job].map((v) => (typeof v === 'string' ? v.trim() : ''));
      if (!name || !job) throw new Error('Give a name and the job.');
      if (job.length > 10_000) throw new Error('Describe the job in at most 10,000 characters.');
      if (get('SELECT count(*) AS n FROM tasks WHERE user_id = ?', userId).n >= MOST) throw new Error(`There are already ${MOST} tasks. Cancel one first.`);
      const now = Date.now();
      const plan = readPlan(a, now);
      const next = nextRun(plan, now);
      const { lastInsertRowid: id } = run('INSERT INTO tasks (user_id, name, job, model, params, kind, time, minutes, next) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        userId, name.replace(/\s+/g, ' ').slice(0, 80), job, model, JSON.stringify(params), plan.kind, plan.time, plan.minutes, next);
      return `Task ${id} is planned. ${when(plan)}. First run: ${shown(next)}. It is now ${shown(now)}. Titanium must be running then.`;
    } },
  list_tasks: { extra: true, free: true, description: 'List the scheduled tasks, and tell what time it is.', parameters: {},
    run: async (a, signal, { userId }) => [`It is now ${shown(Date.now())}.`, ...listTasks(userId).map((t) => `${t.id}. ${t.name}. ${t.when}. ${t.running ? 'Running now' : t.paused ? 'Paused' : t.next === null ? 'Done' : `Next: ${shown(t.next)}`}. Job: ${t.job.slice(0, 300)}`)].join('\n') },
  cancel_task: { extra: true, free: true, description: 'Remove a scheduled task.', parameters: { number: { type: 'integer', description: 'Its number in list_tasks' } },
    // A run that is going on may cancel its own task, so its answer goes on.
    run: async (a, signal, { userId }) => (run('DELETE FROM tasks WHERE id = ? AND user_id = ?', Number(a.number) || 0, userId).changes ? 'Cancelled.' : 'There is no task with that number.') },
};
