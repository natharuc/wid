// The server gives a browser of this computer a short session. Journal and network share it.
const storageKey = 'wid.session';
export const requestOptions = {
  mode: 'same-origin',
  credentials: 'omit',
  redirect: 'error',
  cache: 'no-store',
} as const;

export class RequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

let token = stored();
const opening = new Map<string, Promise<string>>();

function stored() {
  try {
    return sessionStorage.getItem(storageKey) ?? undefined;
  } catch {
    return undefined;
  }
}

export const currentSession = () => token;

export function openSession(endpoint: 'session' | 'network/session'): Promise<string> {
  let request = opening.get(endpoint);
  if (!request) {
    request = open(endpoint).finally(() => opening.delete(endpoint));
    opening.set(endpoint, request);
  }
  return request;
}

async function requestSession(endpoint: string) {
  return fetch(`/api/${endpoint}`, {
    ...requestOptions,
    method: 'POST',
    headers: { 'X-WID-Client': 'wid', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    signal: AbortSignal.timeout(15_000),
  });
}

async function open(endpoint: string) {
  let response = await requestSession(endpoint);
  // WID checks a few browsers at a time. Pages that open together wait for their turn.
  const deadline = Date.now() + 15_000;
  while (response.status === 503 && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 500));
    response = await requestSession(endpoint);
  }
  const result = (await response.json().catch(() => ({}))) as { token?: unknown; error?: unknown };
  if (!response.ok || typeof result.token !== 'string' || !result.token)
    throw new RequestError(
      typeof result.error === 'string' ? result.error : 'Could not open the local session.',
      response.status,
    );
  token = result.token;
  try {
    sessionStorage.setItem(storageKey, token);
  } catch {
    // The session still works for this page.
  }
  return token;
}
