import type { CodeNode } from "./graph.js";

const koreanAliases = new Map([
  ["사진", ["photo", "image", "picture"]],
  ["이미지", ["image", "photo", "picture"]],
  ["파일", ["file"]],
  ["업로드", ["upload"]],
  ["크기", ["size", "byte", "bytes", "dimension", "dimensions", "resolution", "pixel", "pixels", "width", "height"]],
  ["용량", ["byte", "bytes", "capacity"]],
  ["바이트", ["byte", "bytes"]],
  ["해상도", ["resolution", "dimension", "dimensions", "pixel", "pixels", "width", "height"]],
  ["검사", ["check", "validate", "validation", "verify", "verification", "accept", "accepts", "enforce"]],
  ["제한", ["limit", "max", "maximum", "cap"]],
]);

function tokens(text: string): Set<string> {
  return new Set(text.normalize("NFKC")
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
    .replace(/([\p{Ll}\p{Nd}])(\p{Lu})/gu, "$1 $2")
    .toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}

export type SearchPosting = [id: string, weight: number];

export function indexCode(nodes: CodeNode[]): Map<string, SearchPosting[]> {
  const index = new Map<string, SearchPosting[]>();
  for (const node of nodes) {
    const label = tokens(node.label);
    const path = tokens(node.path);
    for (const token of new Set([...label, ...path])) {
      const weight = (label.has(token) ? 4 : 1) + Number(node.kind === "function");
      const posting: SearchPosting = [node.id, weight];
      const list = index.get(token);
      if (list) list.push(posting);
      else index.set(token, [posting]);
    }
  }
  return index;
}

export function searchTerms(query: string): string[][] {
  return [...tokens(query)].map(token => [token, ...(koreanAliases.get(token) ?? [])]);
}

export function rankCode(terms: string[][], index: Map<string, SearchPosting[]>): string[] {
  const lists = terms.map(aliases => {
    const matches = new Map<string, number>();
    for (const token of aliases) {
      for (const [id, weight] of index.get(token) ?? []) {
        matches.set(id, Math.max(weight, matches.get(id) ?? 0));
      }
    }
    return matches;
  }).sort((a, b) => a.size - b.size);
  if (!lists.length) return [];
  const [first, ...remaining] = lists;
  const matches: SearchPosting[] = [];
  for (const [id, weight] of first) {
    let score = weight;
    for (const list of remaining) {
      const next = list.get(id);
      if (next === undefined) { score = 0; break; }
      score += next;
    }
    if (score) matches.push([id, score]);
  }
  matches.sort(([a, x], [b, y]) => y - x || (a < b ? -1 : Number(a > b)));
  return matches.slice(0, 10).map(([id]) => id);
}
