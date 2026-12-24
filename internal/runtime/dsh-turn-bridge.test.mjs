import assert from 'node:assert/strict'
import test from 'node:test'
import { installSessionPermissions } from './dsh-turn-bridge.mjs'

test('DSH applies the preset after initialization and rejects an ineffective switch', () => {
  process.env.DSH_PERMISSION_MODE = 'danger-full-access'
  const listeners = [({ agent }) => { agent.session.mode = 'workspace-write' }]
  const ctx = {
    on(event, listener, options) {
      if (event === 'agent/created') listeners[options?.prepend ? 'unshift' : 'push'](listener)
    },
    permissionPresets: { set(session, mode) { session.mode = mode } },
    sandboxPolicy: { resolve({ session }) { return { mode: session.mode } } },
  }
  installSessionPermissions(ctx)
  const session = {}
  const resume = () => listeners.forEach(listener => listener({ agent: { session } }))
  resume()
  assert.equal(session.mode, 'danger-full-access')
  ctx.permissionPresets.set = () => {}
  assert.throws(resume)
  delete ctx.permissionPresets
  assert.throws(resume)
})
