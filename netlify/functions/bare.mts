import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';

const corsHeaders = {
  'access-control-allow-origin': '*',
  'access-control-allow-credentials': 'true',
  'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'access-control-allow-headers': '*',
  'access-control-max-age': '86400',
};

const requestForbidden = new Set([
  'host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade',
  'te', 'trailer', 'expect', 'content-length', 'proxy-connection',
]);

const responseExcluded = new Set([
  'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te',
  'trailer', 'content-length', 'proxy-authenticate', 'alt-svc',
]);

const emptyStatuses = new Set([101, 204, 205, 304]);

function bareError(status, code, message) {
  return new Response(JSON.stringify({ code, id: 'bare-v1', message }), {
    status,
    headers: { 'content-type': 'application/json', ...corsHeaders },
  });
}

export default async (req) => {
  const pathname = new URL(req.url).pathname.replace(/\/+$/, '');

  if (!pathname.endsWith('/v1')) {
    return new Response(JSON.stringify({ versions: ['v1'], bare: '/bare/' }), {
      status: 200,
      headers: { 'content-type': 'application/json', ...corsHeaders },
    });
  }

  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  const headers = req.headers;
  const required = ['x-bare-protocol', 'x-bare-host', 'x-bare-path', 'x-bare-port', 'x-bare-headers'];
  const missing = required.filter((name) => !headers.get(name));
  if (missing.length) {
    return bareError(400, 'MISSING_BARE_HEADER', `missing required header(s): ${missing.join(', ')}`);
  }

  let outgoingHeaders;
  let forwardList;
  try {
    outgoingHeaders = JSON.parse(headers.get('x-bare-headers'));
    forwardList = JSON.parse(headers.get('x-bare-forward-headers') || '[]');
    if (typeof outgoingHeaders !== 'object' || outgoingHeaders === null) throw new Error('not an object');
    if (!Array.isArray(forwardList)) throw new Error('not an array');
  } catch (err) {
    return bareError(400, 'INVALID_JSON', 'x-bare-headers or x-bare-forward-headers contains invalid JSON: ' + err.message);
  }

  if (!headers.get('x-bare-protocol').startsWith('http')) {
    return bareError(400, 'INVALID_PROTOCOL', 'x-bare-protocol must be http: or https:');
  }

  const remoteHeaders = {};
  for (const [name, value] of Object.entries(outgoingHeaders)) {
    if (!name.startsWith('x-bare-')) remoteHeaders[name.toLowerCase()] = value;
  }
  for (const name of forwardList) {
    if (name.toLowerCase().startsWith('x-bare-')) continue;
    const value = headers.get(name.toLowerCase());
    if (value != null) remoteHeaders[name.toLowerCase()] = value;
  }
  for (const name of Object.keys(remoteHeaders)) {
    if (requestForbidden.has(name) || name.startsWith('proxy-')) delete remoteHeaders[name];
  }

  const host = headers.get('x-bare-host').replace(/:\d+$/, '');
  const port = Number(headers.get('x-bare-port')) || (headers.get('x-bare-protocol') === 'https:' ? 443 : 80);
  let remotePath = headers.get('x-bare-path');
  if (!remotePath.startsWith('/')) remotePath = '/' + remotePath;

  const hasBody = !['GET', 'HEAD'].includes(req.method.toUpperCase());
  const body = hasBody ? Buffer.from(await req.arrayBuffer()) : null;

  try {
    const remote = await new Promise((resolve, reject) => {
      const lib = headers.get('x-bare-protocol') === 'https:' ? https : http;
      const request = lib.request(
        {
          protocol: headers.get('x-bare-protocol'),
          hostname: host,
          port,
          method: req.method,
          path: remotePath,
          headers: remoteHeaders,
          timeout: 25000,
        },
        (response) => resolve(response)
      );
      request.on('timeout', () => request.destroy(new Error('connection timed out')));
      request.on('error', reject);
      if (body) request.end(body);
      else request.end();
    });

    const bareResponseHeaders = {};
    for (let i = 0; i < remote.rawHeaders.length; i += 2) {
      const name = remote.rawHeaders[i].toLowerCase();
      const value = remote.rawHeaders[i + 1];
      if (responseExcluded.has(name) || name.startsWith('x-bare-') || name.startsWith('access-control-')) continue;
      if (bareResponseHeaders[name] != null && name !== 'set-cookie') {
        bareResponseHeaders[name] += ', ' + value;
      } else if (name === 'set-cookie') {
        if (!Array.isArray(bareResponseHeaders[name])) bareResponseHeaders[name] = [];
        bareResponseHeaders[name].push(value);
      } else {
        bareResponseHeaders[name] = value;
      }
    }

    const outbound = {
      'x-bare-status': remote.statusCode,
      'x-bare-status-text': remote.statusMessage || '',
      'x-bare-headers': JSON.stringify(bareResponseHeaders),
      ...corsHeaders,
    };

    if (emptyStatuses.has(remote.statusCode) || req.method.toUpperCase() === 'HEAD') {
      remote.destroy();
      return new Response(null, { status: 200, headers: outbound });
    }

    return new Response(Readable.toWeb(remote), { status: 200, headers: outbound });
  } catch (err) {
    return bareError(500, err.code || 'CONNECTION_ERROR', err.message || 'connection error');
  }
};

export const config = {
  path: '/bare/*',
};
