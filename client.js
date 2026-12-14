window.__ModuleLoader__.load({
  id: 'dsh-plugin-system-status',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'system-status'
    const STREAM_URL = './dsh-system-status/stream'
    const HISTORY_URL = './dsh-system-status/history'
    const RANGES = ['1h', '6h', '24h', '7d']
    const RANGE_MS = { '1h': 3600e3, '6h': 6 * 3600e3, '24h': 24 * 3600e3, '7d': 7 * 24 * 3600e3 }
    const STALE_AFTER_MS = 8000
    const MIN_RETRY_MS = 1000
    const MAX_RETRY_MS = 30000
    const MIN_ROLLBACK_FRAME_GAP_MS = 1000

    const DICT = {
      zh: {
        panelTitle: '系统状态',
        barLabel: '系统状态',
        openHistory: '查看历史曲线',
        history: '历史',
        cpu: 'CPU',
        mem: '内存',
        gpu: 'GPU',
        vram: '显存',
        temp: '温度',
        unavailable: '不可用',
        gpuUnavailable: '此时间范围内没有可用的 NVIDIA GPU 读数',
        connecting: '连接中',
        reconnecting: '重连中',
        stale: '数据已过期',
        failed: '实时连接失败',
        historyTitle: '系统状态历史',
        range1h: '近 1 小时',
        range6h: '近 6 小时',
        range24h: '近 24 小时',
        range7d: '近 7 天',
        rangeGroup: '时间范围',
        loading: '加载中…',
        refreshing: '正在刷新…',
        historyTimeout: '读取历史超时',
        empty: '这段时间没有记录。',
        loadFailed: '读取历史失败',
        retry: '重试',
        refresh: '刷新',
        disabledStorage: '历史目录不可写，只保留实时数据。',
        unreadableStorage: '部分或全部历史记录无法读取。',
        runtimeOnly: '仅在 DSH 运行时记录；DSH 关闭期间没有数据。',
        window: '窗口',
        covered: '数据覆盖',
        lastSample: '最后采样',
        lastBucket: '最后一个时间桶',
        bucketAverage: '桶平均',
        cpuTitle: 'CPU 使用率',
        gpuTitle: 'GPU 使用率',
        memory: '内存使用率',
        vramTitle: '显存使用率',
        temperature: 'GPU 温度',
        disks: '磁盘已用空间',
        usedPercent: '已用',
        free: '剩余',
        total: '总量',
        hoverHint: '移动指针、点按或用方向键查看读数',
        latest: '最新',
        singlePoint: '数据还不够画出曲线，DSH 再运行一会儿就有趋势了。',
      },
      en: {
        panelTitle: 'System status',
        barLabel: 'System status',
        openHistory: 'Open history charts',
        history: 'History',
        cpu: 'CPU',
        mem: 'Memory',
        gpu: 'GPU',
        vram: 'VRAM',
        temp: 'Temp',
        unavailable: 'unavailable',
        gpuUnavailable: 'No NVIDIA GPU readings in this time window',
        connecting: 'Connecting',
        reconnecting: 'Reconnecting',
        stale: 'Stale',
        failed: 'Live connection failed',
        historyTitle: 'System status history',
        range1h: 'Last hour',
        range6h: 'Last 6 hours',
        range24h: 'Last 24 hours',
        range7d: 'Last 7 days',
        rangeGroup: 'Time range',
        loading: 'Loading…',
        refreshing: 'Refreshing…',
        historyTimeout: 'History request timed out',
        empty: 'Nothing recorded in this window.',
        loadFailed: 'Could not read history',
        retry: 'Retry',
        refresh: 'Refresh',
        disabledStorage: 'The history directory is not writable, so only live data remains.',
        unreadableStorage: 'Some or all history records could not be read.',
        runtimeOnly: 'Recorded only while DSH runs; nothing is captured while it is closed.',
        window: 'Window',
        covered: 'Covered',
        lastSample: 'Last sample',
        lastBucket: 'Last time bucket',
        bucketAverage: 'Bucket average',
        cpuTitle: 'CPU utilization',
        gpuTitle: 'GPU utilization',
        memory: 'Memory in use',
        vramTitle: 'VRAM in use',
        temperature: 'GPU temperature',
        disks: 'Disk usage',
        usedPercent: 'used',
        free: 'free',
        total: 'total',
        hoverHint: 'Point, tap, or use the arrow keys to read values',
        latest: 'Latest',
        singlePoint: 'Not enough samples for a curve yet; trend appears after DSH runs a little longer.',
      },
    }

    /** Localized text through the Client locale service, with an inline fallback. */
    function createTranslator(ctx) {
      const locale = typeof ctx.get === 'function' ? ctx.get('locale') : null
      const disposers = []
      let translate = null
      if (locale) {
        try {
          for (const [id, dict] of Object.entries(DICT)) {
            const dispose = locale.register(NS, id, dict)
            if (typeof dispose === 'function') disposers.push(dispose)
          }
        } catch {
          /* the inline dictionaries below still work */
        }
        try {
          translate = locale.bind(NS)
        } catch {
          translate = null
        }
      }
      const activeLanguage = () => {
        try {
          const active = locale?.getLocale?.().active
          if (typeof active === 'string' && active !== '') return active
        } catch {
          /* fall through to the browser language */
        }
        try {
          if (typeof navigator !== 'undefined' && typeof navigator.language === 'string') {
            return navigator.language
          }
        } catch {
          /* fall through to English */
        }
        return 'en'
      }
      const isChinese = () => activeLanguage().toLowerCase().startsWith('zh')
      return {
        disposers,
        t(key) {
          // Both inline dictionaries are complete, so the active language decides
          // directly and a missing locale service only degrades to the browser
          // language instead of silently forcing English.
          const primary = isChinese() ? DICT.zh : DICT.en
          const secondary = isChinese() ? DICT.en : DICT.zh
          if (typeof primary[key] === 'string') return primary[key]
          if (typeof secondary[key] === 'string') return secondary[key]
          if (translate !== null) {
            try {
              const value = translate(key)
              if (typeof value === 'string' && value !== '' && value !== key) return value
            } catch {
              /* fall through to the key */
            }
          }
          return key
        },
        subscribe: typeof locale?.subscribe === 'function' ? (fn) => locale.subscribe(fn) : null,
      }
    }

    function useLocaleRevision(translator) {
      const [, force] = React.useState(0)
      React.useEffect(() => {
        if (translator.subscribe === null) return undefined
        return translator.subscribe(() => force((value) => value + 1))
      }, [translator])
    }

    const formatPercent = (value) => (Number.isFinite(value) ? `${Math.round(value)}%` : '—')
    const formatGiB = (bytes) => (Number.isFinite(bytes) ? `${(bytes / 1024 ** 3).toFixed(1)}G` : '—')
    // nvidia-smi reports VRAM in MiB, not bytes.
    const formatVram = (mib) => (Number.isFinite(mib) ? `${(mib / 1024).toFixed(1)}G` : '—')
    const formatTemp = (value) => (Number.isFinite(value) ? `${Math.round(value)}°C` : '—')
    const pad = (value) => String(value).padStart(2, '0')
    const formatClock = (t) => {
      if (!Number.isFinite(t)) return ''
      const date = new Date(t)
      return `${pad(date.getHours())}:${pad(date.getMinutes())}`
    }
    const formatClockSeconds = (t) => {
      if (!Number.isFinite(t)) return ''
      const date = new Date(t)
      return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    }
    const formatStamp = (t) => {
      if (!Number.isFinite(t)) return ''
      const date = new Date(t)
      return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${formatClockSeconds(t)}`
    }

    const CSS = `
.dss-dock{position:relative;display:flex;align-items:center;min-width:0;max-width:100%;flex:1 1 auto;font-family:inherit}
.dss-dock__hit{display:flex;align-items:center;gap:8px;min-width:0;max-width:100%;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;padding:2px 8px;border-radius:6px;cursor:pointer;text-align:left}
.dss-dock__hit:hover{background:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}
.dss-dock__hit:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dss-dock__dot{width:6px;height:6px;border-radius:50%;flex:0 0 auto;background:var(--dsw-alias-state-success-primary)}
.dss-dock__dot[data-status="connecting"],.dss-dock__dot[data-status="reconnecting"]{background:var(--dsw-alias-state-warn-primary)}
.dss-dock__dot[data-status="stale"]{background:var(--dsw-alias-state-warn-primary)}
.dss-dock__dot[data-status="failed"]{background:var(--dsw-alias-state-error-primary)}
.dss-dock__readout{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:0 1 auto}
.dss-dock__readout b{font-weight:500;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}
.dss-dock__sep{opacity:.5;padding:0 2px}
.dss-dock__status{color:var(--dsw-alias-label-secondary);flex:0 0 auto;white-space:nowrap;font-variant-numeric:tabular-nums}
.dss-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
.dss-page{height:100%;overflow:auto;box-sizing:border-box;padding:28px 24px 48px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);font-size:14px;line-height:1.6}
.dss-page__inner{max-width:960px;margin:0 auto}
.dss-page__head{display:flex;align-items:flex-start;gap:12px;flex-wrap:wrap;margin-bottom:20px}
.dss-page__titles{min-width:0}
.dss-page__title{margin:0;font-size:20px;font-weight:500;line-height:28px;outline:none}
.dss-page__sub{margin:2px 0 0;font-size:12px;color:var(--dsw-alias-label-secondary)}
.dss-page__ranges{display:flex;gap:6px;margin-left:auto;flex-wrap:wrap}
.dss-range{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);border-radius:8px;padding:4px 12px;font:inherit;font-size:12px;line-height:20px;cursor:pointer}
.dss-range:hover{color:var(--dsw-alias-label-primary)}
.dss-range[data-active="true"]{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary)}
.dss-range:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dss-notice{border:1px solid var(--dsw-alias-border-l2);border-left:3px solid var(--dsw-alias-state-warn-primary);border-radius:8px;background:var(--dsw-alias-bg-layer-1);padding:8px 12px;margin-bottom:16px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.dss-notice--error{border-left-color:var(--dsw-alias-state-error-primary)}
.dss-card{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-1);padding:14px 16px;margin-bottom:16px}
.dss-card__head{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;margin-bottom:6px}
.dss-card__title{margin:0;font-size:14px;font-weight:500;color:var(--dsw-alias-label-primary)}
.dss-card__latest{font-size:11px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.dss-card__legend{display:flex;gap:12px;margin-left:auto;font-size:11px;color:var(--dsw-alias-label-secondary)}
.dss-legend__swatch{display:inline-block;width:10px;height:2px;margin-right:5px;vertical-align:middle}
.dss-chart{display:block;width:100%;height:auto}
.dss-chart:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.dss-chart__grid{stroke:var(--dsw-alias-border-l2);stroke-width:0.5}
.dss-chart__hoverline{stroke:var(--dsw-alias-label-secondary);stroke-width:0.5;opacity:.7}
.dss-chart__axisrow{display:flex;justify-content:space-between;gap:8px;font-size:11px;color:var(--dsw-alias-label-secondary);margin-top:2px}
.dss-chart__ylabels{position:relative;width:3em;flex:none;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1;font-variant-numeric:tabular-nums}
.dss-chart__ylabels span{position:absolute;right:0;transform:translateY(-50%);white-space:nowrap}
.dss-chart__plot{display:flex;align-items:stretch;gap:6px}
.dss-chart__plot .dss-chart{flex:1;min-width:0}
.dss-chart__hoverinfo{min-height:1.6em;margin-top:4px;color:var(--dsw-alias-label-primary);font-size:11px;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.dss-empty{padding:18px 0;text-align:center;color:var(--dsw-alias-label-secondary)}
.dss-error{color:var(--dsw-alias-state-error-primary)}
.dss-retry{margin-left:10px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border-radius:8px;padding:2px 10px;font:inherit;font-size:11px;cursor:pointer}
.dss-foot{margin-top:12px;font-size:11px;color:var(--dsw-alias-label-secondary)}
.dss-disk{display:grid;grid-template-columns:44px 1fr auto;align-items:center;gap:10px;margin-top:10px;font-size:12px}
.dss-disk__track{height:6px;border-radius:3px;background:var(--dsw-alias-border-l2);overflow:hidden}
.dss-disk__fill{display:block;height:100%;background:var(--dsw-alias-brand-primary)}
.dss-disk__value{color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.dss-linkbtn{border:0;background:transparent;color:var(--dsw-alias-brand-primary);font:inherit;font-size:12px;cursor:pointer;padding:0 4px;margin-left:auto}
.dss-linkbtn:hover{text-decoration:underline}
`

    const StyleTag = () => h('style', { key: 'dss-style' }, CSS)

    function isLiveSample(sample) {
      const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
      const count = (value) => Number.isFinite(value) && value >= 0
      const percent = (value) => count(value) && value <= 100
      const capacity = (used, total) => count(used) && count(total) && total > 0 && used <= total
      if (!record(sample)) return false
      const { t, cpu, mem, gpu, disks } = sample
      return (
        count(t) && t <= 8.64e15 && // JavaScript Date's maximum timestamp
        record(cpu) && percent(cpu.total) && Array.isArray(cpu.perCore) && cpu.perCore.every(percent) &&
        record(mem) && capacity(mem.used, mem.total) &&
        (gpu === null || (
          record(gpu) &&
          (gpu.util === null || percent(gpu.util)) &&
          (gpu.vramUsed === null || count(gpu.vramUsed)) &&
          (gpu.vramTotal === null || (count(gpu.vramTotal) && gpu.vramTotal > 0)) &&
          (gpu.tempC === null || Number.isFinite(gpu.tempC)) &&
          (gpu.powerW == null || count(gpu.powerW)) &&
          (gpu.at === undefined || count(gpu.at))
        )) &&
        Array.isArray(disks) && disks.every((disk) =>
          record(disk) && typeof disk.id === 'string' && disk.id.trim() !== '' && capacity(disk.free, disk.total),
        )
      )
    }

    /** One stream per plugin runtime. The timing adapter uses elapsed client time. */
    function createLiveFeed({
      openSource = (url) => new EventSource(url),
      now = () => performance.now(),
      setTimer = (callback, delay) => setTimeout(callback, delay),
      clearTimer = (id) => clearTimeout(id),
      random = Math.random,
    } = {}) {
      const listeners = new Set()
      let snapshot = { sample: null, status: 'connecting' }
      let connection = null
      let timer = null
      let retryMs = MIN_RETRY_MS
      let retryAt = 0
      let lastSampleT = null
      let disposed = false

      function publish(status, sample = snapshot.sample) {
        if (status === snapshot.status && sample === snapshot.sample) return
        snapshot = { sample, status }
        for (const listener of listeners) listener()
      }

      function clearScheduledWork() {
        if (timer === null) return
        clearTimer(timer.id)
        timer = null
      }

      function schedule(callback, delay) {
        clearScheduledWork()
        const next = { id: setTimer(() => {
          if (timer !== next) return
          timer = null
          callback()
        }, delay) }
        timer = next
      }

      function retire() {
        clearScheduledWork()
        const retired = connection
        connection = null
        if (retired === null) return
        retired.source.onmessage = null
        retired.source.onerror = null
        retired.source.close()
      }

      function retry() {
        retire()
        const status = snapshot.sample !== null ? 'stale' : retryMs === MAX_RETRY_MS ? 'failed' : 'reconnecting'
        const low = Math.max(MIN_RETRY_MS, retryMs * 0.8)
        const high = Math.min(MAX_RETRY_MS, retryMs * 1.2)
        const delay = Math.round(low + random() * (high - low))
        retryMs = Math.min(retryMs * 2, MAX_RETRY_MS)
        retryAt = now() + delay
        schedule(connect, delay)
        publish(status)
      }

      function watch(connectionAttempt) {
        schedule(retry, Math.max(0, connectionAttempt.deadline - now()))
      }

      function connect() {
        if (disposed || listeners.size === 0 || connection !== null) return
        const deadline = now() + STALE_AFTER_MS
        let source
        try {
          source = openSource(STREAM_URL)
        } catch {
          retry()
          return
        }
        const opening = { source, deadline, accepted: false, rollbackCandidate: null }
        connection = opening
        // HTTP open says nothing about whether the Host is still sampling.
        source.onerror = () => {
          if (connection === opening) retry()
        }
        source.onmessage = (event) => {
          if (connection !== opening) return
          const receivedAt = now()
          if (receivedAt >= opening.deadline) {
            retry() // a delayed browser timer can run after queued messages on resume
            return
          }
          let sample
          try {
            sample = JSON.parse(event.data)
          } catch {
            return
          }
          if (!isLiveSample(sample)) return
          if (lastSampleT !== null && sample.t <= lastSampleT) {
            if (opening.accepted || sample.t === lastSampleT) return
            const previous = opening.rollbackCandidate
            if (previous !== null && sample.t <= previous.t) return
            // A new connection can recover from a Host clock step backwards once
            // two advancing lower samples arrive separately within its deadline.
            if (previous === null || receivedAt - previous.receivedAt < MIN_ROLLBACK_FRAME_GAP_MS) {
              opening.rollbackCandidate = { t: sample.t, receivedAt }
              return
            }
          }
          lastSampleT = sample.t
          opening.accepted = true
          opening.deadline = receivedAt + STALE_AFTER_MS
          retryMs = MIN_RETRY_MS
          retryAt = 0
          watch(opening)
          publish('live', sample)
        }
        watch(opening)
      }

      function pause() {
        retire()
        if (snapshot.status === 'live') publish('stale')
      }

      return {
        getSnapshot: () => snapshot,
        subscribe(listener) {
          if (disposed) return () => {}
          const notify = () => listener()
          listeners.add(notify)
          if (listeners.size === 1) {
            const remaining = retryAt - now()
            if (remaining > 0) schedule(connect, remaining)
            else connect()
          }
          return () => {
            if (listeners.delete(notify) && listeners.size === 0) pause()
          }
        },
        dispose() {
          disposed = true
          listeners.clear()
          pause()
        },
      }
    }

    function formatLiveStatus({ sample, status }, t) {
      if (status === 'live') return ''
      if (sample === null) return t(status)
      return `${t(status)} · ${t('lastSample')} ${formatStamp(sample.t)}`
    }

    /** Ambient live readout in the composer dock: one compact line plus a history link. */
    function StatusBar({ translator, liveFeed, onOpenHistory }) {
      const { t } = translator
      useLocaleRevision(translator)
      const snapshot = React.useSyncExternalStore(liveFeed.subscribe, liveFeed.getSnapshot)
      const { sample, status } = snapshot

      const gpu = sample?.gpu ?? null
      const memUsed = sample?.mem?.used
      const memTotal = sample?.mem?.total
      const vramUsed = gpu?.vramUsed
      const vramTotal = gpu?.vramTotal

      const parts = []
      if (sample !== null) {
        parts.push(
          h('span', { key: 'cpu' }, t('cpu'), ' ', h('b', null, formatPercent(sample.cpu?.total))),
        )
        parts.push(
          h(
            'span',
            { key: 'mem' },
            t('mem'),
            ' ',
            h('b', null, `${formatGiB(memUsed)}/${formatGiB(memTotal)}`),
          ),
        )
        if (gpu === null) {
          parts.push(h('span', { key: 'gpu' }, t('gpu'), ' ', h('b', null, t('unavailable'))))
        } else {
          parts.push(h('span', { key: 'gpu' }, t('gpu'), ' ', h('b', null, formatPercent(gpu.util))))
          parts.push(
            h('span', { key: 'vram' }, t('vram'), ' ', h('b', null, `${formatVram(vramUsed)}/${formatVram(vramTotal)}`)),
          )
          parts.push(h('span', { key: 'temp' }, t('temp'), ' ', h('b', null, formatTemp(gpu.tempC))))
        }
      }
      const readout = []
      for (const [index, part] of parts.entries()) {
        if (index > 0) readout.push(h('span', { key: `sep-${index}`, className: 'dss-dock__sep' }, '·'))
        readout.push(part)
      }
      const titleParts = []
      if (sample !== null) {
        titleParts.push(`${t('cpu')} ${formatPercent(sample.cpu?.total)}`)
        titleParts.push(`${t('mem')} ${formatGiB(memUsed)}/${formatGiB(memTotal)}`)
        if (gpu !== null) {
          titleParts.push(`${t('gpu')} ${formatPercent(gpu.util)}`)
          titleParts.push(`${t('vram')} ${formatVram(vramUsed)}/${formatVram(vramTotal)}`)
          titleParts.push(`${t('temp')} ${formatTemp(gpu.tempC)}`)
        } else {
          titleParts.push(`${t('gpu')} ${t('unavailable')}`)
        }
      }
      const statusText = formatLiveStatus(snapshot, t)
      if (statusText !== '') titleParts.push(statusText)
      const hint = titleParts.length > 0 ? titleParts.join(' · ') : t('barLabel')

      return h(
        React.Fragment,
        null,
        h(StyleTag),
        h(
          'div',
          { className: 'dss-dock' },
          h(
            'button',
            {
              type: 'button',
              className: 'dss-dock__hit',
              onClick: () => {
                try {
                  onOpenHistory()
                } catch {
                  /* history panel unavailable in this composition */
                }
              },
              title: `${hint} — ${t('openHistory')}`,
              'aria-label': `${hint}. ${t('openHistory')}`,
            },
            h('span', { className: 'dss-dock__dot', 'data-status': status, 'aria-hidden': true }),
            sample === null ? null : h('span', { className: 'dss-dock__readout' }, readout),
            statusText === '' ? null : h('span', { className: 'dss-dock__status' }, statusText),
          ),
          h('span', { className: 'dss-sr', role: 'status', 'aria-live': 'polite' }, statusText),
        ),
      )
    }

    const sampleStart = (point) => Number.isFinite(point.firstSampleAt) ? point.firstSampleAt : point.t
    const sampleEnd = (point) => Number.isFinite(point.lastSampleAt) ? point.lastSampleAt : point.t
    const hasCoverage = (point) => Number.isFinite(point.firstSampleAt) && Number.isFinite(point.lastSampleAt)
    const percentage = (used, total) => Number.isFinite(used) && Number.isFinite(total) && total > 0
      ? (used / total) * 100
      : NaN
    function vramPercent(point) {
      const gpu = point?.gpu
      if (!gpu) return NaN
      const value = Object.hasOwn(gpu, 'vramPercent') ? gpu.vramPercent : percentage(gpu.vramUsed, gpu.vramTotal)
      return Number.isFinite(value) && value >= 0 && value <= 100 ? value : NaN
    }

    function historyNeedsDate(range, from, until) {
      return range === '24h' || range === '7d' || new Date(from).toDateString() !== new Date(until).toDateString()
    }

    function formatHistoryTime(t, range, seconds = false, withDate = range === '24h' || range === '7d') {
      if (!Number.isFinite(t)) return ''
      const clock = seconds ? formatClockSeconds(t) : formatClock(t)
      if (!withDate) return clock
      const date = new Date(t)
      return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`
    }

    const CHART_WIDTH = 640
    const CHART_PAD_X = 8

    function createHistoryTimeScale(from, until) {
      const span = Math.max(1, until - from)
      const plotWidth = CHART_WIDTH - 2 * CHART_PAD_X
      const clamp = (value) => Math.min(1, Math.max(0, value))
      return {
        toX: (t) => CHART_PAD_X + clamp((t - from) / span) * plotWidth,
        timestampAt: (viewX) => from + clamp((viewX - CHART_PAD_X) / plotWidth) * span,
        millisecondsForPixels: (pixels, screenWidth) => pixels * CHART_WIDTH * span / (plotWidth * screenWidth),
      }
    }

    function coverageOf(point, intervals = point.coverage) {
      const first = sampleStart(point)
      const last = sampleEnd(point)
      if (!Array.isArray(intervals)) return [[first, last]]
      return intervals.filter((interval) => Array.isArray(interval) && Number.isFinite(interval[0]) &&
        Number.isFinite(interval[1]) && interval[0] >= first && interval[1] <= last && interval[0] <= interval[1])
    }

    function gpuHistoryCoverage(point, field) {
      const coverage = point.gpu?.coverage
      if (coverage === undefined) return [[sampleEnd(point), sampleEnd(point)]]
      return coverageOf(point, coverage?.[field] ?? [])
    }

    function nearestCoverageTime(point, target, intervals = coverageOf) {
      let best = null
      let nearest = Infinity
      for (const [start, end] of intervals(point)) {
        const time = Math.min(end, Math.max(start, target))
        const distance = Math.abs(time - target)
        if (distance < nearest) {
          nearest = distance
          best = time
        }
      }
      return best
    }

    function historyPointAt(points, time, usable, intervals = coverageOf) {
      if (time === null) return null
      return points.find((point) => usable(point) && nearestCoverageTime(point, time, intervals) === time) ?? null
    }

    function nearestHistoryPoint(points, target, usable, bucketMs, hitTolerance = 0, intervals = coverageOf) {
      let best = null
      let nearest = Infinity
      for (const [index, point] of points.entries()) {
        if (!usable(point)) continue
        const time = nearestCoverageTime(point, target, intervals)
        if (time === null) continue
        const distance = Math.abs(time - target)
        const tolerance = hasCoverage(point) ? hitTolerance : Math.max(hitTolerance, bucketMs / 2)
        if (distance <= tolerance && distance < nearest) {
          best = index
          nearest = distance
        }
      }
      return best
    }

    function availabilityOf(points) {
      const has = (pick) => points.some((point) => Number.isFinite(pick(point)))
      return {
        gpu: has((point) => point.gpu?.util),
        vram: has(vramPercent),
        temp: has((point) => point.gpu?.tempC),
      }
    }

    /** Split points into runs so a recording gap breaks the line. */
    function segmentsOf(points, pick, bucketMs, intervals = coverageOf) {
      const runs = []
      let current = []
      let previous = null
      for (const point of points) {
        if (!Number.isFinite(pick(point))) {
          if (current.length) runs.push(current)
          current = []
          previous = null
          continue
        }
        for (const [start, end] of intervals(point)) {
          if (previous !== null) {
            const limit = hasCoverage(previous.point) && hasCoverage(point) ? 9000 : bucketMs * 1.5
            if (start - previous.end > limit) {
              runs.push(current)
              current = []
            }
          }
          previous = { point, end }
          current.push(previous)
        }
      }
      if (current.length > 0) runs.push(current)
      return runs
    }

    function historySeriesPaths(points, pick, bucketMs, toX, toY, intervals = coverageOf) {
      const lines = []
      const marks = []
      let lastMarkedX
      for (const run of segmentsOf(points, pick, bucketMs, intervals)) {
        const start = run[0]
        const end = run.at(-1)
        const lastX = Math.round(toX(end.end))
        if (lastX === Math.round(toX(start.end))) {
          // Fragmentation below one plot pixel only needs a single mark.
          if (lastMarkedX !== lastX) {
            const y = toY(pick(end.point)).toFixed(1)
            marks.push(`M${lastX - 0.4},${y}h0.8`)
            lastMarkedX = lastX
          }
          continue
        }
        let previous = ''
        for (const { point, end: t } of run) {
          const position = `${Math.round(toX(t))},${toY(pick(point)).toFixed(1)}`
          if (position === previous) continue
          lines.push(`${previous === '' ? 'M' : 'L'}${position}`)
          previous = position
        }
      }
      return { lines: lines.join(' '), marks: marks.join(' ') }
    }

    /**
     * One SVG line chart over the requested window (not over the data extent),
     * so switching ranges changes the time scale and a gap stays where it was.
     */
    function LineChart({ points, from, until, bucketMs, range, series, max, unit, ariaLabel, translator }) {
      const WIDTH = CHART_WIDTH
      const HEIGHT = 140
      const PAD_X = CHART_PAD_X
      const PAD_TOP = 10
      const PAD_BOTTOM = 18
      const [selectedTime, setSelectedTime] = React.useState(null)
      const hoverTextId = React.useId()
      const { t } = translator

      const time = React.useMemo(() => createHistoryTimeScale(from, until), [from, until])
      const labelTime = (timestamp, seconds = false) => formatHistoryTime(timestamp, range, seconds, historyNeedsDate(range, from, until))
      const hasReading = (point) => series.some((entry) => Number.isFinite(entry.get(point)))
      const coverageByPoint = React.useMemo(() => {
        const intervalsFor = series[0]?.coverage ?? coverageOf
        return new Map(points.map((point) => [point, intervalsFor(point)]))
      }, [points, series])
      const intervals = (point) => coverageByPoint.get(point) ?? []
      const finiteValues = []
      for (const point of points) {
        for (const entry of series) {
          const value = entry.get(point)
          if (Number.isFinite(value)) finiteValues.push(value)
        }
      }
      const ceiling = max ?? Math.max(10, Math.ceil((Math.max(...finiteValues, 0) * 1.1) / 10) * 10)
      const y = React.useCallback((value) =>
        HEIGHT - PAD_BOTTOM - (Math.min(Math.max(value, 0), ceiling) / ceiling) * (HEIGHT - PAD_TOP - PAD_BOTTOM), [ceiling])
      const seriesPaths = React.useMemo(() => series.map((entry) => [
        entry,
        historySeriesPaths(points, entry.get, bucketMs, time.toX, y, entry.coverage),
      ]), [series, points, bucketMs, time, y])

      const children = []
      for (const fraction of [0, 0.5, 1]) {
        const lineY = PAD_TOP + fraction * (HEIGHT - PAD_TOP - PAD_BOTTOM)
        children.push(h('line', {
          key: `grid-${fraction}`,
          className: 'dss-chart__grid',
          x1: PAD_X,
          x2: WIDTH - PAD_X,
          y1: lineY,
          y2: lineY,
          vectorEffect: 'non-scaling-stroke',
        }))
      }

      for (const [entry, paths] of seriesPaths) {
        for (const [kind, path] of Object.entries(paths)) {
          if (path === '') continue
          children.push(h('path', {
            key: `${entry.key}-${kind}`,
            d: path,
            fill: 'none',
            stroke: entry.color,
            strokeWidth: kind === 'marks' ? 2.4 : 1.6,
            strokeLinejoin: 'round',
            strokeLinecap: 'round',
            vectorEffect: 'non-scaling-stroke',
          }))
        }
      }

      const hovered = historyPointAt(points, selectedTime, hasReading, intervals)
      if (hovered !== null) {
        const hoverX = time.toX(selectedTime)
        children.push(
          h('line', {
            key: 'hover',
            className: 'dss-chart__hoverline',
            x1: hoverX,
            x2: hoverX,
            y1: PAD_TOP,
            y2: HEIGHT - PAD_BOTTOM,
            vectorEffect: 'non-scaling-stroke',
          }),
        )
        for (const entry of series) {
          const value = entry.get(hovered)
          if (!Number.isFinite(value)) continue
          children.push(
            h('circle', { key: `hover-${entry.key}`, cx: hoverX, cy: y(value), r: 2.2, fill: entry.color }),
          )
        }
      }

      const onMove = (event) => {
        const rect = event.currentTarget.getBoundingClientRect()
        if (rect.width <= 0 || points.length === 0) return
        const viewX = (event.clientX - rect.left) * WIDTH / rect.width
        const timestamp = time.timestampAt(viewX)
        const hitTolerance = time.millisecondsForPixels(6, rect.width)
        const nearest = nearestHistoryPoint(points, timestamp, hasReading, bucketMs, hitTolerance, intervals)
        setSelectedTime(nearest === null ? null : nearestCoverageTime(points[nearest], timestamp, intervals))
      }
      const onKeyDown = (event) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
        const valid = points.filter(hasReading).flatMap((point) => intervals(point).map(([, end]) => end))
        if (valid.length === 0) return
        event.preventDefault()
        const current = hovered !== null ? selectedTime : null
        if (event.key === 'Home') setSelectedTime(valid[0])
        else if (event.key === 'End') setSelectedTime(valid.at(-1))
        else if (event.key === 'ArrowRight') setSelectedTime(valid.find((time) => time > (current ?? -Infinity)) ?? valid.at(-1))
        else setSelectedTime(valid.findLast((time) => time < (current ?? Infinity)) ?? valid[0])
      }

      const hoverText =
        hovered === null
          ? t('hoverHint')
          : [
              `${t('bucketAverage')} · ${labelTime(sampleStart(hovered), true)}–${labelTime(sampleEnd(hovered), true)}`,
              ...series
                .filter((entry) => Number.isFinite(entry.get(hovered)))
                .map((entry) => `${entry.label} ${entry.format ? entry.format(entry.get(hovered)) : entry.get(hovered)}`),
            ].join(' · ')

      return h(
        'div',
        null,
        h(
          'div', { className: 'dss-chart__plot' },
          h('div', { className: 'dss-chart__ylabels', 'aria-hidden': true },
            ...[0, 0.5, 1].map((fraction) => h('span', {
              key: fraction,
              style: { top: `${100 * (PAD_TOP + fraction * (HEIGHT - PAD_TOP - PAD_BOTTOM)) / HEIGHT}%` },
            }, `${Math.round(ceiling * (1 - fraction))}${unit}`)),
          ),
          h('svg', {
              className: 'dss-chart',
              viewBox: `0 0 ${WIDTH} ${HEIGHT}`,
              role: 'img',
              tabIndex: 0,
              'aria-label': ariaLabel,
              'aria-describedby': hoverTextId,
              onPointerMove: onMove,
              onPointerDown: onMove,
              onPointerLeave: (event) => { if (event.pointerType !== 'touch') setSelectedTime(null) },
              onKeyDown,
            },
            h('title', { key: 'title' }, ariaLabel),
            children,
          ),
        ),
        h(
          'div',
          { className: 'dss-chart__axisrow' },
          h('span', null, labelTime(from)),
          h('span', null, labelTime(until)),
        ),
        h('div', { id: hoverTextId, className: 'dss-chart__hoverinfo', 'aria-live': 'polite' }, hoverText),
      )
    }

    function ChartCard({ title, legend, children, translator, latest }) {
      return h(
        'section',
        { className: 'dss-card' },
        h(
          'div',
          { className: 'dss-card__head' },
          h('h2', { className: 'dss-card__title' }, title),
          latest === undefined || latest === null
            ? null
            : h('span', { className: 'dss-card__latest' }, latest),
          legend === null || legend.length === 0
            ? null
            : h(
                'span',
                { className: 'dss-card__legend' },
                legend.map((entry) =>
                  h(
                    'span',
                    { key: entry.label },
                    h('span', { className: 'dss-legend__swatch', style: { background: entry.color } }),
                    entry.label,
                  ),
                ),
              ),
        ),
        children,
      )
    }

    function readHistoryPayload(data, range, now) {
      if (!Array.isArray(data?.points)) throw new Error('Invalid history response')
      const points = data.points.filter((point) => point != null && Number.isFinite(point.t))
      const until = Number.isFinite(data.until) ? data.until : now()
      const windowMs = RANGE_MS[range]
      const from = Number.isFinite(data.from) && data.from < until ? data.from : until - windowMs
      const lastPoint = points.at(-1)
      const lastSampleAt = Number.isFinite(data.lastSampleAt) ? data.lastSampleAt : lastPoint?.lastSampleAt
      return {
        points,
        from,
        until,
        bucketMs: Number.isFinite(data.bucketMs) && data.bucketMs > 0 ? data.bucketMs : Math.ceil(windowMs / 300),
        disabled: Boolean(data.disabled),
        reason: typeof data.reason === 'string' ? data.reason : undefined,
        lastSampleAt: Number.isFinite(lastSampleAt) ? lastSampleAt : null,
        lastBucketAt: lastPoint?.t ?? null,
      }
    }

    /** Owns one history request at a time; an older completion cannot publish. */
    function createHistoryReader({
      fetchImpl = (url, options) => fetch(url, options),
      makeAbortController = () => new AbortController(),
      setTimer = (fn, ms) => setTimeout(fn, ms),
      clearTimer = (id) => clearTimeout(id),
      now = () => Date.now(),
    } = {}) {
      let snapshot = { range: '1h', payload: null, loading: true, error: null }
      let active = null
      const listeners = new Set()

      function publish(next) {
        snapshot = next
        for (const listener of listeners) listener()
      }

      function release(request) {
        if (active !== request) return false
        active = null
        clearTimer(request.timer)
        request.settle()
        return true
      }

      function dispose() {
        const request = active
        if (request && release(request)) request.abort.abort()
      }

      function setRange(range) {
        if (!Object.hasOwn(RANGE_MS, range)) return Promise.resolve()
        if (active !== null && active.range === range) return active.completion
        dispose()
        const request = { range, abort: makeAbortController(), timer: null, settle: null, completion: null }
        request.completion = new Promise((resolve) => { request.settle = resolve })
        active = request
        request.timer = setTimer(() => {
          if (!release(request)) return
          request.abort.abort()
          publish({ ...snapshot, loading: false, error: 'timeout' })
        }, 15_000)
        publish({ range, payload: range === snapshot.range ? snapshot.payload : null, loading: true, error: null })
        Promise.resolve().then(async () => {
          if (active !== request) return
          try {
            const url = `${HISTORY_URL}?range=${encodeURIComponent(range)}`
            const response = await fetchImpl(url, { cache: 'no-store', signal: request.abort.signal })
            if (active !== request) return
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const data = readHistoryPayload(await response.json(), range, now)
            if (release(request)) publish({ range, payload: data, loading: false, error: null })
          } catch (error) {
            if (release(request)) publish({ ...snapshot, loading: false, error: String(error?.message ?? error) })
          }
        })
        return request.completion
      }

      return {
        getSnapshot: () => snapshot,
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        setRange,
        refresh: () => setRange(snapshot.range),
        dispose,
      }
    }

    /** The history panel: window selector, coverage facts, charts, disk usage. */
    function HistoryPage({ translator }) {
      const { t } = translator
      useLocaleRevision(translator)
      const [reader] = React.useState(createHistoryReader)
      const { range, payload, loading, error } = React.useSyncExternalStore(reader.subscribe, reader.getSnapshot)
      const titleRef = React.useRef(null)

      React.useEffect(() => {
        if (titleRef.current) titleRef.current.focus()
        void reader.refresh()
        return reader.dispose
      }, [reader])

      // The live hour refreshes itself while the page is visible.
      React.useEffect(() => {
        if (range !== '1h') return undefined
        const timer = setInterval(() => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          if (reader.getSnapshot().range === '1h') void reader.refresh()
        }, 30000)
        return () => clearInterval(timer)
      }, [range, reader])

      const points = payload?.points ?? []
      const until = payload?.until ?? Date.now()
      const from = payload?.from ?? until - RANGE_MS[range]
      const chartWindow = { points, from, until, bucketMs: payload?.bucketMs, range }
      const availability = availabilityOf(points)
      const lastPoint = points.at(-1)
      const withDate = historyNeedsDate(range, from, until)
      const formatTime = (timestamp, seconds = false) => formatHistoryTime(timestamp, range, seconds, withDate)
      const windowLabel = `${formatTime(from)}–${formatTime(until)}`
      const lastReadingLabel = payload?.lastSampleAt != null
        ? `${t('lastSample')} ${formatTime(payload.lastSampleAt, true)}`
        : payload?.lastBucketAt != null ? `${t('lastBucket')} ${formatTime(payload.lastBucketAt, true)}` : ''
      const rangeLabels = { '1h': 'range1h', '6h': 'range6h', '24h': 'range24h', '7d': 'range7d' }

      const header = h(
        'div',
        { className: 'dss-page__head' },
        h(
          'div',
          { className: 'dss-page__titles' },
          h('h1', { className: 'dss-page__title', tabIndex: -1, ref: titleRef }, t('historyTitle')),
          h(
            'p',
            { className: 'dss-page__sub' },
            `${t('window')} ${windowLabel}${lastReadingLabel === '' ? '' : ` · ${lastReadingLabel}`}`,
          ),
        ),
        h(
          'div',
          { className: 'dss-page__ranges', role: 'group', 'aria-label': t('rangeGroup') },
          RANGES.map((value) =>
            h(
              'button',
              {
                key: value,
                type: 'button',
                className: 'dss-range',
                'data-active': String(value === range),
                'aria-pressed': value === range,
                onClick: () => { void reader.setRange(value) },
              },
              t(rangeLabels[value]),
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dss-range',
              onClick: () => { void reader.refresh() },
              title: t('refresh'),
            },
            t('refresh'),
          ),
        ),
      )

      const notices = []
      if (payload?.disabled) {
        notices.push(
          h('div', { className: 'dss-notice', key: 'disabled' }, t('disabledStorage')),
        )
      }
      if (payload?.reason === 'unreadable') {
        notices.push(h('div', { className: 'dss-notice dss-notice--error', key: 'unreadable' }, t('unreadableStorage')))
      }
      if (loading && payload !== null) {
        notices.push(h('div', { className: 'dss-notice', key: 'refreshing', role: 'status' }, t('refreshing')))
      }
      if (error !== null) {
        const message = error === 'timeout' ? t('historyTimeout') : `${t('loadFailed')}: ${error}`
        notices.push(h('div', { className: 'dss-notice dss-notice--error', key: 'error', role: 'status' },
          message,
          h('button', { type: 'button', className: 'dss-retry', onClick: () => { void reader.refresh() } }, t('retry')),
        ))
      }

      const cpuSeries = [
        {
          key: 'cpu',
          label: t('cpu'),
          color: 'var(--dsw-alias-brand-primary)',
          get: (point) => point.cpu?.total,
          format: formatPercent,
        },
      ]
      const gpuSeries = [
        {
          key: 'gpu',
          label: t('gpu'),
          color: 'var(--dsw-alias-brand-primary)',
          get: (point) => point.gpu?.util,
          coverage: (point) => gpuHistoryCoverage(point, 'util'),
          format: formatPercent,
        },
      ]
      const memSeries = [
        {
          key: 'mem',
          label: t('mem'),
          color: 'var(--dsw-alias-brand-primary)',
          get: (point) => percentage(point?.mem?.used, point?.mem?.total),
          format: formatPercent,
        },
      ]
      const vramSeries = [
        {
          key: 'vram',
          label: t('vram'),
          color: 'var(--dsw-alias-brand-primary)',
          get: vramPercent,
          coverage: (point) => gpuHistoryCoverage(point, 'vramPercent'),
          format: formatPercent,
        },
      ]
      const tempSeries = [
        {
          key: 'temp',
          label: t('temp'),
          color: 'var(--dsw-alias-label-primary)',
          get: (point) => point.gpu?.tempC,
          coverage: (point) => gpuHistoryCoverage(point, 'tempC'),
          format: formatTemp,
        },
      ]
      const lastCpu = lastPoint?.cpu?.total
      const lastGpu = availability.gpu ? lastPoint?.gpu?.util : null
      const lastMemPercent = percentage(lastPoint?.mem?.used, lastPoint?.mem?.total)
      const lastVramPercent = vramPercent(lastPoint)
      const cpuLatest = formatPercent(lastCpu)
      const gpuLatest = formatPercent(lastGpu)
      const memLatest = `${formatPercent(lastMemPercent)} · ${formatGiB(lastPoint?.mem?.used)} / ${formatGiB(
        lastPoint?.mem?.total,
      )}`
      const vramLatest = `${formatPercent(lastVramPercent)} · ${formatVram(
        lastPoint?.gpu?.vramUsed,
      )} / ${formatVram(lastPoint?.gpu?.vramTotal)}`

      let body
      if (loading && payload === null) {
        body = h('div', { className: 'dss-card dss-empty', role: 'status' }, t('loading'))
      } else if (points.length === 0) {
        body = error !== null || payload?.reason === 'unreadable' ? null : h('div', { className: 'dss-card dss-empty' }, t('empty'))
      } else {
        const singlePoint = points.length === 1
        body = h(
          React.Fragment,
          null,
          singlePoint ? h('div', { className: 'dss-notice' }, t('singlePoint')) : null,
          h(
            ChartCard,
            {
              title: t('cpuTitle'),
              translator,
              latest: cpuLatest,
              legend: [{ label: t('cpu'), color: 'var(--dsw-alias-brand-primary)' }],
            },
            h(LineChart, {
              ...chartWindow,
              max: 100,
              unit: '%',
              series: cpuSeries,
              ariaLabel: `${t('cpuTitle')} ${windowLabel}`,
              translator,
            }),
          ),
          availability.gpu
            ? h(
                ChartCard,
                {
                  title: t('gpuTitle'),
                  translator,
                  latest: gpuLatest,
                  legend: [{ label: t('gpu'), color: 'var(--dsw-alias-brand-primary)' }],
                },
                h(LineChart, {
                  ...chartWindow,
                  max: 100,
                  unit: '%',
                  series: gpuSeries,
                  ariaLabel: `${t('gpuTitle')} ${windowLabel}`,
                  translator,
                }),
              )
            : null,
          h(
            ChartCard,
            {
              title: t('memory'),
              translator,
              latest: memLatest,
              legend: memSeries.map((entry) => ({ label: entry.label, color: entry.color })),
            },
            h(LineChart, {
              ...chartWindow,
              max: 100,
              unit: '%',
              series: memSeries,
              ariaLabel: `${t('memory')} ${windowLabel}`,
              translator,
            }),
          ),
          availability.vram
            ? h(
                ChartCard,
                {
                  title: t('vramTitle'),
                  translator,
                  latest: vramLatest,
                  legend: [{ label: t('vram'), color: 'var(--dsw-alias-brand-primary)' }],
                },
                h(LineChart, {
                  ...chartWindow,
                  max: 100,
                  unit: '%',
                  series: vramSeries,
                  ariaLabel: `${t('vramTitle')} ${windowLabel}`,
                  translator,
                }),
              )
            : null,
          availability.temp
            ? h(
                ChartCard,
                {
                  title: t('temperature'),
                  translator,
                  latest: formatTemp(lastPoint?.gpu?.tempC),
                  legend: [{ label: t('temp'), color: 'var(--dsw-alias-label-primary)' }],
                },
                h(LineChart, {
                  ...chartWindow,
                  max: 100,
                  unit: '°',
                  series: tempSeries,
                  ariaLabel: `${t('temperature')} ${windowLabel}`,
                  translator,
                }),
              )
            : null,
          availability.gpu || availability.vram || availability.temp
            ? null
            : h('div', { className: 'dss-notice' }, `${t('gpu')}: ${t('gpuUnavailable')}`),
          h(
            ChartCard,
            { title: t('disks'), translator, legend: null },
            (lastPoint?.disks ?? []).length === 0
              ? h('div', { className: 'dss-empty' }, t('unavailable'))
              : (lastPoint?.disks ?? []).map((disk) => {
                  const percent = disk.total > 0 ? ((disk.total - disk.free) / disk.total) * 100 : 0
                  return h(
                    'div',
                    { className: 'dss-disk', key: disk.id },
                    h('span', null, disk.id),
                    h(
                      'span',
                      { className: 'dss-disk__track' },
                      h('span', {
                        className: 'dss-disk__fill',
                        style: { width: `${Math.max(0, Math.min(100, percent)).toFixed(1)}%` },
                      }),
                    ),
                    h(
                      'span',
                      { className: 'dss-disk__value' },
                      `${t('usedPercent')} ${formatPercent(percent)} · ${t('free')} ${formatGiB(
                        disk.free,
                      )} / ${t('total')} ${formatGiB(disk.total)}`,
                    ),
                  )
                }),
          ),
        )
      }

      return h(
        React.Fragment,
        null,
        h(StyleTag),
        h(
          'div',
          { className: 'dss-page' },
          h('div', { className: 'dss-page__inner' }, header, notices, body, h('div', { className: 'dss-foot' }, t('runtimeOnly'))),
        ),
      )
    }

    function SidebarIcon({ size = 16, active = false }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          'aria-hidden': true,
          style: { display: 'block' },
        },
        h('path', {
          d: 'M4 17.5 8 12l3.2 3.4L15 9.5l5 8',
          stroke: active ? 'var(--dsw-alias-brand-primary)' : 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M4 20.5h16',
          stroke: active ? 'var(--dsw-alias-brand-primary)' : 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          opacity: 0.55,
        }),
      )
    }

    return {
      inject: ['slots'],
      createLiveFeed,
      createHistoryReader,
      createHistoryTimeScale,
      formatHistoryTime,
      gpuHistoryCoverage,
      historyNeedsDate,
      historyPointAt,
      historySeriesPaths,
      nearestHistoryPoint,
      segmentsOf,
      vramPercent,
      formatLiveStatus,
      HISTORY_URL,
      apply(ctx) {
        const liveFeed = createLiveFeed()
        ctx.effect(() => liveFeed.dispose)
        const translator = createTranslator(ctx)
        if (translator.disposers.length > 0) {
          ctx.effect(() => () => {
            for (const dispose of translator.disposers) {
              try {
                dispose()
              } catch {
                /* already removed */
              }
            }
          })
        }
        const openHistory = () => {
          const layout = typeof ctx.get === 'function' ? ctx.get('layout') : null
          if (layout) layout.selectPanel('system-status')
        }

        // Live readout in the composer dock, in the dock's own compact idiom.
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            {
              name: 'conversation.composer.dock',
              id: 'system-status-bar',
              order: 40,
              label: () => translator.t('barLabel'),
            },
            () => h(StatusBar, { translator, liveFeed, onOpenHistory: openHistory }),
          ),
        )

        // Left sidebar entry: the shell owns the button, we own the glyph.
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: 'system-status',
              order: 20,
              label: () => translator.t('panelTitle'),
            },
            SidebarIcon,
          ),
        )

        // The history page, selected by that entry's id.
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: 'system-status' }, () =>
            h(HistoryPage, { translator }),
          ),
        )
      },
    }
  },
})
