// The controller can request only an index in the owner's approved array.
// The host validates every member together after each repair. A clean EOF
// is required before a frozen preview can be returned for owner approval.
import { withController } from './core-task.mjs'
import { CoreTransportError } from './core-transport.mjs'
import { SetDiagnostic } from './file-set-checks.mjs'

export function stageNativeSet({ budget, rows, retries, draft, inspect }) {
  return withController(budget, async (work, request) => {
    let state = await request({ type: 'begin_set', count: rows.length, max_repairs: retries })
    let next = 0,
      repairs = 0,
      failed
    for (;;) {
      work.check()
      if (state.type === 'draft_member') {
        const { index, repair } = state
        if (
          repair !== !!failed ||
          !Number.isInteger(index) ||
          index < 0 ||
          index >= rows.length ||
          (repair ? rows[index].name !== failed.file || repairs >= retries : index !== next)
        )
          throw new CoreTransportError()
        await draft(rows[index], failed?.message, work)
        if (repair) repairs++
        else next++
        failed = undefined
        state = await request({ type: 'member_ready', index })
        continue
      }
      if (state.type !== 'check_set' || failed || next !== rows.length) throw new CoreTransportError()
      let checks
      try {
        checks = await inspect()
      } catch (error) {
        work.check()
        if (!(error instanceof SetDiagnostic)) throw error
        const index = rows.findIndex((row) => row.name === error.file)
        if (index < 0) throw new CoreTransportError()
        failed = error
        state = await request({ type: 'set_failed', index })
        if (state.type === 'set_stopped') throw error
        continue
      }
      work.check()
      const done = await request({ type: 'set_passed' })
      if (done.type !== 'preview_ready') throw new CoreTransportError()
      return checks
    }
  })
}
