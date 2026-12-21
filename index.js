export const name = 'dsh-think-ahead'
export const inject = ['webServer']

const API_PREFIX = '/think-ahead/api'
const MAX_BODY_BYTES = 64 * 1024
const MAX_HISTORY_MESSAGES = 20
const MAX_HISTORY_CHARS = 16000
const MAX_MESSAGE_CHARS = 6000
const MAX_SUGGESTION_CHARS = 120
const GENERATION_TIMEOUT_MS = 45000

const SYSTEM_PROMPT = [
  '你是 DeepSeek Harness 的“先想一步”下一句输入建议生成器。',
  '你的唯一任务是根据对话记录，预测用户接下来最可能直接发送的一条消息。',
  '',
  '规则：',
  '1. 以用户的第一人称口吻写，像用户本人会输入的话；不要替 AI 回答，也不要继续 AI 的回复。',
  '2. 使用对话本身的语言，通常与用户最近一条消息的语言一致。',
  '3. 具体承接最后一条 AI 回复：优先推进当前任务、确认下一步、回答 AI 的提问、补充关键信息，或请 AI 继续处理；不要空泛寒暄，不要重复用户已经说过的话或 AI 刚给出的内容。',
  '4. 只输出建议的消息正文，一句自然的话，尽量 8~40 个汉字（英文按相近长度），最长不超过 60 个汉字。',
  '5. 不要换行，不要加引号、编号、前缀、解释、括号备注或表情标签。',
  '6. 如果对话没有明确下一步，就生成一句自然、简短、能推动对话继续的话。',
].join('\n')

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.name = 'HttpError'
    this.status = status
  }
}

function errorText(error) {
  if (error instanceof Error) return error.message || error.name
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

function clipText(text, limit) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (value.length <= limit) return value
  return `${value.slice(0, Math.max(0, limit - 1))}…`
}

function writeJson(response, status, value) {
  if (response.writableEnded || response.destroyed) return
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(body)
}

async function readJsonBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'request body is too large')
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) throw new HttpError(400, 'request body must be a JSON object')
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new HttpError(400, 'request body is not valid JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'request body must be a JSON object')
  }
  return parsed
}

function validateSessionId(value) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 512) {
    throw new HttpError(400, 'sessionId must be a non-empty string')
  }
  return value
}

function normalizeMessages(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_HISTORY_MESSAGES) {
    throw new HttpError(400, `messages must contain 1 to ${MAX_HISTORY_MESSAGES} entries`)
  }
  const messages = []
  let total = 0
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new HttpError(400, 'each message must be an object')
    }
    if (item.role !== 'user' && item.role !== 'assistant') {
      throw new HttpError(400, 'message role must be user or assistant')
    }
    if (typeof item.content !== 'string') {
      throw new HttpError(400, 'message content must be a string')
    }
    const content = item.content.replace(/\r\n?/g, '\n').trim()
    if (!content) continue
    if (content.length > MAX_MESSAGE_CHARS) {
      throw new HttpError(400, 'message content is too long')
    }
    total += content.length
    if (total > MAX_HISTORY_CHARS) {
      throw new HttpError(400, 'conversation history is too large')
    }
    messages.push({ role: item.role, content })
  }
  if (messages.length === 0) throw new HttpError(400, 'messages must contain text')
  if (messages[messages.length - 1].role !== 'assistant') {
    throw new HttpError(400, 'the last message must be an assistant reply')
  }
  return messages
}

function validateModelField(value) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (!text || text.length > 300 || /[\u0000-\u001f\u007f]/.test(text)) return undefined
  return text
}

function readSelection(body) {
  const provider = validateModelField(body.provider)
  const model = validateModelField(body.model)
  return provider && model ? { provider, model } : undefined
}

function normalizeAvoid(value) {
  if (typeof value !== 'string') return ''
  const text = value.replace(/\s+/g, ' ').trim()
  return text.length > 200 ? text.slice(0, 200) : text
}

function buildPrompt(messages, avoid) {
  const lines = messages.map(message => {
    const speaker = message.role === 'user' ? '用户' : 'AI 助手'
    return `${speaker}：${message.content}`
  }).join('\n\n')
  const avoidLine = avoid
    ? `上一句已推荐过：「${avoid}」。这次换一个不同的说法或角度，不要原样重复。\n\n`
    : ''
  return [
    '以下是用户与 AI 助手的最近对话：',
    '<对话记录>',
    lines,
    '</对话记录>',
    '',
    avoidLine + '请生成在最后一条 AI 回复之后，用户接下来最可能直接发送的一条消息。只输出消息正文。',
  ].join('\n')
}

function normalizeSuggestion(raw) {
  let text = typeof raw === 'string'
    ? raw.replace(/^\uFEFF/, '').replace(/\u200B/g, '').trim()
    : ''
  if (!text) return ''

  const fenced = text.match(/^```[^\n]*\n([\s\S]*?)\n```$/)
  if (fenced) text = fenced[1].trim()

  const lines = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
  if (lines.length === 0) return ''
  text = lines[0]

  text = text.replace(/^(?:[-*•]\s+|\d+[.、)）]\s*)/, '')
  for (let i = 0; i < 3; i++) {
    const next = text.replace(
      /^(?:下一句(?:回复)?(?:建议)?|建议回复|回复建议|建议|回复|用户(?:可能的回复)?|你可能想说|猜你想说|输入)\s*[:：]\s*/i,
      '',
    )
    if (next === text) break
    text = next
  }

  const quotePairs = [
    ['“', '”'],
    ['"', '"'],
    ["'", "'"],
    ['「', '」'],
    ['『', '』'],
    ['‘', '’'],
    ['《', '》'],
  ]
  let changed = true
  while (changed && text) {
    changed = false
    for (const [open, close] of quotePairs) {
      if (text.length >= open.length + close.length + 1
        && text.startsWith(open) && text.endsWith(close)) {
        const inner = text.slice(open.length, -close.length).trim()
        if (inner) {
          text = inner
          changed = true
        }
      }
    }
  }

  text = text.replace(/\s+/g, ' ').trim()
  if (text.length > MAX_SUGGESTION_CHARS) {
    const head = text.slice(0, MAX_SUGGESTION_CHARS)
    const lastPunctuation = Math.max(
      head.lastIndexOf('。'),
      head.lastIndexOf('！'),
      head.lastIndexOf('？'),
      head.lastIndexOf('!'),
      head.lastIndexOf('?'),
    )
    text = lastPunctuation >= 20
      ? head.slice(0, lastPunctuation + 1)
      : head.trim()
  }
  return text
}

async function generateSuggestion(llm, selection, prompt, options) {
  let stream
  try {
    stream = llm.stream({
      provider: selection.provider,
      model: selection.model,
      system: SYSTEM_PROMPT,
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: prompt }],
      }],
      sessionId: options.sessionId,
      signal: options.signal,
    })
  } catch (error) {
    throw new Error(`could not start model call: ${errorText(error)}`)
  }

  let deltaText = ''
  let blockText = ''
  let finished = false
  for await (const chunk of stream) {
    if (!chunk || typeof chunk !== 'object') continue
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      deltaText += chunk.text
    } else if (chunk.type === 'block-end'
      && chunk.block?.type === 'text'
      && typeof chunk.block.text === 'string') {
      blockText += chunk.block.text
    } else if (chunk.type === 'finish') {
      finished = true
      const kind = chunk.reason?.kind
      if (kind === 'error' || kind === 'aborted') {
        const failure = chunk.reason?.failure
        const code = failure?.code ? ` (${failure.code})` : ''
        const message = failure?.message || `model ${kind}`
        throw new Error(`model ${kind}${code}: ${message}`)
      }
      if (kind !== 'stop') {
        throw new Error(`model ended with ${kind || 'unknown reason'}`)
      }
      break
    }
  }
  if (!finished) throw new Error('model stream ended before finish')
  return deltaText.trim() ? deltaText : blockText
}

function createHandler(ctx, jobs) {
  return async function handleHttp(request, response) {
    try {
      const url = new URL(request.url ?? '/', 'http://dsh.internal')
      if (url.pathname !== `${API_PREFIX}/suggest`) {
        throw new HttpError(404, 'not found')
      }
      if (request.method !== 'POST') {
        response.setHeader?.('allow', 'POST')
        throw new HttpError(405, 'method not allowed')
      }
      if (request.headers?.['x-think-ahead'] !== 'suggest') {
        throw new HttpError(403, 'missing same-origin request header')
      }

      const body = await readJsonBody(request)
      const sessionId = validateSessionId(body.sessionId)
      const messages = normalizeMessages(body.messages)
      const avoid = normalizeAvoid(body.avoid)

      const llm = (typeof ctx.get === 'function' ? ctx.get('llm') : undefined) ?? ctx.llm
      if (!llm || typeof llm.stream !== 'function') {
        throw new HttpError(503, 'LLM service is unavailable')
      }

      let selection = readSelection(body)
      if (!selection) {
        const defaults = (typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : undefined)
          ?? ctx.agentDefaultModel
        let current
        try {
          current = defaults?.currentSelection?.()
        } catch {}
        const provider = validateModelField(current?.provider)
        const model = validateModelField(current?.model)
        if (provider && model) selection = { provider, model }
      }
      if (!selection) throw new HttpError(503, 'no default model is configured')

      const prompt = buildPrompt(messages, avoid)
      const previous = jobs.get(sessionId)
      if (previous) previous.controller.abort()
      const controller = new AbortController()
      const job = { controller }
      jobs.set(sessionId, job)

      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, GENERATION_TIMEOUT_MS)
      const onClose = () => {
        if (!response.writableEnded) controller.abort()
      }
      response.on?.('close', onClose)

      try {
        const raw = await generateSuggestion(llm, selection, prompt, {
          sessionId,
          signal: controller.signal,
        })
        if (controller.signal.aborted) throw new HttpError(499, 'suggestion cancelled')
        const suggestion = normalizeSuggestion(raw)
        if (!suggestion) throw new HttpError(502, 'model returned no usable suggestion')
        writeJson(response, 200, {
          ok: true,
          suggestion,
          provider: selection.provider,
          model: selection.model,
        })
      } catch (error) {
        if (response.writableEnded || response.destroyed) return
        if (timedOut) throw new HttpError(504, 'suggestion generation timed out')
        if (controller.signal.aborted) {
          writeJson(response, 499, { ok: false, error: 'suggestion cancelled' })
          return
        }
        if (error instanceof HttpError) throw error
        throw new HttpError(502, `generation failed: ${clipText(errorText(error), 240)}`)
      } finally {
        clearTimeout(timer)
        response.off?.('close', onClose)
        if (jobs.get(sessionId) === job) jobs.delete(sessionId)
      }
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500
      if (!(error instanceof HttpError)) {
        try {
          ctx.logger?.warn?.(`[think-ahead] request failed: ${clipText(errorText(error), 300)}`)
        } catch {}
      }
      if (response.writableEnded || response.destroyed) return
      writeJson(response, status, {
        ok: false,
        error: error instanceof HttpError ? error.message : 'internal error',
      })
    }
  }
}

export function apply(ctx) {
  const jobs = new Map()
  ctx.effect(() => {
    const unregister = ctx.webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      handler: createHandler(ctx, jobs),
    })
    return () => {
      for (const job of jobs.values()) {
        try {
          job.controller.abort()
        } catch {}
      }
      jobs.clear()
      try {
        if (typeof unregister === 'function') unregister()
        else unregister?.dispose?.()
      } catch {}
    }
  })
}
