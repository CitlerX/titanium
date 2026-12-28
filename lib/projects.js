import { SYSTEM_LIMIT } from '../public/params.js';
import { all, get, run } from './db.js';
import { UserError } from './errors.js';

// A project holds chats that belong together. The model gets its instructions in each of them.
const MOST = 200; // for one person
const NAME = 100; // characters

export const listProjects = (userId) => all('SELECT id, name, (SELECT count(*) FROM chats WHERE project_id = projects.id) AS chats FROM projects WHERE user_id = ? ORDER BY id DESC', userId);

export function ownProject(id, userId) {
  const project = get('SELECT id, name, instructions FROM projects WHERE id = ? AND user_id = ?', Number(id) || 0, userId);
  if (!project) throw new UserError(404, 'That project does not exist. Choose another one.');
  return project;
}

export const readProject = (id, userId) => {
  const project = ownProject(id, userId);
  return { ...project, chats: all('SELECT id, title, archived FROM chats WHERE project_id = ? ORDER BY updated DESC', project.id) };
};

// Changes the project with this id, or makes a new one without an id. Gives its id.
export function saveProject({ id, ...changes }, userId) {
  const { name: given, instructions } = { ...(id !== undefined && ownProject(id, userId)), ...changes }; // two windows may each change something else
  const name = typeof given === 'string' ? given.replace(/\s+/g, ' ').trim() : '';
  if (!name || name.length > NAME) throw new UserError(400, `Give the project a name of at most ${NAME} characters.`);
  if (typeof instructions !== 'string') throw new UserError(400, 'The instructions are missing.');
  if (instructions.length > SYSTEM_LIMIT) throw new UserError(413, `The instructions are too long. Use at most ${SYSTEM_LIMIT.toLocaleString('en')} characters.`);
  if (id !== undefined) {
    run('UPDATE projects SET name = ?, instructions = ? WHERE id = ?', name, instructions, Number(id));
    return Number(id);
  }
  if (get('SELECT count(*) AS n FROM projects WHERE user_id = ?', userId).n >= MOST) throw new UserError(409, `You have ${MOST} projects already. Delete one first.`);
  return Number(run('INSERT INTO projects (user_id, name, instructions) VALUES (?, ?, ?)', userId, name, instructions).lastInsertRowid);
}

export const deleteProject = (id, userId) => run('DELETE FROM projects WHERE id = ?', ownProject(id, userId).id); // its chats stay, see chats.project_id in lib/db.js
