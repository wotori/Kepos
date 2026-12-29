// The controller can request only an index in the owner's approved array.
// The host validates every member together after each repair. A clean EOF
// is required before a frozen preview can be returned for owner approval.
import { withController } from './core-task.mjs'
import { beginReview } from './core-workflow.mjs'
import { CoreTransportError } from './core-transport.mjs'
import { SetDiagnostic } from './file-set-checks.mjs'
import { FileError } from './workspace.mjs'

export function stageNativeSet({ budget, names, agent, bind, retries, draft, inspect }) {
  return withController(budget, async (work, request) => {
    const count = names.length
    const flow = await beginReview(request, count, agent)
    work.check()
    const rows = bind()
    if (rows.length !== count || names.some((name, i) => rows[i]?.name !== name))
      throw new CoreTransportError()
    await flow.observe('bind_set', { kind: 'set_bound', count })

    // Only opaque revision numbers cross the workflow boundary. Reuse an ID
    // for equal text, even when a repair reverted a change several steps ago.
    const drafts = names.map(() => new Map())
    const versions = names.map(() => 0)
    const rejected = new Map()
    let next = 0,
      repairs = 0,
      failed
    for (;;) {
      work.check()
      const step = flow.step
      if (step?.draft_member) {
        const { index, repair } = step.draft_member
        if (
          Object.keys(step).length !== 1 ||
          repair !== !!failed ||
          !Number.isInteger(index) ||
          index < 0 ||
          index >= count ||
          (repair ? names[index] !== failed.file || repairs >= retries : index !== next)
        )
          throw new CoreTransportError()
        await draft(rows[index], failed?.message, work)
        work.check()
        const text = rows[index].after
        if (typeof text !== 'string') throw new CoreTransportError()
        const ids = drafts[index]
        if (!ids.has(text)) ids.set(text, ids.size + 1)
        const revision = ids.get(text)
        versions[index] = revision
        if (repair) repairs++
        else next++
        failed = undefined
        await flow.observe(step, { kind: 'member_ready', index, revision })
        const prior = rejected.get(versions.join(','))
        if (prior) {
          flow.finish('repeated', repairs)
          throw new FileError(
            prior.message + ' Модель повторила уже проверенный набор файлов. Исправление остановлено.',
          )
        }
        continue
      }
      flow.requireStep('verify_set')
      if (failed || next !== count) throw new CoreTransportError()
      let checks
      try {
        checks = await inspect()
      } catch (error) {
        work.check()
        if (!(error instanceof SetDiagnostic)) throw error
        const index = names.indexOf(error.file)
        if (index < 0) throw new CoreTransportError()
        failed = error
        rejected.set(versions.join(','), error)
        await flow.observe('verify_set', { kind: 'set_failed', index })
        if (repairs >= retries) {
          flow.finish('exhausted', repairs)
          throw error
        }
        continue
      }
      work.check()
      await flow.observe('verify_set', { kind: 'set_passed' })
      flow.finish('ready', repairs)
      return checks
    }
  })
}
