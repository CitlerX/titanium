// Starts Titanium. Kept apart from main.js, because an older Node.js cannot even read that file and would only show a riddle.
if (Number(process.versions.node.split('.')[0]) < 24) {
  console.error(`Titanium needs Node.js 24 or newer, and this is ${process.versions.node}. Get the newest from https://nodejs.org, then try again.`);
  process.exit(1);
}
export const { server } = await import('./main.js');
