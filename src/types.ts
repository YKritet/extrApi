export interface CapturedRequest {
  method: string;
  url: string;
  pathname: string;
  headers: Record<string, string>;
  body: string | null;
  timestamp: number;
}

export interface CapturedResponse {
  status: number;
  headers: Record<string, string>;
  body: string | null;
}

export interface ApiEndpoint {
  method: string;
  url: string;
  pathname: string;
  queryParams: Record<string, string>;
  requestHeaders: Record<string, string>;
  requestBody: unknown | null;
  responseStatus: number;
  responseHeaders: Record<string, string>;
  responseBody: unknown | null;
  count: number;
  examples: Array<{ request: CapturedRequest; response: CapturedResponse }>;
}

export interface SessionState {
  browser: import("playwright").Browser | null;
  context: import("playwright").BrowserContext | null;
  page: import("playwright").Page | null;
  endpoints: Map<string, ApiEndpoint>;
  capturing: boolean;
  sessionCookies: import("playwright").Cookie[];
  sessionStorage: Record<string, string>;
  targetOrigin: string | null;
}

export interface ExtractedSession {
  cookies: import("playwright").Cookie[];
  localStorage: Record<string, string>;
  bearerToken: string | null;
  origin: string | null;
}
