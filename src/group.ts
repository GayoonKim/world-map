import type { HttpConnection, HttpFact } from "./graph.js";

export const httpMethods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

export function isStaticHttpPath(path: string): boolean {
  return path.length <= 1024 && /^\/(?:[\w.~\-]+(?:\/[\w.~\-]+)*\/?)?$/.test(path) &&
    !path.split("/").some(segment => segment === "." || segment === "..");
}

export function matchHttp(repositories: { id: string; facts: HttpFact[] }[]): HttpConnection[] {
  const routes = new Map<string, Set<string>>();
  for (const { id, facts } of repositories) {
    for (const fact of facts) {
      if (fact.kind !== "route") continue;
      const key = `${fact.method} ${fact.path}`;
      const targets = routes.get(key) ?? new Set<string>();
      targets.add(id);
      routes.set(key, targets);
    }
  }

  const connections = new Map<string, HttpConnection>();
  for (const { id: from, facts } of repositories) {
    for (const fact of facts) {
      if (fact.kind !== "request") continue;
      const { method, path } = fact;
      const targets = [...(routes.get(`${method} ${path}`) ?? [])].filter((id) => id !== from);
      for (const to of targets) {
        const key = JSON.stringify([from, to, method, path]);
        connections.set(key, { from, to, method, path, ambiguous: targets.length > 1 });
      }
    }
  }
  return [...connections.values()];
}
