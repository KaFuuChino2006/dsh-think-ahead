import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { apply } from '../index.js'

const ENDPOINT = '/think-ahead/api/suggest'

class MockRequest extends Readable {
  constructor({ method = 'POST', url = ENDPOINT, headers = {}, body } = {}) {
    super()
    this.method = method
    this.url = url
    this.headers = Object.fromEntries(
      Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
    )
    this._body = body
    this._sent = false
  }

  _read() {
    if (this._sent) return
    this._sent = true
    process.nextTick(() => {
      if (this._body !== undefined) {
        this.push(typeof this._body === 'string' ? this._body : JSON.stringify(this._body))
      }
      this.push(null)
    })
  }
}

class MockResponse {
  constructor() {
    this.statusCode = null
    this.headers = {}
    this.bodyText = ''
    this.writableEnded = false
    this.destroyed = false
    this._listeners = new Map()
    this._resolveDone = null
    this._done = new Promise(resolve => {
      this._resolveDone = resolve
    })
  }

  on(event, listener) {
    if (!this._listeners.has(event)) this._listeners.set(event, new Set())
    this._listeners.get(event).add(listener)
    return this
  }

  off(event, listener) {
    this._listeners.get(event)?.delete(listener)
    return this
  }

  setHeader(name, value) {
    this.headers[name.toLowerCase()] = value
  }

  writeHead(status, headers = {}) {
    this.statusCode = status
    for (const [name, value] of Object.entries(headers)) {
      this.headers[name.toLowerCase()] = value
    }
    return this
  }

  end(chunk) {
    if (chunk !== undefined) this.bodyText += String(chunk)
    this.writableEnded = true
    this._resolveDone()
    return this
  }

  async wait() {
    await this._done
    return this
  }

  get json() {
    return JSON.parse(this.bodyText)
  }
}

function createHarness({ llm, defaults } = {}) {
  const registrations = []
  const cleanups = []
  const services = {
    webServer: {
      register(registration) {
        registrations.push(registration)
        return () => {
          registrations[0].unregistered = true
        }
      },
    },
    llm,
    agentDefaultModel: defaults ?? {
      currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }),
    },
  }
  const ctx = {
    webServer: services.webServer,
    llm,
    agentDefaultModel: services.agentDefaultModel,
    get(name) {
      return services[name]
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
    },
    logger: { warn() {} },
  }
  apply(ctx)
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].kind, 'prefix')
  assert.equal(registrations[0].path, '/think-ahead/api')
  return {
    handler: registrations[0].handler,
    registration: registrations[0],
    services,
    dispose() {
      for (const cleanup of cleanups) cleanup()
    },
  }
}

async function send(handler, { method = 'POST', url = ENDPOINT, headers, body } = {}) {
  const requestHeaders = {
    'content-type': 'application/json',
    'x-think-ahead': 'suggest',
    ...(headers ?? {}),
  }
  if (headers?.del) {
    for (const name of [].concat(headers.del)) delete requestHeaders[name]
  }
  const request = new MockRequest({ method, url, headers: requestHeaders, body })
  const response = new MockResponse()
  await handler(request, response)
  await response.wait()
  return response
}

function scriptedLlm(outputs) {
  const calls = []
  return {
    calls,
    stream(options) {
      calls.push(options)
      const next = outputs[calls.length - 1]
      return (async function* generate() {
        if (typeof next === 'function') {
          yield* next(options)
          return
        }
        if (typeof next === 'string') {
          yield { type: 'text-delta', text: next }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      })()
    },
  }
}

test('rejects missing same-origin header and wrong method', async () => {
  const llm = scriptedLlm(['继续'])
  const { handler } = createHarness({ llm })
  const missingHeader = await send(handler, {
    headers: { del: 'x-think-ahead' },
    body: { sessionId: 's1', messages: [{ role: 'assistant', content: '完成。' }] },
  })
  assert.equal(missingHeader.statusCode, 403)
  assert.equal(missingHeader.json.ok, false)
  assert.equal(llm.calls.length, 0)

  const wrongMethod = await send(handler, { method: 'GET' })
  assert.equal(wrongMethod.statusCode, 405)
  assert.equal(wrongMethod.headers.allow, 'POST')

  const notFound = await send(handler, { url: '/think-ahead/api/nope' })
  assert.equal(notFound.statusCode, 404)
})

test('validates request bodies', async () => {
  const llm = scriptedLlm(['继续'])
  const { handler } = createHarness({ llm })

  const invalidJson = await send(handler, { body: '{bad' })
  assert.equal(invalidJson.statusCode, 400)

  const endsWithUser = await send(handler, {
    body: {
      sessionId: 's1',
      messages: [
        { role: 'assistant', content: '完成。' },
        { role: 'user', content: '好的' },
      ],
    },
  })
  assert.equal(endsWithUser.statusCode, 400)

  const empty = await send(handler, { body: { sessionId: 's1', messages: [] } })
  assert.equal(empty.statusCode, 400)
  assert.equal(llm.calls.length, 0)
})

test('uses the default model, forwards the history, and normalizes the suggestion', async () => {
  const llm = scriptedLlm(['建议： “继续，把测试也补上。”\n这句解释会被丢弃'])
  const { handler, dispose } = createHarness({ llm })
  const response = await send(handler, {
    body: {
      sessionId: 's1',
      messages: [
        { role: 'user', content: '开发一个聊天框插件' },
        { role: 'assistant', content: '已完成初版，要我继续补测试吗？' },
      ],
    },
  })
  assert.equal(response.statusCode, 200)
  assert.equal(response.json.ok, true)
  assert.equal(response.json.suggestion, '继续，把测试也补上。')
  assert.equal(response.json.provider, 'deepseek-account')
  assert.equal(response.json.model, 'deepseek-flash')
  assert.equal(llm.calls.length, 1)
  const call = llm.calls[0]
  assert.equal(call.provider, 'deepseek-account')
  assert.equal(call.model, 'deepseek-flash')
  assert.equal(call.sessionId, 's1')
  assert.ok(call.signal instanceof AbortSignal)
  assert.equal('reasoningEffort' in call, false)
  assert.match(call.system, /先想一步/)
  assert.equal(call.messages.length, 1)
  assert.equal(call.messages[0].role, 'user')
  assert.equal(call.messages[0].content[0].type, 'text')
  assert.match(call.messages[0].content[0].text, /用户：开发一个聊天框插件/)
  assert.match(call.messages[0].content[0].text, /AI 助手：已完成初版，要我继续补测试吗？/)
  dispose()
  assert.equal(response.statusCode, 200)
})

test('prefers explicit provider/model and supports block-end fallback', async () => {
  const llm = scriptedLlm([function* blockOnly() {
    yield { type: 'block-end', block: { type: 'text', text: '「按这个方案继续。」' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }])
  const { handler } = createHarness({ llm })
  const response = await send(handler, {
    body: {
      sessionId: 's2',
      provider: 'custom-provider',
      model: 'custom-model',
      messages: [{ role: 'assistant', content: '方案已经给出。' }],
    },
  })
  assert.equal(response.statusCode, 200)
  assert.equal(response.json.suggestion, '按这个方案继续。')
  assert.equal(response.json.provider, 'custom-provider')
  assert.equal(response.json.model, 'custom-model')
  assert.equal(llm.calls[0].provider, 'custom-provider')
  assert.equal(llm.calls[0].model, 'custom-model')
})

test('adds avoid context and does not pass temperature/purpose', async () => {
  const llm = scriptedLlm(['换一个角度，先验证真实对话。', '也可以用另一种说法。'])
  const { handler } = createHarness({ llm })
  const first = await send(handler, {
    body: { sessionId: 's3', messages: [{ role: 'assistant', content: '完成。' }] },
  })
  assert.equal(first.statusCode, 200)
  const second = await send(handler, {
    body: {
      sessionId: 's3',
      messages: [{ role: 'assistant', content: '完成。' }],
      avoid: '换一个角度，先验证真实对话。',
    },
  })
  assert.equal(second.statusCode, 200)
  const prompt = llm.calls[1].messages[0].content[0].text
  assert.match(prompt, /上一句已推荐过：「换一个角度，先验证真实对话。」/)
  assert.equal('temperature' in llm.calls[1], false)
  assert.equal('purpose' in llm.calls[1], false)
})

test('reports failed and truncated model finishes as 502', async () => {
  const failures = [
    function* failed() {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: { code: 'rate_limit', message: 'provider busy' },
        },
      }
    },
    function* truncated() {
      yield { type: 'text-delta', text: '说到一半' }
      yield { type: 'finish', reason: { kind: 'max-tokens' } }
    },
    function* aborted() {
      yield {
        type: 'finish',
        reason: { kind: 'aborted', failure: { code: 'ABORT_ERR', message: 'stopped' } },
      }
    },
    function* noFinish() {
      yield { type: 'text-delta', text: '没有结束标记' }
    },
  ]
  for (const failure of failures) {
    const llm = scriptedLlm([failure])
    const { handler } = createHarness({ llm })
    const response = await send(handler, {
      body: { sessionId: 's4', messages: [{ role: 'assistant', content: '完成。' }] },
    })
    assert.equal(response.statusCode, 502)
    assert.equal(response.json.ok, false)
    assert.match(response.json.error, /generation failed/)
  }
})

test('returns 503 when no LLM service or route is available', async () => {
  const noLlm = createHarness({ llm: undefined })
  const first = await send(noLlm.handler, {
    body: { sessionId: 's5', messages: [{ role: 'assistant', content: '完成。' }] },
  })
  assert.equal(first.statusCode, 503)

  const noDefault = createHarness({
    llm: scriptedLlm(['x']),
    defaults: { currentSelection: () => null },
  })
  const second = await send(noDefault.handler, {
    body: { sessionId: 's5', messages: [{ role: 'assistant', content: '完成。' }] },
  })
  assert.equal(second.statusCode, 503)
})

test('cancels an in-flight suggestion for the same session', async () => {
  let startedFirst
  const firstStarted = new Promise(resolve => {
    startedFirst = resolve
  })
  const calls = []
  const llm = {
    stream(options) {
      calls.push(options)
      const index = calls.length
      return (async function* generate() {
        if (index === 1) {
          startedFirst()
          await new Promise((resolve, reject) => {
            const onAbort = () => {
              const error = new Error('aborted')
              error.name = 'AbortError'
              reject(error)
            }
            if (options.signal.aborted) onAbort()
            else options.signal.addEventListener('abort', onAbort, { once: true })
          })
        }
        yield { type: 'text-delta', text: '新的建议' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const { handler } = createHarness({ llm })
  const body = { sessionId: 'same', messages: [{ role: 'assistant', content: '完成。' }] }

  const firstResponse = new MockResponse()
  const firstPromise = handler(new MockRequest({ headers: {
    'content-type': 'application/json',
    'x-think-ahead': 'suggest',
  }, body }), firstResponse)
  await firstStarted

  const second = await send(handler, { body })
  await firstPromise
  await firstResponse.wait()

  assert.equal(calls.length, 2)
  assert.equal(calls[0].signal.aborted, true)
  assert.equal(firstResponse.statusCode, 499)
  assert.equal(firstResponse.json.error, 'suggestion cancelled')
  assert.equal(second.statusCode, 200)
  assert.equal(second.json.suggestion, '新的建议')
})

test('dispose aborts in-flight jobs and unregisters the route', async () => {
  let started
  const jobStarted = new Promise(resolve => {
    started = resolve
  })
  let observedSignal
  const llm = {
    stream(options) {
      observedSignal = options.signal
      return (async function* generate() {
        started()
        await new Promise((resolve, reject) => {
          options.signal.addEventListener('abort', () => {
            const error = new Error('aborted by dispose')
            error.name = 'AbortError'
            reject(error)
          }, { once: true })
        })
      })()
    },
  }
  const harness = createHarness({ llm })
  const response = new MockResponse()
  const pending = harness.handler(new MockRequest({ headers: {
    'content-type': 'application/json',
    'x-think-ahead': 'suggest',
  }, body: {
    sessionId: 'dispose',
    messages: [{ role: 'assistant', content: '完成。' }],
  } }), response)
  await jobStarted
  harness.dispose()
  await pending
  await response.wait()
  assert.equal(observedSignal.aborted, true)
  assert.equal(harness.registration.unregistered, true)
  assert.equal(response.statusCode, 499)
})
