import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ImageEventHub } from '../images/event-hub'

describe('ImageEventHub', () => {
  it('isolates plugin events and lets the app observe all tasks', () => {
    const hub = new ImageEventHub({
      now: () => 1000,
      progressThrottleMs: 500
    })
    const a: unknown[] = []
    const b: unknown[] = []
    const app: unknown[] = []
    hub.subscribe({
      id: 'a',
      owner: 'plugin-a',
      send: (event) => a.push(event)
    })
    hub.subscribe({
      id: 'b',
      owner: 'plugin-b',
      send: (event) => b.push(event)
    })
    hub.subscribe({
      id: 'app',
      owner: '__app__',
      send: (event) => app.push(event)
    })
    hub.emit('plugin-a', {
      eventId: 'e1',
      taskId: 't1',
      revision: 1,
      type: 'state_changed',
      state: 'running',
      timestamp: 1000
    })
    assert.equal(a.length, 1)
    assert.equal(b.length, 0)
    assert.equal(app.length, 1)
  })

  it('coalesces progress but never drops terminal events', () => {
    const hub = new ImageEventHub({
      now: () => 1000,
      progressThrottleMs: 500
    })
    const seen: string[] = []
    hub.subscribe({
      id: 'a',
      owner: 'plugin-a',
      send: (event) => seen.push(event.type)
    })
    hub.emit('plugin-a', {
      eventId: 'p1',
      taskId: 't',
      revision: 1,
      type: 'progress',
      state: 'running',
      timestamp: 1000
    })
    hub.emit('plugin-a', {
      eventId: 'p2',
      taskId: 't',
      revision: 2,
      type: 'progress',
      state: 'running',
      timestamp: 1000
    })
    hub.emit('plugin-a', {
      eventId: 'x',
      taskId: 't',
      revision: 3,
      type: 'terminal',
      state: 'completed',
      timestamp: 1000
    })
    assert.deepEqual(seen, ['progress', 'terminal'])
  })

  it('applies task, client tag, and revision filters', () => {
    const hub = new ImageEventHub()
    const seen: string[] = []
    hub.subscribe({
      id: 'filtered',
      owner: 'plugin-a',
      taskId: 'task-1',
      clientTag: 'page-1',
      sinceRevision: 2,
      send: (event) => seen.push(event.eventId)
    })
    hub.emit(
      'plugin-a',
      {
        eventId: 'old',
        taskId: 'task-1',
        revision: 2,
        type: 'state_changed',
        state: 'running',
        timestamp: 1
      },
      'page-1'
    )
    hub.emit(
      'plugin-a',
      {
        eventId: 'wrong-tag',
        taskId: 'task-1',
        revision: 3,
        type: 'state_changed',
        state: 'running',
        timestamp: 2
      },
      'page-2'
    )
    hub.emit(
      'plugin-a',
      {
        eventId: 'next',
        taskId: 'task-1',
        revision: 3,
        type: 'state_changed',
        state: 'running',
        timestamp: 3
      },
      'page-1'
    )
    assert.deepEqual(seen, ['next'])
  })

  it('tracks revisions independently for subscriptions spanning multiple tasks', () => {
    const hub = new ImageEventHub()
    const seen: string[] = []
    hub.subscribe({
      id: 'all',
      owner: 'plugin-a',
      send: (event) => seen.push(event.eventId)
    })
    hub.emit('plugin-a', {
      eventId: 'task-a-high',
      taskId: 'task-a',
      revision: 20,
      type: 'progress',
      state: 'running',
      timestamp: 1
    })
    hub.emit('plugin-a', {
      eventId: 'task-b-first',
      taskId: 'task-b',
      revision: 1,
      type: 'state_changed',
      state: 'running',
      timestamp: 2
    })
    assert.deepEqual(seen, ['task-a-high', 'task-b-first'])
  })
})
