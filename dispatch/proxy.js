// Calls to our own dynasty-proxy Worker go through a service binding (env.PROXY_SVC, see wrangler.jsonc).
// Cloudflare refuses a Worker fetching another Worker on the same account by its workers.dev URL
// (returns 404 / error 1042), which silently stopped the sync dispatch. Everything else uses plain fetch.
export const PROXY_ORIGIN = "https://dynasty-proxy.jw1388954.workers.dev";

export function pfetch(env, url, init) {
  if (env?.PROXY_SVC && String(url).startsWith(PROXY_ORIGIN)) return env.PROXY_SVC.fetch(new Request(url, init));
  return fetch(url, init);
}
