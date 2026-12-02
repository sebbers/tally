/** Thin fetch wrapper: JSON in and out, cookies included, errors as ApiError. */
export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public body: Record<string, unknown>,
  ) {
    super(message);
  }
}

export async function api<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  if (!res.ok) {
    throw new ApiError(
      res.status,
      String(data.error ?? "error"),
      String(data.message ?? `Request failed (${res.status})`),
      data,
    );
  }
  return data as T;
}

export interface Me {
  user: { id: string; displayName: string; color: string; email: string | null };
  orgs: { id: string; name: string; isDemo: boolean; expiresAt: string | null; role: string }[];
}

/** The signed-in user, or null when signed out (a 401 is not an error here). */
export async function fetchMe(): Promise<Me | null> {
  try {
    return await api<Me>("GET", "/api/me");
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return null;
    throw e;
  }
}
