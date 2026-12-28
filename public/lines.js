// Splits a fetch body into text lines. Used by the browser and the server.
// Leaving the loop early closes the connection, so the model stops writing.
export async function* lines(body) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let rest = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const parts = value.split('\n');
      parts[0] = rest + parts[0]; // only the new part is searched: a video is one very long line
      rest = parts.pop();
      yield* parts;
    }
    if (rest) yield rest;
  } finally {
    reader.cancel().catch(() => {}); // does nothing after a normal end
  }
}
