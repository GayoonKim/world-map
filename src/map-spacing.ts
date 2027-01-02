interface Point {
  x: number;
  y: number;
}

export interface MapArea extends Point {
  width: number;
  height: number;
}

export interface MapPlacement extends Point {
  left: boolean;
  area: MapArea;
}

interface MapItem {
  width: number;
  height: number;
  folder: boolean;
  parent?: number;
}

const angleStep = Math.PI * (3 - Math.sqrt(5));

// 폴더와 파일을 같은 중심 주위에 배치하고 새 항목은 빈자리부터 찾는다.
export function spiralPoint(index: number, spacing: number, rotation = 0): Point {
  const distance = spacing * Math.sqrt(index);
  const angle = index * angleStep + rotation;
  return { x: Math.cos(angle) * distance, y: Math.sin(angle) * distance };
}

export function overlapping(a: MapArea, b: MapArea): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function footprint(x: number, y: number, item: MapItem, left: boolean, anchor = false): MapPlacement {
  const gap = anchor ? 13 : 9;
  const leftEdge = left ? x - gap - item.width - 3 : x - 12;
  return { x, y, left, area: {
    x: leftEdge, y: y - Math.max(12, item.height / 2 + 2),
    width: item.width + gap + 15, height: Math.max(24, item.height + 4),
  } };
}

export function spreadMapItems(
  region: MapArea, title: MapItem, items: MapItem[], overflowTop: number, previous: (MapPlacement | undefined)[],
): MapPlacement[] {
  const { x, y, width, height } = region;
  const center = { x: x + width / 2, y: y + height / 2 };
  const anchorX = Math.max(x + 14, Math.min(center.x - 14, x + width - title.width - 19));
  const anchor = footprint(anchorX, center.y, title, false, true);
  const candidates: Point[] = [];
  for (let row = 0; row * 10 < height - 20; row++) {
    for (let column = 0; column * 10 < width - 20; column++) {
      candidates.push({
        x: x + 10 + column * 10 + (row % 3) * 2,
        y: y + 10 + row * 10 + ((column + row) % 3) * 2,
      });
    }
  }

  const placed = [anchor];
  const outside: number[] = [];
  const result = Array<MapPlacement>(items.length);
  const inside = ({ area }: MapPlacement) => area.x >= x && area.x + area.width <= x + width &&
    area.y >= y && area.y + area.height <= y + height;
  const free = ({ area }: MapPlacement) => placed.every(other => !overlapping(area, other.area));
  items.forEach((item, index) => {
    const old = previous[index];
    if (!old) return;
    const placement = footprint(old.x, old.y, item, old.left);
    if (!inside(placement) || !free(placement)) return;
    result[index] = placement;
    placed.push(placement);
  });
  const order = items.map((item, index) => ({ item, index }))
    .sort((a, b) => Number(a.item.parent !== undefined) - Number(b.item.parent !== undefined) ||
      b.item.width - a.item.width || a.index - b.index);
  for (const { item, index } of order) {
    if (result[index]) continue;
    const angle = (index + .55) * angleStep + (item.folder ? .45 : 1.78);
    const reach = (item.folder ? .63 : .84) - (index % 5) * .052;
    const parent = item.parent === undefined ? undefined : result[item.parent];
    const target = parent ? {
      x: parent.x,
      y: parent.y + (parent.y <= center.y ? 42 : -42),
    } : {
      x: center.x + Math.cos(angle) * width * .46 * reach,
      y: center.y + Math.sin(angle) * height * .46 * reach,
    };
    let best: MapPlacement | undefined;
    let distance = Infinity;
    for (const point of candidates) {
      const dx = point.x - anchor.x, dy = point.y - anchor.y;
      if (dx * dx + dy * dy < 42 ** 2) continue;
      for (const left of [false, true]) {
        const placement = footprint(point.x, point.y, item, left);
        const area = placement.area;
        if (!inside(placement)) continue;
        const score = Math.hypot(point.x - target.x, point.y - target.y) +
          Math.abs(area.x + area.width / 2 - target.x) * .21 + (left === (dx > 0) ? 5 : 0);
        if (score >= distance || !free(placement)) continue;
        distance = score;
        best = placement;
      }
    }
    if (best) {
      result[index] = best;
      placed.push(best);
    } else outside.push(index);
  }

  // The initial camera shows the region; additional labels remain reachable by moving the map.
  let overflowY = overflowTop + 20;
  for (const index of outside) {
    const item = items[index]!;
    const left = index % 2 === 0 && item.width + 23 < width / 2;
    const column = left ? center.x : Math.max(x + 14, Math.min(center.x, x + width - item.width - 14));
    const placement = footprint(column, overflowY + Math.max(12, item.height / 2 + 2), item, left);
    result[index] = placement;
    overflowY += placement.area.height + 6;
  }
  return [anchor, ...result];
}
