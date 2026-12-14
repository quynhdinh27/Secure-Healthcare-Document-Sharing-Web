const { once } = require('node:events');
const { IncomingMessage, ServerResponse } = require('node:http');
const { Duplex } = require('node:stream');

// Exercise Express with Node's request and response streams without binding a port.
function createAppFetch(app) {
  return async (path, init) => {
    const input = new Request(new URL(path, 'http://localhost'), init);
    const body = input.body ? Buffer.from(await input.arrayBuffer()) : null;
    const chunks = [];
    const socket = new Duplex({
      read() {},
      write(chunk, _encoding, callback) {
        chunks.push(Buffer.from(chunk));
        callback();
      },
    });
    Object.defineProperty(socket, 'remoteAddress', { value: '127.0.0.1' });

    const request = new IncomingMessage(socket);
    const url = new URL(input.url);
    request.url = url.pathname + url.search;
    request.method = input.method;
    request.httpVersion = '1.1';
    request.httpVersionMajor = 1;
    request.httpVersionMinor = 1;
    request.headers = Object.fromEntries(input.headers);
    if (body && !Object.hasOwn(request.headers, 'content-length')) {
      request.headers['content-length'] = String(body.length);
    }

    const response = new ServerResponse(request);
    response.useChunkedEncodingByDefault = false;
    response.assignSocket(socket);
    const finished = once(response, 'finish');
    if (body) request.push(body);
    request.complete = true;
    request.push(null);
    try {
      app(request, response);
      await finished;
      const bytes = Buffer.concat(chunks);
      const payload = bytes.subarray(bytes.indexOf('\r\n\r\n') + 4);
      const headers = new Headers();
      for (const [key, value] of Object.entries(response.getHeaders())) {
        for (const item of Array.isArray(value) ? value : [value]) headers.append(key, item);
      }
      const hasBody = request.method !== 'HEAD' && ![204, 205, 304].includes(response.statusCode);
      return new Response(hasBody ? payload : null, { status: response.statusCode, headers });
    } finally {
      socket.destroy();
    }
  };
}

module.exports = { createAppFetch };
