import type { CodeNode, Graph } from "./graph.js";

interface FileFolder {
  path: string;
  name: string;
  folders: Map<string, FileFolder>;
  files: CodeNode[];
}

const trees = new WeakMap<Graph, Map<string, FileFolder>>();

export function fileTree(graph: Graph): ReadonlyMap<string, FileFolder> {
  const cached = trees.get(graph);
  if (cached) return cached;
  const root: FileFolder = { path: "", name: "", folders: new Map(), files: [] };
  const folders = new Map([["", root]]);
  const files = graph.nodes.filter(node => node.kind === "file").sort((a, b) => a.path.localeCompare(b.path));
  for (const file of files) {
    let parent = root;
    for (const name of file.path.split("/").slice(0, -1)) {
      const path = parent.path ? `${parent.path}/${name}` : name;
      let child = folders.get(path);
      if (!child) {
        child = { path, name, folders: new Map(), files: [] };
        parent.folders.set(name, child);
        folders.set(path, child);
      }
      parent = child;
    }
    parent.files.push(file);
  }
  trees.set(graph, folders);
  return folders;
}
