// node --test scripts/product-folder.test.mjs
// The steps that look for a product's folder on a checkout of the branch hold no code of this repository, so each has
// its own lines (PMC-7494): they are run here as the workflows have them, on both layouts of atex-products/mytype.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { environmentFiles } from './names.mjs'

const WORKFLOWS = join(dirname(fileURLToPath(import.meta.url)), '..', '.github', 'workflows')

// The `run: |` block of the step named exactly `step`, never of another: the text of the step ends where the next starts
const runOf = (workflow, step) => {
  const steps = readFileSync(join(WORKFLOWS, workflow), 'utf8').split(/^ {6}(?=- )/m)
  const [text, ...others] = steps.filter((lines) => lines.startsWith(`- name: ${step}\n`))
  assert.ok(text && others.length === 0, `${workflow} has one step named ${step}`)
  const block = text.match(/^ {8}run: \|\n((?: {10}.*\n?|\n)+)/m)
  assert.ok(block, `${step} of ${workflow} has a run block`)
  return block[1].replace(/^ {10}/gm, '')
}

// Runs a step as GitHub does (bash -e) in a checkout with `files`; `node` only prints its arguments
const run = (script, files, env = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'product-folder-'))
  for (const [file, text] of Object.entries({ 'bin/node': '#!/bin/bash\necho "$@"\n', ...files })) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  chmodSync(join(dir, 'bin/node'), 0o755)
  const output = join(dir, 'output')
  writeFileSync(output, '')
  const { status, stdout } = spawnSync('bash', ['-e', '-c', script], {
    cwd: dir,
    encoding: 'utf8',
    env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, GITHUB_OUTPUT: output, GITHUB_ENV: output, ...env },
  })
  return { status, stdout, output: readFileSync(output, 'utf8') }
}

// Kayak moved and the portal not yet, then both; an older branch has both in apps/
const LAYOUTS = [
  { kayak: 'apps', contributor: 'apps' },
  { kayak: 'subscription', contributor: 'apps' },
  { kayak: 'subscription', contributor: 'content' },
]
const checkout = (layout) =>
  Object.fromEntries(Object.entries(layout).map(([product, folder]) => [`${folder}/${product}/package.json`, '{}']))
const cases = LAYOUTS.flatMap((layout) => Object.entries(layout).map(([product, folder]) => ({ layout, product, folder })))

for (const [workflow, step, script] of [
  ['install-product.yml', 'Install', 'install.mjs'],
  ['destroy-product.yml', 'Destroy', 'destroy.mjs'],
]) {
  describe(workflow, () => {
    it('hands the script the environment file in the folder the product is in on the branch', () => {
      for (const { layout, product, folder } of cases) {
        const env = { PRODUCT: product, ENVIRONMENT: `${product}-test` }
        const { status, stdout } = run(runOf(workflow, step), checkout(layout), env)
        const file = `${folder}/${product}/deploy/${product}-test.env`
        assert.deepEqual([status, stdout], [0, `shared/build/scripts/products/${script} ${file}\n`])
        assert.ok(environmentFiles(product, `${product}-test`).includes(file))
      }
    })
  })
}

describe('product-pipeline.yml', () => {
  const read = (files, env) => run(runOf('product-pipeline.yml', 'Read the environment'), files, env)

  it('reads the environment file in the folder the product is in on the branch', () => {
    for (const { layout, product, folder } of cases) {
      const file = `${folder}/${product}/deploy/${product}-dev.env`
      const env = { PRODUCT: product, ENVIRONMENT: `${product}-dev`, PUSH: 'true' }
      const { status, output } = read({ ...checkout(layout), [file]: 'TARGET=convox\n' }, env)
      assert.deepEqual([status, output], [0, `file=${file}\ntarget=convox\n`])
    }
  })

  it('ends a push of a product with no environment, and fails one whose environment is missing', () => {
    const env = { PRODUCT: 'kayak', ENVIRONMENT: 'kayak-dev', PUSH: 'true' }
    const files = checkout({ kayak: 'subscription' })
    const none = read(files, env)
    assert.deepEqual([none.status, none.output], [0, ''])
    assert.match(none.stdout, /no environment yet \(subscription\/kayak\/deploy\/\)/)

    const missing = read({ ...files, 'subscription/kayak/deploy/kayak-other.env': 'TARGET=convox\n' }, env)
    assert.equal(missing.status, 1)
    assert.match(missing.stdout, /subscription\/kayak\/deploy\/kayak-dev.env does not exist/)
  })
})

describe('contributor-e2e.yml', () => {
  it('finds the portal in the folder it is in on the commit', () => {
    for (const folder of ['apps', 'content']) {
      const { output } = run(runOf('contributor-e2e.yml', 'folder of the portal'), checkout({ contributor: folder }))
      assert.equal(output, `PORTAL=${folder}/contributor\n`)
    }
  })
})
