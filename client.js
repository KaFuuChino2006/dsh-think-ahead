window.__ModuleLoader__.load({
  id: 'dsh-think-ahead',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } = React

    const SLOT = 'conversation.input.placeholder'
    const DOCK_SLOT = 'conversation.composer.dock'
    const API_URL = '/think-ahead/api/suggest'
    const STYLE_ID = 'dsh-think-ahead-style'
    const DEFAULT_PLACEHOLDER = '发消息或创建任务，/ 调用指令，@ 文件或对话'
    const EMPTY_NODES = Object.freeze([])
    const MAX_MESSAGES = 12
    const MAX_TOTAL_CHARS = 10000
    const MAX_CACHE_ENTRIES = 24
    // 与系统常见双击阈值保持一致；快速连按两次 Tab 才会触发换句。
    const DOUBLE_TAB_MS = 500
    const OWNERSHIP_GRACE_MS = 250
    const REPLACEMENT_TTL_MS = 3000
    const LOADING_TEXT = '正在生成下一句…'
    const IDLE_STATE = Object.freeze({ status: 'idle', key: '', suggestion: '', error: '' })

    const CSS = `
.csug-inline {
  color: inherit;
  font: inherit;
}
.csug-inline[data-status="ready"] {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-width: 0;
  color: var(--dsw-alias-label-secondary, currentColor);
}
.csug-inline-text {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.csug-inline[data-status="loading"] {
  display: flex;
  align-items: center;
  width: 100%;
  min-width: 0;
  color: var(--dsw-alias-label-caption, currentColor);
}
.csug-inline-loading {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  white-space: nowrap;
}
.csug-inline-loading::before {
  content: '';
  flex: none;
  width: 10px;
  height: 10px;
  border: 1.5px solid currentColor;
  border-right-color: transparent;
  border-radius: 50%;
  opacity: 0.72;
  animation: csug-spin 0.8s linear infinite;
}
.csug-inline-hint {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--dsw-alias-label-caption, currentColor);
  font-size: 0.86em;
  line-height: 1;
  white-space: nowrap;
  opacity: 0.94;
}
.csug-inline-sep {
  opacity: 0.55;
}
.csug-inline-key {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 26px;
  height: 20px;
  padding: 0 6px;
  border: 1px solid color-mix(in srgb, currentColor 22%, transparent);
  border-radius: 5px;
  background: color-mix(in srgb, currentColor 5%, transparent);
  color: inherit;
  font: inherit;
  font-family: inherit;
  font-size: 0.88em;
  font-weight: 500;
  line-height: 1;
  letter-spacing: 0.01em;
}
@keyframes csug-spin {
  to {
    transform: rotate(360deg);
  }
}
@media (prefers-reduced-motion: reduce) {
  .csug-inline-loading::before {
    animation-duration: 2.4s;
  }
}
`

    const suggestionCache = new Map()
    const bridgesBySession = new Map()
    const ownedDrafts = new Map()
    const pendingReplacements = new Map()
    let replacementSeq = 0

    function rememberSuggestion(key, suggestion) {
      if (!key || !suggestion) return
      suggestionCache.delete(key)
      suggestionCache.set(key, suggestion)
      while (suggestionCache.size > MAX_CACHE_ENTRIES) {
        const oldest = suggestionCache.keys().next().value
        suggestionCache.delete(oldest)
      }
    }

    function replacementKey(sessionId, signatureKey) {
      return `${sessionId}\u0000${signatureKey}`
    }

    function rememberOwned(sessionId, signatureKey, value, field, actions) {
      if (!sessionId || !signatureKey || !value || !actions) return
      ownedDrafts.set(sessionId, {
        signatureKey,
        value,
        at: Date.now(),
        field: field ?? null,
        actions,
      })
    }

    function queueReplacement(sessionId, signatureKey, previous) {
      const key = replacementKey(sessionId, signatureKey)
      suggestionCache.delete(signatureKey)
      replacementSeq += 1
      pendingReplacements.set(key, {
        previous,
        token: replacementSeq,
        expiresAt: Date.now() + REPLACEMENT_TTL_MS,
      })
    }

    function takeReplacement(sessionId, signatureKey) {
      const key = replacementKey(sessionId, signatureKey)
      const pending = pendingReplacements.get(key)
      if (!pending) return null
      pendingReplacements.delete(key)
      if (!Number.isFinite(pending.expiresAt) || Date.now() > pending.expiresAt) return null
      return pending
    }

    function findEventComposerField(node) {
      if (!node) return null
      if (typeof node.closest === 'function') {
        const direct = node.closest('[data-composer-input]')
        if (direct) return direct
      }
      let current = node
      for (let depth = 0; current && depth < 8; depth += 1) {
        if (typeof current.matches === 'function' && current.matches('[data-composer-input]')) return current
        if (current.attrs && Object.prototype.hasOwnProperty.call(current.attrs, 'data-composer-input')) return current
        current = current.parentElement ?? null
      }
      return null
    }

    function findVisibleComposerInput() {
      if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null
      const fields = Array.from(document.querySelectorAll('[data-composer-input]'))
      for (const field of fields) {
        if (!field || field.isConnected === false) continue
        if (typeof field.getClientRects !== 'function' || field.getClientRects().length > 0) return field
      }
      return fields[0] ?? null
    }

    function beginReplacement(sessionId, owned) {
      if (!sessionId || !owned || !owned.signatureKey || !owned.value) return false
      if (!owned.actions || typeof owned.actions.setDraft !== 'function') return false
      const key = replacementKey(sessionId, owned.signatureKey)
      queueReplacement(sessionId, owned.signatureKey, owned.value)
      ownedDrafts.delete(sessionId)
      try {
        owned.actions.setDraft('')
      } catch {
        if (pendingReplacements.has(key)) pendingReplacements.delete(key)
        return false
      }
      const field = owned.field && owned.field.isConnected !== false
        ? owned.field
        : findVisibleComposerInput()
      scheduleComposerFocus(field)
      return true
    }

    function ensureStyle() {
      if (typeof document === 'undefined' || !document.head) return
      if (document.getElementById(STYLE_ID)) return
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = CSS
      document.head.appendChild(style)
    }

    function clipMiddle(text, limit) {
      if (text.length <= limit) return text
      const room = Math.max(0, limit - 3)
      const head = Math.ceil(room * 0.62)
      const tail = room - head
      return `${text.slice(0, head)}\n…\n${text.slice(-tail)}`
    }

    function contentText(content) {
      if (typeof content === 'string') return content
      if (!Array.isArray(content)) return ''
      const parts = []
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') {
          parts.push(block.text)
        }
      }
      return parts.join('\n')
    }

    function assistantText(node) {
      if (!Array.isArray(node?.blocks)) return ''
      const parts = []
      for (const block of node.blocks) {
        if (block && block.kind === 'text' && typeof block.text === 'string') {
          parts.push(block.text)
        }
      }
      return parts.join('\n')
    }

    function findComposerField(root) {
      let scope = root
      for (let depth = 0; scope && depth < 8; depth += 1) {
        const field = typeof scope.querySelector === 'function'
          ? scope.querySelector('[data-composer-input], textarea, [contenteditable="true"]')
          : null
        if (field) return field
        scope = scope.parentElement
      }
      return null
    }

    function readPlaceholderText(root) {
      const field = root ? findComposerField(root) : null
      if (!field || typeof field.getAttribute !== 'function') return ''
      const value = field.getAttribute('data-placeholder')
      return typeof value === 'string' ? value : ''
    }

    function scheduleComposerFocus(field) {
      if (!field) return
      const focusField = () => {
        try {
          field.focus?.({ preventScroll: true })
        } catch {
          try {
            field.focus?.()
          } catch {}
        }
      }
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(focusField)
      } else {
        focusField()
      }
    }

    function buildContext(nodes) {
      if (!Array.isArray(nodes) || nodes.length === 0) return null
      const reversed = []
      let total = 0
      let lastAssistantNode = null
      let lastAssistantLength = 0
      let lastAssistantTail = ''

      for (let i = nodes.length - 1; i >= 0 && reversed.length < MAX_MESSAGES; i--) {
        const node = nodes[i]
        if (!node) continue
        let role
        let text
        if (node.kind === 'user') {
          role = 'user'
          text = contentText(node.content)
        } else if (node.kind === 'assistant') {
          role = 'assistant'
          text = assistantText(node)
        } else {
          continue
        }
        text = text.replace(/\r\n?/g, '\n').trim()
        if (!text) continue
        if (reversed.length === 0) {
          if (role !== 'assistant') return null
          lastAssistantNode = node
          lastAssistantLength = text.length
          lastAssistantTail = text.slice(-40)
        } else if (total + clipMiddle(text, role === 'assistant' ? 2400 : 1000).length > MAX_TOTAL_CHARS) {
          break
        }
        const content = clipMiddle(text, role === 'assistant' ? 2400 : 1000)
        reversed.push({ role, content })
        total += content.length
      }
      if (reversed.length === 0 || !lastAssistantNode) return null
      reversed.reverse()

      const identity = [
        lastAssistantNode.messageId ?? '',
        lastAssistantNode.seq ?? '',
        lastAssistantNode.time ?? '',
        lastAssistantNode.turn ?? '',
        lastAssistantNode.step ?? '',
        lastAssistantLength,
        lastAssistantTail,
      ].join('|')
      const provider = typeof lastAssistantNode.requestConfig?.provider === 'string'
        ? lastAssistantNode.requestConfig.provider
        : (typeof lastAssistantNode.providerMetadata?.provider === 'string'
          ? lastAssistantNode.providerMetadata.provider
          : '')
      const model = typeof lastAssistantNode.requestConfig?.model === 'string'
        ? lastAssistantNode.requestConfig.model
        : (typeof lastAssistantNode.providerMetadata?.model === 'string'
          ? lastAssistantNode.providerMetadata.model
          : '')
      return {
        messages: reversed,
        identity,
        provider,
        model,
      }
    }

    const modernChatCache = new WeakMap()

    function finalUsageRoute(data) {
      const routes = data?.tokenUsage?.routes
      if (!Array.isArray(routes) || routes.length === 0) return null
      const route = routes[routes.length - 1]
      if (!route || typeof route.provider !== 'string' || typeof route.model !== 'string') return null
      const provider = route.provider.trim()
      const model = route.model.trim()
      return provider && model ? { provider, model } : null
    }

    // DSH 0.4.1 replaced ChatView.legacy.nodes with an immutable key order and
    // a keyed node store. Project the message nodes we need onto the same
    // compact shape used for 0.3.x, while reading provider/model attribution
    // from the turn-tail usage footer (assistant nodes no longer carry it).
    function normalizeModernChat(chat) {
      if (!Array.isArray(chat.order) || !chat.nodes || typeof chat.nodes.get !== 'function') {
        return EMPTY_NODES
      }
      const raw = []
      const routesByTurn = new Map()
      for (const key of chat.order) {
        const node = chat.nodes.get(key)
        if (!node || typeof node !== 'object') continue
        if (node.kind === 'turn-tail' && node.data && typeof node.data === 'object') {
          const route = finalUsageRoute(node.data)
          if (route && typeof node.data.turn === 'number') routesByTurn.set(node.data.turn, route)
        }
        raw.push(node)
      }

      const nodes = []
      for (const node of raw) {
        if (node.visibility === 'hidden') continue
        const data = node.data
        if (!data || typeof data !== 'object') continue
        if (node.kind === 'user' || node.kind === 'steering') {
          nodes.push({
            kind: 'user',
            messageId: data.messageId,
            seq: data.seq,
            time: data.time,
            content: data.content,
          })
          continue
        }
        if (node.kind !== 'assistant-step') continue
        const final = data.finalNode
        if (data.status === 'running' || !final || typeof final !== 'object') continue
        const projected = {
          kind: 'assistant',
          messageId: final.messageId,
          seq: final.seq,
          time: final.time,
          turn: final.turn ?? data.turn,
          step: final.step ?? data.step,
          blocks: Array.isArray(data.blocks) && data.blocks.length > 0 ? data.blocks : final.blocks,
        }
        if (final.requestConfig && typeof final.requestConfig === 'object') {
          projected.requestConfig = final.requestConfig
        } else if (final.providerMetadata && typeof final.providerMetadata === 'object') {
          projected.providerMetadata = final.providerMetadata
        } else {
          const route = routesByTurn.get(projected.turn)
          if (route) projected.requestConfig = route
        }
        nodes.push(projected)
      }
      return nodes
    }

    function selectChatNodes(conversation) {
      const chat = conversation?.views?.get?.('chat')
      if (!chat || typeof chat !== 'object') return EMPTY_NODES
      if (chat.legacy && Array.isArray(chat.legacy.nodes)) return chat.legacy.nodes
      const cached = modernChatCache.get(chat)
      if (cached) return cached
      const nodes = normalizeModernChat(chat)
      modernChatCache.set(chat, nodes)
      return nodes
    }

    function InlineSuggestion(props) {
      const { sessionId, useConversation, useSession, useInput, inputActions } = props
      const nodes = useConversation(selectChatNodes)
      const running = useSession(session => session.running === true)
      const removed = useSession(session => session.removed === true)
      const draft = useInput(input => input.draft)
      const phase = useInput(input => input.phase)

      const context = useMemo(() => buildContext(nodes), [nodes])
      const signatureKey = sessionId && context
        ? `${sessionId}\u0000${context.identity}`
        : ''
      const hideForDraft = typeof draft === 'string' && draft.length > 0
      const available = Boolean(sessionId)
        && Boolean(context)
        && !running
        && !removed
        && phase === 'plain'
        && !hideForDraft
      const cachedSuggestion = available && signatureKey
        ? suggestionCache.get(signatureKey)
        : undefined
      const [state, setState] = useState(() => (
        cachedSuggestion
          ? { status: 'ready', key: signatureKey, suggestion: cachedSuggestion, error: '' }
          : IDLE_STATE
      ))

      const rootRef = useRef(null)
      const abortRef = useRef(null)
      const stateRef = useRef(state)
      stateRef.current = state
      const signatureRef = useRef(signatureKey)
      signatureRef.current = signatureKey
      const sessionIdRef = useRef(sessionId)
      sessionIdRef.current = sessionId
      const inputActionsRef = useRef(inputActions)
      inputActionsRef.current = inputActions
      const draftRef = useRef(typeof draft === 'string' ? draft : '')
      draftRef.current = typeof draft === 'string' ? draft : ''
      const [fallbackText, setFallbackText] = useState('')

      const syncFallback = useCallback(() => {
        const next = readPlaceholderText(rootRef.current)
        if (!next) return
        setFallbackText(previous => (previous === next ? previous : next))
      }, [])

      const writeDraft = useCallback(value => {
        const actions = inputActionsRef.current
        if (!actions || typeof actions.setDraft !== 'function') return false
        const field = findComposerField(rootRef.current)
        draftRef.current = value
        rememberOwned(sessionIdRef.current, signatureRef.current, value, field, actions)
        actions.setDraft(value)
        scheduleComposerFocus(field)
        return true
      }, [])

      const fillSuggestion = useCallback(suggestion => {
        if (typeof suggestion !== 'string' || !suggestion) return false
        return writeDraft(suggestion)
      }, [writeDraft])

      useLayoutEffect(() => {
        ensureStyle()
        syncFallback()
        if (typeof MutationObserver !== 'function') return undefined
        const root = rootRef.current
        const field = root ? findComposerField(root) : null
        if (!field) return undefined
        const observer = new MutationObserver(syncFallback)
        observer.observe(field, { attributes: true, attributeFilter: ['data-placeholder'] })
        return () => observer.disconnect()
      }, [sessionId, syncFallback])

      useEffect(() => {
        if (!available || !context || !sessionId || !signatureKey) return undefined
        const replacement = takeReplacement(sessionId, signatureKey)
        const wantsAutoFill = Boolean(replacement)
        const cached = suggestionCache.get(signatureKey)
        if (!wantsAutoFill && cached) {
          if (stateRef.current.key !== signatureKey
            || stateRef.current.status !== 'ready'
            || stateRef.current.suggestion !== cached) {
            setState({ status: 'ready', key: signatureKey, suggestion: cached, error: '' })
          }
          return undefined
        }

        const controller = new AbortController()
        try {
          abortRef.current?.abort()
        } catch {}
        abortRef.current = controller
        const previousSuggestion = replacement?.previous
          ?? (stateRef.current.key === signatureKey ? stateRef.current.suggestion : '')
        setState({ status: 'loading', key: signatureKey, suggestion: '', error: '' })

        const body = {
          sessionId,
          messages: context.messages,
        }
        if (context.provider && context.model) {
          body.provider = context.provider
          body.model = context.model
        }
        if (previousSuggestion) body.avoid = previousSuggestion

        const run = async () => {
          try {
            const response = await fetch(API_URL, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-think-ahead': 'suggest',
              },
              credentials: 'same-origin',
              cache: 'no-store',
              body: JSON.stringify(body),
              signal: controller.signal,
            })
            const payload = await response.json().catch(() => null)
            if (!response.ok || payload?.ok !== true
              || typeof payload.suggestion !== 'string' || !payload.suggestion.trim()) {
              const message = typeof payload?.error === 'string' && payload.error
                ? payload.error
                : `HTTP ${response.status}`
              throw new Error(message)
            }
            const suggestion = payload.suggestion.trim()
            if (controller.signal.aborted || signatureRef.current !== signatureKey) return
            rememberSuggestion(signatureKey, suggestion)
            setState({ status: 'ready', key: signatureKey, suggestion, error: '' })
            if (wantsAutoFill && draftRef.current === '') {
              writeDraft(suggestion)
            }
          } catch (error) {
            if (controller.signal.aborted || error?.name === 'AbortError') return
            if (signatureRef.current !== signatureKey) return
            setState({
              status: 'error',
              key: signatureKey,
              suggestion: '',
              error: error instanceof Error ? error.message : 'unknown error',
            })
          }
        }
        void run()

        return () => {
          controller.abort()
          if (abortRef.current === controller) abortRef.current = null
        }
      }, [available, sessionId, signatureKey, context, writeDraft])

      const currentState = available && signatureKey && state.key === signatureKey ? state : null
      const canAcceptTab = Boolean(
        currentState
        && currentState.status === 'ready'
        && typeof currentState.suggestion === 'string'
        && currentState.suggestion.length > 0,
      )
      const baseActive = Boolean(
        sessionId
        && context
        && !running
        && !removed
        && phase === 'plain'
        && signatureKey,
      )
      const readySuggestion = canAcceptTab ? currentState.suggestion : ''
      const isGenerating = Boolean(
        available
        && (!currentState || currentState.status === 'loading' || currentState.status === 'idle'),
      )

      useEffect(() => {
        if (!sessionId) return undefined
        const bridge = {
          sessionId,
          signatureKey,
          baseActive,
          readySuggestion,
          fill: fillSuggestion,
        }
        bridgesBySession.set(sessionId, bridge)
        return () => {
          if (bridgesBySession.get(sessionId) === bridge) bridgesBySession.delete(sessionId)
        }
      }, [sessionId, signatureKey, baseActive, readySuggestion, fillSuggestion])

      const liveFallback = readPlaceholderText(rootRef.current)
      const fallback = liveFallback || fallbackText || DEFAULT_PLACEHOLDER

      if (canAcceptTab) {
        return h('span', {
          ref: rootRef,
          className: 'csug-inline',
          'data-think-ahead': 'true',
          'data-status': 'ready',
        },
        h('span', { className: 'csug-inline-text' }, currentState.suggestion),
        h('span', { className: 'csug-inline-hint' },
          h('kbd', { className: 'csug-inline-key' }, 'Tab'),
          h('span', null, '填入'),
          h('span', { className: 'csug-inline-sep', 'aria-hidden': 'true' }, '·'),
          h('span', null, '双击'),
          h('kbd', { className: 'csug-inline-key' }, 'Tab'),
          h('span', null, '换一句'),
        ))
      }

      if (isGenerating) {
        return h('span', {
          ref: rootRef,
          className: 'csug-inline',
          'data-think-ahead': 'true',
          'data-status': 'loading',
          'aria-busy': 'true',
        },
        h('span', { className: 'csug-inline-loading' }, LOADING_TEXT))
      }

      return h('span', {
        ref: rootRef,
        className: 'csug-inline',
        'data-think-ahead': 'true',
        'data-status': 'fallback',
      }, fallback)
    }

    function ComposerController(props) {
      const { sessionId, useInput } = props
      const draft = useInput(input => (typeof input?.draft === 'string' ? input.draft : ''))
      const draftRef = useRef('')
      draftRef.current = draft
      const sessionRef = useRef(sessionId)
      sessionRef.current = sessionId
      const lastTabRef = useRef({
        time: Number.NEGATIVE_INFINITY,
        kind: '',
        signatureKey: '',
        sessionId: '',
      })

      useEffect(() => {
        if (typeof window === 'undefined') return undefined
        const onKeyDown = event => {
          if (event.defaultPrevented || event.isComposing || event.repeat) return
          const plainTab = event.key === 'Tab'
            && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
          if (!plainTab) {
            if (event.key === 'Tab') {
              lastTabRef.current = {
                time: Number.NEGATIVE_INFINITY,
                kind: '',
                signatureKey: '',
                sessionId: '',
              }
            }
            return
          }

          const currentSession = sessionRef.current
          if (!currentSession) return
          const now = Date.now()
          const currentDraft = draftRef.current
          const owned = ownedDrafts.get(currentSession)
          const ownedFresh = Boolean(owned && (
            currentDraft === owned.value
            || (Number.isFinite(owned.at) && now >= owned.at && now - owned.at <= OWNERSHIP_GRACE_MS)
          ))
          if (owned && !ownedFresh && Number.isFinite(owned.at)
            && now >= owned.at && now - owned.at > OWNERSHIP_GRACE_MS) {
            ownedDrafts.delete(currentSession)
          }

          const last = lastTabRef.current
          const recent = Boolean(
            ownedFresh
            && last.kind !== ''
            && last.sessionId === currentSession
            && last.signatureKey === owned.signatureKey
            && Number.isFinite(last.time)
            && now >= last.time
            && now - last.time <= DOUBLE_TAB_MS,
          )

          // Second Tab while the composer still holds the suggestion we put
          // there: clear it, show generating, and auto-fill the replacement.
          if (ownedFresh && recent && (last.kind === 'fill' || last.kind === 'filled')) {
            event.preventDefault()
            event.stopPropagation()
            lastTabRef.current = {
              time: Number.NEGATIVE_INFINITY,
              kind: '',
              signatureKey: '',
              sessionId: '',
            }
            beginReplacement(currentSession, owned)
            return
          }

          const active = typeof document !== 'undefined' ? document.activeElement : null
          const field = findEventComposerField(active) || findEventComposerField(event.target)
          if (!field) return

          const bridge = bridgesBySession.get(currentSession)
          if (!ownedFresh && bridge && bridge.signatureKey && bridge.baseActive
            && bridge.readySuggestion && currentDraft === '') {
            event.preventDefault()
            event.stopPropagation()
            if (bridge.fill(bridge.readySuggestion)) {
              lastTabRef.current = {
                time: now,
                kind: 'fill',
                signatureKey: bridge.signatureKey,
                sessionId: currentSession,
              }
            }
            return
          }

          if (ownedFresh) {
            // First Tab on a filled suggestion keeps normal focus navigation;
            // a second Tab within DOUBLE_TAB_MS starts the replacement.
            lastTabRef.current = {
              time: now,
              kind: 'filled',
              signatureKey: owned.signatureKey,
              sessionId: currentSession,
            }
          }
        }
        window.addEventListener('keydown', onKeyDown, true)
        return () => window.removeEventListener('keydown', onKeyDown, true)
      }, [])

      return null
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ensureStyle()
        ctx.slots.inject(SLOT, () => ctx.slots.register({
          name: SLOT,
          priority: 100,
          select: owner => (
            owner && typeof owner.sessionId === 'string' && owner.sessionId.length > 0
              ? true
              : null
          ),
        }, InlineSuggestion))
        ctx.slots.inject(DOCK_SLOT, () => ctx.slots.register({
          name: DOCK_SLOT,
          id: 'think-ahead-keydown',
          order: 1000,
        }, ComposerController))
      },
    }
  },
})
