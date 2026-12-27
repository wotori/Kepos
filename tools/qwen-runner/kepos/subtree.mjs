// Forks made from inherited text live under their folder in the sidebar.
// The confirmation and the deletion must follow the same hierarchy.
/** @param {{id:string, parent:string, folder?:string}[]} rows @param {string} id */
export function subtreeIds(rows, id) {
  const removed = new Set([id])
  // Parents precede their descendants in saved and imported conversations.
  for (const row of rows) if (removed.has(row.folder ?? row.parent)) removed.add(row.id)
  return removed
}
