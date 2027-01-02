import { fileTree } from "./file-tree-browser.js";
import type { CodeNode, GroupView } from "./graph.js";
import { spiralPoint, type MapArea } from "./map-spacing.js";

type Repository = GroupView["repositories"][number];
type Point = { x: number; y: number };
type Camera = Point & { scale: number };
type Group = Point & { radius: number; color: number; phase: number; screen: Point; anchor?: Point };
type Marker = Point & { node: CodeNode; group: Group; phase: number; screen: Point; anchor?: Point; minScale: number };
type Edge = { from: Marker; to: Marker; kind: "contains" | "calls" | "callback" };
type ProjectedEdge = { from: Group | Marker; to: Group | Marker };

function projectEdges(edges: Edge[], endpoint: (marker: Marker) => Group | Marker): ProjectedEdge[] {
  const pairs = new Map<Group | Marker, Set<Group | Marker>>();
  const projected: ProjectedEdge[] = [];
  for (const edge of edges) {
    const from = endpoint(edge.from), to = endpoint(edge.to);
    if (from === to || pairs.get(from)?.has(to) || pairs.get(to)?.has(from)) continue;
    const neighbors = pairs.get(from) ?? new Set<Group | Marker>();
    neighbors.add(to);
    pairs.set(from, neighbors);
    projected.push({ from, to });
  }
  return projected;
}

const palette = ["#c5b4ff", "#88c7ff", "#8ce3d2", "#ffbc93", "#ec9fca", "#f8d887", "#b2c4ff"];
export const fileScale = 2;
const symbolScale = 5;
export const labelScale = (node: CodeNode) => node.kind === "file" ? fileScale : symbolScale;
const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

function star(color: string): HTMLCanvasElement {
  const image = document.createElement("canvas");
  image.width = image.height = 32;
  const ctx = image.getContext("2d")!;
  const light = ctx.createRadialGradient(16, 16, 0, 16, 16, 16);
  light.addColorStop(0, "#ffffff");
  light.addColorStop(.23, color);
  light.addColorStop(.36, color + "a6");
  light.addColorStop(.58, color + "30");
  light.addColorStop(1, color + "00");
  ctx.fillStyle = light;
  ctx.fillRect(0, 0, 32, 32);
  return image;
}

let stars: HTMLCanvasElement[] | undefined;

function phase(key: string): number {
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash, 31) + key.charCodeAt(i) | 0;
  return (hash >>> 0) / 0x100000000 * Math.PI * 2;
}

// 큰 폴더만 하위 폴더로 나눠서 저장소 안의 주요 영역을 구분한다.
function folderGroups(entry: Repository, nodes: CodeNode[], folder?: string): Map<string, CodeNode[]> {
  const groups = new Map<string, CodeNode[]>();
  if (folder !== undefined) {
    // 선택한 폴더의 직속 파일과 하위 폴더가 각각 한 무리의 기준점이다.
    const prefix = folder ? folder + "/" : "";
    for (const node of nodes) {
      if (!node.path.startsWith(prefix)) continue;
      const path = prefix + node.path.slice(prefix.length).split("/")[0];
      const group = groups.get(path) ?? [];
      group.push(node);
      groups.set(path, group);
    }
    return groups;
  }
  const tree = fileTree(entry.graph!, entry.trackedPaths);
  const counts = new Map<string, number>();
  for (const node of nodes) {
    for (let path = folderOf(node.path); path; path = folderOf(path)) {
      counts.set(path, (counts.get(path) ?? 0) + 1);
    }
  }
  const expanded = new Set(entry.repository.mapExpandedPaths ?? []);
  for (const node of nodes) {
    const folders = node.path.split("/").slice(0, -1);
    let path = "";
    for (const folder of folders) {
      path = path ? path + "/" + folder : folder;
      const children = tree.get(path)?.folders;
      if (!children?.size || (!expanded.has(path) && (counts.get(path) ?? 0) < Math.max(48, nodes.length * .30))) break;
    }
    const group = groups.get(path) ?? [];
    group.push(node);
    groups.set(path, group);
  }
  return groups;
}

function placeGroup(path: string, size: number, groups: Map<string, Group>): Group {
  const radius = 7 + Math.sqrt(size) * 2.8;
  const angle = phase(path);
  const occupied = [...groups.values()];
  let center = { x: 0, y: 0 };
  // 큰 무리부터 놓고, 기존 폴더가 있으면 그 자리를 그대로 쓴다.
  for (let step = 0; step < 2000; step++) {
    center = spiralPoint(step, 7, angle);
    if (occupied.every(group => distance(center, group) >= radius + group.radius + 3)) break;
  }
  return { ...center, radius, color: groups.size % palette.length, phase: angle, screen: { x: 0, y: 0 } };
}

function placeFiles(nodes: CodeNode[], group: Group, previous: Map<string, Marker>, markers: Map<string, Marker>,
  scope?: string): void {
  const files = new Map<string, CodeNode[]>();
  for (const node of nodes) {
    const file = files.get(node.path) ?? [];
    file.push(node);
    files.set(node.path, file);
  }
  const ordered = [...files.values()].sort((a, b) => b.length - a.length);
  const occupied = new Set<string>();
  const cell = (x: number, y: number) => Math.round(x / 2) + ":" + Math.round(y / 2);
  if (previous.size) {
    for (const node of nodes) {
      const marker = previous.get(node.id);
      if (marker) occupied.add(cell(marker.x, marker.y));
    }
  }
  let area = 0;
  for (const file of ordered) {
    const offset = spiralPoint(area + file.length * .5, group.radius / Math.sqrt(nodes.length), group.phase);
    area += file.length;
    const filePoint = file.find(node => node.kind === "file");
    let anchor = (filePoint && previous.get(filePoint.id)) ?? { x: group.x + offset.x, y: group.y + offset.y };
    let index = 0;
    const rotation = phase(file[0].path);
    for (const node of file) {
      const old = previous.get(node.id);
      const step = node === filePoint ? 0 : ++index;
      const spot = spiralPoint(step, 2.8, rotation);
      let x = old?.x ?? anchor.x + spot.x;
      let y = old?.y ?? anchor.y + spot.y;
      if (!old && previous.size) {
        for (let attempt = 1; occupied.has(cell(x, y)); attempt++) {
          const nearby = spiralPoint(attempt, 2.6, rotation);
          x = anchor.x + spot.x + nearby.x;
          y = anchor.y + spot.y + nearby.y;
        }
        occupied.add(cell(x, y));
        if (node === filePoint) anchor = { x, y };
      }
      const direct = node.kind === "file" && node.path === scope;
      const minScale = scope === undefined || direct ? 0 : labelScale(node);
      markers.set(node.id, { node, x, y, phase: phase(node.id), group, minScale, screen: { x: 0, y: 0 } });
    }
  }
}

function codeNodes(entry: Repository): CodeNode[] {
  const nodes = entry.graph!.nodes.slice();
  const ids = new Set(nodes.map(node => node.id));
  for (const folder of fileTree(entry.graph!, entry.trackedPaths).values()) {
    for (const file of folder.files) if (!ids.has(file.id)) nodes.push(file);
  }
  return nodes;
}

export class RepositoryOverview {
  readonly groups = new Map<string, Group>();
  readonly markers = new Map<string, Marker>();
  readonly edges: Edge[] = [];
  readonly groupEdges: ProjectedEdge[] = [];
  readonly fileEdges: ProjectedEdge[] = [];
  readonly colors = palette.map(() => [] as Marker[]);
  readonly bounds: MapArea;
  readonly repository: string;
  private start?: number;
  private anchored = false;
  private scale = 1;
  private readonly source: Repository;

  constructor(entry: Repository, previous?: RepositoryOverview, readonly folder?: string) {
    this.source = entry;
    this.repository = entry.repository.id;
    this.start = previous?.start;
    const nodes = codeNodes(entry);
    const groups = folderGroups(entry, nodes, folder);
    for (const [path, group] of previous?.groups ?? []) {
      if (groups.has(path)) this.groups.set(path, group);
    }
    for (const [path, members] of [...groups].sort((a, b) => b[1].length - a[1].length)) {
      const group = this.groups.get(path) ?? placeGroup(path, members.length, this.groups);
      this.groups.set(path, group);
      placeFiles(members, group, previous?.markers ?? new Map(), this.markers, folder === undefined ? undefined : path);
    }
    let left = 0, top = 0, right = 0, bottom = 0;
    for (const marker of this.markers.values()) {
      this.colors[marker.group.color].push(marker);
      left = Math.min(left, marker.x);
      top = Math.min(top, marker.y);
      right = Math.max(right, marker.x);
      bottom = Math.max(bottom, marker.y);
    }
    if (folder !== undefined) {
      for (const group of this.groups.values()) {
        left = Math.min(left, group.x - group.radius);
        top = Math.min(top, group.y - group.radius);
        right = Math.max(right, group.x + group.radius);
        bottom = Math.max(bottom, group.y + group.radius);
      }
    }
    this.bounds = previous?.markers.size ? previous.bounds : { x: left, y: top, width: right - left, height: bottom - top };
    for (const { from, to, kind } of entry.graph!.relations) {
      const a = this.markers.get(from), b = this.markers.get(to);
      if (!a || !b) continue;
      this.edges.push({ from: a, to: b, kind });
    }
    if (folder !== undefined) {
      const files = new Map<string, Marker>();
      for (const marker of this.markers.values()) {
        if (marker.node.kind === "file") files.set(marker.node.path, marker);
      }
      this.groupEdges = projectEdges(this.edges, marker => marker.group);
      this.fileEdges = projectEdges(this.edges, marker => files.get(marker.node.path) ?? marker.group);
    }
  }

  matches(entry: Repository): boolean {
    return this.source.graph === entry.graph && this.source.trackedPaths === entry.trackedPaths &&
      this.source.repository.mapExpandedPaths === entry.repository.mapExpandedPaths;
  }

  // 작은 지도에서는 기존 폴더와 파일의 이름표 위치를 기준으로 소속 점을 펼친다.
  anchorTo(positions: Map<string, Point>): void {
    this.anchored = true;
    if (this.folder !== undefined) {
      for (const [path, group] of this.groups) group.anchor = positions.get(path);
      return;
    }
    const files = new Map<string, Marker>();
    for (const marker of this.markers.values()) {
      if (marker.node.kind === "file") files.set(marker.node.path, marker);
    }
    for (const marker of this.markers.values()) {
      const file = files.get(marker.node.path);
      if (!file) continue;
      const direct = positions.get(file.node.path);
      const position = direct ?? positions.get(file.node.path.split("/")[0]) ?? positions.get("");
      if (!position) continue;
      const origin = direct ? file : file.group;
      marker.anchor = { x: position.x + (marker.x - origin.x) * 5, y: position.y + (marker.y - origin.y) * 5 };
    }
  }

  useRegion(): void {
    if (!this.anchored) return;
    this.anchored = false;
    for (const marker of this.markers.values()) marker.anchor = undefined;
  }

  project(region: MapArea, camera: Camera, origin: Point, time: number, reduced: boolean): void {
    this.scale = camera.scale;
    const { x, y, width, height } = this.bounds;
    const scale = Math.min(Math.max(1, region.width - 22) / Math.max(1, width),
      Math.max(1, region.height - 22) / Math.max(1, height));
    const centerX = region.x + region.width / 2;
    const centerY = region.y + region.height / 2;
    this.start ??= time;
    const elapsed = reduced ? 3 : Math.max(0, time - this.start) / 1000;
    const progress = Math.min(1, elapsed / 3);
    const scatter = (1 - progress) ** 2;
    const drift = elapsed * .36;
    const spread = Math.min(region.width, region.height);
    const offset = scatter * spread * .21;
    const left = origin.x + camera.x + (centerX - (x + width / 2) * scale) * camera.scale;
    const top = origin.y + camera.y + (centerY - (y + height / 2) * scale) * camera.scale;
    const zoom = scale * camera.scale;
    for (const group of this.groups.values()) {
      if (group.anchor) {
        const travel = reduced ? 0 : 4 + scatter * 7;
        group.screen.x = origin.x + camera.x + (group.anchor.x + Math.sin(group.phase + drift) * travel) * camera.scale;
        group.screen.y = origin.y + camera.y + (group.anchor.y + Math.cos(group.phase + drift * .87) * travel) * camera.scale;
        continue;
      }
      const travel = this.folder === undefined ? 6 : reduced ? 0 : 6 + scatter * spread * .16;
      group.screen.x = left + group.x * zoom + Math.sin(group.phase + drift) * travel * camera.scale;
      group.screen.y = top + group.y * zoom + Math.cos(group.phase + drift * .87) * travel * camera.scale;
    }
    for (const marker of this.markers.values()) {
      const angle = marker.phase + drift;
      const { group, screen } = marker;
      if (this.folder !== undefined && !marker.minScale) {
        screen.x = group.screen.x;
        screen.y = group.screen.y;
        continue;
      }
      if (group.anchor) {
        const travel = marker.minScale && !reduced ? 2.8 + scatter * 20 : 0;
        const spacing = marker.minScale ? 4 : 0;
        screen.x = group.screen.x + ((marker.x - group.x) * spacing + Math.cos(angle) * travel) * camera.scale;
        screen.y = group.screen.y + ((marker.y - group.y) * spacing + Math.sin(angle) * travel) * camera.scale;
        continue;
      }
      if (marker.anchor) {
        const travel = marker.node.kind === "file" ? 0 : 2.2 + scatter * 26;
        screen.x = origin.x + camera.x + (marker.anchor.x + Math.cos(angle) * travel) * camera.scale;
        screen.y = origin.y + camera.y + (marker.anchor.y + Math.sin(angle) * travel) * camera.scale;
        continue;
      }
      const travel = (this.folder !== undefined && reduced ? 0 : offset + 2.8) * camera.scale;
      screen.x = group.screen.x + (marker.x - group.x) * zoom + Math.cos(angle) * travel;
      screen.y = group.screen.y + (marker.y - group.y) * zoom + Math.sin(angle) * travel;
    }
  }

  draw(ctx: CanvasRenderingContext2D, scale: number, selected?: string): void {
    const current = selected ? this.markers.get(selected) : undefined;
    const focus = current && current.minScale <= scale ? current : undefined;
    if (this.folder !== undefined && scale < symbolScale) {
      const edges = scale < fileScale ? this.groupEdges : this.fileEdges;
      ctx.beginPath();
      for (const { from, to } of edges) {
        ctx.moveTo(from.screen.x, from.screen.y);
        ctx.lineTo(to.screen.x, to.screen.y);
      }
      ctx.strokeStyle = "#b6d5ff";
      ctx.lineWidth = .85;
      ctx.globalAlpha = focus ? .09 : .35;
      ctx.stroke();
      if (focus) {
        const endpoint = scale < fileScale ? focus.group : focus;
        ctx.beginPath();
        for (const { from, to } of edges) {
          if (from !== endpoint && to !== endpoint) continue;
          ctx.moveTo(from.screen.x, from.screen.y);
          ctx.lineTo(to.screen.x, to.screen.y);
        }
        ctx.globalAlpha = 1;
        ctx.lineWidth = 1.4;
        ctx.stroke();
      }
    }
    for (const kind of ["contains", "calls", "callback"]) {
      ctx.beginPath();
      let hasEdges = false;
      for (const edge of this.edges) {
        if (edge.kind !== kind || edge.from.minScale > scale || edge.to.minScale > scale) continue;
        const from = edge.from.screen, to = edge.to.screen;
        ctx.moveTo(from.x, from.y);
        ctx.lineTo(to.x, to.y);
        hasEdges = true;
      }
      if (!hasEdges) continue;
      ctx.strokeStyle = kind === "contains" ? "#a3bfff" : "#b6d5ff";
      ctx.lineWidth = this.anchored ? 1.15 : kind === "contains" ? .65 : .85;
      ctx.globalAlpha = focus ? .09 : kind === "contains" ? .18 : .24;
      ctx.stroke();
    }
    const size = Math.min(16, 5.5 + scale * 2.1);
    ctx.globalAlpha = focus ? .58 : .94;
    stars ??= palette.map(star);
    if (this.folder !== undefined && !this.anchored) {
      for (const group of this.groups.values()) {
        const { x, y } = group.screen;
        const image = stars[group.color];
        const halo = Math.min(128, 24 + group.radius * 1.6);
        ctx.globalAlpha = focus ? .12 : .3;
        ctx.drawImage(image, x - halo / 2, y - halo / 2, halo, halo);
        ctx.globalAlpha = focus ? .58 : .94;
        ctx.drawImage(image, x - 9, y - 9, 18, 18);
      }
    }
    for (const [index, markers] of this.colors.entries()) {
      const image = stars[index];
      for (const { screen, node, minScale } of markers) {
        if (minScale > scale || (this.folder !== undefined && !minScale)) continue;
        const length = node.kind === "file" ? size * 1.5 : size;
        ctx.drawImage(image, screen.x - length / 2, screen.y - length / 2, length, length);
      }
    }
    ctx.globalAlpha = 1;
    if (focus) {
      ctx.strokeStyle = "#d5ecff";
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      for (const edge of this.edges) {
        if ((edge.from !== focus && edge.to !== focus) || edge.from.minScale > scale || edge.to.minScale > scale) continue;
        ctx.moveTo(edge.from.screen.x, edge.from.screen.y);
        ctx.lineTo(edge.to.screen.x, edge.to.screen.y);
      }
      ctx.stroke();
      const { x, y } = focus.screen;
      ctx.strokeStyle = "#e2fff5";
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(x, y, 7, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  pick(point: Point, limit = 6): { node: CodeNode; distance: number } | undefined {
    let closest: CodeNode | undefined;
    for (const marker of this.markers.values()) {
      if (marker.minScale > this.scale || (this.folder !== undefined && this.anchored && !marker.minScale)) continue;
      const delta = distance(marker.screen, point);
      if (delta < limit) {
        closest = marker.node;
        limit = delta;
      }
    }
    return closest && { node: closest, distance: limit };
  }
}
