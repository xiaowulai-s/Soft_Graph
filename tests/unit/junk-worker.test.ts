/**
 * 垃圾扫描 Worker 管理器：生命周期 / 取消 / 崩溃续扫
 *
 * 背景（真机排查发现）：
 *   1. 成功扫描后 utilityProcess 从未被回收 —— 每扫一次泄漏一个空闲进程；
 *   2. 取消只改了主进程 token，从未把 cancel 消息发给 Worker，点「停止」后扫描继续跑；
 *   3. 取消后若进程退出，run() 仍会按 crashed 自动重启续扫。
 * 这里用假 fork 把三条语义钉死，不依赖 Electron 运行时。
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  JunkScanWorker,
  type UtilityProcessLike,
  type WorkerFork,
  type WorkerScanPayload
} from '../../apps/desktop/src/main/services/junk-worker'
import type { JunkSummary } from '@shared/types'

type Listener = (...args: never[]) => void

interface FakeProc extends UtilityProcessLike {
  messages: { type?: string; payload?: unknown }[]
  killed: boolean
  onScan: ((proc: FakeProc, payload: unknown) => void) | null
  emit: (ev: string, ...args: unknown[]) => void
}

function makeProc(): FakeProc {
  const listeners = new Map<string, Listener[]>()
  const proc: FakeProc = {
    messages: [],
    killed: false,
    stdout: null,
    onScan: null,
    postMessage(m: unknown) {
      const msg = m as { type?: string; payload?: unknown }
      proc.messages.push(msg)
      if (msg.type === 'scan') proc.onScan?.(proc, msg.payload)
    },
    kill() {
      proc.killed = true
      return true
    },
    on(ev: string, cb: Listener) {
      const arr = listeners.get(ev) ?? []
      arr.push(cb)
      listeners.set(ev, arr)
    },
    emit(ev: string, ...args: unknown[]) {
      for (const cb of listeners.get(ev) ?? []) (cb as (...a: unknown[]) => void)(...args)
    }
  }
  return proc
}

const payload: WorkerScanPayload = {
  scanId: 'junk_unit',
  rulesFile: 'rules.json',
  cachePath: 'cache.json',
  resultPath: 'result.json',
  knownNames: [],
  knownPublishers: [],
  knownDirs: [],
  excludes: []
}

const summary: JunkSummary = {
  scanId: payload.scanId,
  totalBytes: 0,
  totalCount: 0,
  oneClickBytes: 0,
  categories: [],
  scanMs: 1,
  scannedFiles: 0
}

function doneMessage(): Record<string, unknown> {
  return {
    type: 'done',
    scanId: payload.scanId,
    resultPath: payload.resultPath,
    cachePath: payload.cachePath,
    summary,
    reusedRules: [],
    reuseSource: {}
  }
}

describe('JunkScanWorker · 生命周期与取消', () => {
  it('成功扫描后回收 utilityProcess（不泄漏空闲进程）', async () => {
    const made: FakeProc[] = []
    const fork: WorkerFork = () => {
      const p = makeProc()
      p.onScan = () => setImmediate(() => p.emit('message', doneMessage()))
      made.push(p)
      return p
    }
    const w = new JunkScanWorker('fake-worker.js', '.tmp', fork)
    const r = await w.run(payload)
    assert.equal(r.restarts, 0)
    assert.equal(made.length, 1)
    assert.equal(made[0].messages[0]?.type, 'scan')
    assert.equal(made[0].killed, true, '扫描结束后应 kill 本次 utilityProcess')
    assert.equal(w.alive, false)
  })

  it('cancel 会把取消消息发给 Worker，且取消后的进程退出不再自动重启', async () => {
    const made: FakeProc[] = []
    const fork: WorkerFork = () => {
      const p = makeProc()
      p.onScan = () => {} // 模拟长扫描：不主动完成
      made.push(p)
      return p
    }
    const w = new JunkScanWorker('fake-worker.js', '.tmp', fork)
    const pending = w.run(payload, { maxRestarts: 2 })
    await new Promise<void>((r) => setImmediate(r))

    w.cancel()
    assert.ok(
      made[0].messages.some((m) => m.type === 'cancel'),
      'cancel 必须送达 Worker 进程'
    )

    // 模拟 Worker 在收到取消后退出（可能被上层视为 crashed）
    made[0].emit('exit', 1)
    await assert.rejects(pending, /扫描进程异常退出/)
    assert.equal(made.length, 1, '取消后不得重启续扫')
    assert.equal(w.alive, false)
  })

  it('崩溃后重启续扫：重启次数如实上报，重启成功并回收进程', async () => {
    const made: FakeProc[] = []
    let seq = 0
    const fork: WorkerFork = () => {
      const p = makeProc()
      const idx = seq++
      p.onScan = () => {
        if (idx === 0) setImmediate(() => p.emit('exit', 1))
        else setImmediate(() => p.emit('message', doneMessage()))
      }
      made.push(p)
      return p
    }
    const w = new JunkScanWorker('fake-worker.js', '.tmp', fork)
    const phases: string[] = []
    const r = await w.run(payload, { maxRestarts: 1, onProgress: (phase) => phases.push(phase) })
    assert.equal(r.restarts, 1)
    assert.equal(made.length, 2)
    assert.ok(phases.some((p) => /重启并续扫/.test(p)), '重启前应给出进度提示')
    assert.equal(made[1].killed, true)
    assert.equal(w.alive, false)
  })

  it('Worker 返回 error：拒绝并回收进程，不触发重启', async () => {
    const made: FakeProc[] = []
    const fork: WorkerFork = () => {
      const p = makeProc()
      p.onScan = () => setImmediate(() => p.emit('message', { type: 'error', scanId: payload.scanId, message: 'boom' }))
      made.push(p)
      return p
    }
    const w = new JunkScanWorker('fake-worker.js', '.tmp', fork)
    await assert.rejects(w.run(payload), /boom/)
    assert.equal(made.length, 1)
    assert.equal(made[0].killed, true)
    assert.equal(w.alive, false)
  })

  it('扫描超时：拒绝、回收进程', async () => {
    const made: FakeProc[] = []
    const fork: WorkerFork = () => {
      const p = makeProc()
      p.onScan = () => {}
      made.push(p)
      return p
    }
    const w = new JunkScanWorker('fake-worker.js', '.tmp', fork)
    await assert.rejects(w.run(payload, { timeoutMs: 30 }), /扫描超时/)
    assert.equal(made.length, 1)
    assert.equal(made[0].killed, true)
    assert.equal(w.alive, false)
  })
})
