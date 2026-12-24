import { distanceMeters } from './mapsParser';

export interface IPoint { lat: number; lng: number }
export interface ICell extends IPoint { radius: number }
/** GeoJSON MultiPolygon coordinates: polygons > rings > [lng, lat]. */
export type Area = number[][][][];

const MAX_CELLS = 60;

export function insideArea(area: Area, { lat, lng }: IPoint): boolean {
  return area.some((rings) => {
    let inside = false;
    // Even-odd over all rings, so holes subtract themselves.
    for (const ring of rings) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i];
        const [xj, yj] = ring[j];
        if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
      }
    }
    return inside;
  });
}

/** Radius that reaches every corner of the outline from `centre`. */
export function areaRadius(area: Area, centre: IPoint): number {
  let max = 0;
  for (const [lng, lat] of area.flat(2)) max = Math.max(max, distanceMeters(centre.lat, centre.lng, lat, lng));
  return Math.ceil(max);
}

/**
 * Splits an area into overlapping circles. One Maps search returns at most
 * ~120 places however wide it looks, so a district needs many small ones.
 * Nearest the centre first: that is where most venues are.
 */
export function planCells(centre: IPoint, radius: number, area?: Area): ICell[] {
  if (radius <= 2000) return [{ ...centre, radius }];

  for (let size = Math.min(2500, Math.max(1500, radius / 3)); ; size *= 1.2) {
    const dLat = (size * 1.5) / 111_320;
    const dLng = (size * Math.sqrt(3)) / (111_320 * Math.cos((centre.lat * Math.PI) / 180));
    const span = Math.ceil(radius / (size * 1.5)) + 1;
    const cells: Array<ICell & { away: number }> = [];

    for (let row = -span; row <= span; row++) {
      for (let col = -span; col <= span; col++) {
        const point = {
          lat: centre.lat + row * dLat,
          lng: centre.lng + (col + (row % 2 ? 0.5 : 0)) * dLng,
        };
        const away = distanceMeters(centre.lat, centre.lng, point.lat, point.lng);
        if (away > radius || (away > 1 && area && !insideArea(area, point))) continue;
        cells.push({ ...point, radius: Math.round(size), away });
      }
    }
    if (cells.length <= MAX_CELLS) {
      return cells.sort((a, b) => a.away - b.away).map(({ away: _away, ...cell }) => cell);
    }
  }
}
