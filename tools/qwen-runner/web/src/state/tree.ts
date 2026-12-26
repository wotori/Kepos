export function byParent<T extends { parent: string }>(rows: T[]) {
  const index = new Map<string, T[]>()
  for (const row of rows) {
    const group = index.get(row.parent)
    if (group) group.push(row)
    else index.set(row.parent, [row])
  }
  return index
}
