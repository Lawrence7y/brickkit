// A coupled hinge shares one angle. The physical bearings can be on different lines.
const vec = a => Array.isArray(a) && a.length === 3 && a.every(Number.isFinite);
function validTravel(range, travel) {
  if (!Array.isArray(range) || !Array.isArray(travel) || travel.length < 2) return false;
  const inside = n => Number.isFinite(n) && n >= range[0] && n <= range[1];
  if (!Array.isArray(travel[0])) return travel.length === 2 && travel.every(inside) && travel[0] < travel[1];
  return travel.every((pair, i) => Array.isArray(pair) && pair.length === 2 && pair.every(inside) &&
    (!i || (pair[0] > travel[i - 1][0] && pair[1] >= travel[i - 1][1]))) &&
    travel[0][1] === range[0] && travel.at(-1)[1] === range[1];
}

export function validGroupAxes(m) {
  if (m.groupAxes === undefined) return true;
  if (m.type !== 'hinge' || !Array.isArray(m.groups) || !m.groups.length ||
      !Array.isArray(m.groupAxes) || m.groupAxes.length !== m.groups.length) return false;
  const members = new Set();
  for (const [i, group] of m.groups.entries()) {
    const a = m.groupAxes[i];
    if (!Array.isArray(group) || !group.length || !vec(a?.pivot) || !vec(a.axis) ||
        !a.axis.some(v => Math.abs(v) > 1e-9)) return false;
    if (a.travel !== undefined && !validTravel(m.range, a.travel)) return false;
    for (const id of group) {
      if (members.has(id)) return false;
      members.add(id);
    }
  }
  return Array.isArray(m.parts) && members.size === m.parts.length && m.parts.every(id => members.has(id));
}

export function axisForPart(m, id) {
  if (m.type !== 'hinge' || !Array.isArray(m.groupAxes) || !Array.isArray(m.groups)) return m;
  const a = m.groupAxes[m.groups.findIndex(g => Array.isArray(g) && g.includes(id))];
  return vec(a?.pivot) && vec(a.axis) ? a : m;
}

export function jointForPart(m, id) {
  const a = axisForPart(m, id);
  return a === m ? m : { ...m, pivot: a.pivot, axis: a.axis, travel: a.travel };
}

// A group's optional interval is in shared slider units, not in wall-clock time.
export function groupAngle(range, travel, value) {
  if (!travel) return value;
  if (Array.isArray(travel[0])) {
    if (!validTravel(range, travel)) return value;
    if (value <= travel[0][0]) return range[0];
    for (let i = 1; i < travel.length; i++) {
      const [end, to] = travel[i];
      if (value > end) continue;
      const [start, from] = travel[i - 1];
      return from + (to - from) * ((value - start) / (end - start));
    }
    return range[1];
  }
  const t = Math.min(1, Math.max(0, (value - travel[0]) / (travel[1] - travel[0])));
  return range[0] + (range[1] - range[0]) * t;
}
