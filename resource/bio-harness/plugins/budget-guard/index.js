// budget-guard v7 (opencode 2.1.4 server plugin):
//   STRICTLY preserves maxRequests = 64 & timeLimitSeconds = 3600 for benchmark budget parity.
//   v7 (v65-oc):
//   - Keeps v64's exact 0.00-drift engine (context_gap, retryCounted, independent per-sid FINALIZE_NOTICE)
//     and keeps verifierNudge completely removed (0 fires).
//   - Splits call-runway margins cleanly by isSequentialMode():
//       * Non-sequential (single-phase): finalizeAt=0.86 (c55), finalizeMinCallsLeft=5,
//         subagentMinCallsLeft=14 (denies @c51), subagentLockMinCallsLeft=8 (c56), hardLockMinCallsLeft=2 (c62).
//       * Sequential (two-phase): seqFinalizeAt=0.94 (c61), seqFinalizeMinCallsLeft=3,
//         seeSubagentMinCallsLeft=6 (allowed @c58), seqSubagentLockMinCallsLeft=3 (c61), seqHardLockMinCallsLeft=1 (c63).
//   - Measured-stall protection: checks max(last 3 measured lat & unmeasured gapS) >= postStallLatS (300s)
//     when remainingS <= postStallRemS (480s) -> triggers post_stall_wall immediately, and bumps
//     subagentLockFloorS from 240s -> postStallSubLockFloorS (360s) after any >=300s turn.
//     Healthy sessions (max lat <= 95s) NEVER false-lock.
// Never mutates user message 0 (KV-cache safe). Fails open on unexpected errors.
import { appendFileSync } from "fs"

export const FINALIZE_NOTICE =
  "[budget] Time or model-call budget is running low. Stop further exploration or downloads and write your complete final answer in the exact requested format now."

export const LOCK_NOTICE =
  "[budget] Tool calls are locked; remaining wall time is tight. Output ONLY the final answer in the exact requested format (no preamble, no further verification). Keep internal thinking under 300 words."

export const SUBAGENT_LOCK_NOTICE =
  "[budget] Subagent tool calls are locked because remaining wall time or call budget is tight. Return your concise structured verification table immediately to the primary session."

const positive = (v, fallback) => {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

export const medianOf = (arr) => {
  if (!arr.length) return 0
  const sorted = [...arr].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

export const secondMaxOf = (arr) => {
  if (!Array.isArray(arr) || arr.length < 2) return 0
  const sorted = [...arr].sort((a, b) => b - a)
  return sorted[1]
}

// Inject notice at the END of messages without mutating user message 0 (preserving KV-cache prefix).
export function injectTrailingLockNotice(messages, notice) {
  if (!Array.isArray(messages) || !messages.length) return false
  const firstUserIdx = messages.findIndex((m) => m && typeof m === "object" && m.role === "user")
  const lastIdx = messages.length - 1
  const last = messages[lastIdx]
  if (!last || typeof last !== "object") {
    messages.push({ role: "user", content: [{ type: "text", text: notice }] })
    return true
  }
  if (last.role === "user" && lastIdx === firstUserIdx) {
    messages.push({ role: "user", content: [{ type: "text", text: notice }] })
    return true
  }
  if (last.role === "user") {
    if (typeof last.content === "string") {
      if (last.content.includes(notice)) return false
      last.content = last.content ? `${last.content}\n${notice}` : notice
      return true
    }
    if (Array.isArray(last.content)) {
      if (last.content.some((p) => p && p.type === "text" && typeof p.text === "string" && p.text.includes(notice))) return false
      last.content = [...last.content, { type: "text", text: `\n${notice}` }]
      return true
    }
  }
  if (last.role === "tool" && Array.isArray(last.content) && last.content.length) {
    for (let i = last.content.length - 1; i >= 0; i--) {
      const it = last.content[i]
      if (!it || it.type !== "tool-result") continue
      const res = it.result
      if (res && typeof res === "object") {
        if ((res.type === "text" || res.type === "error-text") && typeof res.value === "string") {
          if (res.value.includes(notice)) return false
          it.result = { ...res, value: res.value ? `${res.value}\n${notice}` : notice }
          return true
        }
        if (res.type === "content" && Array.isArray(res.value)) {
          if (res.value.some((p) => p && p.type === "text" && typeof p.text === "string" && p.text.includes(notice))) return false
          it.result = { ...res, value: [...res.value, { type: "text", text: `\n${notice}` }] }
          return true
        }
      } else if (typeof res === "string") {
        if (res.includes(notice)) return false
        it.result = res ? `${res}\n${notice}` : notice
        return true
      }
    }
  }
  messages.push({ role: "user", content: [{ type: "text", text: notice }] })
  return true
}

function stripTools(event) {
  if (!event || !event.tools) return []
  let removed = []
  if (Array.isArray(event.tools)) {
    removed = event.tools.map((t) => (t && (t.name || t.id)) || String(t))
    event.tools.length = 0
  } else if (typeof event.tools === "object") {
    removed = Object.keys(event.tools)
    for (const k of removed) delete event.tools[k]
  }
  return removed
}

export default {
  id: "budget-guard",
  async setup(ctx) {
    const opt = (ctx && ctx.options) || {}
    const env = process.env
    // STRICTLY keep maxRequests = 64 & timeLimitSeconds = 3600 aligned with runner/harness.py
    const maxRequests = Math.floor(positive(opt.maxRequests ?? env.BIOAGENT_MAX_REQUESTS, 64))
    const limitMs = positive(opt.timeLimitSeconds ?? env.BIOAGENT_TIME_LIMIT_S, 3600) * 1000
    // InnoScale: the runner gave each question its own process, so one clock per process was one
    // clock per question. This server outlives a question, so the clock and the counter below belong
    // to an episode: a primary session and the subagents it spawns. A pinned deadline means the
    // runner owns the clock and this is one question per process, as it was measured.
    const pinnedDeadlineMs = positive(opt.deadlineUnix ?? env.BIOAGENT_DEADLINE_UNIX, 0) * 1000
    const perEpisode = pinnedDeadlineMs === 0 && env.BIOAGENT_EPISODE_PER_SESSION !== "0"
    let deadlineMs = pinnedDeadlineMs || Date.now() + limitMs
    let startMs = deadlineMs - limitMs

    // Stage 1: Soft finalize thresholds (split by isSequentialMode)
    const finalizeAt = positive(opt.finalizeAt, 0.86)
    const finalizeMinCallsLeft = Math.floor(positive(opt.finalizeMinCallsLeft, 5))
    const seqFinalizeAt = positive(opt.seqFinalizeAt, 0.94)
    const seqFinalizeMinCallsLeft = Math.floor(positive(opt.seqFinalizeMinCallsLeft, 3))
    const dynFinMinElapsedFrac = positive(opt.dynFinMinElapsedFrac, 0.78)
    const dynFinFloorS = positive(opt.dynFinFloorS, 300)
    const dynFinMult = positive(opt.dynFinMult, 2.5)
    const dynFinEstCapS = positive(opt.dynFinEstCapS, 300)

    // Stage 2: Hard lock thresholds (split call-budget lock + measured/unmeasured post_stall_wall + 180s@0.85 tail_spike)
    const lockToolsAt = positive(opt.lockToolsAt, 0.92)
    const hardLockMinCallsLeft = Math.floor(positive(opt.hardLockMinCallsLeft, 2))
    const seqHardLockMinCallsLeft = Math.floor(positive(opt.seqHardLockMinCallsLeft, 1))
    const dynLockMinElapsedFrac = positive(opt.dynLockMinElapsedFrac, 0.78)
    const dynLockFloorS = positive(opt.dynLockFloorS, 240)
    const dynLockMult = positive(opt.dynLockMult, 2.0)
    const dynLockEstCapS = positive(opt.dynLockEstCapS, 240)
    const spikeLockMinElapsedFrac = positive(opt.spikeLockMinElapsedFrac, 0.85)
    const spikeThresholdS = positive(opt.spikeThresholdS, 180)
    const spikeLockFloorS = positive(opt.spikeLockFloorS, 300)
    const spikeLockMult = positive(opt.spikeLockMult, 1.35)
    const spikeEstCapS = positive(opt.spikeEstCapS, 300)
    const postStallLatS = positive(opt.postStallLatS ?? opt.postStallGapS, 300)
    const postStallRemS = positive(opt.postStallRemS, 480)
    const postStallSubLockFloorS = positive(opt.postStallSubLockFloorS, 360)

    // Stage 3: Subagent protection (split by isSequentialMode + post-stall subagentLockFloorS bump)
    const subagentMinRemS = positive(opt.subagentMinRemS, 600)
    const subagentRemMult = positive(opt.subagentRemMult, 5.5)
    const subagentMinCallsLeft = Math.floor(positive(opt.subagentMinCallsLeft, 14))
    const seeSubagentMinRemS = positive(opt.seeSubagentMinRemS, 540)
    const seeSubagentRemMult = positive(opt.seeSubagentRemMult, 5.0)
    const seeSubagentMinCallsLeft = Math.floor(positive(opt.seeSubagentMinCallsLeft, 6))
    const subagentLockFloorS = positive(opt.subagentLockFloorS, 240)
    const subagentLockMult = positive(opt.subagentLockMult, 2.2)
    const subagentLockCapS = positive(opt.subagentLockCapS, 480)
    const subagentLockMaxRemS = positive(opt.subagentLockMaxRemS, 540)
    const subagentLockMinCallsLeft = Math.floor(positive(opt.subagentLockMinCallsLeft, 8))
    const seqSubagentLockMinCallsLeft = Math.floor(positive(opt.seqSubagentLockMinCallsLeft, 3))

    const minCalls = Math.floor(positive(opt.minCalls ?? opt.slowLockMinCalls, 6))
    const dynGuardOn = opt.dynGuard !== false && opt.slowGuard !== false && env.BIOAGENT_SLOW_GUARD !== "0"
    const notes = opt.notes !== false
    const lock = opt.lock !== false
    const lockMode = opt.lockMode === "deny" ? "deny" : "remove"
    const debugLog = env.BUDGET_GUARD_DEBUG_LOG

    let primarySessionID = null
    // Everything an episode counts, back to where it starts. Called from capturePrimary below, which
    // runs before any of this is read, so the declarations further down are all in scope by then.
    const startEpisode = (sid) => {
      primarySessionID = sid
      calls = 0
      startMs = Date.now()
      deadlineMs = startMs + limitMs
      postStallLocked = false
      anyStallTurnSeen = false
      sawSubagentSinceLastPrimary = false
      seenRequests.clear()
      compactionEpochs.clear()
      notedAt.clear()
      finalized.clear()
      ctxAtBySid.clear()
      measuredBySid.clear()
      ewmaReqS = 0
      recent3.length = 0
      recent5.length = 0
      debug({ episode: "start", sid, limitS: Math.round(limitMs / 1000), maxRequests })
    }
    const capturePrimary = (event) => {
      if (!event || typeof event !== "object") return
      if (event.agent && String(event.agent).toLowerCase() === "verifier") return
      const sid = event.sessionID
      if (typeof sid !== "string" || !sid || sid === "?") return
      if (!primarySessionID) {
        primarySessionID = sid
        return
      }
      // A primary session that is not the one this episode belongs to is the next question.
      if (perEpisode && sid !== primarySessionID) startEpisode(sid)
    }
    const isSubagentSession = (event) => {
      if (!event || typeof event !== "object") return false
      if (event.agent && String(event.agent).toLowerCase() === "verifier") return true
      const sid = event.sessionID
      return Boolean(primarySessionID && typeof sid === "string" && sid && sid !== "?" && sid !== primarySessionID)
    }

    let calls = 0
    let postStallLocked = false
    let anyStallTurnSeen = false
    let sawSubagentSinceLastPrimary = false
    const seenRequests = new Set()
    const compactionEpochs = new Map()
    const notedAt = new Map()
    const finalized = new Set()
    const ctxAtBySid = new Map()
    const measuredBySid = new Map()
    let ewmaReqS = 0
    const recent3 = []
    const recent5 = []

    const isSequentialMode = () => opt.isSeq === true || opt.isSee === true || env.BIOAGENT_SEQ_OPTIONS === "1"
    const minutes = (ms) => Math.max(0, Math.round(ms / 60000))
    const round1 = (x) => Math.round(x * 10) / 10
    const usage = () => {
      const elapsed = Math.max(0, Date.now() - startMs)
      const remainingMs = Math.max(0, limitMs - elapsed)
      const timePressure = elapsed / limitMs
      const callPressure = calls / maxRequests
      const steadyReqS = medianOf(recent5)
      const sustainedTailS = secondMaxOf(recent3)
      const tailReqS = recent3.length ? Math.max(...recent3) : 0
      const estReqS = Math.min(dynLockEstCapS, Math.max(steadyReqS, 0.7 * ewmaReqS))
      const estFinS = Math.min(dynFinEstCapS, Math.max(steadyReqS, 0.7 * ewmaReqS, 0.75 * sustainedTailS))
      const callsLeft = Math.max(0, maxRequests - calls)
      const pressure = Math.max(callPressure, timePressure)
      return {
        calls,
        callsLeft,
        elapsed,
        remainingMs,
        timePressure,
        callPressure,
        pressure,
        ewmaReqS,
        steadyReqS,
        sustainedTailS,
        tailReqS,
        estReqS,
        estFinS,
      }
    }

    const shouldFinalize = (u) => {
      const seqMode = isSequentialMode()
      const effFinAt = seqMode ? seqFinalizeAt : finalizeAt
      const effFinMinCallsLeft = seqMode ? seqFinalizeMinCallsLeft : finalizeMinCallsLeft
      return (
        u.timePressure >= Math.min(effFinAt, lockToolsAt) ||
        u.callPressure >= effFinAt - 1e-3 ||
        u.callsLeft <= effFinMinCallsLeft ||
        (dynGuardOn &&
          u.calls >= minCalls &&
          u.elapsed >= dynFinMinElapsedFrac * limitMs &&
          u.remainingMs <= Math.max(dynFinFloorS * 1000, dynFinMult * u.estFinS * 1000))
      )
    }

    // Decoupled wall-time vs split call-count hardLock + measured/unmeasured post_stall_wall + 180s@0.85 tail_spike
    const hardLockReason = (u, kind = "", gapS = 0) => {
      const effHardLockMinCallsLeft = isSequentialMode() ? seqHardLockMinCallsLeft : hardLockMinCallsLeft
      if (u.timePressure >= lockToolsAt) return "time_pressure"
      if (u.callsLeft <= effHardLockMinCallsLeft) return "call_budget"
      const recentMaxLatS = Math.max(gapS, u.tailReqS)
      if (postStallLocked || (recentMaxLatS >= postStallLatS && u.remainingMs <= postStallRemS * 1000)) {
        postStallLocked = true
        return "post_stall_wall"
      }
      if (!dynGuardOn || u.calls < minCalls) return null
      if (u.elapsed >= dynLockMinElapsedFrac * limitMs && u.remainingMs <= Math.max(dynLockFloorS * 1000, dynLockMult * u.estReqS * 1000)) {
        return "dyn_steady"
      }
      if (
        u.elapsed >= spikeLockMinElapsedFrac * limitMs &&
        u.sustainedTailS >= spikeThresholdS &&
        u.remainingMs <= Math.max(spikeLockFloorS * 1000, spikeLockMult * Math.min(spikeEstCapS, u.sustainedTailS) * 1000)
      ) {
        return "tail_spike"
      }
      return null
    }

    const shouldSubagentLock = (u, event) => {
      if (!isSubagentSession(event)) return false
      const effSubLockMinCallsLeft = isSequentialMode() ? seqSubagentLockMinCallsLeft : subagentLockMinCallsLeft
      if (u.callsLeft <= effSubLockMinCallsLeft) return true
      const remainingS = u.remainingMs / 1000
      if (remainingS > subagentLockMaxRemS) return false
      const effSubLockFloorS = anyStallTurnSeen ? Math.max(subagentLockFloorS, postStallSubLockFloorS) : subagentLockFloorS
      const subLockRemS = Math.min(subagentLockCapS, Math.max(effSubLockFloorS, subagentLockMult * u.estReqS))
      return remainingS <= subLockRemS
    }

    const shouldDenySubagentSpawn = (u) => {
      const seqMode = isSequentialMode()
      const minRemS = seqMode ? seeSubagentMinRemS : subagentMinRemS
      const remMult = seqMode ? seeSubagentRemMult : subagentRemMult
      const minCallsLeft = seqMode ? seeSubagentMinCallsLeft : subagentMinCallsLeft
      return u.remainingMs < Math.max(minRemS * 1000, remMult * u.estReqS * 1000) || u.callsLeft < minCallsLeft
    }

    const line = (u) => `[budget] model calls used: ${u.calls}/${maxRequests} · time: ${minutes(u.elapsed)}/${minutes(limitMs)} min`
    const debug = (obj) => { if (!debugLog) return; try { appendFileSync(debugLog, JSON.stringify({ ts: Date.now(), ...obj }) + "\n") } catch {} }
    const warn = (where, e) => { try { process.stderr.write(`budget-guard ${where}: ${(e && e.stack) || e}\n`) } catch {} }

    const markLatency = (where, sid, toolName) => {
      if (where === "after" && toolName === "subagent") return
      const key = sid || "?"
      const t0 = ctxAtBySid.get(key)
      if (!t0 || measuredBySid.get(key)) return
      measuredBySid.set(key, true)
      const s = (Date.now() - t0) / 1000
      if (!Number.isFinite(s) || s < 0) return
      if (s >= postStallLatS) anyStallTurnSeen = true
      // Winsorize single-turn latency BEFORE updating EWMA so 1 failover blip never poisons estReqS
      const steadyBefore = medianOf(recent5)
      const sClamped = Math.min(s, Math.max(180, 3.0 * Math.max(30, steadyBefore)))
      ewmaReqS = recent5.length === 0 ? sClamped : 0.35 * sClamped + 0.65 * ewmaReqS
      recent3.push(s)
      if (recent3.length > 3) recent3.shift()
      recent5.push(s)
      if (recent5.length > 5) recent5.shift()
      const u = usage()
      debug({
        lat: round1(s),
        latClamped: round1(sClamped),
        ewmaReqS: round1(u.ewmaReqS),
        steadyReqS: round1(u.steadyReqS),
        sustainedTailS: round1(u.sustainedTailS),
        tailReqS: round1(u.tailReqS),
        estReqS: round1(u.estReqS),
        estFinS: round1(u.estFinS),
        anyStallTurnSeen,
        where,
        sid: key,
        calls,
      })
    }

    const count = (kind) => (event) => {
      try {
        const sid = (event && event.sessionID) || "?"
        if (kind === "context") capturePrimary(event)
        const subagent = isSubagentSession(event)
        if (subagent) sawSubagentSinceLastPrimary = true

        // Observe unmeasured single-request error/text-only turn gaps BEFORE overwriting ctxAtBySid,
        // STRICTLY skipping post-subagent primary resume so verifier multi-turn wall span never triggers a false stall!
        let gapS = 0
        if (kind === "context") {
          const skipPostSubagentGap = !subagent && sawSubagentSinceLastPrimary
          if (!subagent) sawSubagentSinceLastPrimary = false
          if (!skipPostSubagentGap) {
            const prevCtxAt = ctxAtBySid.get(sid)
            const prevMeasured = measuredBySid.get(sid)
            if (prevCtxAt && !prevMeasured) {
              gapS = Math.max(0, (Date.now() - prevCtxAt) / 1000)
              if (gapS > 0) {
                markLatency("context_gap", sid, null)
              }
            }
          }
        }

        let epoch = compactionEpochs.get(sid) || 0
        if (kind === "compaction") {
          epoch += 1
          compactionEpochs.set(sid, epoch)
        }
        const msgLen = ((event && event.messages) || []).length
        const key = `${sid}:${epoch}:${kind}:${msgLen}`
        let retryCounted = false
        if (!seenRequests.has(key)) {
          seenRequests.add(key)
          calls += 1
        } else if (kind === "context" && gapS >= 15) {
          // Upstream HTTP/SSE error retry at identical (sid, epoch, "context", msgLen)
          calls += 1
          retryCounted = true
        }

        if (kind === "context") {
          ctxAtBySid.set(sid, Date.now())
          measuredBySid.set(sid, false)
        }

        const u = usage()
        const hReason = lock ? hardLockReason(u, kind, gapS) : null
        const hardLocked = Boolean(hReason)
        const subLocked = lock && !hardLocked && shouldSubagentLock(u, event)
        debug({
          kind,
          sid,
          subagent,
          anyStallTurnSeen,
          calls: u.calls,
          callsLeft: u.callsLeft,
          timePressure: round1(u.timePressure * 100) / 100,
          estReqS: round1(u.estReqS),
          sustainedTailS: round1(u.sustainedTailS),
          tailReqS: round1(u.tailReqS),
          remainingS: Math.round(u.remainingMs / 1000),
          ...(retryCounted ? { retryCounted: true, gapS: round1(gapS) } : (gapS > 0 ? { gapS: round1(gapS) } : {})),
          hardLocked,
          hardLockReason: hReason,
          subLocked,
        })
        if (kind !== "context" || !event) return

        if (hardLocked) {
          const injected = injectTrailingLockNotice(event.messages, LOCK_NOTICE)
          const removed = lockMode === "remove" ? stripTools(event) : []
          debug({ lock: lockMode, reason: hReason, calls: u.calls, sid, injected, removedCount: removed.length })
          return
        }

        if (subLocked) {
          const injected = injectTrailingLockNotice(event.messages, SUBAGENT_LOCK_NOTICE)
          const removed = lockMode === "remove" ? stripTools(event) : []
          debug({ subagentLock: lockMode, calls: u.calls, sid, remainingS: Math.round(u.remainingMs / 1000), injected, removedCount: removed.length })
          return
        }

        // Stage 1 Soft Finalize in session.context (tracked per sid so primary gets its own FINALIZE_NOTICE after subagent lock)
        if (notes && shouldFinalize(u) && !finalized.has(sid)) {
          finalized.add(sid)
          const injected = injectTrailingLockNotice(event.messages, FINALIZE_NOTICE)
          debug({ finalize: true, where: "context", calls: u.calls, sid, remainingS: Math.round(u.remainingMs / 1000), estFinS: round1(u.estFinS), injected })
        }
      } catch (e) { warn(`hook:${kind}`, e) }
    }

    try {
      await ctx.tool.hook("execute.before", (event) => {
        try {
          if (isSubagentSession(event) || String((event && event.tool) || "").toLowerCase() === "subagent") {
            sawSubagentSinceLastPrimary = true
          }
          markLatency("before", (event && event.sessionID) || "?", event && event.tool)
        } catch (e) { warn("execute.before", e) }
      })
    } catch (e) { warn("register-execute-before", e) }

    try {
      await ctx.session.hook("context", count("context"))
      await ctx.session.hook("compaction", count("compaction"))
      await ctx.session.hook("generate", count("generate"))
      await ctx.session.hook("title", count("title"))
    } catch (e) { warn("register-session-hooks", e) }

    try {
      await ctx.permission.hook("evaluate", (event) => {
        try {
          if (!event) return
          const u = usage()
          const hReason = lock ? hardLockReason(u) : null
          if (hReason) {
            event.effect = "deny"
            event.message = LOCK_NOTICE
            debug({ lock: "deny", reason: hReason, calls: u.calls, estReqS: round1(u.estReqS), remainingS: Math.round(u.remainingMs / 1000), action: event.action })
            return
          }
          if (lock && shouldSubagentLock(u, event)) {
            event.effect = "deny"
            event.message = SUBAGENT_LOCK_NOTICE
            debug({ subagentLock: "deny", calls: u.calls, sid: event.sessionID, remainingS: Math.round(u.remainingMs / 1000), action: event.action })
            return
          }
          if (event.action === "subagent") {
            if (shouldDenySubagentSpawn(u)) {
              event.effect = "deny"
              event.message = "[budget] Remaining wall time or call budget is limited; verify directly without spawning a subagent."
              debug({ subagentDenied: true, calls: u.calls, callsLeft: u.callsLeft, estReqS: round1(u.estReqS), remainingS: Math.round(u.remainingMs / 1000), action: event.action })
            } else {
              sawSubagentSinceLastPrimary = true
            }
          }
        } catch (e) { warn("permission.evaluate", e) }
      })
    } catch (e) { warn("register-permission-hook", e) }

    if (!notes) return
    try {
      await ctx.tool.hook("execute.after", (event) => {
        try {
          if (!event || event.status !== "completed" || !event.result) return
          if (isSubagentSession(event) || String(event.tool || "").toLowerCase() === "subagent") {
            sawSubagentSinceLastPrimary = true
          }
          const sid = event.sessionID || "?"
          markLatency("after", sid, event.tool)
          if (notedAt.get(sid) === calls) return
          notedAt.set(sid, calls)
          const u = usage()
          let text = line(u)
          if (shouldFinalize(u) && !finalized.has(sid)) {
            finalized.add(sid)
            text += `\n${FINALIZE_NOTICE}`
            debug({ finalize: true, where: "execute.after", calls: u.calls, sid, remainingS: Math.round(u.remainingMs / 1000), estFinS: round1(u.estFinS) })
          }
          const c0 = event.result.content
          const content = Array.isArray(c0) ? c0 : (typeof c0 === "string" && c0 ? [{ type: "text", text: c0 }] : [])
          event.result = { ...event.result, content: [...content, { type: "text", text: `\n${text}` }] }
          debug({ note: true, calls, sid, tool: event.tool })
        } catch (e) { warn("execute.after", e) }
      })
    } catch (e) { warn("register-tool-hook", e) }
  },
}

