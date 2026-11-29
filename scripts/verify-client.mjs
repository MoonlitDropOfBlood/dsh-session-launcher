/**
 * Client-half smoke: load the REAL client.js bundle factory with stubbed
 * browser globals and assert the incoming-card selector, envelope parsing,
 * slot registrations, and receipt projection. No browser or DSH required.
 */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG = path.resolve(HERE, '..')

let captured
const styleTags = []
globalThis.window = { __ModuleLoader__: { load: (descriptor) => { captured = descriptor } } }
Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' }, configurable: true })
globalThis.document = {
  createElement: () => {
    const tag = { attrs: {}, textContent: '', setAttribute(k, v) { this.attrs[k] = v }, remove() {} }
    styleTags.push(tag)
    return tag
  },
  head: { append() {} },
}

const ReactStub = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
}
vm.runInThisContext(readFileSync(path.join(PKG, 'client.js'), 'utf8'), { filename: 'client.js' })
assert.ok(captured, 'bundle registered via __ModuleLoader__.load')
assert.equal(captured.id, '@duke-dsh-plugins/dsh-session-launcher', 'bundle id must be the exact package name')
const bundle = captured.factory((name) => {
  if (name === 'react') return ReactStub
  throw new Error(`unexpected require ${name}`)
})
assert.equal(typeof bundle.apply, 'function')
const T = bundle.__test

let passed = 0
function ok(label) { passed += 1; console.log(`  ok ${label}`) }

// 1. Selector elects only this plugin's durable deliveries.
{
  const launch = T.selectIncoming({ kind: 'user', source: { kind: 'user', rpcId: 'session-launch:call_a:session-x' } })
  assert.deepEqual(launch, { rpcId: 'session-launch:call_a:session-x', launch: true })
  const message = T.selectIncoming({ kind: 'user', source: { kind: 'user', rpcId: 'session-message:call_a:session-x' } })
  assert.equal(message.launch, false)
  assert.equal(T.selectIncoming({ kind: 'user', source: { kind: 'user', rpcId: 'ordinary-rpc' } }), null)
  assert.equal(T.selectIncoming({ kind: 'steering', source: { kind: 'user', rpcId: 'session-launch:c:s' } }), null)
  assert.equal(T.selectIncoming({ kind: 'user', source: null }), null)
  assert.equal(T.selectIncoming(null), null)
  ok('selector elects launch/message deliveries only')
}

// 2. Envelope parsing: sender extraction, reply-path stripping, plain launch.
{
  const wrapped = '[Message from session "Alpha" (session-1)]\n\n做一件事。\n\n[Reply path: when done, send your result to session "Alpha" (session-1) with session_message, then stop. Do not wait or poll.]'
  const parsed = T.parseEnvelope(wrapped)
  assert.equal(parsed.sender, 'Alpha')
  assert.equal(parsed.body, '做一件事。')
  const plain = T.parseEnvelope('原样任务正文')
  assert.equal(plain.sender, '')
  assert.equal(plain.body, '原样任务正文')
  ok('envelope parsing strips plumbing, keeps the task')
}

// 3. Preview bounds.
{
  const long = '一'.repeat(300)
  const preview = T.previewOf(long)
  assert.ok(Array.from(preview).length <= 121)
  assert.ok(preview.endsWith('…'))
  assert.equal(T.previewOf('短句子。第二句。'), '短句子。')
  ok('preview is bounded to one sentence')
}

// 4. apply registers both seats; stylesheet carries data-plugin.
{
  const registrations = []
  const fakeChat = { subscribe: () => () => {}, getSnapshot: () => ({ nodes: new Map() }) }
  const scope = {
    slots: {
      inject: (_key, cb) => cb(),
      register: (reg, component) => { registrations.push({ reg, component }); return () => {} },
    },
    get: (name) => (name === 'uiWorkspace' ? { openSession: () => {} } : undefined),
    uiConversation: { binding: () => ({ target: () => fakeChat }) },
  }
  const ctx = {
    effect: (fn) => fn(),
    get: (name) => (name === 'locale' ? { register: () => () => {} } : undefined),
    inject: (_deps, cb) => cb(scope),
  }
  bundle.apply(ctx)
  const names = registrations.map(entry => entry.reg.name)
  assert.ok(names.includes('conversation.chat.user.before'), 'incoming seat registered')
  assert.ok(names.includes('conversation.chat.turnTail'), 'receipt seat registered')
  const incoming = registrations.find(entry => entry.reg.name === 'conversation.chat.user.before')
  assert.equal(typeof incoming.reg.select, 'function')
  assert.equal(incoming.reg.locale, 'session-launcher')
  assert.ok(styleTags.some(tag => tag.attrs['data-plugin'] === '@duke-dsh-plugins/dsh-session-launcher'), 'style claim attribute')
  ok('both seats registered with locale + selector; style claimed')

  // 5. IncomingCard renders a details card from the durable delivery.
  const rpcId = 'session-message:call_b:session-y'
  const text = '[Message from session "Beta" (session-2)]\n\n请回复数字 7。'
  const chat = {
    subscribe: () => () => {},
    getSnapshot: () => ({
      nodes: new Map([['n1', { kind: 'user', data: { source: { kind: 'user', rpcId }, content: [{ type: 'text', text }] } }]]),
    }),
  }
  const tree = incoming.component({ matched: { rpcId, launch: false }, chat, t: undefined })
  assert.equal(tree.type, 'details')
  assert.equal(tree.props['data-dsl-incoming'], '')
  const summary = tree.children[0]
  assert.equal(summary.type, 'summary')
  ok('IncomingCard renders the disclosure card')
}

// 6. Receipt projection still reads presentationMeta first.
{
  const receipt = T.receiptFromBlock({
    kind: 'tool-result', isError: false, name: 'session_launch', callId: 'c1', seq: 5,
    meta: { status: 'accepted', sessionId: 'session-z', delivered: true, title: 'T', approvalPolicy: 'ask' },
    content: [],
  })
  assert.equal(receipt.sessionId, 'session-z')
  assert.equal(receipt.approvalHint, true)
  assert.equal(T.receiptFromBlock({
    kind: 'tool-result', isError: false, name: 'session_launch', callId: 'c2', seq: 6,
    meta: { status: 'unknown', sessionId: 'session-z', delivered: false },
    content: [],
  }), null)
  ok('receipts read meta and refuse non-accepted states')
}

// 7. Delivered-text collection + DOM marking (the steering-row fix).
{
  const rpcId = 'session-launch:call_c:session-z'
  const chat = {
    getSnapshot: () => ({
      nodes: new Map([
        ['n1', { kind: 'steering', data: { source: { kind: 'user', rpcId }, content: [{ type: 'text', text: '原样任务正文' }] } }],
        ['n2', { kind: 'user', data: { source: { kind: 'user', rpcId: 'ordinary' }, content: [{ type: 'text', text: '普通消息' }] } }],
      ]),
    }),
  }
  const texts = T.deliveredTexts(chat)
  assert.ok(texts.has(T.normText('原样任务正文')))
  assert.ok(!texts.has(T.normText('普通消息')))
  assert.equal(T.normText('  a\n\n b  '), 'a b')

  // Stub rendered bubbles: one launch-verbatim (learned text), one enveloped
  // session_message (prefix match, no chat needed), one ordinary.
  const mkBubble = (text) => ({
    textContent: text,
    attrs: {},
    getAttribute(k) { return this.attrs[k] ?? null },
    setAttribute(k, v) { this.attrs[k] = v },
    removeAttribute(k) { delete this.attrs[k] },
  })
  const launchBubble = mkBubble('原样任务正文')
  const messageBubble = mkBubble('[Message from session "Alpha" (session-1)] 请回复数字 7。')
  const ordinaryBubble = mkBubble('普通消息')
  globalThis.document.querySelectorAll = (sel) =>
    sel === T.BUBBLE_SELECTOR ? [launchBubble, messageBubble, ordinaryBubble] : []
  for (const text of texts) T.knownDeliveredTexts.add(text)
  T.markDelivered()
  assert.equal(launchBubble.attrs['data-dsl-delivered'], '', 'launch-verbatim marked via learned text')
  assert.equal(messageBubble.attrs['data-dsl-delivered'], '', 'enveloped message marked via prefix')
  assert.ok(messageBubble.attrs['data-dsl-badge'])
  assert.equal(ordinaryBubble.attrs['data-dsl-delivered'], undefined, 'ordinary untouched')
  ok('global marking: launch-verbatim + enveloped message marked, ordinary untouched')

  // A host translator that misses our namespace returns the raw key; that must
  // never reach the UI (it would print "incoming.badge").
  const safe = T.translateFor((key) => key)
  const badgeText = safe('incoming.badge')
  assert.notEqual(badgeText, 'incoming.badge', 'raw key must never reach the UI')
  assert.ok(typeof badgeText === 'string' && badgeText.length > 0)
  const resolving = T.translateFor((key) => (key === 'incoming.badge' ? '会话投递' : key))
  assert.equal(resolving('incoming.badge'), '会话投递', 'a resolving translator wins')
  assert.equal(T.translateFor(undefined)('incoming.badge'), badgeText, 'missing t uses the bundled dictionary')
  ok('translateFor never leaks a raw locale key')
}

console.log(`verify-client: ${passed} groups passed`)