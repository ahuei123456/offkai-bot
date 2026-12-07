import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { NextRequest } from 'next/server.js'
// @ts-expect-error TS5097: explicit .ts extension is required by Node's native TypeScript runner.
import { compileRoutes } from '../../tests/helpers.ts'

const uid = '191524132624531458'

function request(url: string, body: unknown) {
  return new NextRequest(`http://localhost${url}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

test('admin removal route requires and forwards displayed registration identity and preserves bot conflicts', async () => {
  const modules = compileRoutes({ prefix: '.removal-route-', includeLib: false })
  const previousFetch = globalThis.fetch
  const previousKey = process.env.ADMIN_KEY
  const previousUrl = process.env.BOT_ADMIN_URL
  process.env.ADMIN_KEY = 'synthetic-test-key'
  process.env.BOT_ADMIN_URL = 'http://synthetic-bot'
  try {
    const route = await import(pathToFileURL(path.join(modules, 'api/registration/remove/route.js')).href)
    const calls: unknown[] = []
    globalThis.fetch = async (_url, options) => {
      calls.push(JSON.parse(options!.body as string))
      return Response.json({ error: 'registration_changed', removed: false }, { status: 409 })
    }
    const body = { event_name: 'Default event', user_id: uid }
    const url = '/api/registration/remove?key=synthetic-test-key'
    assert.equal((await route.POST(request(url, body))).status, 400)
    assert.equal((await route.POST(request(url, { ...body, registration_timestamp: 'bad' }))).status, 400)
    assert.deepEqual(calls, [])
    const response = await route.POST(request(url, { ...body, registration_timestamp: '2026-10-09T09:00:00+09:00' }))
    assert.equal(response.status, 409)
    assert.deepEqual(await response.json(), { error: 'registration_changed', removed: false })
    assert.deepEqual(calls, [{ ...body, registration_timestamp: '2026-10-09T00:00:00.000Z' }])
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.ADMIN_KEY; else process.env.ADMIN_KEY = previousKey
    if (previousUrl === undefined) delete process.env.BOT_ADMIN_URL; else process.env.BOT_ADMIN_URL = previousUrl
    fs.rmSync(modules, { recursive: true, force: true })
  }
})

test('actual removal confirmation targets the displayed signup and shows changed-registration feedback', async () => {
  const dir = fs.mkdtempSync(path.join(process.cwd(), 'node_modules', '.removal-control-test-'))
  const previousWindow = globalThis.window
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}')
    fs.writeFileSync(path.join(dir, 'react.js'), `const states=[];let index=0;
      export function begin(){index=0;}
      export function useState(initial){const key=index++;if(!(key in states))states[key]=initial;
        return [states[key],value=>states[key]=value];}`)
    fs.writeFileSync(path.join(dir, 'i18n.js'), `export function useT(){return {t:{removeUser:'Remove',
      confirmRemove:name=>'Remove '+name,removalRegistrationChanged:'Registration changed',
      removalNotStarted:'Not removed',removalError:'Unconfirmed'}};}`)
    const code = ts.transpileModule(fs.readFileSync('app/components/admin/RemoveRegistration.tsx', 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    }).outputText.replaceAll("from 'react'", "from './react.js'").replaceAll("from '../../lib/i18n'", "from './i18n.js'")
    fs.writeFileSync(path.join(dir, 'control.js'), code)
    const { begin } = await import(pathToFileURL(path.join(dir, 'react.js')).href)
    const { RemoveRegistration } = await import(pathToFileURL(path.join(dir, 'control.js')).href)
    const attendee = { user_id: uid, username: 'Original signup',
      registration_timestamp: '2026-10-01T00:00:00.000Z' }
    const calls: unknown[] = []
    let confirm = false
    globalThis.window = { confirm: () => confirm } as unknown as Window & typeof globalThis
    const render = () => { begin(); return RemoveRegistration({ attendee,
      onRemove: async (...args: unknown[]) => { calls.push(args); throw new Error('registration_changed') } }) }
    let tree = render()
    const click = tree.props.children[0].props.onClick
    await click()
    assert.deepEqual(calls, [])
    confirm = true
    await click()
    assert.deepEqual(calls, [[attendee.user_id, attendee.registration_timestamp]])
    tree = render()
    assert.equal(tree.props.children[1].props.role, 'alert')
    assert.equal(tree.props.children[1].props.children, 'Registration changed')
    assert.equal(tree.props.children[0].props.disabled, false)
  } finally {
    if (previousWindow === undefined) delete (globalThis as { window?: Window }).window; else globalThis.window = previousWindow
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
