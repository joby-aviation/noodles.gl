// Whether the map can draw in this browser. The editor reads it before mounting deck.gl or
// MapLibre, so a browser without WebGL 2 shows a message instead of failing to create a
// context. A context that fails anyway (the probe passed but deck or MapLibre could not get
// one) is reported here by the global error handlers in index.tsx and the map's onError.
import { useSyncExternalStore } from 'react'
import { analytics } from './analytics'
import { isWebGLContextError, probeWebGL2 } from './webgl-support'

// `probe`: the up-front check found no WebGL 2. `context_error`: deck or MapLibre failed to
// create its context after the check passed.
export type WebGLUnavailableSource = 'probe' | 'context_error'

interface WebGLStatusOptions {
  probe?: () => boolean
  track?: (event: string, properties: Record<string, unknown>) => void
}

export function createWebGLStatus({
  probe = probeWebGL2,
  track = (event, properties) => analytics.track(event, properties),
}: WebGLStatusOptions = {}) {
  let probed = false
  let unavailable: WebGLUnavailableSource | null = null
  let tracked = false
  const listeners = new Set<() => void>()

  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    // Probes on the first read, so the map is never mounted in a browser that cannot draw it
    getUnavailable(): WebGLUnavailableSource | null {
      if (!probed) {
        probed = true
        if (!unavailable && !probe()) unavailable = 'probe'
      }
      return unavailable
    },
    reportContextError() {
      probed = true
      if (unavailable) return
      unavailable = 'context_error'
      for (const listener of listeners) listener()
    },
    // Called when the message is shown; sends `webgl_unavailable` once per page load
    trackShown() {
      if (tracked || !unavailable) return
      tracked = true
      track('webgl_unavailable', { source: unavailable })
    },
  }
}

export type WebGLStatus = ReturnType<typeof createWebGLStatus>

export const webglStatus = createWebGLStatus()

// Switches the map area to the WebGL message when `error` is a failed context. Returns
// whether it was, so callers skip their usual error logging.
export function reportIfWebGLContextError(
  error: unknown,
  status: WebGLStatus = webglStatus
): boolean {
  if (!isWebGLContextError(error)) return false
  status.reportContextError()
  return true
}

export function useWebGLUnavailable(status: WebGLStatus = webglStatus) {
  return useSyncExternalStore(status.subscribe, status.getUnavailable)
}
