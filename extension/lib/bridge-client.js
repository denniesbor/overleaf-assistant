// The panel's connection to the local bridge (a Chrome native messaging host).

export const HOST_NAME = 'com.overleaf_assistant.bridge';

// Turns Chrome's disconnect messages into something the panel can act on.
export function classifyDisconnect(message) {
  const text = String(message || '');
  if (/not found/i.test(text)) return 'missing';
  if (/forbidden/i.test(text)) return 'forbidden';
  if (/exited|error when communicating/i.test(text)) return 'crashed';
  return 'closed';
}

export class BridgeClient {
  // connectNative is injectable so the client can be tested without Chrome.
  constructor({ hostName = HOST_NAME, connectNative, lastError } = {}) {
    this.hostName = hostName;
    this.connectNative = connectNative || ((name) => chrome.runtime.connectNative(name));
    this.lastError = lastError || (() => (chrome.runtime.lastError ? chrome.runtime.lastError.message : ''));
    this.port = null;
    this.connecting = null;
    this.info = null;
    this.requests = new Map();
    this.counter = 0;
    this.onDisconnect = null;
  }

  // Resolves with the host's hello message. Rejects with an Error whose
  // `reason` is 'missing', 'forbidden', 'crashed', 'closed' or 'timeout'.
  connect() {
    if (this.port && this.info) return Promise.resolve(this.info);
    if (this.connecting) return this.connecting;
    this.connecting = new Promise((resolve, reject) => {
      let port;
      try {
        port = this.connectNative(this.hostName);
      } catch (error) {
        this.connecting = null;
        reject(Object.assign(new Error(error.message), { reason: classifyDisconnect(error.message) }));
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.connecting = null;
        try {
          port.disconnect();
        } catch {
          // Already closed.
        }
        reject(Object.assign(new Error('The bridge did not answer.'), { reason: 'timeout' }));
      }, 8000);

      port.onMessage.addListener((message) => {
        if (!settled && message && message.type === 'hello') {
          settled = true;
          clearTimeout(timer);
          this.port = port;
          this.info = message;
          this.connecting = null;
          resolve(message);
          return;
        }
        this.dispatch(message);
      });
      port.onDisconnect.addListener(() => {
        const text = this.lastError() || '';
        const reason = classifyDisconnect(text);
        clearTimeout(timer);
        const wasConnected = this.port === port;
        if (wasConnected) {
          this.port = null;
          this.info = null;
        }
        this.failAll(reason === 'closed' ? 'The connection to the bridge was closed.' : 'The bridge stopped unexpectedly.');
        if (!settled) {
          settled = true;
          this.connecting = null;
          reject(Object.assign(new Error(text || 'The bridge closed the connection.'), { reason }));
        } else if (wasConnected && this.onDisconnect) {
          this.onDisconnect(reason);
        }
      });
      port.postMessage({ type: 'hello' });
    });
    return this.connecting;
  }

  dispatch(message) {
    if (!message || typeof message !== 'object') return;
    const request = this.requests.get(message.id);
    if (!request) return;
    switch (message.type) {
      case 'delta':
        if (request.onDelta) request.onDelta(message.text || '');
        break;
      case 'status':
        if (request.onStatus) request.onStatus(message.text || '', message);
        break;
      case 'done':
        this.requests.delete(message.id);
        if (request.onDone) request.onDone(message.usage || {});
        break;
      case 'models':
        this.requests.delete(message.id);
        if (request.onDone) request.onDone(message);
        break;
      case 'error':
        this.requests.delete(message.id);
        if (request.onError) request.onError({ code: message.code, message: message.message, hint: message.hint });
        break;
      default:
        break;
    }
  }

  failAll(message) {
    const pending = [...this.requests.values()];
    this.requests.clear();
    for (const request of pending) {
      if (request.onError) request.onError({ code: 'disconnected', message });
    }
  }

  nextId(prefix) {
    this.counter += 1;
    return `${prefix}-${Date.now().toString(36)}-${this.counter}`;
  }

  // Starts a chat request. Returns {id, cancel}. Results arrive through the
  // handlers: onDelta(text), onStatus(text), onDone(usage), onError({message, hint}).
  chat({ provider, model, effort, system, prompt }, handlers) {
    const id = this.nextId('chat');
    if (!this.port) {
      queueMicrotask(() => handlers.onError && handlers.onError({ code: 'disconnected', message: 'The bridge is not connected.' }));
      return { id, cancel() {} };
    }
    this.requests.set(id, handlers);
    const message = { type: 'chat', id, provider, system, prompt };
    if (model) message.model = model;
    if (effort) message.effort = effort;
    try {
      this.port.postMessage(message);
    } catch (error) {
      this.requests.delete(id);
      queueMicrotask(() => handlers.onError && handlers.onError({ code: 'disconnected', message: error.message }));
    }
    return {
      id,
      cancel: () => {
        if (!this.requests.delete(id)) return;
        try {
          if (this.port) this.port.postMessage({ type: 'cancel', id });
        } catch {
          // The port is gone, and the request with it.
        }
      },
    };
  }

  models() {
    return new Promise((resolve, reject) => {
      if (!this.port) {
        reject(new Error('The bridge is not connected.'));
        return;
      }
      const id = this.nextId('models');
      this.requests.set(id, { onDone: resolve, onError: (error) => reject(new Error(error.message)) });
      this.port.postMessage({ type: 'models', id });
    });
  }

  disconnect() {
    if (this.port) {
      try {
        this.port.disconnect();
      } catch {
        // Already closed.
      }
    }
    this.port = null;
    this.info = null;
    this.failAll('The connection to the bridge was closed.');
  }
}
