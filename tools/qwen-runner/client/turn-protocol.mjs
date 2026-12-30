// Local owner protocol. Shared by the HTTP boundary and browser, with no
// model, filesystem or session dependencies. A selection is a request only.
import { checkDurations, editProfiles, draftProfiles, maxRepairs } from './strategy-settings.mjs'

export const turnProtocol = 1

/**
 * @typedef {{
 *   mode:'chat'
 * } | {
 *   mode:'agent', strategy:'once'|'repair', maxRepairs:number, checkSeconds:number,
 *   editProfile?:'classic-v1'|'precise-v1'|'memory-v1'|'plan-v1', draftProfile?:'classic-v1'|'compact-v1', target?:{name:string, version:string}
 * }} Selection
 * @typedef {{
 *   mode:'chat'|'agent', outcome:'completed'|'needs_input'|'failed',
 *   operation?:'create'|'edit'|'run'|'list'|'files'|'inspect'|'answer'|'read_file'|'site', check?:'passed'|'failed'|'skipped'|'unavailable'
 * }} Execution
 */

const only = (row, fields) =>
  row !== null &&
  typeof row === 'object' &&
  !Array.isArray(row) &&
  Object.keys(row).every((key) => fields.includes(key))
const text = (value, limit) => typeof value === 'string' && value.length <= limit && !!value.trim()
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/

/** @param {unknown} value @returns {value is Execution} */
export function isExecution(value) {
  if (!only(value, ['mode', 'outcome', 'operation', 'check'])) return false
  const { mode, outcome, operation, check } = value
  if (mode === 'chat') return outcome === 'completed' && operation === undefined && check === undefined
  if (outcome === 'completed' && (check === 'failed' || (check === 'unavailable' && operation !== 'create')))
    return false
  if (operation === 'run' && check === 'skipped') return false
  return (
    mode === 'agent' &&
    ['completed', 'needs_input', 'failed'].includes(outcome) &&
    (operation === undefined
      ? outcome !== 'completed'
      : ['create', 'edit', 'run', 'list', 'files', 'inspect', 'answer', 'read_file', 'site'].includes(operation)) &&
    (check === undefined ||
      (!!operation &&
        operation !== 'list' &&
        operation !== 'inspect' &&
        operation !== 'answer' &&
        operation !== 'read_file' &&
        operation !== 'site' &&
        ['passed', 'failed', 'skipped', 'unavailable'].includes(check)))
  )
}

function validSelection(row) {
  if (row?.mode === 'chat') return only(row, ['mode'])
  if (!only(row, ['mode', 'strategy', 'maxRepairs', 'checkSeconds', 'editProfile', 'draftProfile', 'target']))
    return false
  const { mode, strategy, maxRepairs: count, checkSeconds, target } = row
  if (
    mode !== 'agent' ||
    (row.editProfile !== undefined && (strategy !== 'repair' || !editProfiles.includes(row.editProfile))) ||
    (row.draftProfile !== undefined && !draftProfiles.includes(row.draftProfile)) ||
    (strategy !== 'once' && strategy !== 'repair') ||
    !Number.isInteger(count) ||
    count < 1 ||
    count > maxRepairs ||
    !checkDurations.includes(checkSeconds)
  )
    return false
  return (
    target === undefined ||
    (only(target, ['name', 'version']) &&
      text(target.name, 512) &&
      typeof target.version === 'string' &&
      /^[a-f0-9]{64}$/.test(target.version))
  )
}

// Reply length and power are also checked by their existing policy validators
// before entering the model slot. This endpoint never accepts legacy file fields.
export function validTurn(data, profiles = true) {
  if (
    !only(data, [
      'protocol',
      'requestId',
      'id',
      'branch',
      'question',
      'model',
      'thinking',
      'selection',
      'replyLength',
      'power',
      'project',
      'allowMultiple',
    ])
  )
    return false
  const { protocol, requestId, id, branch, project, question, model, thinking, selection, allowMultiple } =
    data
  return (
    protocol === turnProtocol &&
    typeof requestId === 'string' &&
    uuid.test(requestId) &&
    typeof id === 'string' &&
    (id ? /^[a-f0-9-]{36}$/.test(id) : branch === 'root') &&
    typeof branch === 'string' &&
    /^[\w-]{1,80}$/.test(branch) &&
    (project === undefined || (!id && text(project, 128))) &&
    text(question, 8000) &&
    text(model, 170) &&
    typeof thinking === 'boolean' &&
    (allowMultiple === undefined || typeof allowMultiple === 'boolean') &&
    validSelection(selection) &&
    (profiles || (selection.editProfile === undefined && selection.draftProfile === undefined))
  )
}
