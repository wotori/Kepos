import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { catalog, library } from '../../qwen-runner/library.mjs'
import { llamaDescriptor } from '../../qwen-runner/local.mjs'
import { checkCatalogBinary, scanLocal } from '../../qwen-runner/kepos/local-catalog.mjs'
import { CoreTransportError } from '../../qwen-runner/kepos/core-wire.mjs'

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kepos-models-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('standalone catalog accepts only bounded explicit operations, never an address or release', async () => {
  checkCatalogBinary()
  const file = fileURLToPath(new URL('../target/release/kepos-catalog', import.meta.url))
  for (const input of [
    { type: 'discover', url: 'other' },
    { type: 'release' },
    { type: 'scan', roots: ['relative'] },
    { type: 'scan', roots: ['/'] },
    { type: 'scan', roots: ['/tmp/../'] },
    { type: 'scan', roots: Array(17).fill('/tmp') },
    'x'.repeat(131072),
  ]) {
    const res = spawnSync(file, ['stdio'], {
      input: JSON.stringify(input),
      env: {},
      timeout: 5000,
      encoding: 'utf8',
    })
    assert.equal(res.status, 1)
    assert.equal(res.stdout + res.stderr, '')
  }
  await assert.rejects(scanLocal(['relative']), CoreTransportError)
})

test('native GGUF scan preserves paths, hashes, split names, owner selections and LoRA profile', async (t) => {
  const dir = folder(t)
  const root = join(dir, '模型 и тест')
  const outside = join(dir, 'outside')
  for (const path of [root, join(root, '.hidden'), outside]) mkdirSync(path)
  for (const path of [
    'Пример 🌳-00001-of-00002.GGUF',
    'Пример 🌳-00002-of-00002.GGUF',
    'adapter.gguf',
    'mmproj.gguf',
    'x-LoRA.gguf',
    'vocab.gguf',
    'projector.gguf',
    'x.gguf.part',
    '.hidden/y.gguf',
    '.hidden.gguf',
  ])
    writeFileSync(join(root, path), 'GGUFtext')
  writeFileSync(join(root, 'bad.gguf'), 'gguf')
  writeFileSync(join(outside, 'other.gguf'), 'GGUF')
  symlinkSync(outside, join(root, 'link'))
  symlinkSync(join(outside, 'other.gguf'), join(root, 'link.gguf'))
  const roots = [root, join(dir, 'missing')]
  const expected = await catalog(roots)
  assert.equal(expected.models.length, 1)
  assert.deepEqual(await scanLocal(roots), expected)
  const [selected] = expected.models
  const launcher = join(dir, 'start.command')
  writeFileSync(launcher, '#!/bin/zsh\nllama-server --model "' + selected.path + '" --lora extras\n')
  const lib = library(dir, launcher, { scan: scanLocal, launch: () => assert.fail() })
  assert.deepEqual((await lib.settings(roots)).models, expected.models)
  assert.deepEqual(await lib.options([]), [
    { id: 'gguf:' + selected.id, name: 'GGUF · Пример 🌳 + LoRA', load: selected.id },
  ])
  const active = llamaDescriptor('kepos-' + selected.id + '-' + selected.name)
  assert.deepEqual(await lib.options([active]), [active])
  rmSync(selected.path)
  await assert.rejects(lib.start(selected.id), /model/)
  assert.deepEqual(await lib.options([]), [
    { id: 'launcher', load: 'launcher', name: 'Qwen · start.command' },
  ])
})

test('configured root aliases retain their own paths, overlapping roots deduplicate and discovery is bounded', async (t) => {
  const dir = folder(t)
  const root = join(dir, 'root'),
    alias = join(dir, 'alias')
  const child = join(root, '1', '2', '3', '4', '5')
  mkdirSync(join(child, '6'), { recursive: true })
  symlinkSync(root, alias)
  writeFileSync(join(child, 'yes.gguf'), 'GGUF')
  writeFileSync(join(child, '6', 'no.gguf'), 'GGUF')
  const files = await scanLocal([alias])
  assert.equal(files.models.length, 1)
  assert.equal(files.models[0].path, join(alias, '1', '2', '3', '4', '5', 'yes.gguf'))
  assert.equal((await scanLocal([root, root])).models.length, 1)
  for (let i = 0; i < 152; i++) writeFileSync(join(root, i + '.gguf'), 'GGUF')
  const many = await scanLocal([root])
  assert.equal(many.models.length, 150)
  assert.equal(many.limited, true)
})

test('legacy server aliases and UTF-16 boundaries produce stable, displayable names', () => {
  assert.equal(
    llamaDescriptor('/m/模型/Тест 🌱-00001-of-00002.gguf').id,
    'llama:b5d8613be9e04e8ff2bf1d3e:Тест 🌱',
  )
  assert.equal(
    llamaDescriptor('kepos-1234567890abcdefabcdef01-Qwen 4').id,
    'llama:43f5770da5d30cc481bad206:Qwen 4',
  )
  assert.equal(llamaDescriptor('a'.repeat(124) + '🌳.gguf').name, 'llama.cpp · ' + 'a'.repeat(124))
})
