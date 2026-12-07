import type { FirebaseCallableFact, FirebaseCallableMatch, GroupView, HttpConnection, HttpFact } from "./graph.js";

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

export function matchFirebaseCallables(repositories: GroupView["repositories"]): FirebaseCallableMatch[] {
  const endpoints = new Map<string, { repository: string; target: FirebaseCallableFact }[]>();
  for (const { repository, graph } of repositories) {
    for (const fact of graph?.firebaseCallables ?? []) {
      if (fact.kind !== "export") continue;
      const targets = endpoints.get(fact.name) ?? [];
      targets.push({ repository: repository.id, target: fact });
      endpoints.set(fact.name, targets);
    }
  }
  const matches: FirebaseCallableMatch[] = [];
  for (const { repository, graph } of repositories) {
    for (const request of graph?.firebaseCallables ?? []) {
      if (request.kind !== "request") continue;
      const targets = endpoints.get(request.name)?.filter(target => target.repository !== repository.id) ?? [];
      for (const { repository: to, target } of targets) {
        matches.push({ from: repository.id, to, request, target, ambiguous: targets.length > 1 });
      }
    }
  }
  return matches;
}
