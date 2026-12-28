import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';

// Like fetch, but without its limit of 5 minutes of silence: a slow computer can read a long question for longer.
export const patientFetch = (url, { method = 'GET', headers, body, signal } = {}) => new Promise((resolve, reject) => {
  const req = (url.startsWith('https:') ? https : http).request(url, { method, headers, signal, agent: false }, (res) => {
    const empty = [204, 205, 304].includes(res.statusCode);
    if (empty) res.resume();
    resolve(new Response(empty ? null : Readable.toWeb(res), { status: res.statusCode, headers: { 'content-type': res.headers['content-type'] ?? '' } }));
  });
  req.on('error', reject);
  req.end(body);
});
