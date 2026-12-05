import { describe, expect, it, vi } from 'vitest'
import { createWebGLStatus, reportIfWebGLContextError } from './webgl-status'

describe('webgl status', () => {
  it('probes once, on the first read', () => {
    const probe = vi.fn(() => true)
    const status = createWebGLStatus({ probe, track: vi.fn() })
    expect(probe).not.toHaveBeenCalled()
    expect(status.getUnavailable()).toBeNull()
    expect(status.getUnavailable()).toBeNull()
    expect(probe).toHaveBeenCalledOnce()
  })

  it('reports a failed probe', () => {
    const status = createWebGLStatus({ probe: () => false, track: vi.fn() })
    expect(status.getUnavailable()).toBe('probe')
  })

  it('reports a context that fails after the probe passed and notifies subscribers', () => {
    const status = createWebGLStatus({ probe: () => true, track: vi.fn() })
    const listener = vi.fn()
    status.subscribe(listener)
    expect(status.getUnavailable()).toBeNull()

    status.reportContextError()
    status.reportContextError()
    expect(status.getUnavailable()).toBe('context_error')
    expect(listener).toHaveBeenCalledOnce()
  })

  it('keeps the probe result when a context error follows it', () => {
    const status = createWebGLStatus({ probe: () => false, track: vi.fn() })
    expect(status.getUnavailable()).toBe('probe')
    status.reportContextError()
    expect(status.getUnavailable()).toBe('probe')
  })

  it('tracks webgl_unavailable once, with its source', () => {
    const track = vi.fn()
    const status = createWebGLStatus({ probe: () => false, track })
    status.trackShown()
    expect(track).not.toHaveBeenCalled()

    status.getUnavailable()
    status.trackShown()
    status.trackShown()
    expect(track).toHaveBeenCalledOnce()
    expect(track).toHaveBeenCalledWith('webgl_unavailable', { source: 'probe' })
  })

  it('reports a MapLibre context failure passed to onError', () => {
    const status = createWebGLStatus({ probe: () => true, track: vi.fn() })
    // MapLibre's message holds the context creation event as JSON around "Failed to initialize WebGL"
    const error = new Error(
      '{"type":"webglcontextcreationerror","statusMessage":"Could not create a WebGL context","message":"Failed to initialize WebGL"}'
    )
    expect(reportIfWebGLContextError(error, status)).toBe(true)
    expect(status.getUnavailable()).toBe('context_error')
  })

  it('leaves other map errors alone', () => {
    const status = createWebGLStatus({ probe: () => true, track: vi.fn() })
    expect(reportIfWebGLContextError(new Error('Failed to fetch tile'), status)).toBe(false)
    expect(status.getUnavailable()).toBeNull()
  })
})
