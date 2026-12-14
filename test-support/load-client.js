import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/** Load the real browser factory without rendering a component. */
export function loadClientModule() {
  let registration
  runInNewContext(clientSource, {
    window: { __ModuleLoader__: { load: (module) => { registration = module } } },
  }, { filename: 'client.js' })
  assert.equal(registration?.id, 'dsh-plugin-system-status')
  return registration.factory((id) => {
    assert.equal(id, 'react')
    return {}
  })
}
