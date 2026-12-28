import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DATA } from './db.js';
import { UserError } from './errors.js';
import { isOn } from './plugins.js';
import { keep } from './undo.js';

// Instructions for certain jobs, one folder for each with a SKILL.md, the same way Claude keeps them.
// The data folder is closed to file tools, so only the names checked here lead into it.
const SKILLS = join(DATA, 'skills');
const MOST = 40; // the model reads the names of all of them in every chat
const TEXT = 18_000; // characters, so that use_skill can give all of it

const isName = (name) => typeof name === 'string' && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) && name.length <= 60 && !/^(con|prn|aux|nul|com\d|lpt\d)$/.test(name); // Windows keeps the last ones for itself
function fileOf(name) {
  if (!isName(name)) throw new UserError(400, 'Use only lower case letters, numbers and single hyphens in the name, such as weekly-report.');
  return join(SKILLS, name, 'SKILL.md');
}

// Files that were written by hand can have quotes, or a description over several lines.
function parse(name, file) {
  const lines = file.replace(/^\uFEFF/, '').split(/\r?\n/);
  const end = lines[0].trim() === '---' ? lines.findIndex((line, i) => i > 0 && line.trim() === '---') : -1;
  const top = lines.slice(1, Math.max(end, 1));
  const at = top.findIndex((line) => line.startsWith('description:'));
  const more = [];
  for (let i = at + 1; at >= 0 && /^\s/.test(top[i] ?? ''); i++) more.push(top[i].trim());
  const value = at < 0 ? '' : [top[at].slice(12).trim().replace(/^[>|][+-]?$/, ''), ...more].join(' ').trim();
  return { name, description: value.replace(/^(["'])(.*)\1$/, '$2'), text: lines.slice(end + 1).join('\n').trim() };
}

export async function readSkill(name) {
  const file = await readFile(fileOf(name), 'utf8').catch((e) => { throw e.code === 'ENOENT' ? new UserError(404, 'There is no skill with that name.') : e; });
  return parse(name, file);
}

export async function listSkills() {
  const names = (await readdir(SKILLS).catch(() => [])).filter(isName).sort();
  return (await Promise.all(names.map((name) => readSkill(name).catch(() => null)))).filter(Boolean); // a folder without the file is not a skill
}

export async function saveSkill({ name, description, text: given }) {
  const text = typeof given === 'string' ? given.replace(/\r\n/g, '\n').trim() : '';
  const file = fileOf(name);
  const about = String(description ?? '').replace(/\s+/g, ' ').trim();
  if (!about || about.length > 300) throw new UserError(400, 'Say in at most 300 characters what the skill is for and when to use it.');
  if (!text) throw new UserError(400, 'The instructions are missing.');
  if (text.length > TEXT) throw new UserError(413, `The instructions are too long. Use at most ${TEXT.toLocaleString('en')} characters.`);
  const known = await listSkills();
  if (known.length >= MOST && !known.some((s) => s.name === name)) throw new UserError(409, `There are ${MOST} skills already. Delete one first.`);
  await mkdir(join(SKILLS, name), { recursive: true });
  await keep(file);
  await writeFile(`${file}.new`, `---\nname: ${name}\ndescription: ${about}\n---\n\n${text}\n`);
  await rename(`${file}.new`, file); // never half a file
}

export async function deleteSkill(name) {
  await readSkill(name);
  await rm(join(SKILLS, name), { recursive: true });
}

// For the system prompt: only what each skill is for. The model asks for the rest when it needs it.
export async function skillHint() {
  const known = isOn('skills') ? (await listSkills()).slice(0, MOST) : [];
  return known.length > 0 && `Skills are the user's own instructions for certain jobs. When a job fits one of these, call use_skill before you start:\n${known.map((s) => `- ${s.name}: ${s.description.slice(0, 300)}`).join('\n')}`;
}
