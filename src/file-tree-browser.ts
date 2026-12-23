import { trackedFileId, type CodeNode, type Graph } from "./graph.js";

interface FileFolder {
  path: string;
  name: string;
  folders: Map<string, FileFolder>;
  files: CodeNode[];
}

const trees = new WeakMap<Graph, Map<string, FileFolder>>();
const trackedTrees = new WeakMap<string[], { graph: Graph; folders: Map<string, FileFolder> }>();

export function fileTree(graph: Graph, trackedPaths?: string[]): ReadonlyMap<string, FileFolder> {
  const tracked = trackedPaths && trackedTrees.get(trackedPaths);
  const cached = trackedPaths ? tracked?.graph === graph ? tracked.folders : undefined : trees.get(graph);
  if (cached) return cached;
  const filesByPath = new Map(graph.nodes.filter(node => node.kind === "file").map(node => [node.path, node]));
  for (const path of trackedPaths ?? []) {
    if (!filesByPath.has(path)) {
      filesByPath.set(path, { id: trackedFileId(path), kind: "file", path, label: path.split("/").at(-1)!, line: 1 });
    }
  }
  const folders = buildFileTree([...filesByPath.values()]);
  if (trackedPaths) trackedTrees.set(trackedPaths, { graph, folders });
  else trees.set(graph, folders);
  return folders;
}

export function buildFileTree(files: CodeNode[]): Map<string, FileFolder> {
  const root: FileFolder = { path: "", name: "", folders: new Map(), files: [] };
  const folders = new Map([["", root]]);
  for (const file of files.sort((a, b) => a.path.localeCompare(b.path))) {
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
  return folders;
}
