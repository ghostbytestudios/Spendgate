/** React Router basename for the Vite `base` this build was given. */
export function routerBasename(baseUrl?: string): string {
  const value = (baseUrl ?? viteBaseUrl()).trim();
  if (value === '' || value === '/') return '';
  return value.endsWith('/') ? value.slice(0, -1) : value;
}

function viteBaseUrl(): string {
  return import.meta.env.BASE_URL;
}
