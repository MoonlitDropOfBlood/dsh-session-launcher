/**
 * dsh-session-launcher — launch genuinely independent DSH sessions and pass
 * messages between them.
 *
 * Design contract (the reason this plugin exists):
 *
 * 1. A launched Session is a peer top-level conversation, never a subagent.
 *    Creation and delivery run inside `ctx.agents.withoutInitiator()` — the
 *    same boundary the official dsh-schedule runtime uses — so no initiating
 *    Agent is carried into the new Session's causal chain. After creation the
 *    Session header is asserted: `origin` must not be `subagent` and
 *    `parentSession` must be absent, and the result reports that evidence.
 *
 * 2. The first task is delivered verbatim as an ordinary user message. Only
 *    an explicit `reply: true` adds a return-address envelope; a launched
 *    Session is not framed as a delegated worker by default.
 *
 * 3. Delivery goes through the Session controller's `prompt` admission path
 *    (the Web client's own path): request deduplication by `requestId` and
 *    explicit resume of cold Sessions. Acceptance is not persistence; the
 *    receipt distinguishes them and an unknown status is retryable with the
 *    same `requestId` through `session_message`.
 *
 * @module dsh-session-launcher
 */
import { stat } from 'node:fs/promises'

export const name = 'session-launcher'
export const inject = ['tools', 'sessionController', 'sessionQuery', 'sessions', 'agents']

/** Rows returned when the caller does not ask for a size. */
const DEFAULT_LIMIT = 20
/** Largest page a single `session_directory` call may return. */
const MAX_LIMIT = 50
/** Ambiguous or missing targets report at most this many candidates. */
const MAX_CANDIDATES = 5
/** Message rows a `session_transcript` call returns when the caller names no size. */
const DEFAULT_READ_LIMIT = 20
/** Largest message page a single `session_transcript` call may return. */
const MAX_READ_LIMIT = 50
/** Longest single message text echoed back to the reading model. */
const MAX_MESSAGE_CHARS = 4000
/** Model rows an unavailable-route error lists before it is cut. */
const MAX_CATALOG_ROWS = 40
/** Preset rows a roster error lists before it is cut. */
const MAX_PRESET_ROWS = 20

const LAUNCH_DESCRIPTION = [
  'Create a genuinely independent top-level Session and hand it its first task.',
  'The new Session is a peer conversation, not a subagent: it appears in the sidebar under its directory\'s Workspace, runs its own turns, and keeps existing after this conversation ends. Use it whenever the user wants work started, opened, or moved into a separate conversation. To delegate a subtask inside this conversation\'s agent tree, use subagent instead.',
  'The first message is delivered verbatim as an ordinary user message; the new Session is not told it is a delegate unless you set reply.',
  'The new Session runs the user\'s current default permission preset; the result reports it as permissionPreset and approvalPolicy. When approvalPolicy is ask, someone must answer approvals inside the new Session or its tool calls fail closed — tell the user to open it. After acceptance, a receipt card under the turn opens the new Session in one click (browser half loaded; otherwise use the sidebar).',
  'If delivery status is unknown, do not launch again: retry with session_message using the returned sessionId and requestId and the same message.',
].join(' ')

const MESSAGE_DESCRIPTION = [
  'Send one message to another independent Session and let it run on its own.',
  'The message enters that Session as a user message and may start a new turn there, so delivery is not execution confirmation.',
  'One-way by default: a delivered message ends your part whether or not the target answers. Never read or poll the target afterwards; an answer reaches you as a message from that Session. Set reply to true when you need the result — the delivered text then tells the target how to send its answer back.',
  'When the prompt opens with a target marker the user picked in the composer (`[目标会话：<sessionId>]` / `[Target session: <sessionId>]`), that Session is the target and the rest of the prompt is an instruction about what to send: compose the message yourself instead of forwarding the instruction verbatim.',
  'For status unknown, retry with the returned requestId and the same target, message, mode and reply. Accepted confirms admission; persisted additionally confirms a host durability checkpoint. Neither reports execution.',
].join(' ')

const DIRECTORY_DESCRIPTION = [
  'Discover Sessions, excluding the calling Session.',
  'Returns sessionId, title, working directory, creation time, and archived / delegated / running marks. Use it to resolve a conversation the user names in prose before calling session_message.',
  'Archived and delegated subagent Sessions are included and marked, but cannot be messaged here; a subagent is addressed with send_message and its agent name instead.',
].join(' ')

const TRANSCRIPT_DESCRIPTION = [
  'Read the recent messages of one Session, only when the user explicitly asks to see what that Session said.',
  'Never call it to follow up on your own session_message and never poll another Session.',
  'Returns only user and assistant rows that carry text, so tool calls and results are summarized away.',
].join(' ')

const MODEL_CATALOG_DESCRIPTION = [
  'List the model routes this Host can run in a new Session: provider id, model id, display name, supported reasoning efforts, and the current default selection.',
  'Call it before session_launch names a provider, model, or reasoning effort you are not sure about — including whenever the user names a model informally: match what they said against the display names and ids here instead of guessing.',
].join(' ')

const PRESET_CATALOG_DESCRIPTION = [
  'List the Agent presets this Host can run in a new Session: preset id, display name, description, the default mark, and any activation failure.',
  'Call it before session_launch names an agentPreset you are not sure about — including whenever the user refers to a preset informally: match what they said against the names and descriptions here instead of guessing an id.',
  'An empty roster means this deployment composes no Agent presets; omit agentPreset then.',
].join(' ')

/**
 * Register all six tools for the lifetime of the plugin fiber.
 * @param ctx - Host context.
 */
export function apply(ctx) {
  ctx.tools.register({
    name: 'session_launch',
    description: LAUNCH_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Directory the new Session owns: an absolute path, a path relative to the calling Session directory, or the name of a Workspace / Session directory or Session title the user referred to ("alpha"). A name matching several directories is rejected with candidates. Omit to reuse the calling Session directory.',
        },
        title: {
          type: 'string',
          description: 'Session title shown in the sidebar. Omit to keep the generated title.',
        },
        message: {
          type: 'string',
          description: 'First task delivered to the new Session verbatim as an ordinary user message. Required: a Session that never received an event stays blank and never appears in the sidebar. For an empty conversation, the user creates one with the sidebar button.',
        },
        agentPreset: {
          type: 'string',
          description: 'Agent preset for the new Session: an exact preset id, or the name the user called the preset by. A miss fails with the preset roster attached before anything is created. Omit to use the configured default.',
        },
        provider: {
          type: 'string',
          description: 'Provider route for the model the new Session runs, e.g. "minimax-cn". Pass together with model; the route is validated against the live catalog before anything is created.',
        },
        model: {
          type: 'string',
          description: 'Exact model id under provider, e.g. "MiniMax-M3.1-Flash". An unavailable route fails with the full catalog attached for the retry.',
        },
        reasoningEffort: {
          type: 'string',
          description: 'Optional reasoning effort; must be one the model supports. Omit to reuse the effort last selected manually for the same model, else the model provider\'s recommended default.',
        },
        reply: {
          type: 'boolean',
          description: 'Ask the new Session to send its result back when it finishes. The answer arrives later as an ordinary Session message from the new Session, not as a return value of this call; do not wait or poll for it. Off by default, which delivers the task verbatim with no delegation framing.',
        },
      },
      required: ['message'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          title: { type: 'string' },
          cwd: { type: 'string' },
          independent: {
            type: 'boolean',
            description: 'Verified after creation: the Session header carries no subagent origin and no parent Session.',
          },
          permissionPreset: {
            type: 'string',
            description: 'Permission preset the new Session runs (the user\'s current default).',
          },
          approvalPolicy: {
            type: 'string',
            enum: ['ask', 'never'],
            description: 'Approval policy the new Session runs. ask means operations may require a human answer inside that Session; tell the user to open it.',
          },
          model: { type: 'string' },
          preset: { type: 'string' },
          delivered: {
            type: 'boolean',
            description: 'The host admitted the first message. Admission is not execution.',
          },
          persisted: {
            type: 'boolean',
            description: 'The host also confirmed a durability checkpoint for the message.',
          },
          requestId: { type: 'string' },
          status: {
            type: 'string',
            enum: ['accepted', 'unknown', 'setup_failed'],
            description: 'accepted: admitted. unknown: admission unconfirmed — retry with session_message and the same requestId. setup_failed: the Session exists but configuration failed before delivery.',
          },
          failure: { type: 'string' },
        },
        required: ['sessionId', 'independent', 'delivered', 'persisted', 'requestId', 'status'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      presentationMeta: (_args, value) => ({
        status: value.status,
        sessionId: value.sessionId,
        delivered: value.delivered,
        requestId: value.requestId,
        ...(typeof value.title === 'string' ? { title: value.title } : {}),
        ...(typeof value.permissionPreset === 'string' ? { permissionPreset: value.permissionPreset } : {}),
        ...(typeof value.approvalPolicy === 'string' ? { approvalPolicy: value.approvalPolicy } : {}),
        ...(typeof value.failure === 'string' ? { failure: value.failure } : {}),
      }),
    },
    presentCall: args => ({
      card: 'generic',
      title: 'Launch independent session',
      kind: 'other',
      rawInput: typeof args?.cwd === 'string' ? args.cwd : undefined,
    }),
    presentResult: (args, result) => {
      if (result.isError) return undefined
      const meta = result.meta !== null && typeof result.meta === 'object' ? result.meta : {}
      const name = typeof meta.title === 'string' && meta.title !== ''
        ? meta.title
        : (typeof args?.title === 'string' && args.title !== '' ? args.title : 'new session')
      if (meta.status === 'setup_failed') {
        return {
          card: 'generic',
          title: `Session created, setup failed: ${name}`,
          content: [{ type: 'text', text: String(meta.failure ?? 'See the tool result for details.') }],
        }
      }
      if (meta.status === 'unknown') {
        return {
          card: 'generic',
          title: `Delivery unconfirmed: ${name} — retry with session_message`,
          content: [{
            type: 'text',
            text: `requestId: ${String(meta.requestId ?? '')}${typeof meta.failure === 'string' ? `\n${meta.failure}` : ''}`,
          }],
        }
      }
      return { card: 'generic', title: `Independent session created: ${name}` }
    },
    async execute(args, exec) {
      const input = args
      const facts = exec
      const message = typeof input.message === 'string' ? input.message.trim() : ''
      if (message === '') {
        throw new Error('session_launch requires a non-empty message: a Session that never received an event stays blank '
          + 'and never appears in the sidebar. Hand the new Session its first task, '
          + 'or create the empty conversation with the sidebar button.')
      }
      // A named model or preset is validated against the live catalog/roster
      // before the Session exists: a miss must cost nothing, and the retry
      // must carry the exact ids.
      const namedRoute = requestedModelRoute(input)
      const route = namedRoute === undefined ? undefined : await resolveModelRoute(ctx, namedRoute)
      const requestedPreset = typeof input.agentPreset === 'string' ? input.agentPreset.trim() : ''
      const agentPreset = requestedPreset === '' ? undefined : await resolveAgentPreset(ctx, requestedPreset)
      // Omitted cwd inherits the calling Session's directory; passing nothing
      // through would let the controller fall back to the profile directory.
      const requested = typeof input.cwd === 'string' ? input.cwd.trim() : ''
      const cwd = requested !== ''
        ? await resolveCreateDirectory(ctx, facts, requested)
        : facts.agent?.session?.header?.cwd
      if (cwd !== undefined && requested === '' && !await directoryExists(cwd)) {
        throw new Error(`Session directory "${cwd}" does not exist`)
      }
      const records = await ctx.sessionQuery.listSessions(facts.signal)
      const labels = projectedTitles(ctx, records)
      const senderId = facts.agent?.session?.id
      const senderTitle = senderId === undefined ? undefined : labels.get(senderId) ?? senderId
      // Default launch delivers the task verbatim — the new Session is an
      // independent conversation, not a delegated worker. Only an explicit
      // reply request adds the return-address envelope.
      const body = input.reply === true
        ? withReplyEnvelope(message, { senderId, senderTitle })
        : message
      const title = typeof input.title === 'string' && input.title.trim() !== ''
        ? input.title.trim()
        : undefined

      // The whole creation + delivery runs without an initiating Agent, the
      // official dsh-schedule boundary: nothing downstream may attribute the
      // new Session to the calling Agent's driver chain.
      return ctx.agents.withoutInitiator(async () => {
        // Register the directory as a Workspace (create-or-reuse) so the new
        // Session joins it and appears in the sidebar's grouped list.
        const registry = ctx.get('workspaceRegistry')
        let workspaceId
        if (cwd !== undefined && registry !== undefined) {
          try {
            workspaceId = (await registry.create(cwd)).id
          } catch (error) {
            throw new Error(`Cannot register Workspace for "${cwd}": ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        const created = await ctx.sessionController.create({
          ...(workspaceId === undefined ? (cwd === undefined ? {} : { cwd }) : { workspaceId }),
          ...(agentPreset === undefined ? {} : { agentPreset }),
        })
        const requestId = `session-launch:${facts.callId}:${created.sessionId}`
        const agent = ctx.agents.get(created.sessionId)
        if (agent === undefined) {
          return {
            sessionId: created.sessionId,
            independent: false,
            delivered: false,
            persisted: false,
            requestId,
            status: 'setup_failed',
            failure: 'The Session was created but no live Agent is available to configure it.',
          }
        }
        // Independence is a verified claim, not an assumption: the durable
        // header must carry no subagent origin and no parent Session.
        const header = agent.session.header
        if (header.origin === 'subagent' || header.parentSession !== undefined) {
          throw new Error(`Session "${created.sessionId}" was created with a delegation lineage `
            + `(origin=${String(header.origin)}, parent=${String(header.parentSession)}); it is not independent. `
            + 'Do not use it as a peer conversation.')
        }
        // The selection is recorded before the first message is delivered, so
        // the opening model turn already runs on the requested route, and it
        // appends only this Session's model/selection event — never the
        // Host-wide default the GUI selector saves alongside a manual switch.
        if (route !== undefined) {
          try {
            agent.model.select(route.reasoningEffort === undefined
              ? { provider: route.provider, model: route.model }
              : { provider: route.provider, model: route.model, reasoningEffort: route.reasoningEffort })
          } catch (error) {
            return {
              sessionId: created.sessionId,
              independent: true,
              delivered: false,
              persisted: false,
              requestId,
              status: 'setup_failed',
              failure: `Cannot apply the requested model: ${error instanceof Error ? error.message : String(error)}`,
            }
          }
        }
        if (title !== undefined) {
          try {
            ctx.get('sessionTitle')?.rename(agent.session, title)
          } catch {
            // Naming is best-effort; the Session exists either way.
          }
        }
        const permissionPreset = readPermissionPreset(ctx, agent.session)
        const approvalPolicy = readApprovalPolicy(ctx, agent.session)
        const receipt = await deliverToSession(ctx, facts, created.sessionId, body, { mode: 'queue', requestId })
        // Report the title the sidebar will show: the caller's when given,
        // else whatever the title projection already holds (best-effort; the
        // generated title may arrive with the first turn).
        const displayedTitle = title ?? readProjectedTitle(ctx, agent.session)
        return {
          sessionId: created.sessionId,
          independent: true,
          ...(displayedTitle === undefined ? {} : { title: displayedTitle }),
          ...(cwd === undefined ? {} : { cwd }),
          ...(permissionPreset === undefined ? {} : { permissionPreset }),
          ...(approvalPolicy === undefined ? {} : { approvalPolicy }),
          ...(route === undefined ? {} : { model: describeModelRoute(route) }),
          ...(agentPreset === undefined ? {} : { preset: agentPreset }),
          delivered: receipt.accepted,
          persisted: receipt.persisted,
          requestId,
          status: receipt.status,
          ...(receipt.failure === undefined ? {} : { failure: receipt.failure }),
        }
      })
    },
  })

  ctx.tools.register({
    name: 'session_message',
    description: MESSAGE_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'Session id or exact Session title. An ambiguous title returns candidates instead of guessing.',
        },
        message: {
          type: 'string',
          description: 'Message text delivered to the target Session as a user message.',
        },
        mode: {
          type: 'string',
          enum: ['queue', 'steer'],
          description: 'queue (default) queues the message for the next turn; steer adds it at the next step of the running turn.',
        },
        requestId: {
          type: 'string',
          description: 'Reuse the exact requestId returned by an unknown delivery to retry the same handoff. Omit for a new handoff.',
        },
        reply: {
          type: 'boolean',
          description: 'Ask the target to send its result back to the calling Session when it finishes. Off by default, which makes the message one-way.',
        },
      },
      required: ['target', 'message'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          title: { type: 'string' },
          mode: { type: 'string' },
          delivered: {
            type: 'boolean',
            description: 'The host admitted the message. Admission is not execution.',
          },
          persisted: {
            type: 'boolean',
            description: 'The host also confirmed a durability checkpoint for the message.',
          },
          requestId: { type: 'string' },
          status: {
            type: 'string',
            enum: ['accepted', 'unknown'],
            description: 'accepted: admitted. unknown: admission unconfirmed — retry with the same requestId, target, message, mode and reply.',
          },
          failure: { type: 'string' },
        },
        required: ['sessionId', 'title', 'mode', 'delivered', 'persisted', 'requestId', 'status'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      presentationMeta: (_args, value) => ({
        status: value.status,
        sessionId: value.sessionId,
        delivered: value.delivered,
        requestId: value.requestId,
        ...(typeof value.title === 'string' ? { title: value.title } : {}),
        ...(typeof value.failure === 'string' ? { failure: value.failure } : {}),
      }),
    },
    presentCall: args => ({
      card: 'generic',
      title: 'Send session message',
      kind: 'other',
      rawInput: typeof args?.target === 'string' ? args.target : undefined,
    }),
    presentResult: (args, result) => {
      if (result.isError) return undefined
      const meta = result.meta !== null && typeof result.meta === 'object' ? result.meta : {}
      const name = typeof meta.title === 'string' && meta.title !== '' ? meta.title : String(args?.target ?? 'session')
      if (meta.status === 'unknown') {
        return {
          card: 'generic',
          title: `Delivery unconfirmed: ${name} — retry with the same requestId`,
          content: [{
            type: 'text',
            text: `requestId: ${String(meta.requestId ?? '')}${typeof meta.failure === 'string' ? `\n${meta.failure}` : ''}`,
          }],
        }
      }
      return {
        card: 'generic',
        title: `Message delivered: ${name}`,
        ...(typeof args?.message === 'string' ? { content: [{ type: 'text', text: args.message }] } : {}),
      }
    },
    async execute(args, exec) {
      const input = args
      const facts = exec
      const target = typeof input.target === 'string' ? input.target.trim() : ''
      const message = typeof input.message === 'string' ? input.message.trim() : ''
      if (target === '') throw new Error('session_message requires a non-empty target')
      if (message === '') throw new Error('session_message requires a non-empty message')
      if (input.mode !== undefined && input.mode !== 'queue' && input.mode !== 'steer') {
        throw new Error('session_message mode must be "queue" or "steer"')
      }
      const records = await ctx.sessionQuery.listSessions(facts.signal)
      const archived = archivedSessionIds(ctx)
      const labels = projectedTitles(ctx, records)
      const self = facts.agent?.session?.id
      if (self === target) {
        throw new Error('session_message cannot target the Session that is calling it')
      }
      // A launch whose delivery status is unknown is retried here: the
      // reserved identity may not be listed yet, but its live Agent answers.
      const recoveryAgent = typeof input.requestId === 'string' && input.requestId.startsWith('session-launch:')
        && input.requestId.endsWith(`:${target}`) ? ctx.agents.get(target) : undefined
      const recoveryHeader = recoveryAgent?.session.header
      const resolution = resolveTarget(
        recoveryHeader === undefined || records.some(record => record.header.id === target)
          ? records
          : [...records, { header: recoveryHeader }],
        labels, target, self,
      )
      if (resolution.kind === 'self') {
        throw new Error('session_message cannot target the Session that is calling it')
      }
      if (resolution.kind === 'missing') {
        throw new Error(`No Session matches target "${target}". Call session_directory to find the Session id or exact title.`)
      }
      if (resolution.kind === 'ambiguous') {
        throw new Error(`Target "${target}" matches ${resolution.candidates.length} Sessions: `
          + `${renderCandidates(resolution.candidates, labels)}. `
          + 'Call session_message again with one sessionId.')
      }
      const { header } = resolution.record
      const title = labels.get(header.id) ?? header.id
      if (header.origin === 'subagent') {
        throw new Error(`Session "${title}" is a delegated subagent Session; use send_message with its agent name instead`)
      }
      if (archived.has(header.id)) {
        throw new Error(`Session "${title}" is archived; restore it in the Web client before sending`)
      }
      const mode = input.mode ?? 'queue'
      const senderId = facts.agent?.session?.id
      const senderTitle = senderId === undefined ? undefined : labels.get(senderId) ?? senderId
      const body = withSenderEnvelope(message, {
        ...(senderId === undefined ? {} : { senderId }),
        ...(senderTitle === undefined ? {} : { senderTitle }),
        reply: input.reply === true,
      })
      const requestId = typeof input.requestId === 'string' && input.requestId.trim() !== ''
        ? input.requestId.trim()
        : `session-message:${facts.callId}:${header.id}`
      const receipt = await ctx.agents.withoutInitiator(() =>
        deliverToSession(ctx, facts, header.id, body, { mode, requestId }))
      return {
        sessionId: header.id,
        title,
        mode,
        requestId,
        delivered: receipt.accepted,
        persisted: receipt.persisted,
        status: receipt.status,
        ...(receipt.failure === undefined ? {} : { failure: receipt.failure }),
      }
    },
  })

  ctx.tools.register({
    name: 'session_directory',
    description: DIRECTORY_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Case-insensitive text matched against Session titles, ids, and working directories. Omit to list the most recent Sessions.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_LIMIT,
          description: `Maximum number of rows to return; defaults to ${DEFAULT_LIMIT}.`,
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          sessions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                sessionId: { type: 'string' },
                title: { type: 'string' },
                cwd: { type: 'string' },
                createdAt: { type: 'integer' },
                archived: { type: 'boolean' },
                delegated: { type: 'boolean' },
                running: { type: 'boolean' },
              },
              required: ['sessionId', 'title', 'createdAt'],
              additionalProperties: false,
            },
          },
          total: { type: 'integer' },
          shown: { type: 'integer' },
        },
        required: ['sessions', 'total', 'shown'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    isConcurrencySafe: () => true,
    presentCall: () => ({ card: 'generic', title: 'List sessions', kind: 'read' }),
    async execute(args, exec) {
      const input = args
      const requested = input.limit === undefined ? DEFAULT_LIMIT : Number(input.limit)
      const limit = Number.isSafeInteger(requested) && requested > 0
        ? Math.min(requested, MAX_LIMIT)
        : DEFAULT_LIMIT
      const query = (typeof input.query === 'string' ? input.query : '').trim().toLowerCase()
      const rows = await collectSessions(ctx, exec, query)
      return {
        sessions: rows.slice(0, limit),
        total: rows.length,
        shown: Math.min(rows.length, limit),
      }
    },
  })

  ctx.tools.register({
    name: 'session_transcript',
    description: TRANSCRIPT_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'Session id or exact Session title. An ambiguous title returns candidates instead of guessing.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_READ_LIMIT,
          description: `Maximum number of messages to return, newest last; defaults to ${DEFAULT_READ_LIMIT}.`,
        },
      },
      required: ['target'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          title: { type: 'string' },
          total: { type: 'integer' },
          shown: { type: 'integer' },
          truncated: { type: 'boolean' },
          messages: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                seq: { type: 'integer' },
                role: { type: 'string' },
                time: { type: 'integer' },
                text: { type: 'string' },
              },
              required: ['seq', 'role', 'time', 'text'],
              additionalProperties: false,
            },
          },
        },
        required: ['sessionId', 'title', 'total', 'shown', 'truncated', 'messages'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    isConcurrencySafe: () => true,
    presentCall: args => ({
      card: 'generic',
      title: 'Read session transcript',
      kind: 'read',
      rawInput: typeof args?.target === 'string' ? args.target : undefined,
    }),
    presentResult: (args, result) => result.isError ? undefined : {
      card: 'generic',
      title: typeof args?.target === 'string' ? `Transcript read: ${args.target}` : 'Transcript read',
    },
    async execute(args, exec) {
      const input = args
      const facts = exec
      const target = typeof input.target === 'string' ? input.target.trim() : ''
      if (target === '') throw new Error('session_transcript requires a non-empty target')
      const requested = input.limit === undefined ? DEFAULT_READ_LIMIT : Number(input.limit)
      const limit = Number.isSafeInteger(requested) && requested > 0
        ? Math.min(requested, MAX_READ_LIMIT)
        : DEFAULT_READ_LIMIT
      const records = await ctx.sessionQuery.listSessions(facts.signal)
      const labels = projectedTitles(ctx, records)
      // Reading the calling Session is legitimate, so self is not excluded here.
      const resolution = resolveTarget(records, labels, target, undefined)
      if (resolution.kind === 'missing') {
        throw new Error(`No Session matches target "${target}". Call session_directory to find the Session id or exact title.`)
      }
      if (resolution.kind === 'ambiguous') {
        throw new Error(`Target "${target}" matches ${resolution.candidates.length} Sessions: `
          + `${renderCandidates(resolution.candidates, labels)}. `
          + 'Call session_transcript again with one sessionId.')
      }
      const { header } = resolution.record
      const title = labels.get(header.id) ?? header.id
      let surface
      try {
        surface = await ctx.sessionQuery.readSurface(header.id)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        throw new Error(`Cannot read Session "${title}": ${reason}`)
      }
      const messages = []
      for (const event of surface?.events ?? []) {
        const role = messageRole(event)
        if (role === undefined) continue
        const text = eventText(event)
        if (text === '') continue
        messages.push({ seq: event.seq, role, time: event.time, text: clipText(text) })
      }
      const window = messages.slice(-limit)
      return {
        sessionId: header.id,
        title,
        total: messages.length,
        shown: window.length,
        truncated: messages.length > window.length,
        messages: window,
      }
    },
  })

  ctx.tools.register({
    name: 'session_model_catalog',
    description: MODEL_CATALOG_DESCRIPTION,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          default: {
            type: 'object',
            properties: {
              provider: { type: 'string' },
              model: { type: 'string' },
              reasoningEffort: { type: 'string' },
            },
            required: ['provider', 'model'],
            additionalProperties: false,
          },
          models: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                provider: { type: 'string' },
                model: { type: 'string' },
                name: { type: 'string' },
                efforts: { type: 'array', items: { type: 'string' } },
                defaultEffort: { type: 'string' },
              },
              required: ['provider', 'model'],
              additionalProperties: false,
            },
          },
          total: { type: 'integer' },
        },
        required: ['default', 'models', 'total'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    isConcurrencySafe: () => true,
    presentCall: () => ({ card: 'generic', title: 'List model routes', kind: 'read' }),
    async execute() {
      let catalog
      try {
        catalog = await readModelCatalog(ctx)
      } catch (error) {
        throw new Error(`session_model_catalog cannot read the model catalog: ${error instanceof Error ? error.message : String(error)}`)
      }
      const models = []
      for (const group of catalog.groups) {
        for (const entry of group.models) {
          const efforts = entry.reasoning?.efforts ?? []
          const defaultEffort = entry.reasoning?.defaultEffort
          models.push({
            provider: group.id,
            model: entry.id,
            ...(typeof entry.name === 'string' && entry.name !== '' ? { name: entry.name } : {}),
            ...(efforts.length > 0
              ? {
                  efforts: efforts.map(candidate => candidate.id),
                  ...(typeof defaultEffort === 'string' ? { defaultEffort } : {}),
                }
              : {}),
          })
        }
      }
      return {
        default: {
          provider: catalog.default.provider,
          model: catalog.default.model,
          ...(catalog.default.reasoningEffort === undefined ? {} : { reasoningEffort: catalog.default.reasoningEffort }),
        },
        models,
        total: models.length,
      }
    },
  })

  ctx.tools.register({
    name: 'session_preset_catalog',
    description: PRESET_CATALOG_DESCRIPTION,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          presets: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                description: { type: 'string' },
                isDefault: { type: 'boolean' },
                broken: { type: 'string' },
              },
              required: ['id'],
              additionalProperties: false,
            },
          },
          total: { type: 'integer' },
        },
        required: ['presets', 'total'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    isConcurrencySafe: () => true,
    presentCall: () => ({ card: 'generic', title: 'List agent presets', kind: 'read' }),
    async execute() {
      const presets = ctx.get('agentPresets')
      if (presets === undefined) return { presets: [], total: 0 }
      const roster = await presetRoster(presets)
      const rows = roster.map(preset => ({
        id: preset.id,
        ...(preset.name === undefined ? {} : { name: preset.name }),
        ...(preset.description === undefined ? {} : { description: preset.description }),
        ...(preset.id === presets.defaultId ? { isDefault: true } : {}),
        ...(preset.broken === undefined ? {} : { broken: preset.broken }),
      }))
      return { presets: rows, total: rows.length }
    },
  })
}

/**
 * Read the permission preset a fresh Session runs, for the launch receipt.
 * The value is the user's current default pinned at creation; reporting it
 * lets the calling model warn about approvals that need a human in the new
 * Session. Best-effort: a missing projection service omits the field.
 * @param ctx - Host context.
 * @param session - the freshly created Session.
 * @returns the preset name, or undefined when it cannot be read.
 */
function readPermissionPreset(ctx, session) {
  try {
    const projections = ctx.get('sessionProjections')
    const snapshot = projections?.getProjections
      ? projections.getProjections(session, ['permissions'])
      : projections?.snapshot(session, ['permissions'])
    const value = snapshot?.values?.permissions?.currentValue
    return typeof value === 'string' && value !== '' ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Read the approval policy pinned on a fresh Session, for the launch receipt.
 * `ask` is the actionable signal: operations in the new Session may need a
 * human answer there. Best-effort: a missing approval service omits the field.
 * @param ctx - Host context.
 * @param session - the freshly created Session.
 * @returns 'ask' | 'never', or undefined when it cannot be read.
 */
function readApprovalPolicy(ctx, session) {
  try {
    const policy = ctx.get('approval')?.overrideOf(session)
    return policy === 'ask' || policy === 'never' ? policy : undefined
  } catch {
    return undefined
  }
}

/**
 * Read the title projection of a Session, best-effort.
 * @param ctx - Host context.
 * @param session - Session whose title is read.
 * @returns the projected title, or undefined.
 */
function readProjectedTitle(ctx, session) {
  try {
    const projections = ctx.get('sessionProjections')
    const snapshot = projections?.getProjections
      ? projections.getProjections(session, ['title'])
      : projections?.snapshot(session, ['title'])
    const title = snapshot?.values?.title
    return typeof title === 'string' && title !== '' ? title : undefined
  } catch {
    return undefined
  }
}

/**
 * Wrap one relayed message with the sending Session's identity, and with the
 * exact way to answer when the caller asked for a report. The envelope is
 * model-facing and deployment-neutral (English); the receiving model answers
 * in the task's own language.
 * @param message - caller-supplied body.
 * @param options - sender identity and whether a report was requested.
 * @returns model-facing body.
 */
function withSenderEnvelope(message, options) {
  if (options.senderId === undefined || options.senderTitle === undefined) return message
  const head = `[Message from session "${options.senderTitle}" (${options.senderId})]`
  if (!options.reply) return `${head}\n\n${message}`
  return [
    head,
    '',
    message,
    '',
    replyInstruction(options),
  ].join('\n')
}

/**
 * Append only the return address a reply-requested launch needs. The task
 * itself stays verbatim: no sender framing is added to a launched Session's
 * first message beyond what answering requires.
 * @param message - caller-supplied task.
 * @param options - sender identity (may be partial).
 * @returns model-facing body.
 */
function withReplyEnvelope(message, options) {
  if (options.senderId === undefined || options.senderTitle === undefined) return message
  return [message, '', replyInstruction(options)].join('\n')
}

/**
 * The one reply-path instruction shared by both envelopes.
 * @param options - sender identity.
 * @returns the instruction line.
 */
function replyInstruction(options) {
  return `[Reply path: when done, send your result to session "${options.senderTitle}" (${options.senderId}) `
    + 'with session_message, then stop. Do not wait or poll.]'
}

/**
 * Deliver one message to the target Session through the controller's prompt
 * admission path, then confirm the durability checkpoint.
 * @param ctx - Host context.
 * @param exec - tool execution facts.
 * @param targetSessionId - Session that receives the message.
 * @param body - model-facing text to deliver.
 * @param options - delivery mode and prompt request id.
 * @returns admission state and whether a durability checkpoint is confirmed.
 */
async function deliverToSession(ctx, exec, targetSessionId, body, options) {
  try {
    await ctx.sessionController.prompt({
      requestId: options.requestId,
      sessionId: targetSessionId,
      mode: options.mode,
      content: [{ type: 'text', text: body }],
    }, exec.signal)
  } catch (error) {
    // Keep the reason: an unknown status without it is not actionable.
    return {
      accepted: false,
      persisted: false,
      status: 'unknown',
      failure: `Prompt admission failed: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const agent = ctx.agents.get(targetSessionId)
  let persisted = false
  if (agent !== undefined) {
    try {
      persisted = await ctx.sessions.flush(agent.session)
    } catch {
      persisted = false
    }
  }
  return { accepted: true, persisted, status: 'accepted' }
}

/**
 * Project the Sessions this caller may address, without the calling Session.
 * @param ctx - Host context.
 * @param exec - tool execution facts.
 * @param query - lowercased filter text, or an empty string for all rows.
 * @returns rows ordered newest first.
 */
async function collectSessions(ctx, exec, query) {
  const records = await ctx.sessionQuery.listSessions(exec.signal)
  const archived = archivedSessionIds(ctx)
  const labels = projectedTitles(ctx, records)
  const self = exec.agent?.session?.id
  const rows = []
  for (const record of records) {
    const { header } = record
    if (self !== undefined && header.id === self) continue
    const live = ctx.agents.get(header.id)
    const row = {
      sessionId: header.id,
      title: labels.get(header.id) ?? header.id,
      createdAt: header.createdAt,
      ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
      ...(archived.has(header.id) ? { archived: true } : {}),
      ...(header.origin === 'subagent' ? { delegated: true } : {}),
      ...(live?.status === 'running' ? { running: true } : {}),
    }
    if (query !== '' && !matchesQuery(row, query)) continue
    rows.push(row)
  }
  return rows
}

/**
 * Whether one row mentions the filter text in a place a user would name.
 * @param row - projected Session row.
 * @param query - lowercased filter text.
 * @returns whether the row matches.
 */
function matchesQuery(row, query) {
  return row.title.toLowerCase().includes(query)
    || row.sessionId.toLowerCase().includes(query)
    || (row.cwd ?? '').toLowerCase().includes(query)
}

/**
 * Read display titles from Session projections without folding any log.
 * Attached Sessions answer from their live cut; cold Sessions use the
 * projection cache when it is composed, otherwise they stay titled by id.
 * @param ctx - Host context.
 * @param records - listed logical Sessions.
 * @returns display title per Session id.
 */
function projectedTitles(ctx, records) {
  const projections = ctx.get('sessionProjections')
  const attached = new Map(ctx.sessions.list().map(session => [session.id, session]))
  const keys = ['title', 'subagent']
  const labels = new Map()
  for (const record of records) {
    const session = attached.get(record.header.id)
    let snapshot
    try {
      // DSH 0.3 removed the projection cache's `cachedSnapshot` facade; the
      // registry exposes the replacement read face, which also accepts a
      // record written under an older Session format version.
      snapshot = session !== undefined && projections !== undefined
        ? projections.getProjections(session, keys)
        : projections?.getProjectionsFromCache?.(record.header, keys, { acceptLowerFormatVersion: true })
    } catch {
      snapshot = undefined
    }
    const values = snapshot?.values
    const title = typeof values?.title === 'string' ? values.title : undefined
    const subagent = values?.subagent
    const label = subagent !== null && typeof subagent === 'object'
      && typeof subagent.label === 'string'
      ? subagent.label
      : title
    if (label !== undefined) labels.set(record.header.id, label)
  }
  return labels
}

/**
 * Read the archived Session ids the Workspace registry currently reports.
 * @param ctx - Host context.
 * @returns archived ids; empty without a registry.
 */
function archivedSessionIds(ctx) {
  const registry = ctx.get('workspaceRegistry')
  return new Set(registry?.archivedSessionIds ?? [])
}

/**
 * Resolve a session id or exact title to one listed Session.
 * Ids win over titles, exact titles over substring titles, and every
 * ambiguous or unknown outcome returns the candidates the caller should show.
 * @param records - listed logical Sessions.
 * @param labels - display title per Session id.
 * @param target - id or title supplied by the model.
 * @param self - calling Session id.
 * @returns the resolution the caller reports from.
 */
function resolveTarget(records, labels, target, self) {
  const byId = records.find(record => record.header.id === target)
  if (byId !== undefined) {
    return self !== undefined && byId.header.id === self ? { kind: 'self' } : { kind: 'found', record: byId }
  }
  const exact = records.filter(record => labels.get(record.header.id) === target)
  const exactFirst = exact[0]
  if (exact.length === 1 && exactFirst !== undefined) return resolveSelfCheck(exactFirst, self)
  if (exact.length > 1) return { kind: 'ambiguous', candidates: exact.slice(0, MAX_CANDIDATES) }
  const lower = target.toLowerCase()
  const partial = records.filter(record => (labels.get(record.header.id) ?? '').toLowerCase().includes(lower))
  const partialFirst = partial[0]
  if (partial.length === 1 && partialFirst !== undefined) return resolveSelfCheck(partialFirst, self)
  if (partial.length > 1) return { kind: 'ambiguous', candidates: partial.slice(0, MAX_CANDIDATES) }
  return { kind: 'missing', candidates: [] }
}

/**
 * Reject a resolved Session that is the caller itself.
 * @param record - resolved listed Session.
 * @param self - calling Session id.
 * @returns the resolution for a resolved record.
 */
function resolveSelfCheck(record, self) {
  return self !== undefined && record.header.id === self ? { kind: 'self' } : { kind: 'found', record }
}

/**
 * Render candidate rows for an error that asks the model to disambiguate.
 * @param candidates - listed Sessions.
 * @param labels - display title per Session id.
 * @returns comma-separated `title (id)` entries.
 */
function renderCandidates(candidates, labels) {
  return candidates
    .map(record => `${labels.get(record.header.id) ?? record.header.id} (${record.header.id})`)
    .join(', ')
}

/**
 * Role of one surface event, or undefined for rows a read does not project.
 * @param event - surface event from `sessionQuery.readSurface`.
 * @returns the readable role.
 */
function messageRole(event) {
  if (event?.type === 'user/message') return 'user'
  if (event?.type === 'assistant/message') return 'assistant'
  return undefined
}

/**
 * Concatenate the visible text blocks of one surface event.
 * Reasoning, images, files, and tool calls are deliberately left out.
 * @param event - surface event from `sessionQuery.readSurface`.
 * @returns trimmed text, or an empty string when the row carries none.
 */
function eventText(event) {
  const data = event?.data
  const content = data?.content ?? data?.message?.content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    const candidate = block
    if (candidate?.type === 'text' && typeof candidate.text === 'string') parts.push(candidate.text)
  }
  return parts.join('\n').trim()
}

/**
 * Bound one message text to the size a reading model should receive.
 * @param text - non-empty message text.
 * @returns the text, with an ellipsis when it was cut.
 */
function clipText(text) {
  return text.length <= MAX_MESSAGE_CHARS ? text : `${text.slice(0, MAX_MESSAGE_CHARS)}…`
}

/**
 * Read the model route the caller requested, if any.
 * @param input - raw tool arguments.
 * @returns the route, or undefined when no model was named.
 * @throws when only half a route (provider or model alone) was supplied.
 */
function requestedModelRoute(input) {
  const provider = typeof input.provider === 'string' ? input.provider.trim() : ''
  const model = typeof input.model === 'string' ? input.model.trim() : ''
  const effort = typeof input.reasoningEffort === 'string' ? input.reasoningEffort.trim() : ''
  if (provider === '' && model === '' && effort === '') return undefined
  if (provider === '' || model === '') {
    throw new Error('session_launch takes provider and model together; pass both, or neither to use the default model')
  }
  return { provider, model, ...(effort === '' ? {} : { reasoningEffort: effort }) }
}

/**
 * Read the live model catalog across DSH generations.
 *
 * DSH 0.3 moved the catalog from the Session controller to the dedicated
 * `modelController` service (`ctx.remote.models.catalog()` on the client side,
 * `modelController.catalog()` on the Host). Older builds only expose
 * `sessionController.modelCatalog()`, kept here as a fallback so the same
 * plugin still runs on 0.2.x.
 * @param ctx - Host context.
 * @returns the deployment model catalog.
 */
async function readModelCatalog(ctx) {
  const controller = ctx.get('modelController')
  if (controller !== undefined && typeof controller.catalog === 'function') {
    return controller.catalog()
  }
  if (typeof ctx.sessionController?.modelCatalog === 'function') {
    return ctx.sessionController.modelCatalog()
  }
  throw new Error('no model catalog service is composed (modelController.catalog is unavailable)')
}

/**
 * Validate a requested model route against the live model catalog, before the
 * Session exists, and complete an omitted reasoning effort from the user's
 * last manual selection for the same route, else the provider default.
 * @param ctx - Host context.
 * @param route - caller-requested provider and model.
 * @returns the route to record, with the effort completed when known.
 */
async function resolveModelRoute(ctx, route) {
  let catalog
  try {
    catalog = await readModelCatalog(ctx)
  } catch (error) {
    throw new Error(`session_launch cannot read the model catalog: ${error instanceof Error ? error.message : String(error)}`)
  }
  const group = catalog.groups.find(candidate => candidate.id === route.provider)
  const entry = group?.models.find(candidate => candidate.id === route.model)
  if (group === undefined || entry === undefined) {
    throw new Error(`model "${route.provider}/${route.model}" is not in the model catalog. ${renderModelCatalog(catalog)}`)
  }
  const efforts = entry.reasoning?.efforts
  if (route.reasoningEffort !== undefined
    && !efforts?.some(candidate => candidate.id === route.reasoningEffort)) {
    throw new Error(`reasoning effort "${route.reasoningEffort}" is not supported by "${route.provider}/${route.model}". `
      + `Supported efforts: ${efforts?.map(candidate => candidate.id).join(', ') || '(none)'}.`)
  }
  if (route.reasoningEffort !== undefined) return route
  const fromDefault = catalog.default.provider === route.provider && catalog.default.model === route.model
    ? catalog.default.reasoningEffort
    : undefined
  const effort = fromDefault ?? entry.reasoning?.defaultEffort
  if (effort !== undefined && !efforts?.some(candidate => candidate.id === effort)) {
    throw new Error(`reasoning effort "${effort}" is not supported by "${route.provider}/${route.model}". `
      + `Supported efforts: ${efforts?.map(candidate => candidate.id).join(', ') || '(none)'}.`)
  }
  return effort === undefined ? route : { ...route, reasoningEffort: effort }
}

/**
 * Render the model catalog as one retry-ready list with labelled fields.
 * @param catalog - live Host model catalog.
 * @returns a sentence with up to {@link MAX_CATALOG_ROWS} labelled rows.
 */
function renderModelCatalog(catalog) {
  const rows = []
  for (const group of catalog.groups) {
    for (const model of group.models) rows.push(`provider=${group.id} model=${model.id}`)
  }
  const shown = rows.slice(0, MAX_CATALOG_ROWS)
  const effort = catalog.default.reasoningEffort
  return `Default: provider=${catalog.default.provider} model=${catalog.default.model}${effort === undefined ? '' : ` @ ${effort}`}. `
    + `Available: ${shown.join('; ')}${rows.length > shown.length ? '; …' : ''}. `
    + 'Call session_launch again with an exact provider and model id; session_model_catalog lists this catalog with reasoning efforts.'
}

/**
 * One-line label of the applied model route for the tool result.
 * @param route - the route that was recorded.
 * @returns `provider/model`, plus ` @ effort` when one was given.
 */
function describeModelRoute(route) {
  return `${route.provider}/${route.model}${route.reasoningEffort === undefined ? '' : ` @ ${route.reasoningEffort}`}`
}

/**
 * Resolve a requested Agent preset id or spoken name against the live roster,
 * before the Session exists. Exact id wins; a spoken name matches display
 * names and ids, exact before partial; ambiguity and misses name the roster.
 * @param ctx - Host context.
 * @param requested - caller-supplied preset id or spoken name.
 * @returns the preset id the new Session runs.
 */
async function resolveAgentPreset(ctx, requested) {
  const presets = ctx.get('agentPresets')
  if (presets === undefined) {
    throw new Error('this deployment composes no Agent preset roster, so session_launch cannot run a named preset. '
      + 'Omit agentPreset to use the default composition.')
  }
  const roster = await presetRoster(presets)
  const exact = roster.find(preset => preset.id === requested)
  if (exact !== undefined) {
    if (exact.broken !== undefined) {
      throw new Error(`agent preset "${requested}" is currently unavailable: ${exact.broken}`)
    }
    return exact.id
  }
  const wanted = nameKey(requested)
  if (wanted !== '') {
    const usable = roster.filter(preset => preset.broken === undefined)
    for (const partial of [false, true]) {
      const candidates = presetMatches(usable, wanted, partial)
      const only = candidates[0]
      if (candidates.length === 1 && only !== undefined) return only.id
      if (candidates.length > 1) {
        throw new Error(`agent preset "${requested}" matches ${candidates.length} presets: ${renderPresetCandidates(candidates)}. `
          + 'Call session_launch again with one preset id.')
      }
    }
  }
  throw new Error(`agent preset "${requested}" is not in the preset roster. ${renderPresetRoster(roster, presets.defaultId)}`)
}

/**
 * Read the preset roster, wrapping a registry failure as a tool error.
 * @param presets - preset registry service.
 * @returns roster rows in registry order.
 */
async function presetRoster(presets) {
  try {
    return await presets.list()
  } catch (error) {
    throw new Error(`cannot read the preset roster: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Which usable presets answer to a normalized spoken name.
 * @param presets - presets without an activation failure.
 * @param wanted - normalized name the caller supplied.
 * @param partial - whether containment counts, or only an exact key.
 * @returns the matching presets, in roster order.
 */
function presetMatches(presets, wanted, partial) {
  return presets.filter(preset => {
    const name = nameKey(preset.name ?? '')
    const id = nameKey(preset.id)
    return partial ? name.includes(wanted) || id.includes(wanted) : name === wanted || id === wanted
  })
}

/**
 * Render candidate rows for an error that asks the model to disambiguate.
 * @param candidates - matching presets.
 * @returns comma-separated `id (name)` entries.
 */
function renderPresetCandidates(candidates) {
  return candidates
    .slice(0, MAX_CANDIDATES)
    .map(preset => `${preset.id}${preset.name === undefined ? '' : ` (${preset.name})`}`)
    .join(', ')
}

/**
 * Render the preset roster as one retry-ready list, default first.
 * @param roster - every declared preset, including broken ones.
 * @param defaultId - preset a request without a preset would run.
 * @returns a sentence with up to {@link MAX_PRESET_ROWS} labelled rows.
 */
function renderPresetRoster(roster, defaultId) {
  const rows = roster.map(preset => `id=${preset.id}${preset.name === undefined ? '' : ` name=${preset.name}`}`
    + `${preset.id === defaultId ? ' (default)' : ''}${preset.broken === undefined ? '' : ' (broken)'}`)
  return `Default: ${defaultId}. `
    + `Available: ${rows.slice(0, MAX_PRESET_ROWS).join('; ')}${rows.length > MAX_PRESET_ROWS ? '; …' : ''}. `
    + 'Call session_launch again with an exact preset id; session_preset_catalog lists this roster with descriptions.'
}

/**
 * Resolve a directory argument against the calling Session.
 * @param exec - tool execution facts.
 * @param value - absolute or relative directory.
 * @returns resolved directory path.
 */
function resolveDirectory(exec, value) {
  if (/^[A-Za-z]:[\\/]/u.test(value) || value.startsWith('/') || value.startsWith('\\\\')) return value
  const base = exec.agent?.session?.header?.cwd
  return base === undefined ? value : `${base.replace(/[\\/]+$/u, '')}/${value}`
}

/**
 * Resolve the `cwd` argument of `session_launch` to a directory that exists.
 * An argument naming an existing directory wins outright; otherwise it is
 * matched against registered Workspaces and listed Session directories, so a
 * spoken name lands where the sidebar shows it. Several matches are reported
 * as candidates rather than guessed, and a definite miss names the known
 * directories so the calling model can retry instead of inventing a path.
 * @param ctx - Host context.
 * @param exec - tool execution facts.
 * @param requested - caller-supplied directory or name.
 * @returns an existing absolute directory.
 */
async function resolveCreateDirectory(ctx, exec, requested) {
  const direct = resolveDirectory(exec, requested)
  if (await directoryExists(direct)) return direct
  const known = await knownDirectories(ctx, exec)
  const paths = []
  for (const entry of known) {
    if (!directoryMatches(entry, requested)) continue
    if (!paths.includes(entry.path)) paths.push(entry.path)
  }
  if (paths.length > 1) {
    throw new Error(`Session directory "${requested}" matches ${paths.length} known directories: ${paths.join(', ')}. `
      + 'Call session_launch again with one full path.')
  }
  const only = paths[0]
  if (only !== undefined && await directoryExists(only)) return only
  const inherited = exec.agent?.session?.header?.cwd
  throw new Error(`Session directory "${requested}" is neither an existing directory nor a known Workspace or Session directory. `
    + `${describeKnownDirectories(known, requested)} `
    + (inherited === undefined
      ? 'Call session_launch again with an absolute path.'
      : `Omit cwd to use the calling Session directory (${inherited}), or pass an absolute path.`))
}

/**
 * Whether a path currently names a directory.
 * @param path - candidate directory.
 * @returns whether the directory exists.
 */
async function directoryExists(path) {
  try {
    const info = await stat(path)
    if (!info.isDirectory()) throw new Error(`Session directory "${path}" is not a directory`)
    return true
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    throw error
  }
}

/**
 * The main directory of one registered Workspace.
 *
 * DSH 0.3 exposes it as the `path` getter. DSH 0.4 removed `path` and resolves
 * it through the environment registry
 * (`registry.environments.mainDirectory(workspace.defaultEnvironmentId)`),
 * which throws for an unknown environment id. A workspace whose directory
 * cannot be resolved yields null and the caller skips it.
 * @param registry - the workspaceRegistry service.
 * @param workspace - one entry of `registry.list()`.
 * @returns the main directory, or null.
 */
function workspaceDirectory(registry, workspace) {
  if (workspace === null || typeof workspace !== 'object') return null
  if (typeof workspace.path === 'string' && workspace.path !== '') return workspace.path
  const environments = registry?.environments
  if (typeof environments?.mainDirectory !== 'function') return null
  try {
    const directory = environments.mainDirectory(workspace.defaultEnvironmentId)
    return typeof directory === 'string' && directory !== '' ? directory : null
  } catch {
    return null
  }
}

/**
 * The directories this Host can name: registered Workspaces, then the working
 * directory of every listed Session.
 * @param ctx - Host context.
 * @param exec - tool execution facts.
 * @returns known directories in Workspace order, then Session order.
 */
async function knownDirectories(ctx, exec) {
  const known = []
  const registry = ctx.get('workspaceRegistry')
  if (typeof registry?.list === 'function') {
    try {
      for (const workspace of registry.list()) {
        const directory = workspaceDirectory(registry, workspace)
        if (directory === null) continue
        known.push({
          path: directory,
          ...(typeof workspace.title === 'string' && workspace.title !== '' ? { title: workspace.title } : {}),
        })
      }
    } catch {
      // An unavailable registry leaves only the Session directories below.
    }
  }
  const records = await ctx.sessionQuery.listSessions(exec.signal)
  const labels = projectedTitles(ctx, records)
  for (const record of records) {
    const cwd = record.header.cwd
    if (cwd === undefined || cwd === '') continue
    const title = labels.get(record.header.id)
    known.push({ path: cwd, ...(title === undefined ? {} : { title }) })
  }
  return known
}

/**
 * Whether one known directory answers to a spoken name.
 * @param entry - known directory.
 * @param requested - caller-supplied name.
 * @returns whether the name selects this directory.
 */
function directoryMatches(entry, requested) {
  const wanted = nameKey(requested)
  if (wanted === '') return false
  const last = entry.path.split(/[\\/]+/u).filter(segment => segment !== '').at(-1)
  if (entry.title !== undefined && nameKey(entry.title) === wanted) return true
  if (last !== undefined && nameKey(last) === wanted) return true
  const suffix = pathKey(entry.path)
  const wantedSuffix = pathKey(requested)
  return suffix === wantedSuffix || suffix.endsWith(`/${wantedSuffix}`)
}

/**
 * Comparison key for one path segment or a Chinese/English directory name.
 * @param value - raw name.
 * @returns lowercased name without separators or padding punctuation.
 */
function nameKey(value) {
  return value.toLowerCase().replace(/[\s_\-]+/gu, '')
}

/**
 * Comparison key for a whole directory path, keeping segment boundaries.
 * @param value - raw path.
 * @returns lowercased, separator-normalized path.
 */
function pathKey(value) {
  return value.split(/[\\/]+/u).filter(segment => segment !== '').map(nameKey).join('/')
}

/**
 * Name the directories a failed resolution could have meant, closest first.
 * @param known - known directories.
 * @param requested - caller-supplied name.
 * @returns one sentence listing at most {@link MAX_CANDIDATES} paths.
 */
function describeKnownDirectories(known, requested) {
  const paths = []
  for (const entry of known) {
    if (!paths.includes(entry.path)) paths.push(entry.path)
  }
  if (paths.length === 0) return 'No Workspace or Session directory is known yet.'
  const wanted = nameKey(requested)
  const related = paths.filter(path => wanted !== '' && nameKey(path).includes(wanted))
  const shown = (related.length > 0 ? related : paths).slice(0, MAX_CANDIDATES)
  return `Known directories: ${shown.join(', ')}${paths.length > shown.length ? ', …' : ''}.`
}
