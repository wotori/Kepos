export class ProjectError extends Error {}

export function validateProjects(rows) {
  if (
    !Array.isArray(rows) ||
    rows.some(
      (r) =>
        !r ||
        typeof r.id !== 'string' ||
        !r.id ||
        typeof r.name !== 'string' ||
        !r.name.trim() ||
        r.name.length > 80,
    ) ||
    new Set(rows.map((r) => r.id)).size !== rows.length
  )
    throw Error('projects')
  return rows
}

// Projects are private filing information, never part of the model context or tree document.
// A missing project ID means the conversation belongs in the general history.
export function projectCatalog(storage, uuid, load, save, saveEdit = undefined) {
  let memory = []
  const read = () => (storage ? storage.read() : memory)
  const write = (rows) => {
    if (storage) storage.write(rows)
    else memory = rows
  }
  const list = () => validateProjects(read())
  function requireProject(id, rows = list()) {
    if (!rows.some((row) => row.id === id)) throw new ProjectError('Проект не найден. Обновите историю.')
  }
  /** @param {{action:string,id?:string,name?:string,chat?:string}} change */
  function change({ action, id, name, chat }) {
    const rows = list()
    if (action === 'move') {
      if (id !== '') requireProject(id, rows)
      const data = load(chat)
      if (id) data.project = id
      else delete data.project
      if (saveEdit) saveEdit(data, { type: 'project', project: id }, Date.now())
      else save(data)
      return {}
    }
    if (action === 'remove') {
      requireProject(id, rows)
      // Never rewrite or remove a folder's conversations. Old IDs are not reused.
      write(rows.filter((row) => row.id !== id))
      return {}
    }
    if (action !== 'create' && action !== 'rename') throw Error('action')
    if (typeof name !== 'string') throw Error('name')
    const title = name.trim().replace(/\s+/gu, ' ')
    if (!title || title.length > 80) throw new ProjectError('Укажите название до 80 символов.')
    if (action === 'rename') requireProject(id, rows)
    else id = uuid()
    if (rows.some((r) => r.id !== id && r.name.toLowerCase() === title.toLowerCase()))
      throw new ProjectError('Проект с таким названием уже есть.')
    const project = { id, name: title }
    write(action === 'create' ? [project, ...rows] : rows.map((r) => (r.id === id ? project : r)))
    return { project }
  }
  return { read, list, change, requireProject }
}
