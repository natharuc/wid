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
  const response = await fetch(`/api/${endpoint}`, {
    ...requestOptions,
    method: 'POST',
    headers: { 'X-WID-Client': 'wid', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    signal: AbortSignal.timeout(15_000),
  });
  const answer = (await response.json().catch(() => ({}))) as {
    token?: unknown;
    error?: unknown;
    busy?: unknown;
  };
  return { ...answer, status: response.status };
}

async function open(endpoint: string) {
  let answer = await requestSession(endpoint);
  // WID checks a few browsers at a time. Pages that open together wait for their turn.
  const deadline = Date.now() + 15_000;
  while (answer.busy && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 500));
    answer = await requestSession(endpoint);
  }
  if (answer.status !== 200 || typeof answer.token !== 'string' || !answer.token)
    throw new RequestError(
      typeof answer.error === 'string' ? answer.error : 'Could not open the local session.',
      answer.status,
    );
  token = answer.token;
  try {
    sessionStorage.setItem(storageKey, token);
  } catch {
    // The session still works for this page.
  }
  return token;
}
