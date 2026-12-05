import { describe, expect, it, vi } from 'vitest'
import { isWebGLContextError, probeWebGL2 } from './webgl-support'

describe('isWebGLContextError', () => {
  it("matches luma.gl's context failure", () => {
    const error = new Error(
      'Failed to create WebGL context: Could not create a WebGL context, GL_VENDOR = Disabled, Sandboxed = yes'
    )
    expect(isWebGLContextError(error)).toBe(true)
  })

  it("matches MapLibre's context failure", () => {
    expect(isWebGLContextError(new Error('Failed to initialize WebGL'))).toBe(true)
  })

  it('matches a message string or an error-like object', () => {
    expect(isWebGLContextError('Failed to create WebGL context: no GPU')).toBe(true)
    expect(isWebGLContextError({ message: 'Failed to initialize WebGL' })).toBe(true)
  })

  it('ignores other errors', () => {
    expect(isWebGLContextError(new Error('WebGL context lost'))).toBe(false)
    expect(
      isWebGLContextError(new TypeError("Cannot read properties of undefined (reading 'x')"))
    ).toBe(false)
    expect(isWebGLContextError(undefined)).toBe(false)
    expect(isWebGLContextError(null)).toBe(false)
  })
})

describe('probeWebGL2', () => {
  it('reports WebGL 2 missing when the canvas returns no context', () => {
    const getContext = vi.fn(() => null)
    expect(probeWebGL2(() => ({ getContext }) as never)).toBe(false)
    expect(getContext).toHaveBeenCalledWith('webgl2')
  })

  it('reports WebGL 2 available and releases the probe context', () => {
    const loseContext = vi.fn()
    const gl = { getExtension: vi.fn(() => ({ loseContext })) }
    expect(probeWebGL2(() => ({ getContext: () => gl }) as never)).toBe(true)
    expect(gl.getExtension).toHaveBeenCalledWith('WEBGL_lose_context')
    expect(loseContext).toHaveBeenCalledOnce()
  })

  it('reports WebGL 2 missing when creating the context throws', () => {
    const getContext = () => {
      throw new Error('blocked')
    }
    expect(probeWebGL2(() => ({ getContext }) as never)).toBe(false)
  })
})
