// Host-owned tools, selected only after the permission check in candidate().
// A strategy can prepare a result but has no authority to publish it. The
// runtime journals the proposed change, rechecks branch freshness and calls
// publish synchronously within that guard. Read-only tools expose no change.
/**
 * @typedef {{id:string, branch:string}} Destination
 * @typedef {{name:string, before:string|null, after:string}} Publication
 * @typedef {{text:string, activeFile?:{name:string,version:string,command?:string}}} Receipt
 * @typedef {{publish:(target:Destination)=>Receipt, publication?:Publication}} Prepared
 * @typedef {(context:object)=>Prepared|Promise<Prepared>} Prepare
 * @typedef {Readonly<{description:string,prepare:Prepare}>} Tool
 */

/** @param {{program:Prepare, listFiles:Prepare}} handlers */
export function localTools({ program, listFiles }) {
  const define = (description, prepare) => Object.freeze({ description, prepare })
  return Object.freeze({
    create: define('Создать новый файл с программой или документом. Не заменять существующий файл.', program),
    edit: define('Прочитать текущую версию файла и сохранить исправления.', program),
    run: define('Только проверить запуск существующего файла, не менять его.', program),
    list: define('Перечислить файлы текущей ветки.', listFiles),
  })
}
