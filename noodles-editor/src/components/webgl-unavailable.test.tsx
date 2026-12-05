import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { createWebGLStatus } from '../utils/webgl-status'
import { WebGLUnavailable } from './webgl-unavailable'

function unavailableStatus() {
  const track = vi.fn()
  const status = createWebGLStatus({ probe: () => false, track })
  status.getUnavailable()
  return { status, track }
}

describe('WebGLUnavailable', () => {
  it('says what happened, how to fix it and that the editor still works', () => {
    const { status } = unavailableStatus()
    const { unmount } = render(<WebGLUnavailable status={status} />)

    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain("The map can't draw in this browser")
    expect(alert.textContent).toContain('WebGL 2')
    expect(alert.textContent).toContain('Settings > System')
    expect(alert.textContent).toContain('Use graphics acceleration when available')
    expect(alert.textContent).toContain('try another browser')
    expect(alert.textContent).toContain('The node graph, properties and timeline still work')
    unmount()
  })

  it('tracks webgl_unavailable once across remounts', () => {
    const { status, track } = unavailableStatus()
    render(<WebGLUnavailable status={status} />).unmount()
    render(<WebGLUnavailable status={status} />).unmount()
    expect(track).toHaveBeenCalledOnce()
    expect(track).toHaveBeenCalledWith('webgl_unavailable', { source: 'probe' })
  })
})
