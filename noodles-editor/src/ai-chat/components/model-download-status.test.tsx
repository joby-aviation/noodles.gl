import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WEBLLM_MODELS } from '../agent/providers/webllm'
import type { DownloadProgress } from '../agent/types'
import { ModelDownloadStatus } from './model-download-status'

afterEach(cleanup)

const QUALITY = WEBLLM_MODELS[0]

function renderStatus(progress: Partial<DownloadProgress>) {
  const onHide = vi.fn()
  render(
    <ModelDownloadStatus
      progress={{ loaded: 0.42, total: 1, phase: 'download', totalMb: 2390, ...progress }}
      model={QUALITY}
      onHide={onHide}
    />
  )
  return onHide
}

describe('ModelDownloadStatus', () => {
  it('shows how much is done and how long is left', () => {
    renderStatus({ loadedMb: 1004, secondsLeft: 212 })

    expect(screen.getByText('Downloading Qwen3.5 4B')).toBeTruthy()
    expect(screen.getByText('1.0 of 2.4 GB, about 4 min left')).toBeTruthy()
    expect(screen.getByRole('progressbar', { name: 'Model download' })).toBeTruthy()
  })

  it('says it is still measuring before it has a rate', () => {
    renderStatus({ loadedMb: 10 })

    expect(screen.getByText('0.0 of 2.4 GB, working out the time left')).toBeTruthy()
  })

  it('tells the user the editor does not wait for it', () => {
    const onHide = renderStatus({ loadedMb: 1004 })

    expect(screen.getByText(/keep building the graph while it downloads/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Hide panel' }))
    expect(onHide).toHaveBeenCalledOnce()
  })

  it('says a reloaded download picked up where it stopped', () => {
    renderStatus({ loadedMb: 956, resumedMb: 812 })

    expect(screen.getByText(/Picked up where it left off: 0.8 of 2.4 GB/)).toBeTruthy()
  })

  it('does not claim a resume for a fresh download', () => {
    renderStatus({ loadedMb: 956, resumedMb: 0 })

    expect(screen.queryByText(/Picked up/)).toBeNull()
  })

  it('shows the GPU copy as its own step once the download is done', () => {
    const onHide = renderStatus({ phase: 'gpu', loaded: 0.3 })

    expect(screen.getByText('Loading Qwen3.5 4B onto your GPU')).toBeTruthy()
    expect(screen.getByRole('progressbar', { name: 'Loading onto the GPU' })).toBeTruthy()
    expect(screen.queryByText(/left/)).toBeNull()
    // Still a way out while the copy runs
    fireEvent.click(screen.getByRole('button', { name: 'Hide panel' }))
    expect(onHide).toHaveBeenCalledOnce()
  })
})
