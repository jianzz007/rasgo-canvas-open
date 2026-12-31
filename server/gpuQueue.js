'use strict'
// 全局共享 GPU 串行队列（FIFO）：
// 让本地抠图（matting）、超分（upscale 全 5 后端）、本地音频（comfyAudio）与 TTS（comfyTTS）
// 共享同一个并发闸门，避免多用户同时发起不同 GPU 任务时抢显存导致 OOM 或推理报错。
//
// 环境变量（可选）：
//   GPU_QUEUE_CONCURRENCY  默认 1（本机单卡建议保持 1）
//   GPU_QUEUE_MAX          默认 20（排队等待上限，超出返回 503）
//   GPU_QUEUE_WAIT_MS      默认 180000（最大等待时长 3 分钟，超时返回 504）

function parsePositiveInt(raw, fallback) {
  const n = Number(raw)
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback
}

function parseNonNegativeInt(raw, fallback) {
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
}

function createAbortError(message = '任务已取消') {
  const err = new Error(message)
  err.name = 'AbortError'
  err.status = 499
  err.code = 'GPU_QUEUE_CANCELED'
  return err
}

function createGpuQueue(options = {}) {
  const concurrency = parsePositiveInt(options.concurrency ?? process.env.GPU_QUEUE_CONCURRENCY, 1)
  const maxQueue = parseNonNegativeInt(options.maxQueue ?? process.env.GPU_QUEUE_MAX, 20)
  const maxWaitMs = parsePositiveInt(options.maxWaitMs ?? process.env.GPU_QUEUE_WAIT_MS, 180_000)
  const logger = options.logger === false ? null : (options.logger || console)

  let active = 0
  /** @type {Array<{ label: string, enqueuedAt: number, start: () => void, cleanup: () => void }>} */
  const waiters = []

  function log(msg) {
    if (logger && typeof logger.log === 'function') logger.log(`[gpuQueue] ${msg}`)
  }

  function removeWaiter(entry) {
    const idx = waiters.indexOf(entry)
    if (idx !== -1) waiters.splice(idx, 1)
  }

  function pump() {
    while (active < concurrency && waiters.length > 0) {
      const next = waiters.shift()
      active += 1
      next.cleanup()
      next.start()
    }
  }

  function release(label, startedAt, waited) {
    active = Math.max(0, active - 1)
    if (waited || waiters.length > 0) {
      log(`done ${label} dur=${Date.now() - startedAt}ms active=${active} waiting=${waiters.length}`)
    }
    pump()
  }

  async function runWithSlot(label, task, waitedMs) {
    const startedAt = Date.now()
    const waited = waitedMs > 0
    if (waited) {
      log(`start ${label} waited=${waitedMs}ms active=${active} waiting=${waiters.length}`)
    }
    try {
      return await task()
    } finally {
      release(label, startedAt, waited)
    }
  }

  /**
   * 申请一个 GPU 槽位并执行 task。
   * @template T
   * @param {string} label 任务标签（如 'matting' / 'upscale:hat' / 'audio' / 'tts'）
   * @param {() => Promise<T> | T} task 真正占用 GPU 的函数
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<T>}
   */
  function withGpuSlot(label, task, opts = {}) {
    const tag = String(label || 'gpu')
    const signal = opts && opts.signal

    if (signal && signal.aborted) {
      return Promise.reject(createAbortError())
    }

    if (active < concurrency) {
      active += 1
      return runWithSlot(tag, task, 0)
    }

    if (waiters.length >= maxQueue) {
      log(`reject_full ${tag} active=${active} waiting=${waiters.length}`)
      const err = new Error('当前排队人数较多，请稍后再试')
      err.status = 503
      err.code = 'GPU_QUEUE_FULL'
      return Promise.reject(err)
    }

    return new Promise((resolve, reject) => {
      const enqueuedAt = Date.now()
      let settled = false
      let timer = null

      const onAbort = () => {
        if (settled) return
        settled = true
        entry.cleanup()
        removeWaiter(entry)
        log(`canceled ${tag} waited=${Date.now() - enqueuedAt}ms waiting=${waiters.length}`)
        reject(createAbortError())
      }

      const entry = {
        label: tag,
        enqueuedAt,
        cleanup() {
          if (timer) {
            clearTimeout(timer)
            timer = null
          }
          if (signal && typeof signal.removeEventListener === 'function') {
            signal.removeEventListener('abort', onAbort)
          }
        },
        start() {
          if (settled) {
            release(tag, Date.now(), true)
            return
          }
          settled = true
          runWithSlot(tag, task, Date.now() - enqueuedAt).then(resolve, reject)
        },
      }

      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true })
      }

      timer = setTimeout(() => {
        if (settled) return
        settled = true
        entry.cleanup()
        removeWaiter(entry)
        log(`timeout ${tag} waited=${Date.now() - enqueuedAt}ms waiting=${waiters.length}`)
        const err = new Error('排队超时，请稍后再试')
        err.status = 504
        err.code = 'GPU_QUEUE_TIMEOUT'
        reject(err)
      }, maxWaitMs)
      if (typeof timer.unref === 'function') timer.unref()

      waiters.push(entry)
      log(`queued ${tag} pos=${waiters.length} active=${active}`)
    })
  }

  function getQueueStatus() {
    return {
      active,
      waiting: waiters.length,
      concurrency,
      maxQueue,
      maxWaitMs,
    }
  }

  return { withGpuSlot, getQueueStatus }
}

const defaultQueue = createGpuQueue()

module.exports = {
  createGpuQueue,
  withGpuSlot: defaultQueue.withGpuSlot,
  getQueueStatus: defaultQueue.getQueueStatus,
}
