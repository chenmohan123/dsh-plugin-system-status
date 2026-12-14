import { homedir } from 'node:os'
import { join } from 'node:path'
import { createGpuSource } from './host/gpu.js'
import { createSampler } from './host/sampler.js'
import { createHistoryStore } from './host/history.js'
import { registerRoutes } from './host/routes.js'

const SAMPLE_INTERVAL_MS = 3000
const HISTORY_FLUSH_MS = 5000
const HISTORY_RETENTION_DAYS = 7

/** The routes live on the host web server, so require it instead of degrading. */
export const inject = ['webServer']

/**
 * Start sampling, persist history, and publish both over HTTP. Everything this
 * opens is registered on the plugin's own context, so disabling the plugin
 * releases the timer, the nvidia-smi child, the routes, and every open stream.
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
 */
export async function apply(ctx) {
  await ctx.effect(async () => {
    const releases = []
    async function dispose() {
      const errors = []
      for (const release of releases.splice(0).reverse()) {
        try {
          const pending = release()
          if (pending) await pending
        } catch (error) {
          errors.push(error)
        }
      }
      if (errors.length > 0) throw new AggregateError(errors, 'system status cleanup failed')
    }

    try {
      const historyDir = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'system-status')
      const history = createHistoryStore({
        dir: historyDir,
        retentionDays: HISTORY_RETENTION_DAYS,
        flushMs: HISTORY_FLUSH_MS,
      })
      releases.push(() => history.close())

      const gpu = createGpuSource({ intervalMs: SAMPLE_INTERVAL_MS })
      releases.push(() => gpu.stop())
      const sampler = createSampler({ gpu, intervalMs: SAMPLE_INTERVAL_MS })
      releases.push(registerRoutes(ctx.webServer, { sampler, history }))
      releases.push(sampler.subscribe((sample) => history.push(sample)))
      releases.push(() => sampler.stop())
      sampler.start()
    } catch (error) {
      try {
        await dispose()
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'system status startup failed')
      }
      throw error
    }
    return dispose
  }, 'system status')
}
