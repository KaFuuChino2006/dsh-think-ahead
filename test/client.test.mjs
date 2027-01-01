import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const CLIENT_SOURCE = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8')
const SLOT = 'conversation.input.placeholder'
const PLACEHOLDER = '发消息或创建任务，/ 调用指令，@ 文件或对话'
const SUGGESTION = '请帮我写一份简短的自我介绍，大概一百字左右。'
const NEXT_SUGGESTION = '可以再举一个更具体的例子吗？'
const STYLE_ID = 'dsh-think-ahead-style'

class FakeElement {
  constructor(tagName, attrs = {}, ownerDocument = null) {
    this.tagName = tagName
    this.attrs = { ...attrs }
    this.children = []
    this.parentElement = null
    this.textContent = ''
    this.ownerDocument = ownerDocument
    this.focusOptions = undefined
  }

  append(...children) {
    for (const child of children) {
      if (child.parentElement) child.parentElement.removeChild(child)
      child.parentElement = this
      this.children.push(child)
    }
    return this
  }

  appendChild(child) {
    this.append(child)
    return child
  }

  removeChild(child) {
    const index = this.children.indexOf(child)
    if (index < 0) throw new Error('child not found')
    this.children.splice(index, 1)
    child.parentElement = null
    return child
  }

  matches(selector) {
    return selector.split(',').some(part => this.matchesOne(part.trim()))
  }

  matchesOne(selector) {
    if (selector.startsWith('[') && selector.endsWith(']')) {
      const body = selector.slice(1, -1)
      const equals = body.indexOf('=')
      if (equals < 0) return Object.prototype.hasOwnProperty.call(this.attrs, body)
      const name = body.slice(0, equals)
      let value = body.slice(equals + 1)
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1)
      }
      return this.attrs[name] === value
    }
    return this.tagName.toLowerCase() === selector.toLowerCase()
  }

  querySelector(selector) {
    for (const child of this.children) {
      if (child.matches(selector)) return child
      const nested = child.querySelector(selector)
      if (nested) return nested
    }
    return null
  }

  contains(node) {
    let current = node
    while (current) {
      if (current === this) return true
      current = current.parentElement
    }
    return false
  }

  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? String(this.attrs[name]) : null
  }

  setAttribute(name, value) {
    this.attrs[name] = String(value)
  }

  focus(options) {
    this.focusOptions = options
    if (this.ownerDocument) this.ownerDocument.activeElement = this
  }
}

function textOf(node) {
  if (node == null || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node.props && node.props.children !== undefined) return textOf(node.props.children)
  return ''
}

function findVNode(node, predicate) {
  if (!node || typeof node !== 'object') return null
  if (predicate(node)) return node
  const children = node.props?.children
  for (const child of Array.isArray(children) ? children : [children]) {
    const found = findVNode(child, predicate)
    if (found) return found
  }
  return null
}

function makeLegacyNodes(assistant = '请问需要我帮你做什么？') {
  return [
    {
      kind: 'user',
      content: [{ type: 'text', text: '你好，请只回复一句：请问需要我帮你做什么？' }],
    },
    {
      kind: 'assistant',
      messageId: 'assistant-1',
      seq: 2,
      time: 1000,
      turn: 1,
      step: 1,
      blocks: [{ kind: 'text', text: assistant }],
      requestConfig: { provider: 'deepseek', model: 'deepseek-chat' },
    },
  ]
}

function makeModernChat(assistant = '请问需要我帮你做什么？') {
  const blocks = [{ kind: 'text', text: assistant }]
  const assistantData = {
    status: 'settled',
    turn: 1,
    step: 1,
    time: 1000,
    blocks,
    finalNode: {
      kind: 'assistant',
      messageId: 'assistant-1',
      seq: 2,
      time: 1000,
      turn: 1,
      step: 1,
      blocks,
    },
  }
  const entries = [
    {
      key: 'message:user-1',
      kind: 'user',
      visibility: 'visible',
      data: {
        messageId: 'user-1',
        seq: 1,
        time: 900,
        content: [{ type: 'text', text: '你好，请只回复一句：请问需要我帮你做什么？' }],
        source: { kind: 'user' },
      },
    },
    { key: 'assistant-step:1:1', kind: 'assistant-step', visibility: 'visible', data: assistantData },
    {
      key: 'turn-tail:1',
      kind: 'turn-tail',
      visibility: 'visible',
      data: {
        turn: 1,
        seq: 3,
        time: 1001,
        closing: assistantData,
        branchUnavailable: false,
        tokenUsage: { routes: [{ provider: 'deepseek', model: 'deepseek-chat' }] },
      },
    },
  ]
  const store = new Map(entries.map(entry => [entry.key, entry]))
  return {
    order: entries.map(entry => entry.key),
    nodes: {
      get: key => store.get(key),
      values: () => store.values(),
    },
  }
}

function createEnvironment(options = {}) {
  const {
    suggestions = [SUGGESTION],
    draft = '',
    running = false,
    removed = false,
    phase = 'plain',
    nodes = null,
    chat = nodes ? { legacy: { nodes } } : makeModernChat(),
    placeholder = PLACEHOLDER,
  } = options
  const suggestionList = Array.isArray(suggestions) ? suggestions : [suggestions]
  const doc = { activeElement: null }
  const head = new FakeElement('head', {}, doc)
  const body = new FakeElement('body', {}, doc)
  doc.head = head
  doc.body = body
  doc.getElementById = id => {
    const stack = [head, body]
    while (stack.length) {
      const node = stack.pop()
      if (node.id === id || node.attrs?.id === id) return node
      for (const child of node.children) stack.push(child)
    }
    return null
  }
  doc.createElement = tagName => new FakeElement(tagName, {}, doc)

  const app = new FakeElement('div', {}, doc)
  const root = new FakeElement('div', {}, doc)
  const card = new FakeElement('div', { 'data-composer-card': '' }, doc)
  const scroll = new FakeElement('div', { 'data-input-scroll': '' }, doc)
  const grow = new FakeElement('div', {}, doc)
  const field = new FakeElement('div', {
    'data-composer-input': '',
    contenteditable: 'true',
    role: 'textbox',
    'aria-multiline': 'true',
    'data-placeholder': placeholder,
  }, doc)
  const editableText = new FakeElement('span', {}, doc)
  field.append(editableText)
  const placeholderHost = new FakeElement('div', {
    'data-composer-placeholder': '',
    'aria-hidden': 'true',
  }, doc)
  const slotWrapper = new FakeElement('span', {}, doc)
  placeholderHost.append(slotWrapper)
  grow.append(field, placeholderHost)
  scroll.append(grow)
  card.append(scroll)
  const dock = new FakeElement('div', { 'data-composer-dock': '' }, doc)
  const dockWrapper = new FakeElement('div', {}, doc)
  const otherButton = new FakeElement('button', {}, doc)
  otherButton.textContent = '+'
  dockWrapper.append(otherButton)
  dock.append(dockWrapper)
  root.append(card, dock)
  app.append(root)
  body.append(app)
  if (head.append) {
    // style tags are appended by the client under test
  }

  const inputState = { draft, phase }
  const clock = { now: 1000 }
  const draftCalls = []
  const requests = []
  const listeners = []
  const raf = []

  const fetchStub = async (url, init) => {
    const index = requests.length
    const request = {
      url,
      method: init.method,
      headers: init.headers,
      body: JSON.parse(init.body),
      signal: init.signal,
    }
    requests.push(request)
    const entry = suggestionList[Math.min(index, suggestionList.length - 1)]
    const payload = entry && typeof entry === 'object'
      ? entry
      : { ok: true, suggestion: entry ?? SUGGESTION }
    const ok = payload.ok === true
    return {
      ok,
      status: payload.status ?? (ok ? 200 : 500),
      async json() {
        return payload
      },
    }
  }

  const fakeWindow = {
    addEventListener(type, listener) {
      if (type === 'keydown') listeners.push(listener)
    },
    removeEventListener(type, listener) {
      if (type !== 'keydown') return
      const index = listeners.indexOf(listener)
      if (index >= 0) listeners.splice(index, 1)
    },
  }

  const registrations = []
  const components = new Map()
  let currentInstance = null
  let placeholderInstance = null
  let dockInstance = null
  let hookedPlugin = null
  const sandbox = {
    window: fakeWindow,
    document: doc,
    Date: { now: () => clock.now },
    fetch: fetchStub,
    AbortController,
    requestAnimationFrame(callback) {
      raf.push(callback)
      return raf.length
    },
    console,
    __ModuleLoader__: {
      load(definition) {
        assert.equal(definition.id, 'dsh-think-ahead')
        hookedPlugin = definition.factory(name => {
          assert.equal(name, 'react')
          return ReactRuntime
        })
        assert.equal(typeof hookedPlugin.apply, 'function')
        hookedPlugin.apply({
          slots: {
            inject(name, register) {
              assert.ok(name === SLOT || name === 'conversation.composer.dock', `unexpected slot: ${name}`)
              return register()
            },
            register(definition, renderComponent) {
              registrations.push(definition)
              components.set(definition.name, renderComponent)
              return () => {}
            },
          },
        })
      },
    },
  }

  const conversation = { views: new Map([['chat', chat]]) }
  const selectedSnapshots = []
  const useConversation = selector => {
    useSlot('selector')
    const selected = selector(conversation)
    selectedSnapshots.push(selected)
    return selected
  }
  const useSession = selector => {
    useSlot('selector')
    return selector({ running, removed })
  }
  const useInput = selector => {
    useSlot('selector')
    return selector({ draft: inputState.draft, phase: inputState.phase })
  }
  const inputActions = {
    setDraft(value) {
      draftCalls.push(value)
      inputState.draft = value
      syncComponents()
    },
  }
  const props = {
    sessionId: options.sessionId === undefined ? 'session-1' : options.sessionId,
    useConversation,
    useSession,
    useInput,
    inputActions,
  }

  let rootElement = null
  let committedRef = null
  let lastVNode = null

  function createInstance(component, instanceProps, isPlaceholder) {
    return {
      component,
      props: instanceProps,
      hooks: [],
      hookIndex: 0,
      pendingEffects: [],
      rendering: false,
      needsRender: false,
      unmounted: true,
      isPlaceholder,
    }
  }

  const ReactRuntime = {
    createElement(type, propsArg, ...children) {
      const normalized = children.length === 0 ? undefined : (children.length === 1 ? children[0] : children)
      return { type, props: { ...(propsArg ?? {}), children: normalized } }
    },
    useState(initial) {
      const instance = currentInstance
      const slot = useSlot('state')
      if (!('value' in slot)) slot.value = typeof initial === 'function' ? initial() : initial
      const setState = next => {
        const previous = slot.value
        const value = typeof next === 'function' ? next(previous) : next
        if (Object.is(value, previous)) return
        slot.value = value
        if (instance.rendering) instance.needsRender = true
        else renderInstance(instance)
      }
      return [slot.value, setState]
    },
    useRef(initial) {
      const slot = useSlot('ref')
      if (!('value' in slot)) slot.value = { current: initial }
      return slot.value
    },
    useMemo(factory, deps) {
      const slot = useSlot('memo')
      if (!Object.prototype.hasOwnProperty.call(slot, 'value') || !sameDeps(slot.deps, deps)) {
        slot.deps = deps
        slot.value = factory()
      }
      return slot.value
    },
    useCallback(callback, deps) {
      return ReactRuntime.useMemo(() => callback, deps)
    },
    useEffect(effect, deps) {
      useEffectImpl(effect, deps, 'effect')
    },
    useLayoutEffect(effect, deps) {
      useEffectImpl(effect, deps, 'layout')
    },
  }

  function useSlot(kind) {
    const instance = currentInstance
    const index = instance.hookIndex
    instance.hookIndex += 1
    if (index >= instance.hooks.length) instance.hooks.push({ kind })
    return instance.hooks[index]
  }

  function sameDeps(previous, next) {
    if (!Array.isArray(previous) || !Array.isArray(next) || previous.length !== next.length) return false
    return previous.every((value, index) => Object.is(value, next[index]))
  }

  function useEffectImpl(effect, deps, kind) {
    const instance = currentInstance
    const slot = useSlot(kind)
    if (!slot.initialized || !sameDeps(slot.deps, deps)) {
      slot.initialized = true
      slot.deps = deps
      slot.fn = effect
      instance.pendingEffects.push({ slot, kind })
    }
  }

  function runEffect(instance, item) {
    const { slot, kind } = item
    if (slot.hasCleanup) {
      const cleanup = slot.cleanup
      slot.hasCleanup = false
      slot.cleanup = undefined
      cleanup()
    }
    const cleanup = slot.fn()
    if (typeof cleanup === 'function') {
      slot.cleanup = cleanup
      slot.hasCleanup = true
    }
  }

  function commit(vnode) {
    if (committedRef && committedRef !== vnode?.props?.ref) committedRef.current = null
    if (rootElement) {
      slotWrapper.removeChild(rootElement)
      rootElement = null
    }
    lastVNode = vnode ?? null
    if (!vnode) {
      committedRef = null
      return
    }
    const attrs = {}
    for (const [key, value] of Object.entries(vnode.props ?? {})) {
      if (key.startsWith('data-')) attrs[key] = value
    }
    rootElement = new FakeElement(vnode.type ?? 'span', attrs, doc)
    rootElement.textContent = textOf(vnode)
    slotWrapper.append(rootElement)
    committedRef = vnode.props?.ref ?? null
    if (committedRef) committedRef.current = rootElement
  }

  function renderInstance(instance) {
    if (!instance || instance.unmounted || !instance.component) return
    if (instance.rendering) {
      instance.needsRender = true
      return
    }
    instance.rendering = true
    const previousInstance = currentInstance
    try {
      let passes = 0
      do {
        instance.needsRender = false
        instance.hookIndex = 0
        instance.pendingEffects = []
        currentInstance = instance
        const vnode = instance.component(instance.props)
        if (instance.isPlaceholder) commit(vnode)
        const queued = instance.pendingEffects.slice()
        for (const item of queued) {
          if (item.kind === 'layout') runEffect(instance, item)
        }
        for (const item of queued) {
          if (item.kind === 'effect') runEffect(instance, item)
        }
        passes += 1
        if (instance.needsRender && passes > 60) throw new Error('render loop')
      } while (instance.needsRender)
    } finally {
      instance.rendering = false
      currentInstance = previousInstance
    }
  }

  function teardownInstance(instance) {
    if (!instance || instance.unmounted) return
    instance.unmounted = true
    const previousInstance = currentInstance
    currentInstance = instance
    for (const slot of instance.hooks) {
      if (slot.hasCleanup) {
        const cleanup = slot.cleanup
        slot.hasCleanup = false
        slot.cleanup = undefined
        cleanup()
      }
    }
    if (instance.isPlaceholder) commit(null)
    instance.hooks.length = 0
    currentInstance = previousInstance
  }

  function syncComponents() {
    // DSH's DraftEditor unmounts the placeholder subtree whenever the draft
    // becomes non-empty. Keep the dock controller mounted, just like the real
    // composer does, so the second Tab is still observed.
    if (placeholderInstance && inputState.draft.length === 0) placeholderInstance.neverDraftMounted = false
    if (placeholderInstance && !placeholderInstance.unmounted) {
      const shouldStayMounted = inputState.draft.length === 0 || placeholderInstance.neverDraftMounted
      if (!shouldStayMounted) teardownInstance(placeholderInstance)
    }
    if (placeholderInstance && placeholderInstance.unmounted && inputState.draft.length === 0) {
      placeholderInstance.unmounted = false
      renderInstance(placeholderInstance)
    }
    if (dockInstance && !dockInstance.unmounted) renderInstance(dockInstance)
  }

  function mount() {
    for (const instance of [placeholderInstance, dockInstance]) {
      if (!instance) continue
      instance.unmounted = false
      if (instance.isPlaceholder) instance.neverDraftMounted = inputState.draft.length > 0
      renderInstance(instance)
    }
  }

  function unmount() {
    teardownInstance(placeholderInstance)
    teardownInstance(dockInstance)
  }

  function keydown(overrides = {}) {
    const event = {
      type: 'keydown',
      key: '',
      code: '',
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      isComposing: false,
      defaultPrevented: false,
      target: editableText,
      preventDefault() {
        this.defaultPrevented = true
      },
      stopPropagation() {
        this.propagationStopped = true
      },
      ...overrides,
    }
    for (const listener of [...listeners]) listener(event)
    return event
  }

  function flushRaf() {
    const queued = raf.splice(0)
    for (const callback of queued) callback()
  }

  fakeWindow.__ModuleLoader__ = sandbox.__ModuleLoader__
  vm.runInNewContext(CLIENT_SOURCE, sandbox, { filename: 'client.js' })
  assert.equal(registrations.length, 2, 'client should register placeholder and dock slots')
  assert.ok(components.get(SLOT), 'client did not provide a placeholder component')
  assert.ok(components.get('conversation.composer.dock'), 'client did not provide a dock controller')

  placeholderInstance = createInstance(components.get(SLOT), props, true)
  dockInstance = createInstance(components.get('conversation.composer.dock'), {
    sessionId: props.sessionId,
    useInput,
  }, false)

  mount()

  return {
    scene: {
      app,
      root,
      card,
      scroll,
      grow,
      field,
      editableText,
      placeholderHost,
      slotWrapper,
      dock,
      dockWrapper,
      otherButton,
    },
    document: doc,
    selectedSnapshots,
    requests,
    draftCalls,
    registrations,
    registeredSlot: SLOT,
    get root() {
      return rootElement
    },
    get vnode() {
      return lastVNode
    },
    get draft() {
      return inputState.draft
    },
    get input() {
      return inputState
    },
    get listenerCount() {
      return listeners.length
    },
    get placeholderMounted() {
      return Boolean(placeholderInstance && !placeholderInstance.unmounted)
    },
    get rafCount() {
      return raf.length
    },
    clock,
    setDraftDirect(value) {
      inputState.draft = value
      syncComponents()
    },
    mount,
    unmount,
    keydown,
    flushRaf,
  }
}

const settle = () => new Promise(resolve => setImmediate(resolve))

test('registers components on the composer placeholder and persistent dock slots', () => {
  const env = createEnvironment()
  assert.equal(env.registeredSlot, SLOT)
  assert.equal(env.registrations.length, 2)
  const registration = env.registrations.find(item => item.name === SLOT)
  const dockRegistration = env.registrations.find(item => item.name === 'conversation.composer.dock')
  assert.ok(registration)
  assert.ok(dockRegistration)
  assert.equal(registration.name, SLOT)
  assert.equal(typeof registration.select, 'function')
  assert.equal(registration.select({ sessionId: 'session-1' }), true)
  assert.equal(registration.select({ sessionId: '' }), null)
  assert.equal(registration.select({}), null)
  assert.equal(registration.select(null), null)
  assert.equal(dockRegistration.id, 'think-ahead-keydown')
  assert.ok(env.document.getElementById(STYLE_ID), 'stylesheet missing')
  env.unmount()
})

test('shows the original placeholder when there is no completed assistant turn', () => {
  const env = createEnvironment({ nodes: [] })
  assert.equal(env.requests.length, 0)
  assert.equal(env.root?.attrs['data-status'], 'fallback')
  assert.equal(textOf(env.vnode), PLACEHOLDER)
  env.unmount()
})

test('shows generating first, then replaces only the placeholder text with candidate and double-Tab hint', async () => {
  const env = createEnvironment({ placeholder: '原始占位符' })
  assert.equal(env.scene.placeholderHost.querySelector('[data-composer-card]'), null)
  assert.equal(env.scene.placeholderHost.querySelector('textarea'), null)
  assert.equal(env.requests.length, 1)
  assert.equal(env.requests[0].url, '/think-ahead/api/suggest')
  assert.equal(env.requests[0].method, 'POST')
  assert.equal(env.requests[0].body.sessionId, 'session-1')
  assert.deepEqual(env.requests[0].body.messages.map(message => message.role), ['user', 'assistant'])
  assert.equal(env.requests[0].body.provider, 'deepseek')
  assert.equal(env.requests[0].body.model, 'deepseek-chat')
  assert.equal('avoid' in env.requests[0].body, false)

  assert.equal(env.root?.attrs['data-status'], 'loading')
  assert.equal(textOf(env.vnode), '正在生成下一句…')
  assert.ok(findVNode(env.vnode, node => node.props?.className === 'csug-inline-loading'))
  assert.ok(!textOf(env.vnode).includes(SUGGESTION))
  assert.equal(env.scene.dockWrapper.children.length, 1)
  assert.equal(env.scene.slotWrapper.children.length, 1)
  env.scene.field.focus()
  const earlyTab = env.keydown({ key: 'Tab' })
  assert.equal(earlyTab.defaultPrevented, false)
  assert.equal(env.draftCalls.length, 0)

  await settle()

  assert.equal(env.root?.attrs['data-status'], 'ready')
  const textNode = findVNode(env.vnode, node => node.props?.className === 'csug-inline-text')
  assert.equal(textOf(textNode), SUGGESTION)
  const keys = []
  const collectKeys = node => {
    if (!node || typeof node !== 'object') return
    if (node.props?.className === 'csug-inline-key') keys.push(textOf(node))
    const children = node.props?.children
    for (const child of Array.isArray(children) ? children : [children]) collectKeys(child)
  }
  collectKeys(env.vnode)
  assert.deepEqual(keys, ['Tab', 'Tab'])
  assert.ok(findVNode(env.vnode, node => node.props?.className === 'csug-inline-hint'))
  assert.equal(env.root.textContent, `${SUGGESTION}Tab填入·双击Tab换一句`)
  assert.equal(env.scene.dockWrapper.children.length, 1)
  assert.equal(env.scene.slotWrapper.children.length, 1)
  assert.equal(env.root.parentElement, env.scene.slotWrapper)
  assert.equal(env.scene.slotWrapper.parentElement, env.scene.placeholderHost)
  env.unmount()
})

test('Tab fills the suggestion into the draft without submitting', async () => {
  const env = createEnvironment()
  await settle()
  env.scene.field.focus()
  const event = env.keydown({ key: 'Tab' })

  assert.equal(event.defaultPrevented, true)
  assert.equal(event.propagationStopped, true)
  assert.deepEqual(env.draftCalls, [SUGGESTION])
  assert.equal(env.draft, SUGGESTION)
  assert.equal(env.rafCount, 1)
  assert.equal(env.root, null)
  assert.equal(env.placeholderMounted, false)
  assert.equal(env.scene.slotWrapper.children.length, 0)

  env.flushRaf()
  assert.equal(env.scene.field.focusOptions?.preventScroll, true)

  assert.equal(env.listenerCount, 1)
  env.clock.now += 600
  const afterFill = env.keydown({ key: 'Tab' })
  assert.equal(afterFill.defaultPrevented, false)
  assert.deepEqual(env.draftCalls, [SUGGESTION])
  assert.equal(env.draft, SUGGESTION)
  assert.equal(env.requests.length, 1)
  env.unmount()
})

test('does not intercept modified Tab, non-Tab keys, or Tab outside the composer', async () => {
  const env = createEnvironment()
  await settle()
  env.scene.field.focus()

  for (const event of [
    env.keydown({ key: 'Tab', shiftKey: true }),
    env.keydown({ key: 'Tab', ctrlKey: true }),
    env.keydown({ key: 'Tab', altKey: true }),
    env.keydown({ key: 'Tab', metaKey: true }),
    env.keydown({ key: 'Tab', isComposing: true }),
    env.keydown({ key: 'Enter' }),
  ]) {
    assert.equal(event.defaultPrevented, false)
  }

  env.scene.otherButton.focus()
  const outside = env.keydown({ key: 'Tab', target: env.scene.otherButton })
  assert.equal(outside.defaultPrevented, false)
  const outsideRoot = env.keydown({ key: 'Tab', target: env.root })
  assert.equal(outsideRoot.defaultPrevented, false)
  const oldRefresh = env.keydown({ key: ']', code: 'BracketRight', altKey: true })
  assert.equal(oldRefresh.defaultPrevented, false)
  assert.equal(env.requests.length, 1)
  assert.deepEqual(env.draftCalls, [])
  assert.equal(env.draft, '')
  env.unmount()
})

test('treats whitespace as user input and leaves the placeholder untouched', async () => {
  const env = createEnvironment({ draft: '   ' })
  await settle()
  assert.equal(env.requests.length, 0)
  assert.equal(env.root?.attrs['data-status'], 'fallback')
  assert.equal(textOf(env.vnode), PLACEHOLDER)
  env.scene.field.focus()
  const event = env.keydown({ key: 'Tab' })
  assert.equal(event.defaultPrevented, false)
  assert.equal(env.draftCalls.length, 0)
  env.unmount()
})

test('double Tab on the ready placeholder clears the filled draft, shows generating, then auto-fills', async () => {
  const env = createEnvironment({ suggestions: [SUGGESTION, NEXT_SUGGESTION] })
  await settle()
  assert.equal(env.requests.length, 1)
  env.scene.field.focus()

  const first = env.keydown({ key: 'Tab' })
  assert.equal(first.defaultPrevented, true)
  assert.equal(env.draft, SUGGESTION)
  assert.equal(env.requests.length, 1)

  env.clock.now += 100
  const second = env.keydown({ key: 'Tab' })
  assert.equal(second.defaultPrevented, true)
  assert.equal(second.propagationStopped, true)
  assert.equal(env.draft, '')
  assert.equal(env.requests.length, 2)
  assert.equal(env.requests[1].body.avoid, SUGGESTION)
  assert.deepEqual(env.requests[1].body.messages, env.requests[0].body.messages)
  assert.equal(env.root?.attrs['data-status'], 'loading')
  assert.equal(env.root.textContent, '正在生成下一句…')
  assert.ok(findVNode(env.vnode, node => node.props?.className === 'csug-inline-loading'))

  await settle()
  assert.equal(env.draft, NEXT_SUGGESTION)
  assert.deepEqual(env.draftCalls, [SUGGESTION, '', NEXT_SUGGESTION])
  assert.equal(env.root, null)
  assert.equal(env.placeholderMounted, false)
  assert.equal(env.scene.dockWrapper.children.length, 1)
  assert.equal(env.scene.slotWrapper.children.length, 0)
  env.flushRaf()
  assert.equal(env.scene.field.focusOptions?.preventScroll, true)
  assert.equal(env.requests.length, 2)
  env.unmount()
})

test('double Tapping Tab on an already filled suggestion navigates first, then replaces on the second Tab', async () => {
  const env = createEnvironment({ suggestions: [SUGGESTION, NEXT_SUGGESTION] })
  await settle()
  env.scene.field.focus()
  const fill = env.keydown({ key: 'Tab' })
  assert.equal(fill.defaultPrevented, true)
  assert.equal(env.draft, SUGGESTION)

  env.clock.now += 600
  const first = env.keydown({ key: 'Tab' })
  assert.equal(first.defaultPrevented, false)
  env.scene.otherButton.focus()
  env.clock.now += 100
  const second = env.keydown({ key: 'Tab', target: env.scene.otherButton })

  assert.equal(second.defaultPrevented, true)
  assert.equal(second.propagationStopped, true)
  assert.equal(env.draft, '')
  assert.equal(env.requests.length, 2)
  assert.equal(env.root?.attrs['data-status'], 'loading')
  assert.equal(env.root.textContent, '正在生成下一句…')
  await settle()
  assert.equal(env.draft, NEXT_SUGGESTION)
  assert.deepEqual(env.draftCalls, [SUGGESTION, '', NEXT_SUGGESTION])
  env.flushRaf()
  assert.equal(env.scene.field.focusOptions?.preventScroll, true)
  env.unmount()
})

test('a lone Tab on a filled suggestion keeps normal focus navigation and never refreshes', async () => {
  const env = createEnvironment({ suggestions: [SUGGESTION, NEXT_SUGGESTION] })
  await settle()
  env.scene.field.focus()
  env.keydown({ key: 'Tab' })
  env.clock.now += 600

  const first = env.keydown({ key: 'Tab' })
  assert.equal(first.defaultPrevented, false)
  assert.equal(env.requests.length, 1)
  assert.equal(env.draft, SUGGESTION)

  env.clock.now += 600
  const second = env.keydown({ key: 'Tab' })
  assert.equal(second.defaultPrevented, false)
  assert.equal(env.requests.length, 1)
  assert.equal(env.draft, SUGGESTION)
  assert.deepEqual(env.draftCalls, [SUGGESTION])
  env.unmount()
})

test('double Tab never deletes a draft the user has edited after filling', async () => {
  const env = createEnvironment({ suggestions: [SUGGESTION, NEXT_SUGGESTION] })
  await settle()
  env.scene.field.focus()
  env.keydown({ key: 'Tab' })
  const edited = `${SUGGESTION} 再短一点`
  env.setDraftDirect(edited)
  env.clock.now += 600

  const first = env.keydown({ key: 'Tab' })
  env.clock.now += 100
  const second = env.keydown({ key: 'Tab' })
  assert.equal(first.defaultPrevented, false)
  assert.equal(second.defaultPrevented, false)
  assert.equal(env.draft, edited)
  assert.equal(env.requests.length, 1)
  assert.deepEqual(env.draftCalls, [SUGGESTION])
  env.unmount()
})

test('typing while the replacement is generating cancels auto-fill and keeps user input', async () => {
  const env = createEnvironment({ suggestions: [SUGGESTION, NEXT_SUGGESTION] })
  await settle()
  env.scene.field.focus()
  env.keydown({ key: 'Tab' })
  env.keydown({ key: 'Tab' })
  assert.equal(env.requests.length, 2)
  assert.equal(env.draft, '')
  assert.equal(env.root?.attrs['data-status'], 'loading')

  env.setDraftDirect('我自己输入的内容')
  assert.equal(env.root, null)
  assert.equal(env.placeholderMounted, false)
  assert.equal(env.requests[1].signal.aborted, true)
  await settle()
  assert.equal(env.draft, '我自己输入的内容')
  assert.deepEqual(env.draftCalls, [SUGGESTION, ''])
  assert.equal(env.root, null)
  env.unmount()
})

test('reuses a cached suggestion when the placeholder remounts for the same turn', async () => {
  const env = createEnvironment()
  await settle()
  assert.equal(env.requests.length, 1)

  env.unmount()
  assert.equal(env.scene.slotWrapper.children.length, 0)
  env.mount()

  assert.equal(env.requests.length, 1)
  assert.equal(env.root?.attrs['data-status'], 'ready')
  const textNode = findVNode(env.vnode, node => node.props?.className === 'csug-inline-text')
  assert.equal(textOf(textNode), SUGGESTION)
  env.unmount()
})

test('keeps the original placeholder when the suggestion service fails', async () => {
  const env = createEnvironment({ suggestions: [{ ok: false, error: 'boom', status: 500 }] })
  await settle()
  assert.equal(env.requests.length, 1)
  assert.equal(env.root?.attrs['data-status'], 'fallback')
  assert.equal(textOf(env.vnode), PLACEHOLDER)
  env.scene.field.focus()
  const event = env.keydown({ key: 'Tab' })
  assert.equal(event.defaultPrevented, false)
  assert.equal(env.draftCalls.length, 0)
  env.unmount()
})

test('still accepts the legacy 0.3.x chat snapshot', async () => {
  const env = createEnvironment({ nodes: makeLegacyNodes('旧版回复') })
  await settle()
  assert.equal(env.requests.length, 1)
  assert.deepEqual(env.requests[0].body.messages, [
    { role: 'user', content: '你好，请只回复一句：请问需要我帮你做什么？' },
    { role: 'assistant', content: '旧版回复' },
  ])
  assert.equal(env.requests[0].body.provider, 'deepseek')
  assert.equal(env.requests[0].body.model, 'deepseek-chat')
  assert.equal(env.root?.attrs['data-status'], 'ready')
  env.unmount()
})

test('keeps the projected 0.4.1 snapshot referentially stable across renders', async () => {
  const env = createEnvironment()
  await settle()
  assert.ok(env.selectedSnapshots.length >= 2)
  const first = env.selectedSnapshots[0]
  assert.ok(Array.isArray(first))
  assert.ok(env.selectedSnapshots.every(snapshot => snapshot === first))
  env.unmount()
})

test('uses the latest attributed route and ignores hidden or unfinished steps', async () => {
  const chat = makeModernChat('最终答案')
  const visible = chat.nodes.get('assistant-step:1:1')
  const tail = chat.nodes.get('turn-tail:1')
  const hidden = {
    key: 'assistant-step:hidden',
    kind: 'assistant-step',
    visibility: 'hidden',
    data: {
      ...visible.data,
      blocks: [{ kind: 'tool-call', id: 'tool-1' }],
      finalNode: { ...visible.data.finalNode, messageId: 'hidden', seq: 20 },
    },
  }
  const running = {
    key: 'assistant-step:running',
    kind: 'assistant-step',
    visibility: 'visible',
    data: { status: 'running', turn: 2, step: 1, time: 1100, blocks: [{ kind: 'text', text: '未完成' }] },
  }
  tail.data.tokenUsage.routes = [
    { provider: 'deepseek', model: 'deepseek-chat' },
    { provider: 'codex', model: 'gpt-5' },
  ]
  for (const extra of [hidden, running]) {
    chat.order.push(extra.key)
    chat.nodes.get = ((get) => key => (key === extra.key ? extra : get(key)))(chat.nodes.get)
  }

  const env = createEnvironment({ chat })
  await settle()
  assert.equal(env.requests.length, 1)
  assert.deepEqual(env.requests[0].body.messages, [
    { role: 'user', content: '你好，请只回复一句：请问需要我帮你做什么？' },
    { role: 'assistant', content: '最终答案' },
  ])
  assert.equal(env.requests[0].body.provider, 'codex')
  assert.equal(env.requests[0].body.model, 'gpt-5')
  env.unmount()
})
