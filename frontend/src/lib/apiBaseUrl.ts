// The API's base address: the runtime value a Docker or PaaS entrypoint writes
// into window.__env__, else the build-time one, else '' (the page's own origin).
// The API client and the sign-in code both read it from here.
export const apiBaseUrl: string = window.__env__?.VITE_API_URL || import.meta.env.VITE_API_URL || '';
