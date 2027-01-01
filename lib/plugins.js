import { canMap } from './codemap.js';
import { saveSetting, setting } from './db.js';
import { UserError } from './errors.js';

// What a model can do besides writing, in groups a person understands, each with a switch for the whole computer.
// `asks` tells what happens without a question. It must fit the `free` rules in tools.js, documents.js, cards.js, helpers.js and schedule.js.
// `needs` says why it does not work on this computer.
const windows = process.platform === 'win32';
const mac = process.platform === 'darwin';
export const PLUGINS = [
  { id: 'files', name: 'Files', about: 'Finds, reads and looks at your files and pictures, and writes, changes, moves and deletes files.',
    asks: 'Reads files, changes text inside them, and puts back the version from before a change, without asking. Asks before it makes, replaces, moves or deletes a file, and before it changes ' + (mac ? 'a script, a program, a hidden file' : 'a Windows script') + ' or Titanium’s own program.',
    tools: ['list_folder', 'read_file', 'find_files', 'search_files', 'look_at_picture', 'move_file', 'write_file', 'edit_file', 'undo_change', 'delete_file'] },
  { id: 'documents', name: 'Documents', about: 'Reads and makes Word, Excel, PowerPoint and PDF files.',
    asks: 'Reads without asking. Asks before it makes a file.',
    tools: ['read_document', 'make_document'] },
  { id: 'commands', name: 'Commands', about: `Runs ${mac ? 'Terminal' : 'PowerShell'} commands, also in the background, and JavaScript for calculations.`,
    asks: (mac ? 'Asks before every command.' : 'Asks before a command, except those that only look something up, use the clipboard, or open a program or a web page.') + ' JavaScript cannot change files, but it can read the file or folder it is given while Files is on, and it runs without asking only where Titanium can close the internet to it. A command in the background goes on when you turn this off.',
    needs: !windows && !mac && 'Commands only work on Windows and Macs. On this computer it can only run JavaScript.',
    tools: ['run_command', 'start_command', 'read_command', 'stop_command', 'list_commands', 'run_javascript'] },
  { id: 'screen', name: 'Screen and mouse', about: 'Sees the open windows, opens programs, clicks, types, and reads and changes what you have copied.',
    asks: 'Does not ask, also when a click or typed text changes, sends or deletes something in a program. Asks only before it drags something in a file window.',
    needs: !windows && 'It only works on Windows.',
    tools: ['look_at_screen', 'focus_window', 'open', 'click', 'type_text', 'press_keys', 'scroll', 'drag', 'move_mouse', 'hold_key', 'zoom', 'wait', 'read_clipboard', 'write_clipboard'] },
  { id: 'chrome', name: 'Chrome', about: 'Opens, reads, clicks and types on web pages in a Chrome window of its own, without your sign-ins.',
    asks: 'Does not ask, also when it types or sends something on a page. Chrome must also be allowed under Settings, Computers, on the computer where it opens.',
    tools: ['chrome_open', 'chrome_search', 'chrome_read', 'chrome_click', 'chrome_type', 'chrome_back', 'chrome_forward', 'chrome_tabs', 'chrome_scroll', 'chrome_hover', 'chrome_keys', 'chrome_look', 'chrome_find', 'chrome_wait'] },
  { id: 'web', name: 'Web', about: 'Searches the web and reads web pages as text, without Chrome.',
    asks: 'Does not ask. The words it searches for and the addresses it opens go to the internet.',
    tools: ['read_page', 'web_search'] },
  { id: 'code', name: 'Code projects', about: 'Finds where something is in a code project, and what uses it.',
    asks: 'Does not ask. It changes nothing in the project.',
    needs: !canMap && 'It needs Graphify, which is not installed here. The README of Titanium says how to install it.',
    tools: ['search_code', 'code_users'] },
  { id: 'cards', name: 'Pages and files in the chat', about: 'Shows charts, drawings, small apps and files from this computer in the chat, and sends you short notices.',
    asks: 'Does not ask. A page it makes cannot reach your files or the internet.',
    tools: ['show_page', 'show_file', 'notify_user'] },
  { id: 'memory', name: 'Memory', about: 'Remembers facts about you in all later chats.',
    asks: 'Does not ask. You can read and remove the facts under Settings, Personalization. When this is off they are kept, but models do not see them.',
    tools: ['remember', 'forget'] },
  { id: 'chats', name: 'Earlier chats', about: 'Finds and reads what was said in your earlier chats.',
    asks: 'Does not ask. It reads only the chats of the person who writes.',
    tools: ['search_chats', 'read_chat'] },
  { id: 'skills', name: 'Skills', about: 'Follows your own instructions for certain jobs, and writes new ones.',
    asks: 'Reads and follows a skill without asking. Asks before it saves one.',
    tools: ['use_skill', 'save_skill'] },
  { id: 'helpers', name: 'Helpers', about: 'Gives reading work to up to four helpers, which are the same model in conversations of their own.',
    asks: 'Does not ask. Helpers can read files and web pages, but change nothing.',
    tools: ['use_helper'] },
  { id: 'tasks', name: 'Scheduled tasks', about: 'Does jobs by itself at a set time.',
    asks: 'Asks before it plans a task, but not before each run or before it removes one. When this is off, tasks that are already planned do not run either. One that was missed runs once when you turn this on again.',
    tools: ['schedule_task', 'list_tasks', 'cancel_task'] },
  { id: 'questions', name: 'Questions', about: 'Asks you when your message can mean several things or a choice is yours.',
    asks: 'This is the model asking you. It reaches nothing on the computer.',
    tools: ['ask_user'] },
  { id: 'made', name: 'Tools the model made itself', about: 'Makes a new tool when none of the others fits, and uses it in later chats too.',
    asks: 'Asks before it makes a tool, and each time it uses one that may change files. All others run without asking: they cannot change files, but they can use the internet and read the files they are given.',
    tools: ['make_tool'] }, // and all that make_tool made, see `made` in loadTools
];
// Not shown to a model, because they can only fail here.
export const UNUSABLE = windows ? [] : PLUGINS.find((p) => p.id === 'screen').tools;
const OWNER = new Map(PLUGINS.flatMap((p) => p.tools.map((name) => [name, p])));
const MADE = PLUGINS.find((p) => p.id === 'made');

export const isOn = (id) => setting(`plugin ${id}`) !== 0;
export const listPlugins = () => PLUGINS.map(({ id, name, about, asks, needs }) => ({ id, name, about, asks, on: isOn(id), ...(needs && { needs }) }));
export function turnPlugin(id, on) {
  if (!PLUGINS.some((p) => p.id === id)) throw new UserError(404, 'That plugin does not exist.');
  if (typeof on !== 'boolean') throw new UserError(400, 'Choose on or off.');
  saveSetting(`plugin ${id}`, on ? 1 : 0);
}

// The name of the plugin that keeps a tool closed, or false. Connectors have switches of their own.
export function turnedOff(name, tool) {
  const plugin = tool?.made ? MADE : OWNER.get(name);
  return !!plugin && !isOn(plugin.id) && plugin.name;
}
export const onlyOn = (tools) => Object.fromEntries(Object.entries(tools).filter(([name, tool]) => !turnedOff(name, tool)));
