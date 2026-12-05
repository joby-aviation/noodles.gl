// WebGL 2 detection. deck.gl and the MapLibre overlay need a WebGL 2 context; a browser with
// hardware acceleration off, or a GPU blocked by the browser or by policy, cannot make one
// (Chrome reports "GL_VENDOR = Disabled, Sandboxed = yes").

// luma.gl rejects its device promise with "Failed to create WebGL context: ...", and MapLibre
// throws "Failed to initialize WebGL" from its constructor
const WEBGL_CONTEXT_ERROR_RE = /Failed to create WebGL context|Failed to initialize WebGL/

export function isWebGLContextError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : typeof (error as { message?: unknown })?.message === 'string'
          ? (error as { message: string }).message
          : ''
  return WEBGL_CONTEXT_ERROR_RE.test(message)
}

type ProbeCanvas = Pick<HTMLCanvasElement, 'getContext'>

// Asks a throwaway canvas for a WebGL 2 context, then releases it so it does not count
// against the browser's limit on live contexts
export function probeWebGL2(
  createCanvas: () => ProbeCanvas = () => document.createElement('canvas')
): boolean {
  try {
    const gl = createCanvas().getContext('webgl2') as WebGL2RenderingContext | null
    if (!gl) return false
    gl.getExtension('WEBGL_lose_context')?.loseContext()
    return true
  } catch {
    return false
  }
}
