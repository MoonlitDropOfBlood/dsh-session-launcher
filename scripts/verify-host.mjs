/**
 * Host-half smoke: drive the REAL index.js with a stub ctx and assert the
 * design contract — six tools, withoutInitiator boundary around creation and
 * delivery, the independence assertion, and the envelope policy. No DSH
 * installation is required; the live end-to-end runs after install_bundle.
 */
import { strict as assert } from 'node:assert'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG = path.resolve(HERE, '..')
const plugin = await import(pathToFileURL(path.join(PKG, 'index.js')).href)

const EXPECTED_TOOLS = [
  'session_launch', 'session_message', 'session_directory',
  'session_transcript', 'session_model_catalog', 'session_preset_catalog',
]

/** Build a stub ctx whose services record every call. */
function makeCtx(options = {}) {
  const calls = {
    withoutInitiator: 0,
    insideBoundary: 0,
    createInsideBoundary: false,
    promptInsideBoundary: false,
    create: [],
    prompt: [],
    select: [],
    rename: [],
    flush: 0,
    workspaceCreate: [],
  }
  const registered = new Map()
  const callerHeader = { id: 'session-caller', cwd: PKG, createdAt: 1 }
  const createdHeader = options.createdHeader ?? { id: 'session-new', cwd: PKG, createdAt: 2 }
  const agent = {
    id: createdHeader.id,
    session: { id: createdHeader.id, header: createdHeader },
    model: { select: (route) => { calls.select.push(route) } },
    status: 'idle',
  }
  const records = [
    { header: callerHeader },
    ...(options.extraRecords ?? []),
  ]
  const ctx = {
    tools: {
      register: (definition) => {
        assert.ok(!registered.has(definition.name), `duplicate tool ${definition.name}`)
        registered.set(definition.name, definition)
        return () => registered.delete(definition.name)
      },
    },
    agents: {
      // The real boundary is AsyncLocalStorage-backed and survives awaits;
      // model that with a counter held for the whole returned promise.
      withoutInitiator: (operation) => {
        calls.withoutInitiator += 1
        calls.insideBoundary += 1
        const result = operation()
        if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
          return result.finally(() => { calls.insideBoundary -= 1 })
        }
        calls.insideBoundary -= 1
        return result
      },
      get: (id) => (id === createdHeader.id ? agent : undefined),
    },
    sessionController: {
      create: async (request) => {
        calls.create.push(request)
        calls.createInsideBoundary = calls.insideBoundary > 0
        return { sessionId: createdHeader.id }
      },
      prompt: async (request) => {
        calls.prompt.push(request)
        calls.promptInsideBoundary = calls.insideBoundary > 0
        if (options.promptFails) throw new Error('admission unavailable')
        return { accepted: true }
      },
      modelCatalog: async () => options.catalog ?? {
        default: { provider: 'p1', model: 'm1', reasoningEffort: 'high' },
        groups: [{
          id: 'p1',
          models: [{ id: 'm1', name: 'Model One', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'high' } }],
        }],
      },
    },
    sessionQuery: {
      listSessions: async () => records,
      readSurface: async () => ({ events: [] }),
    },
    sessions: {
      list: () => [],
      flush: async () => { calls.flush += 1; return true },
    },
    get: (name) => {
      if (name === 'workspaceRegistry') {
        return {
          create: async (p) => { calls.workspaceCreate.push(p); return { id: 'ws-test' } },
          list: () => options.workspaces ?? [{ path: PKG, title: 'launcher' }],
          archivedSessionIds: options.archived ?? [],
          // DSH 0.4 shape: a Workspace carries no `path`; its main directory
          // comes from the environment registry, which throws for an unknown id.
          environments: {
            mainDirectory: (environmentId) => {
              if (environmentId !== 'env-main') throw new Error('EnvironmentUnknownError')
              return PKG
            },
          },
        }
      }
      if (name === 'sessionTitle') return { rename: (session, title) => { calls.rename.push(title); return { title } } }
      if (name === 'sessionProjections') {
        return {
          snapshot: (session, keys) => ({
            values: {
              permissions: { currentValue: 'agent-review' },
              ...(keys.includes('title') ? { title: '投影标题' } : {}),
            },
          }),
        }
      }
      if (name === 'approval') return { overrideOf: () => 'ask' }
      if (name === 'sessionProjectionCache') return undefined
      if (name === 'agentPresets') {
        return {
          defaultId: 'standard',
          list: async () => [{ id: 'standard', name: 'Standard' }, { id: 'minimal', name: 'Minimal' }],
        }
      }
      return undefined
    },
  }
  return { ctx, calls, registered, agent }
}

function makeExec(cwd = PKG) {
  return {
    agent: { session: { id: 'session-caller', header: { id: 'session-caller', cwd } } },
    signal: new AbortController().signal,
    callId: 'call_test',
  }
}

let passed = 0
function ok(label) { passed += 1; console.log(`  ok ${label}`) }

// 1. Registration surface.
{
  const { ctx, registered } = makeCtx()
  plugin.apply(ctx)
  assert.deepEqual([...registered.keys()].sort(), [...EXPECTED_TOOLS].sort())
  for (const definition of registered.values()) {
    assert.equal(definition.parameters.type, 'object')
    assert.ok(typeof definition.description === 'string' && definition.description.length > 0)
    assert.ok(definition.output?.schema, `${definition.name} output schema`)
    assert.equal(typeof definition.execute, 'function')
  }
  // DSH rejects schema.type 'json' etc. — a single bad tool schema fails the
  // WHOLE plugin activation. Guard every declared schema node's type.
  const ALLOWED = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])
  const walk = (node, where) => {
    if (node === null || typeof node !== 'object') return
    if (typeof node.type === 'string') assert.ok(ALLOWED.has(node.type), `${where}: bad schema.type "${node.type}"`)
    for (const child of Object.values(node.properties ?? {})) walk(child, where)
    if (node.items) walk(node.items, where)
  }
  for (const definition of registered.values()) {
    walk(definition.parameters, `${definition.name}.parameters`)
    walk(definition.output.schema, `${definition.name}.output.schema`)
  }
  ok('six tools registered with valid schemas')
}

// 2. Launch: boundary, verbatim body, independence evidence, workspace attach.
{
  const { ctx, calls, registered } = makeCtx()
  plugin.apply(ctx)
  const result = await registered.get('session_launch').execute(
    { message: '只做一件事：回复收到。', title: '测试会话' }, makeExec(),
  )
  assert.equal(calls.withoutInitiator, 1)
  assert.ok(calls.createInsideBoundary, 'create runs inside withoutInitiator')
  assert.ok(calls.promptInsideBoundary, 'prompt runs inside withoutInitiator')
  assert.equal(calls.create[0].workspaceId, 'ws-test')
  assert.deepEqual(calls.workspaceCreate, [PKG])
  assert.equal(calls.prompt[0].content[0].text, '只做一件事：回复收到。', 'default launch delivers verbatim')
  assert.ok(!calls.prompt[0].content[0].text.includes('来自会话'), 'no delegation envelope by default')
  assert.equal(result.independent, true)
  assert.equal(result.status, 'accepted')
  assert.equal(result.delivered, true)
  assert.equal(result.persisted, true)
  assert.equal(result.permissionPreset, 'agent-review')
  assert.equal(result.approvalPolicy, 'ask')
  assert.equal(result.title, '测试会话')
  assert.ok(result.requestId.startsWith('session-launch:call_test:'))
  assert.deepEqual(calls.rename, ['测试会话'])
  ok('launch: boundary + verbatim task + independence + workspace + receipt')
}

// 3. Independence assertion rejects a delegation lineage.
{
  const { ctx, registered } = makeCtx({ createdHeader: { id: 'session-new', cwd: PKG, origin: 'subagent', parentSession: 'session-caller' } })
  plugin.apply(ctx)
  await assert.rejects(
    registered.get('session_launch').execute({ message: 'x' }, makeExec()),
    /not independent/u,
  )
  ok('launch refuses a subagent-origin header')
}

// 4. reply:true adds only the return address, never a sender header.
{
  const { ctx, calls, registered } = makeCtx()
  plugin.apply(ctx)
  await registered.get('session_launch').execute({ message: '任务正文', reply: true }, makeExec())
  const text = calls.prompt[0].content[0].text
  assert.ok(text.startsWith('任务正文'), 'task stays first')
  assert.ok(text.includes('session_message'), 'return address names the reply tool')
  assert.ok(text.includes('session-caller'), 'return address carries the sender id')
  assert.ok(!text.includes('Message from session'), 'launch never adds the sender header')
  ok('reply launch appends return address only')
}

// 5. Message: sender envelope, boundary, subagent/self/archived refusals.
{
  const { ctx, calls, registered } = makeCtx({
    extraRecords: [
      { header: { id: 'session-peer', cwd: PKG, createdAt: 3 } },
      { header: { id: 'session-child', cwd: PKG, createdAt: 4, origin: 'subagent', parentSession: 'session-caller' } },
    ],
  })
  plugin.apply(ctx)
  const result = await registered.get('session_message').execute(
    { target: 'session-peer', message: '你好' }, makeExec(),
  )
  assert.equal(calls.withoutInitiator, 1)
  assert.ok(calls.promptInsideBoundary)
  assert.ok(calls.prompt[0].content[0].text.startsWith('[Message from session "session-caller" (session-caller)]'))
  assert.equal(result.status, 'accepted')
  assert.equal(result.delivered, true)
  assert.ok(result.requestId.startsWith('session-message:call_test:session-peer'))
  await assert.rejects(
    registered.get('session_message').execute({ target: 'session-child', message: 'x' }, makeExec()),
    /subagent/u,
  )
  await assert.rejects(
    registered.get('session_message').execute({ target: 'session-caller', message: 'x' }, makeExec()),
    /calling it/u,
  )
  ok('message: envelope + boundary + refusals')
}

// 6. Unknown route fails before anything is created, with the catalog attached.
{
  const { ctx, calls, registered } = makeCtx()
  plugin.apply(ctx)
  await assert.rejects(
    registered.get('session_launch').execute({ message: 'x', provider: 'nope', model: 'nada' }, makeExec()),
    /not in the model catalog/u,
  )
  assert.equal(calls.create.length, 0, 'a model miss costs nothing')
  ok('model miss costs nothing and names the catalog')
}

// 7. Preset spoken-name resolution and roster miss.
{
  const { ctx, calls, registered } = makeCtx()
  plugin.apply(ctx)
  const result = await registered.get('session_launch').execute({ message: 'x', agentPreset: 'Minimal' }, makeExec())
  assert.equal(result.preset, 'minimal')
  await assert.rejects(
    registered.get('session_launch').execute({ message: 'x', agentPreset: '不存在' }, makeExec()),
    /not in the preset roster/u,
  )
  assert.equal(calls.create.length, 1)
  ok('preset name resolves; miss costs nothing')
}

// 8. Prompt failure surfaces unknown with a retryable requestId.
{
  const { ctx, registered } = makeCtx({ promptFails: true })
  plugin.apply(ctx)
  const result = await registered.get('session_launch').execute({ message: 'x' }, makeExec())
  assert.equal(result.status, 'unknown')
  assert.equal(result.delivered, false)
  assert.equal(result.independent, true)
  assert.ok(typeof result.failure === 'string' && result.failure.length > 0, 'unknown carries a reason')
  assert.ok(result.requestId.startsWith('session-launch:'))
  ok('unknown delivery keeps the session, the retry id, and the reason')
}

// 9. Directory rows mark delegated/archived/running and exclude self.
{
  const { ctx, registered } = makeCtx({
    extraRecords: [
      { header: { id: 'session-child', cwd: PKG, createdAt: 4, origin: 'subagent' } },
    ],
    archived: ['session-child'],
  })
  plugin.apply(ctx)
  const result = await registered.get('session_directory').execute({}, makeExec())
  assert.ok(result.sessions.every(row => row.sessionId !== 'session-caller'))
  const child = result.sessions.find(row => row.sessionId === 'session-child')
  assert.equal(child.delegated, true)
  assert.equal(child.archived, true)
  ok('directory marks and self-exclusion')
}

// 10. Title read-back: an omitted title reports the projection's title.
{
  const { ctx, registered } = makeCtx()
  plugin.apply(ctx)
  const result = await registered.get('session_launch').execute({ message: 'x' }, makeExec())
  assert.equal(result.title, '投影标题')
  ok('omitted title reads back the projected title')
}

// 11. presentationMeta + status-branched result cards (the failure-state fix).
{
  const { ctx, registered } = makeCtx()
  plugin.apply(ctx)
  const launch = registered.get('session_launch')
  const message = registered.get('session_message')
  assert.equal(typeof launch.output.presentationMeta, 'function')
  assert.equal(typeof message.output.presentationMeta, 'function')
  const value = await launch.execute({ message: 'x', title: 'T' }, makeExec())
  const meta = launch.output.presentationMeta({}, value)
  assert.equal(meta.status, 'accepted')
  assert.equal(meta.sessionId, value.sessionId)
  assert.equal(meta.title, 'T')
  const accepted = launch.presentResult({ title: 'T' }, { isError: false, content: [], meta })
  assert.ok(accepted.title.includes('T'))
  const failed = launch.presentResult({}, {
    isError: false, content: [], meta: { ...meta, status: 'setup_failed', failure: 'model unavailable' },
  })
  assert.ok(/setup failed/iu.test(failed.title), 'setup_failed must not look accepted')
  assert.ok(failed.content[0].text.includes('model unavailable'))
  const unknown = launch.presentResult({}, {
    isError: false, content: [], meta: { ...meta, status: 'unknown', failure: 'admission failed' },
  })
  assert.ok(/unconfirmed/iu.test(unknown.title), 'unknown must not look accepted')
  assert.ok(unknown.content[0].text.includes(value.requestId))
  const msgUnknown = message.presentResult({ target: 'peer' }, {
    isError: false, content: [], meta: { status: 'unknown', sessionId: 's', delivered: false, requestId: 'r', failure: 'f' },
  })
  assert.ok(/unconfirmed/iu.test(msgUnknown.title))
  ok('presentationMeta projects status; result cards branch on it')
}

// 12. DSH 0.4 Workspace shape: no `path`, the directory comes from the
//     environment registry — a spoken Workspace title still resolves.
{
  const { ctx, calls, registered } = makeCtx({
    workspaces: [{ defaultEnvironmentId: 'env-main', title: 'launcher' }],
  })
  plugin.apply(ctx)
  const result = await registered.get('session_launch').execute({ message: 'x', cwd: 'launcher' }, makeExec())
  assert.deepEqual(calls.workspaceCreate, [PKG], 'the environment main directory is registered')
  assert.equal(calls.create[0].workspaceId, 'ws-test')
  assert.equal(result.status, 'accepted')
  ok('DSH 0.4 workspace resolves through environments.mainDirectory')
}

// 13. An unknown environment id is skipped, never thrown: the miss names the
//     remaining known directories instead of crashing the tool.
{
  const { ctx, registered } = makeCtx({
    workspaces: [{ defaultEnvironmentId: 'env-gone', title: 'ghost' }],
  })
  plugin.apply(ctx)
  await assert.rejects(
    registered.get('session_launch').execute({ message: 'x', cwd: 'ghost' }, makeExec()),
    /neither an existing directory/u,
  )
  ok('a workspace with an unknown environment is skipped, not thrown')
}

console.log(`verify-host: ${passed} groups passed`)
