// Records the microphone. `stop()` gives 16-bit mono sound at 16 kHz, which is what Whisper listens to.
export async function record() {
  if (!navigator.mediaDevices || !window.MediaRecorder) throw new Error('This browser cannot record sound here.');
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true }).catch((e) => {
    throw new Error(e.name === 'NotAllowedError' ? 'The browser blocks the microphone for this page. Allow it in the address bar first.'
      : e.name === 'NotFoundError' ? 'No microphone was found. Connect one and try again.' : `The microphone could not start. ${e.message}`);
  });
  const chunks = [];
  const recorder = new MediaRecorder(stream);
  recorder.ondataavailable = (e) => chunks.push(e.data);
  const stopped = new Promise((resolve) => { recorder.onstop = resolve; });
  recorder.start();
  return {
    async stop() {
      if (recorder.state !== 'inactive') recorder.stop();
      await stopped;
      for (const track of stream.getTracks()) track.stop(); // turns off the browser's recording light
      const sound = await new Blob(chunks).arrayBuffer();
      if (!sound.byteLength) return new Int16Array();
      const audio = await new OfflineAudioContext(1, 1, 16000).decodeAudioData(sound); // also resamples
      return Int16Array.from(audio.getChannelData(0), (v) => Math.max(-1, Math.min(1, v)) * 32767);
    },
  };
}
