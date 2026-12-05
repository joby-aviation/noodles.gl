import { useEffect } from 'react'
import { type WebGLStatus, webglStatus } from '../utils/webgl-status'
import s from './webgl-unavailable.module.css'

// Shown in the map area when the browser cannot create a WebGL 2 context
export function WebGLUnavailable({ status = webglStatus }: { status?: WebGLStatus }) {
  useEffect(() => status.trackShown(), [status])

  return (
    <div className={s.container}>
      <div className={s.card} role="alert">
        <h2 className={s.title}>The map can't draw in this browser</h2>
        <p className={s.text}>
          Noodles.gl draws the map with WebGL 2, and this browser has it turned off. Usually
          hardware acceleration is off, or the browser has blocked the graphics card.
        </p>
        <p className={s.subhead}>To fix it</p>
        <ol className={s.steps}>
          <li>
            Turn on hardware acceleration. In Chrome, open Settings &gt; System, turn on{' '}
            <strong>Use graphics acceleration when available</strong>, then relaunch Chrome.
          </li>
          <li>
            If it is already on, open <code>chrome://gpu</code> and check the WebGL2 line. A work or
            school computer may block the graphics card by policy.
          </li>
          <li>Or try another browser, such as Firefox, Safari or Edge.</li>
        </ol>
        <p className={s.note}>
          The node graph, properties and timeline still work, so you can keep editing and save your
          project.
        </p>
      </div>
    </div>
  )
}
