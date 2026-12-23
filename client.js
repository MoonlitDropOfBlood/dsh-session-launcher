/**
 * dsh-session-launcher — browser half.
 *
 * Two contributions:
 *
 * 1. Incoming handoff cards: a user message delivered by session_launch or
 *    session_message (durable source rpcId carries the prefix) renders as a
 *    full-width disclosure card instead of an ordinary right-aligned bubble,
 *    so agent-delivered traffic is distinguishable at a glance in the
 *    conversation. Collapsed shows sender + first-sentence preview; expanded
 *    shows the full body. The original bubble is hidden by the same CSS seam
 *    the shipped renderer exposes ([data-slot] wrapper + [data-message-bubble]).
 *
 * 2. Receipt cards under any turn that launched an independent Session or
 *    delivered a Session message; clicking opens the target Session through
 *    the workspace navigation service.
 *
 * Receipts read the tool's durable presentationMeta first (status-aware) and
 * fall back to parsing the JSON result content for older logs. Copy follows
 * the host locale service when composed; a built-in en/zh dictionary is the
 * fallback. The only stylesheet carries data-plugin for the 0.2.0 claim sweep.
 */
window.__ModuleLoader__.load({
  // MUST be the exact package name: the module system keys factories by the
  // boot-graph row id (the package name). A short id registers nowhere, and the
  // loader reports "already executed without registering" / duplicate factory.
  id: '@duke-dsh-plugins/dsh-session-launcher',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    const React = require('react')
    const h = React.createElement

    const NS = 'session-launcher'
    const CLIENT_BUNDLE_ID = '@duke-dsh-plugins/dsh-session-launcher'

    /** UI copy for the host locale service and the offline fallback. */
    const STRINGS = {
      en: {
        'card.created': 'Independent session created',
        'card.delivered': 'Session message delivered',
        'card.newSession': 'New session',
        'card.session': 'Session',
        'card.open': 'Open {name}',
        'card.accepted': 'accepted',
        'card.approvalHint': 'approvals need an answer there',
        'incoming.launch': 'Independent session · first task',
        'incoming.from': 'Message from {name}',
        'incoming.unknownSender': 'another session',
        'incoming.expand': 'Expand the delivered message',
        'incoming.badge': 'session delivery',
      },
      zh: {
        'card.created': '已创建独立会话',
        'card.delivered': '会话消息已投递',
        'card.newSession': '新会话',
        'card.session': '会话',
        'card.open': '打开 {name}',
        'card.accepted': '已受理',
        'card.approvalHint': '审批需在该会话应答',
        'incoming.launch': '独立会话 · 首条任务',
        'incoming.from': '来自会话「{name}」',
        'incoming.unknownSender': '其他会话',
        'incoming.expand': '展开投递的消息',
        'incoming.badge': '会话投递',
      },
    }
    const lang = (typeof navigator !== 'undefined' && navigator.language || '').toLowerCase()
    const FALLBACK_DICT = lang.startsWith('zh') ? STRINGS.zh : STRINGS.en
    /**
     * Resolve a translate function for a seat's `t` prop. The host translator is
     * used only while it actually resolves our namespace; a missing or
     * unregistered dictionary returns the raw key, which would leak
     * "incoming.badge" into the UI, so the bundled dictionary takes over then.
     * @param t - translator injected by the slot renderer, when composed.
     * @returns a translator that never returns a raw key.
     */
    function translateFor(t) {
      if (typeof t !== 'function') return fallbackT
      return (key, vars) => {
        let text
        try {
          text = t(key, vars)
        } catch {
          return fallbackT(key, vars)
        }
        return typeof text === 'string' && text !== key && text !== '' ? text : fallbackT(key, vars)
      }
    }
    function fallbackT(key, vars) {
      let text = FALLBACK_DICT[key] ?? STRINGS.en[key] ?? key
      if (vars) {
        for (const name of Object.keys(vars)) text = text.split(`{${name}}`).join(String(vars[name]))
      }
      return text
    }

    /** Hover/focus for receipts + incoming-card seam rules; tokens only. */
    const CARD_CSS = `
      .dsl-receipt:hover { background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, transparent)); }
      .dsl-receipt:focus-visible { outline: 2px solid var(--dsw-alias-border-l2, currentColor); outline-offset: 1px; }
      [data-dsl-incoming] { width: 100%; min-width: 0; }
      [data-dsl-incoming] > summary { list-style: none; }
      [data-dsl-incoming] > summary::-webkit-details-marker { display: none; }
      [data-dsl-incoming][open] [data-dsl-chevron] { transform: rotate(180deg); }
      /* DSH 0.3 wraps the factory outlet in a display:contents anchor, so the
         bubble sits one level deeper (anchor > userStack > bubble): match by
         descendant, and override the anchor's inline display when collapsed. */
      [data-slot]:has(> [data-dsl-incoming]:not([open])) ~ :has([data-message-bubble]) { display: none !important; }
      [data-slot]:has(> [data-dsl-incoming]) ~ [data-clock] { display: none; }
      [data-slot]:has(> [data-dsl-incoming][open]) ~ :has(> [data-message-bubble]),
      [data-slot]:has(> [data-dsl-incoming][open]) ~ * [data-message-bubble] {
        width: 100%; max-width: none; align-items: stretch;
      }
      [data-slot]:has(> [data-dsl-incoming]) ~ * [data-message-bubble] {
        background: transparent; border: 0; padding: 8px 16px;
      }
      /* Delivered-message rows (steering rows have no user.before seat, so a
         global observer marks the rendered bubble directly). Styling keys off
         the mark attribute alone, whichever durable seam matched. */
      [data-dsl-delivered] {
        position: relative;
        width: 100% !important;
        max-width: none !important;
        box-sizing: border-box;
        align-self: stretch;
        background: var(--dsw-alias-bg-layer-1, transparent);
        border: 0.5px solid var(--dsw-alias-border-l1, currentColor);
        border-inline-start: 3px solid #6B8AFD;
        border-radius: var(--dsw-radius-lg, 12px);
        padding: 10px 12px;
      }
      [data-dsl-delivered]::before {
        content: attr(data-dsl-badge);
        display: block;
        margin-bottom: 4px;
        font-size: 11px;
        font-weight: 600;
        letter-spacing: 0.02em;
        color: var(--dsw-alias-label-secondary, inherit);
      }
      div:has(> [data-dsl-delivered]),
      div:has(> div > [data-dsl-delivered]),
      div:has(> div > div > [data-dsl-delivered]) {
        width: 100%; max-width: none; align-items: stretch;
      }
    `
    function mountCardStyle() {
      const stylesheet = document.createElement('style')
      stylesheet.setAttribute('data-plugin', CLIENT_BUNDLE_ID)
      stylesheet.textContent = CARD_CSS
      document.head.append(stylesheet)
      return () => stylesheet.remove()
    }

    const cardStyle = {
      width: '100%',
      minHeight: 56,
      boxSizing: 'border-box',
      display: 'flex',
      alignItems: 'center',
      gap: 12,
      padding: '9px 12px',
      textAlign: 'start',
      font: 'inherit',
      color: 'var(--dsw-alias-label-primary, inherit)',
      background: 'var(--dsw-alias-bg-layer-1, transparent)',
      border: '0.5px solid var(--dsw-alias-border-l1, currentColor)',
      borderRadius: 'var(--dsw-radius-lg, 12px)',
      cursor: 'pointer',
    }
    const cardActionStyle = { flex: 'none', marginInlineStart: 'auto', paddingInline: 4 }
    const singleLine = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
    const titleStyle = {
      display: 'flex',
      alignItems: 'center',
      gap: 5,
      minWidth: 0,
      fontSize: 14,
      fontWeight: 600,
      whiteSpace: 'nowrap',
    }
    const nameStyle = {
      minWidth: 0,
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
      boxSizing: 'border-box',
      maxWidth: '100%',
      flex: '0 1 auto',
      padding: '1px 6px',
      border: '1px solid var(--dsw-alias-border-l2, var(--dsw-alias-border-l1, currentColor))',
      borderRadius: 6,
      color: 'var(--dsw-alias-label-primary, inherit)',
      fontSize: 13,
      fontWeight: 500,
    }

    /**
     * Recognize this plugin's handoff request ids in a durable message source.
     * @param rpcId - candidate request id.
     * @returns whether the id was minted by session_launch/session_message.
     */
    function isLauncherRequest(rpcId) {
      return typeof rpcId === 'string' && /^session-(?:launch|message):.+:[^:]+$/u.test(rpcId)
    }

    /**
     * Selector for the user.before chain seat: elect the incoming card for a
     * durable user message this plugin delivered. Steering/pending rows carry
     * no durable source and never match.
     * @param owner - row kind and durable message source.
     * @returns the matched handoff identity, or null for ordinary rows.
     */
    function selectIncoming(owner) {
      if (owner === null || typeof owner !== 'object' || owner.kind !== 'user') return null
      const source = owner.source
      if (source === null || typeof source !== 'object' || source.kind !== 'user') return null
      if (!isLauncherRequest(source.rpcId)) return null
      return { rpcId: source.rpcId, launch: source.rpcId.startsWith('session-launch:') }
    }

    /**
     * Split a delivered body into sender (when the envelope carries one) and
     * the displayable task text. The reply-path instruction is plumbing and
     * is stripped from the card body.
     * @param text - full delivered message text.
     * @returns sender title (may be empty) and cleaned body.
     */
    function parseEnvelope(text) {
      const head = /^\[Message from session "([^"\r\n]+)" \([^\r\n()]+\)\]\r?\n\r?\n/u.exec(text)
      const sender = head?.[1]?.trim() ?? ''
      let body = head === null ? text : text.slice(head[0].length)
      body = body.replace(/\r?\n\r?\n\[Reply path:[\s\S]*\]\s*$/u, '')
      return { sender, body: body.trim() }
    }

    /** First sentence of the body, bounded for the collapsed preview. */
    function previewOf(body) {
      const firstLine = body.split(/\r?\n/u, 1)[0]?.trim() ?? ''
      let preview = firstLine
      try {
        const segments = new Intl.Segmenter(void 0, { granularity: 'sentence' })
        preview = segments.segment(firstLine)[Symbol.iterator]().next().value?.segment.trim() ?? firstLine
      } catch {
        // Intl.Segmenter unavailable: the first line is the preview.
      }
      const characters = Array.from(preview)
      return characters.length > 120 ? `${characters.slice(0, 119).join('')}…` : preview
    }

    /** Cache delivered texts per chat snapshot nodes iterator. */
    const previewsByNodes = new WeakMap()
    function messageFor(chat, rpcId) {
      const nodes = chat.getSnapshot()?.nodes.values()
      if (nodes === undefined) return ''
      let messages = previewsByNodes.get(nodes)
      if (messages === undefined) {
        const collected = new Map()
        for (const node of nodes) {
          if (node.kind !== 'user') continue
          const source = node.data.source
          if (source === null || typeof source !== 'object' || !isLauncherRequest(source.rpcId)) continue
          collected.set(source.rpcId, node.data.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n'))
        }
        messages = collected
        previewsByNodes.set(nodes, messages)
      }
      return messages.get(rpcId) ?? ''
    }

    /**
     * Incoming handoff card: a full-width disclosure replacing the ordinary
     * user bubble for agent-delivered messages. Collapsed shows the delivery
     * badge, sender (or the launch label), and a one-sentence preview;
     * expanded shows the full body in the bubble seam below.
     */
    function IncomingCard({ matched, chat, t }) {
      const translate = translateFor(t)
      const text = React.useSyncExternalStore(chat.subscribe, () => messageFor(chat, matched.rpcId))
      const { sender, body } = parseEnvelope(text)
      const lead = matched.launch
        ? translate('incoming.launch')
        : translate('incoming.from', { name: sender !== '' ? sender : translate('incoming.unknownSender') })
      const preview = previewOf(body)
      return h('details', { 'data-dsl-incoming': '' },
        h('summary', {
          style: { ...cardStyle, cursor: 'pointer' },
          'aria-label': translate('incoming.expand'),
        },
          h('span', { style: { display: 'grid', gap: 2, minWidth: 0, flex: '1 1 auto' } },
            h('span', { style: titleStyle },
              h('span', {
                style: {
                  flex: 'none',
                  fontSize: 11,
                  fontWeight: 600,
                  padding: '1px 6px',
                  borderRadius: 6,
                  color: 'var(--dsw-alias-label-secondary, inherit)',
                  border: '1px solid var(--dsw-alias-border-l2, var(--dsw-alias-border-l1, currentColor))',
                },
              }, translate('incoming.badge')),
              h('span', { style: singleLine }, lead)),
            preview !== '' && h('span', {
              style: { ...singleLine, fontSize: 12, color: 'var(--dsw-alias-label-secondary, inherit)' },
            }, preview)),
          h('span', { 'aria-hidden': 'true', style: cardActionStyle },
            h('svg', {
              'data-dsl-chevron': '',
              width: 16, height: 16, viewBox: '0 0 16 16',
              fill: 'none', stroke: 'currentColor', strokeWidth: 1.5,
              strokeLinecap: 'round', strokeLinejoin: 'round',
              style: { display: 'block', transition: 'transform 120ms ease' },
            }, h('path', { d: 'm4 6 4 4 4-4' })))))
    }

    /**
     * Project one accepted receipt from a tool-result block. The durable
     * presentationMeta is authoritative; JSON content parsing is the fallback
     * for results recorded before the projector existed.
     * @param block - conversation tool-result block.
     * @returns the receipt, or null for anything not an accepted handoff.
     */
    function receiptFromBlock(block) {
      if (block === null || typeof block !== 'object' || block.kind !== 'tool-result' || block.isError) return null
      if (block.name !== 'session_launch' && block.name !== 'session_message') return null
      const created = block.name === 'session_launch'
      const meta = block.meta
      if (meta !== null && typeof meta === 'object'
        && typeof meta.sessionId === 'string' && meta.sessionId.trim() !== ''
        && meta.status === 'accepted' && meta.delivered === true) {
        return {
          callId: block.callId,
          seq: block.seq,
          sessionId: meta.sessionId,
          ...(typeof meta.title === 'string' && meta.title.trim() !== '' ? { title: meta.title } : {}),
          ...(meta.approvalPolicy === 'ask' ? { approvalHint: true } : {}),
          created,
        }
      }
      for (const part of block.content ?? []) {
        if (part.type !== 'text') continue
        let value
        try {
          value = JSON.parse(part.text)
        } catch {
          continue
        }
        if (value === null || typeof value !== 'object'
          || typeof value.sessionId !== 'string' || value.sessionId.trim() === '') continue
        if (value.status !== 'accepted' || value.delivered !== true) continue
        return {
          callId: block.callId,
          seq: block.seq,
          sessionId: value.sessionId,
          ...(typeof value.title === 'string' && value.title.trim() !== '' ? { title: value.title } : {}),
          ...(value.approvalPolicy === 'ask' ? { approvalHint: true } : {}),
          created,
        }
      }
      return null
    }

    /**
     * Collect accepted launch/message receipts from one tool-call block tree.
     * @param block - conversation tool-call root or nested sub-call block.
     * @param receipts - accumulator in call order.
     */
    function collectReceipts(block, receipts) {
      const receipt = receiptFromBlock(block)
      if (receipt !== null) receipts.push(receipt)
      for (const child of block?.subCalls ?? []) collectReceipts(child, receipts)
    }

    /**
     * Receipts belonging to one rendered turn, in call order.
     * @param snapshot - chat binding snapshot.
     * @param turn - turn key supplied by the turnTail slot.
     * @returns accepted receipts for the turn.
     */
    function receiptsForTurn(snapshot, turn) {
      const receipts = []
      if (snapshot === undefined) return receipts
      for (const key of snapshot.locations.getTurn(turn)) {
        const node = snapshot.nodes.get(key)
        if (node?.kind === 'tool-call') collectReceipts(node.data.root, receipts)
      }
      return receipts.sort((left, right) => left.seq - right.seq)
    }

    /** One receipt row: lead label, session name chip, status, open affordance. */
    function CardContent({ lead, name, detail }) {
      return h('span', { style: { display: 'grid', gap: 2, minWidth: 0, flex: '1 1 auto' } },
        h('span', { style: titleStyle },
          h('span', { style: singleLine }, lead),
          h('span', { style: nameStyle, title: name }, name)),
        detail !== '' && h('span', {
          style: { ...singleLine, fontSize: 12, color: 'var(--dsw-alias-label-secondary, inherit)' },
        }, detail))
    }

    /**
     * turnTail contribution: one clickable card per accepted handoff. `t`
     * arrives from the host locale binding when the registration's locale
     * namespace is composed; the built-in dictionary answers otherwise.
     */
    function ReceiptCards({ turn, chat, openSession, t }) {
      const translate = translateFor(t)
      const snapshot = React.useSyncExternalStore(chat.subscribe, chat.getSnapshot)
      const receipts = receiptsForTurn(snapshot, turn.turn)
      if (receipts.length === 0) return null
      return h('div', { style: { display: 'grid', gap: 6 } },
        receipts.map(receipt => {
          const name = receipt.title ?? translate(receipt.created ? 'card.newSession' : 'card.session')
          const openLabel = translate('card.open', { name })
          const status = translate('card.accepted')
            + (receipt.approvalHint ? ` · ${translate('card.approvalHint')}` : '')
          return h('button', {
            key: receipt.callId,
            type: 'button',
            className: 'dsl-receipt',
            style: cardStyle,
            'aria-label': `${openLabel} · ${status}`,
            title: openLabel,
            onClick: () => openSession(receipt.sessionId),
          },
            h(CardContent, {
              lead: translate(receipt.created ? 'card.created' : 'card.delivered'),
              name,
              detail: status,
            }),
            h('span', { 'aria-hidden': 'true', style: cardActionStyle }, '↗'))
        }))
    }

    /** Normalize text for bubble↔snapshot matching (rendering reflows whitespace). */
    function normText(value) {
      return String(value ?? '').replace(/\s+/gu, ' ').trim()
    }

    /**
     * Delivered texts learned from chat snapshots (covers launch-verbatim
     * messages that carry no envelope). Shared with the global observer so
     * marking works even where no session-scoped component is mounted.
     */
    const knownDeliveredTexts = new Set()

    /**
     * Collect the exact texts this plugin delivered into one Session, from the
     * chat snapshot's durable sources. Covers both launch (verbatim) and
     * message (enveloped) deliveries, regardless of the row kind the renderer
     * assigns them.
     * @param chat - chat binding target.
     * @returns Set of normalized delivered texts.
     */
    function deliveredTexts(chat) {
      const texts = new Set()
      const nodes = chat?.getSnapshot()?.nodes
      if (nodes === undefined) return texts
      for (const node of nodes.values()) {
        if (node.kind !== 'user' && node.kind !== 'steering') continue
        const source = node.data?.source
        if (source === null || typeof source !== 'object' || !isLauncherRequest(source.rpcId)) continue
        const text = (node.data.content ?? []).flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')
        if (text !== '') texts.add(normText(text))
      }
      return texts
    }

    /** The rendered user/steering bubble carries these durable seams. */
    const BUBBLE_SELECTOR = '[data-message-bubble], [data-text-interaction-source]'

    /**
     * Mark rendered bubbles whose text this plugin delivered. Steering rows
     * own no message-source seat, so decoration happens on the rendered DOM
     * (the same seam the archive-manager plugin uses for ghost rows). Matches
     * either a learned delivered text or the session_message envelope prefix,
     * so it works without any chat binding for the common message case.
     */
    function markDelivered() {
      if (typeof document === 'undefined') return
      const bubbles = document.querySelectorAll(BUBBLE_SELECTOR)
      for (const bubble of bubbles) {
        const text = normText(bubble.textContent)
        const delivered = knownDeliveredTexts.has(text) || text.startsWith('[Message from session "')
        if (delivered) {
          if (bubble.getAttribute('data-dsl-delivered') === null) {
            bubble.setAttribute('data-dsl-delivered', '')
            bubble.setAttribute('data-dsl-badge', fallbackT('incoming.badge'))
          }
        } else if (bubble.getAttribute('data-dsl-delivered') !== null) {
          bubble.removeAttribute('data-dsl-delivered')
          bubble.removeAttribute('data-dsl-badge')
        }
      }
    }

    /**
     * Global, slot-independent observer installed at module activation. Keeps
     * delivered-message marks in sync with whatever conversation is rendered,
     * without depending on any composer/session slot component mounting.
     * @returns cleanup that disconnects the observer.
     */
    function startGlobalObserver() {
      if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return () => {}
      let frame = 0
      const schedule = () => {
        if (frame !== 0) return
        frame = setTimeout(() => { frame = 0; markDelivered() }, 0)
      }
      const observer = new MutationObserver(schedule)
      observer.observe(document.body, { childList: true, subtree: true, characterData: true })
      schedule()
      return () => {
        observer.disconnect()
        if (frame !== 0) clearTimeout(frame)
      }
    }

    /**
     * Session-scoped learner: feeds launch-verbatim delivered texts (which carry
     * no envelope) into the shared set the global observer matches against.
     * Renders nothing; the global observer does the actual marking.
     */
    function DeliveredMarker({ chat, sessionId }) {
      React.useEffect(() => {
        if (chat === undefined || typeof chat.subscribe !== 'function') return undefined
        const refresh = () => {
          for (const text of deliveredTexts(chat)) knownDeliveredTexts.add(text)
          markDelivered()
        }
        const unsubscribe = chat.subscribe(refresh)
        refresh()
        return () => { unsubscribe?.() }
      }, [chat, sessionId])
      return null
    }

    /**
     * Browser-half entry. Contributions activate only where their services
     * are composed; a missing service leaves the Host tools fully usable.
     * @param ctx - client root context.
     */
    function apply(ctx) {
      try {
        ctx.effect(() => mountCardStyle())
        // Slot-independent marking: runs at activation for whichever
        // conversation renders, no composer/session component required.
        ctx.effect(() => startGlobalObserver())
        // Host locale first: the user's preference among all composed
        // languages, not the browser's navigator.language.
        try {
          const locale = ctx.get('locale')
          if (locale !== undefined && typeof locale.register === 'function') {
            ctx.effect(() => locale.register(NS, STRINGS))
          }
        } catch {
          // The fallback dictionary keeps the cards readable without it.
        }
        // Incoming handoff cards in the conversation itself.
        ctx.inject(['slots', 'uiConversation'], (scope) => {
          scope.slots.inject('conversation.chat.user.before', () => scope.slots.register({
            name: 'conversation.chat.user.before',
            id: 'session-launcher-incoming',
            locale: NS,
            select: selectIncoming,
            inject: (sessionId) => ({ chat: scope.uiConversation.binding(sessionId).target('chat') }),
          }, IncomingCard))
          // Steering rows (claimed deliveries) own no user.before seat; mark
          // their rendered bubbles directly via a session-scoped observer.
          scope.slots.inject('conversation.input.right', () => scope.slots.register({
            name: 'conversation.input.right',
            id: 'session-launcher-delivered-marker',
            inject: (sessionId) => ({
              chat: scope.uiConversation.binding(sessionId).target('chat'),
              sessionId,
            }),
          }, DeliveredMarker))
        })
        // Receipt cards under the turn that handed work off.
        ctx.inject(['slots', 'uiConversation', 'uiWorkspace'], (scope) => {
          const navigation = scope.get('uiWorkspace')
          if (navigation === undefined || typeof navigation.openSession !== 'function') return
          scope.slots.inject('conversation.chat.turnTail', () => scope.slots.register({
            name: 'conversation.chat.turnTail',
            id: 'session-launcher-receipts',
            locale: NS,
            inject: (sessionId) => ({
              chat: scope.uiConversation.binding(sessionId).target('chat'),
              openSession: (id) => navigation.openSession(id),
            }),
          }, ReceiptCards))
        })
      } catch (error) {
        // A missing UI surface must never take the browser half down.
        console.warn('dsh-session-launcher: cards not registered:', error)
      }
    }

    exports.apply = apply
    exports.inject = ['slots']
    // Exported for offline smoke tests; the loader ignores extra members.
    exports.__test = {
      isLauncherRequest, selectIncoming, parseEnvelope, previewOf,
      normText, deliveredTexts, markDelivered, startGlobalObserver, translateFor, translateFor,
      knownDeliveredTexts, BUBBLE_SELECTOR,
      receiptFromBlock, collectReceipts, receiptsForTurn, fallbackT,
    }
    return module.exports
  },
})