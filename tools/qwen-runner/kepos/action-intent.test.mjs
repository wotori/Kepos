import { test } from 'node:test'
import { actionIntent } from './action-intent.mjs'
import { instructionCases } from './action-intent.cases.mjs'

instructionCases(test, actionIntent)
