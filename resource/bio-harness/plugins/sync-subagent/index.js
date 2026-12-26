// sync-subagent (OpenCode 2.4.3 server plugin): makes `subagent` synchronous and bounded.
//
// OpenCode 2.4.3 runs its built-in `subagent` tool asynchronously in the background and instructs the
// primary agent to end its turn and wait for a later `<background-result>` wake. In single-turn
// harness/evaluation runners that treat the first `session.execution.succeeded` as completion, that
// cuts off the primary while the `verifier` subagent is still running, leaving a "waiting for
// verifier" stub as the final answer with exit=0 / succeeded.
//
// This plugin wraps `subagent` via `ctx.tool.transform` so the tool call itself waits until the child
// session finishes (or hits a bounded timeout) and returns the child's final report inline -- matching
// the synchronous contract the harness was measured with, without modifying the pinned opencode binary.
//
// Creating the child with an `ses_aut_*` ID + `parentID` keeps parent-child lineage visible to
// `/api/session` and platform collectors while bypassing OpenCode's async `<background-result>` parent
// re-wake (SessionBackground treats `ses_aut_*` with no background job record as non-waking).
//
// Opt-out: set BIOAGENT_SYNC_SUBAGENT=0.
import { randomBytes } from "node:crypto"

const DEFAULT_TIMEOUT_S = 900
const MIN_TIMEOUT_S = 15
const PRIMARY_RESERVE_S = 120

const positive = (v, fallback) => {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

const unwrap = (res) => (res && typeof res === "object" && "data" in res && res.data !== undefined ? res.data : res)

function extractAssistantTextFromMessages(messages) {
  if (!Array.isArray(messages)) return ""
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (!m || typeof m !== "object") continue
    const role = m.role || m.type
    if (role !== "assistant") continue
    const parts = m.content ?? m.parts
    if (typeof parts === "string" && parts.trim()) return parts.trim()
    if (Array.isArray(parts)) {
      const texts = []
      for (const p of parts) {
        if (!p) continue
        if (typeof p === "string" && p.trim()) texts.push(p)
        else if (p.type === "text" && typeof p.text === "string" && p.text.trim()) texts.push(p.text)
      }
      if (texts.length) return texts.join("\n").trim()
    }
  }
  return ""
}

function parseModelRef(raw) {
  if (typeof raw !== "string" || !raw.trim()) return undefined
  const s = raw.trim()
  const hashIdx = s.indexOf("#")
  const main = hashIdx === -1 ? s : s.slice(0, hashIdx)
  const variant = hashIdx === -1 ? undefined : s.slice(hashIdx + 1)
  const slashIdx = main.indexOf("/")
  if (slashIdx <= 0 || slashIdx === main.length - 1) return undefined
  const out = { providerID: main.slice(0, slashIdx), id: main.slice(slashIdx + 1) }
  if (variant) out.variant = variant
  return out
}

export const SYNC_SUBAGENT_DESCRIPTION = [
  "Spawns a specialized agent in a child session, waits synchronously until it completes, and returns its complete final report directly in this tool result.",
  "New child sessions start with fresh context, so include all relevant question details, file paths, and instructions when starting a new child.",
  "Pass the returned sessionID only if you need to send a follow-up to that specific child session.",
  "Do NOT end your turn saying you are waiting for the subagent. If the subagent times out, errors, or returns empty, immediately commit your best-supported final answer and note that independent verification did not complete.",
].join("\n")

export default {
  id: "sync-subagent",
  async setup(ctx) {
    if (process.env.BIOAGENT_SYNC_SUBAGENT === "0") return
    const opt = (ctx && ctx.options) || {}
    const env = process.env
    const configuredTimeoutMs = positive(opt.timeoutSeconds ?? env.BIOAGENT_SUBAGENT_TIMEOUT_S, DEFAULT_TIMEOUT_S) * 1000
    const episodeLimitMs = positive(env.BIOAGENT_TIME_LIMIT_S, 3600) * 1000
    const pinnedDeadlineMs = positive(env.BIOAGENT_DEADLINE_UNIX, 0) * 1000
    const dbg = env.SYNC_SUBAGENT_DEBUG_LOG
    const warn = (where, err) => {
      try { process.stderr.write(`sync-subagent ${where}: ${(err && err.stack) || err}\n`) } catch {}
    }

    // Track per-primary episode start so timeout respects remaining wall-clock budget.
    const episodeStarts = new Map()
    const ownedChildren = new Map() // childID -> parentID

    try {
      await ctx.session.hook("context", (event) => {
        try {
          if (!event || typeof event.sessionID !== "string") return
          const isVerifier = event.agent && String(event.agent).toLowerCase() === "verifier"
          if (!isVerifier && !ownedChildren.has(event.sessionID) && !episodeStarts.has(event.sessionID)) {
            episodeStarts.set(event.sessionID, Date.now())
          }
        } catch {}
      })
    } catch (e) { warn("register-context", e) }

    const computeWaitMs = (parentID) => {
      const deadline = pinnedDeadlineMs || ((episodeStarts.get(parentID) || Date.now()) + episodeLimitMs)
      const remMs = deadline - Date.now() - PRIMARY_RESERVE_S * 1000
      if (!Number.isFinite(remMs)) return configuredTimeoutMs
      return Math.max(MIN_TIMEOUT_S * 1000, Math.min(configuredTimeoutMs, remMs))
    }

    const resolveTargetAgent = async (agentName, location) => {
      try {
        const got = unwrap(await ctx.agent.get({ agentID: agentName, location }))
        if (got && (got.id || got.name)) return got
      } catch {}
      try {
        const listed = unwrap(await ctx.agent.list({ location }))
        const arr = Array.isArray(listed) ? listed : []
        const found = arr.find((a) => a && (a.id === agentName || a.name === agentName))
        if (found) return found
      } catch {}
      return null
    }

    await ctx.tool.transform((reg) => {
      reg.update("subagent", (tool) => {
        tool.description = SYNC_SUBAGENT_DESCRIPTION
        // OpenCode's stock subagent output schema pins status to literal "running". Clear it so
        // synchronous terminal statuses ("completed", "timeout", "error") validate cleanly.
        tool.output = undefined
        tool.execute = async (input, meta) => {
          const parentID = meta && meta.sessionID
          if (!parentID) throw new Error("Parent sessionID is missing")

          const parent = unwrap(await ctx.session.get({ sessionID: parentID }))
          if (!parent) throw new Error(`Parent session not found: ${parentID}`)

          const requestedAgent = String((input && input.agent) || "").trim()
          if (!requestedAgent) throw new Error("subagent requires an agent name")
          const target = await resolveTargetAgent(requestedAgent, parent.location)
          if (!target) throw new Error(`Unknown agent: ${requestedAgent}`)
          const targetId = target.id || target.name || requestedAgent
          if (target.mode === "primary") throw new Error(`Agent ${requestedAgent} cannot run as a subagent`)

          // Enforce permission policies AND budget-guard's subagent deny gate.
          const permReq = {
            action: "subagent",
            resources: [targetId],
            save: [targetId],
            sessionID: parentID,
            agent: (meta && meta.agent) || parent.agent,
          }
          if (meta && meta.messageID && meta.id) {
            permReq.source = { type: "tool", messageID: meta.messageID, id: meta.id }
          }
          await ctx.permission.assert(permReq)

          const requestedModel = parseModelRef(input && input.model)
          const followupID = typeof (input && input.sessionID) === "string" && input.sessionID.trim()
            ? input.sessionID.trim()
            : undefined

          let child = null
          let isFollowup = false
          if (followupID) {
            const existing = unwrap(await ctx.session.get({ sessionID: followupID }))
            if (!existing) throw new Error(`Subagent session not found: ${followupID}`)
            const existingParent = existing.parentID || ownedChildren.get(followupID)
            if (existingParent && existingParent !== parentID) {
              throw new Error(`Session ${followupID} is not a child of the current session`)
            }
            if (existing.agent !== targetId) {
              await ctx.session.switchAgent({ sessionID: followupID, agent: targetId })
            }
            if (requestedModel) {
              await ctx.session.switchModel({ sessionID: followupID, model: requestedModel })
            }
            child = existing
            isFollowup = true
          } else {
            const childModel = requestedModel || target.model || parent.model
            const title = (input && input.description) || `subagent: ${targetId}`
            // Use `ses_aut_*` + `parentID` so parent-child lineage stays visible to observers while
            // SessionBackground suppresses async `<background-result>` re-wake of the parent.
            const autoId = `ses_aut_${randomBytes(10).toString("hex")}`
            try {
              child = unwrap(await ctx.session.create({
                id: autoId,
                parentID,
                title,
                agent: targetId,
                model: childModel,
              }))
            } catch (e) {
              warn("create-with-parent-fallback", e)
              child = unwrap(await ctx.session.create({
                location: parent.location,
                title,
                agent: targetId,
                model: childModel,
                metadata: { ...(parent.metadata || {}), syncSubagentParentID: parentID },
              }))
            }
          }

          const childID = child && child.id
          if (!childID) throw new Error("Failed to create subagent session")
          ownedChildren.set(childID, parentID)

          try {
            if (meta && typeof meta.progress === "function") {
              await meta.progress({ sessionID: childID, status: "running" })
            }
          } catch {}

          const waitMs = computeWaitMs(parentID)
          const promptText = isFollowup
            ? String((input && input.prompt) || "")
            : `You are a subagent spawned by another session.\n${String((input && input.prompt) || "")}`

          // Subscribe to events BEFORE prompting so we never miss assistant text or terminal status.
          const subAbort = new AbortController()
          const assistantMsgIds = new Set()
          const partTextByMsg = new Map() // msgID -> Map(partID -> text)
          const msgOrder = []
          let terminal = null
          let terminalError = ""
          let resolveTerminal
          const terminalPromise = new Promise((r) => { resolveTerminal = r })

          const recordPartText = (msgID, partID, text, isDelta = false) => {
            if (!msgID || typeof text !== "string") return
            if (!partTextByMsg.has(msgID)) {
              partTextByMsg.set(msgID, new Map())
              msgOrder.push(msgID)
            }
            const m = partTextByMsg.get(msgID)
            const key = partID || "_default"
            m.set(key, isDelta ? (m.get(key) || "") + text : text)
          }

          const latestCollectedText = () => {
            for (let i = msgOrder.length - 1; i >= 0; i -= 1) {
              const id = msgOrder[i]
              if (assistantMsgIds.size > 0 && !assistantMsgIds.has(id)) continue
              const parts = [...(partTextByMsg.get(id)?.values() || [])].join("").trim()
              if (parts) return parts
            }
            for (let i = msgOrder.length - 1; i >= 0; i -= 1) {
              const parts = [...(partTextByMsg.get(msgOrder[i])?.values() || [])].join("").trim()
              if (parts) return parts
            }
            return ""
          }

          let subTask = null
          const startEventWatch = async () => {
            try {
              const stream = ctx.event.subscribe({ signal: subAbort.signal })
              const iter = stream && typeof stream.then === "function" ? await stream : stream
              if (!iter || typeof iter[Symbol.asyncIterator] !== "function") return
              for await (const raw of iter) {
                const ev = (raw && raw.e) || raw
                if (!ev || typeof ev !== "object") continue
                const d = ev.data || ev.properties || ev
                const evSid = d.sessionID || (d.info && (d.info.sessionID || d.info.id)) || (d.part && d.part.sessionID)
                if (evSid !== childID) continue
                const typ = ev.type || ""
                if (typ === "message.updated" && d.info) {
                  const info = d.info
                  if (info.role === "assistant" || info.type === "assistant") {
                    if (info.id) assistantMsgIds.add(info.id)
                    if (Array.isArray(info.content)) {
                      const joined = info.content.filter((c) => c && c.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n")
                      if (joined) recordPartText(info.id || "m", "_content", joined, false)
                    }
                    if (info.error && info.error.message) terminalError = info.error.message
                  }
                } else if (typ === "message.part.updated" && d.part) {
                  const p = d.part
                  if (p.type === "text" && typeof p.text === "string") {
                    recordPartText(p.messageID || "m", p.id || "p", p.text, false)
                  }
                } else if (typ === "message.part.delta" && d.field === "text" && typeof d.delta === "string") {
                  recordPartText(d.messageID || "m", d.partID || "p", d.delta, true)
                } else if (typ === "session.error") {
                  terminalError = (d.error && d.error.message) || String(d.error || "session error")
                } else if (typ === "session.execution.succeeded" || typ === "session.execution.failed" || typ === "session.execution.interrupted") {
                  terminal = typ
                  if (d.error && d.error.message) terminalError = d.error.message
                  resolveTerminal(typ)
                  break
                }
              }
            } catch (e) {
              if (!subAbort.signal.aborted) warn("event-watch", e)
            }
          }

          subTask = startEventWatch()

          // Launch the child session and wait synchronously for it to settle.
          await ctx.session.prompt({ sessionID: childID, text: promptText })

          let timedOut = false
          let aborted = false
          let timerId = null
          const onParentAbort = () => { aborted = true; resolveTerminal("aborted") }
          if (meta && meta.signal) {
            if (meta.signal.aborted) onParentAbort()
            else meta.signal.addEventListener("abort", onParentAbort, { once: true })
          }

          const timeoutPromise = new Promise((r) => {
            timerId = setTimeout(() => { timedOut = true; r("timeout") }, waitMs)
          })

          // `ctx.session.wait` resolves once the child's execution queue goes idle.
          const waitPromise = Promise.resolve()
            .then(() => ctx.session.wait({ sessionID: childID }))
            .then(() => "wait_done")
            .catch((e) => {
              warn("session-wait", e)
              return "wait_error"
            })

          const outcome = await Promise.race([
            waitPromise,
            terminalPromise,
            timeoutPromise,
          ])

          if (timerId) clearTimeout(timerId)
          if (meta && meta.signal) {
            try { meta.signal.removeEventListener("abort", onParentAbort) } catch {}
          }

          if (timedOut || aborted) {
            try { await ctx.session.interrupt({ sessionID: childID }) } catch {}
            await new Promise((r) => setTimeout(r, 1500))
          } else if (outcome === "wait_done" && !terminal) {
            // Give the event stream a brief beat to flush the final message/terminal event.
            await Promise.race([terminalPromise, new Promise((r) => setTimeout(r, 800))])
          }

          subAbort.abort()
          try { await Promise.race([subTask, new Promise((r) => setTimeout(r, 500))]) } catch {}

          // Pull child session context as authoritative fallback for the final assistant reply.
          let finalText = ""
          try {
            const ctxData = unwrap(await ctx.session.context({ sessionID: childID }))
            const msgs = Array.isArray(ctxData) ? ctxData : (ctxData && (ctxData.messages || ctxData.history))
            finalText = extractAssistantTextFromMessages(msgs)
          } catch (e) {
            warn("session-context-read", e)
          }
          if (!finalText) finalText = latestCollectedText()

          if (dbg) {
            try {
              const { appendFileSync } = await import("node:fs")
              appendFileSync(dbg, JSON.stringify({
                ts: Date.now(), parentID, childID, agent: targetId, outcome, terminal, timedOut, aborted,
                waitMs, textChars: finalText.length, terminalError,
              }) + "\n")
            } catch {}
          }

          if (aborted) {
            throw new Error(`Subagent ${targetId} (${childID}) was cancelled because the parent request aborted.`)
          }

          if (timedOut) {
            const partial = finalText ? `\n\nPartial output before timeout:\n${finalText}` : ""
            const msg = `[subagent:${targetId} timeout (sessionID: ${childID})] Independent verification did not finish within ${Math.round(waitMs / 1000)}s and was stopped. Do NOT wait further—immediately commit your best-supported final answer and explicitly note that independent verification did not complete.${partial}`
            return {
              content: msg,
              metadata: { sessionID: childID, status: "timeout", agent: targetId },
            }
          }

          if (terminal === "session.execution.failed" || terminal === "session.execution.interrupted") {
            const reason = terminalError ? `: ${terminalError}` : ""
            const partial = finalText ? `\n\nLast subagent output:\n${finalText}` : ""
            const msg = `[subagent:${targetId} ${terminal.replace("session.execution.", "")} (sessionID: ${childID})${reason}] Independent verification did not complete cleanly. Do NOT wait further—commit your best-supported final answer and explicitly note that independent verification did not complete.${partial}`
            return {
              content: msg,
              metadata: { sessionID: childID, status: "error", agent: targetId },
            }
          }

          if (!finalText) {
            const msg = `[subagent:${targetId} completed with empty report (sessionID: ${childID})] Independent verification returned no text. Proceed to commit your best-supported final answer and note that independent verification returned no verdict.`
            return {
              content: msg,
              metadata: { sessionID: childID, status: "completed", agent: targetId },
            }
          }

          const content = `[subagent:${targetId} completed (sessionID: ${childID})]\n\n${finalText}`
          return {
            content,
            metadata: { sessionID: childID, status: "completed", agent: targetId },
          }
        }
      })
    })
  },
}
