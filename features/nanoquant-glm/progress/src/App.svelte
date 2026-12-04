<script>
  import { onMount } from 'svelte'
  import { parseTasks } from './parse-tasks.js'

  // 人の判断待ちのとき、ここに文を入れる。空にすると「いまの作業」は progress.json の running の段だけを出す。
  const WAITING = '試し A（Modal）と試し B（この機械）を並行で実行中。結果を見て進め方を判断'

  let sections = $state([])
  let filter = $state('all')
  let error = $state('')
  let loadedAt = $state('')
  let loading = $state(true)
  let live = $state(null)
  let liveError = $state('')
  let liveReadAt = $state('')

  const filters = [
    { id: 'all', label: 'すべて' },
    { id: 'open', label: '未完了' },
    { id: 'done', label: '完了' }
  ]

  async function load() {
    loading = true
    error = ''
    try {
      const res = await fetch(`/tasks.md?t=${Date.now()}`, { cache: 'no-store' })
      if (!res.ok) throw new Error(String(res.status))
      sections = parseTasks(await res.text())
      loadedAt = new Date().toLocaleString('ja-JP', { hour12: false })
    } catch {
      error = 'tasks.md を読めませんでした'
      sections = []
    } finally {
      loading = false
    }
  }

  async function loadLiveState() {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 8000)
    try {
      const res = await fetch(`/live.json?t=${Date.now()}`, { cache: 'no-store', signal: controller.signal })
      if (!res.ok) throw new Error(String(res.status))
      live = await res.json()
      liveError = ''
      liveReadAt = new Date().toLocaleString('ja-JP', { hour12: false })
    } catch (failure) {
      // 直前の表示は残し、読めなかったことを出す。
      liveError = failure?.name === 'AbortError' ? '応答が 8 秒以内に返りませんでした' : `読めませんでした（${failure?.message ?? '不明'}）`
    } finally {
      clearTimeout(timer)
    }
  }

  onMount(() => {
    load()
    loadLiveState()
    const timer = setInterval(loadLiveState, 10000)
    return () => clearInterval(timer)
  })

  function clock(iso) {
    if (!iso) return '—'
    const date = new Date(iso)
    if (Number.isNaN(date.getTime())) return '—'
    return date.toLocaleString('ja-JP', { hour12: false })
  }

  function duration(seconds) {
    if (!Number.isFinite(seconds)) return '—'
    const total = Math.round(seconds)
    const hours = Math.floor(total / 3600)
    const minutes = Math.floor((total % 3600) / 60)
    if (hours > 0) return `${hours} 時間 ${minutes} 分`
    if (minutes > 0) return `${minutes} 分 ${total % 60} 秒`
    return `${total} 秒`
  }

  function fixed(value, digits) {
    return Number.isFinite(value) ? value.toFixed(digits) : '—'
  }

  function blockLabel(row) {
    if (row.layer != null) return `層 ${row.layer}`
    return row.name
  }

  let items = $derived(sections.flatMap((section) => section.items))
  let doneCount = $derived(items.filter((item) => item.done).length)
  let total = $derived(items.length)
  let ratio = $derived(total === 0 ? 0 : doneCount / total)
  let impl = $derived(sections.find((section) => section.title === '実装')?.items ?? [])
  let design = $derived(sections.find((section) => section.title === '設計')?.items ?? [])
  let nextDecision = $derived(design.find((item) => !item.done) ?? null)

  let afterStages = $derived(live?.after?.stages ?? [])
  let nowStage = $derived(afterStages.find((stage) => stage.status === 'running') ?? null)
  let benchRows = $derived.by(() => {
    const valuesOf = (id) => afterStages.find((stage) => stage.id === id)?.values ?? []
    const find = (list, ...words) =>
      list.find((entry) => words.every((word) => entry.label.toLowerCase().includes(word)))?.value ?? null
    const parent = valuesOf('bench-parent')
    const gguf = valuesOf('bench-gguf')
    const m1026 = valuesOf('bench-mmlu1026')
    return [
      { name: 'mmlu 228 問（5-shot）', parent: find(parent, 'mmlu'), gguf: find(gguf, '228', 'gguf'), diff: find(gguf, '差') },
      {
        name: 'mmlu 1,026 問・5-shot',
        parent: find(m1026, 'カード') ? 'モデルカード（base FP8 / CRACK）' + find(m1026, 'カード') : 'モデルカード base FP8 86.74% / CRACK 87.33%',
        gguf: find(m1026, '5-shot'),
        diff: find(m1026, '差')
      },
      { name: 'mmlu 1,026 問・0-shot', parent: null, gguf: find(m1026, '0-shot'), diff: null }
    ]
  })
  const trialStage = (id, word) => afterStages.find((stage) => stage.id === id || stage.title.includes(word)) ?? null
  let trialA = $derived(trialStage('exp-a', '試し A'))
  let trialB = $derived(trialStage('exp-b', '試し B'))
  let toolDry = $derived(live?.toolDry ?? null)
  let checkRows = $derived(
    [...(afterStages.find((stage) => stage.id === 'bench-gguf')?.values ?? []), ...(afterStages.find((stage) => stage.id === 'bench-mmlu1026')?.values ?? [])].filter(
      (entry) => /一致|正答率|頭の|相関/.test(entry.label)
    )
  )

  let stages = $derived.by(() => {
    const estimateDone = impl.some((item) => item.done && item.text.includes('見積もり'))
    const matrixOpen = impl.some(
      (item) => !item.done && (item.text.includes('4096') || item.text.includes('one-matrix') || item.text.includes('再構成'))
    )
    const matrixDone = impl.some((item) => item.done && item.text.includes('one-matrix'))
    const packOpen = impl.some((item) => !item.done && item.text.includes('パック'))
    const packRunning = live?.packRun ? live.packRun.runningNow === true : live?.pack?.running === true
    const afterOk = live?.after?.exists === true && !live.after.error
    const afterState = (ids) => {
      if (!live) return '状態を読んでいます'
      if (!afterOk) return '読めていません'
      const list = ids.map((id) => afterStages.find((stage) => stage.id === id)).filter(Boolean)
      if (list.some((stage) => stage.status === 'running')) return WAITING.startsWith('判断待ち') ? '判断待ち' : '作業中'
      if (list.some((stage) => stage.status === 'failed')) return '失敗'
      if (list.length === ids.length && list.every((stage) => stage.status === 'done' || stage.status === 'skipped')) return '完了'
      return '待ち'
    }
    const after = [
      { name: 'GGUF への変換', state: afterState(['convert']) },
      { name: '照合（CPU 版、CUDA 版）', state: afterState(['verify-cpu', 'verify-cuda']) },
      { name: 'GGUF のベンチマーク', state: afterState(['bench-gguf', 'bench-mmlu1026', 'bench-gen', 'speed']) },
      { name: '公開物の下書き', state: afterState(['release']) },
      { name: 'HF へ上げる', state: afterState(['upload']) }
    ]
    return [
      { name: '格納量', state: estimateDone ? '完了' : '未着手' },
      { name: '1 行列', state: matrixOpen ? '作業中' : matrixDone ? '完了' : '待ち' },
      { name: 'パック', state: live?.packRun?.complete ? '完了' : packRunning ? '作業中' : packOpen ? '待ち' : impl.length > 0 ? '完了' : '待ち' },
      ...after
    ]
  })

  function visible(section) {
    return section.items.filter((item) => {
      if (filter === 'open') return !item.done
      if (filter === 'done') return item.done
      return true
    })
  }

  function countLabel(list) {
    const done = list.filter((item) => item.done).length
    return `${done} / ${list.length}`
  }

  function gibibyte(bytes) {
    if (!Number.isFinite(bytes)) return '—'
    return `${(bytes / 1024 ** 3).toFixed(1)} GiB`
  }

  function statusLabel(status) {
    if (status === 'running') return '実行中'
    if (status === 'done') return '完了'
    if (status === 'failed') return '失敗'
    if (status === 'skipped') return '省略'
    return '待ち'
  }

  function percent(value) {
    return Number.isFinite(value) ? `${(value * 100).toFixed(2)}%` : '未計測'
  }

  function phaseLabel(phase) {
    if (phase === 'download') return '取得中'
    if (phase === 'stalled') return '取得が止まっています'
    if (phase === 'ready') return '重みは揃っています'
    if (phase === 'benchmark') return '採点中'
    if (phase === 'paused') return '採点は途中です'
    if (phase === 'recorded') return '採点は記録済みです'
    return phase ?? '—'
  }

  function groupLabel(section, rows) {
    if (filter === 'open') return `未完了 ${rows.length} / ${section.items.length}`
    if (filter === 'done') return `完了 ${rows.length} / ${section.items.length}`
    return countLabel(section.items)
  }
</script>

<main>
  <header>
    <div>
      <p class="kicker">ガードレールを外した GLM-5.3-Flash · NanoQuant</p>
      <h1>nanoquant-glm の進捗</h1>
      <p class="source">正本は <code>features/nanoquant-glm/tasks.md</code>。画面用の別リストは持たない。</p>
    </div>
    <p class="tally">
      <span class="tally-done">{doneCount}</span>
      <span class="tally-rest">/ {total} 完了</span>
    </p>
  </header>

  {#if loading}
    <p class="status">tasks.md を読んでいます。</p>
  {:else if error}
    <p class="status" role="alert">{error}</p>
  {:else}
    <section class="now" aria-labelledby="now-title">
      <p id="now-title">いまの作業</p>
      {#if WAITING}
        <h2>{WAITING}</h2>
        {#if nowStage && WAITING.startsWith('判断待ち')}<p class="now-note">記録上は「{nowStage.title}」が running ですが、実際には動いていません。</p>{/if}
      {:else if nowStage}
        <h2>{nowStage.title}</h2>
        {#if nowStage.note}<p class="now-note">{nowStage.note}</p>{/if}
      {:else if live && live.after?.exists && !live.after.error}
        <h2>実行中の段はありません</h2>
      {:else if !live && !liveError}
        <h2>状態を読んでいます</h2>
      {:else}
        <h2>記録を読めていません</h2>
      {/if}
      <p class="now-note">更新 {live?.after?.updatedAt ? clock(live.after.updatedAt) : '—'}</p>
    </section>

    <div class="meter" aria-hidden="true">
      <span style:width="{ratio * 100}%"></span>
    </div>
    <p class="meter-label">{Math.round(ratio * 100)}%。実装 {countLabel(impl)}、設計 {countLabel(design)}。</p>

    <section class="live" aria-labelledby="live-title">
      <div class="group-head">
        <h2 id="live-title">実行</h2>
        <p>
          {#if live}
            パック: {live.packRun ? live.packRun.label : phaseLabel(live.phase)}
          {:else if liveError}
            状態を読めていません
          {:else}
            状態を読んでいます
          {/if}
        </p>
      </div>
      {#if !live && liveError}
        <p class="live-line" role="alert">{liveError}。10 秒おきに読み直します。</p>
      {/if}
      {#if live}
        {@const run = live.packRun}
        <p>
          親の重み {live.download.shards} / {live.download.shardTotal} シャード、
          {gibibyte(live.download.bytes)}。空き {gibibyte(live.download.freeBytes)}。{phaseLabel(live.phase)}。
        </p>
        {#if run?.exists}
          <p>
            {#if run.packName}<small class="skip">読んでいる pack: {run.packName}{run.otherPackName ? '（比べる古い回: ' + run.otherPackName + '）' : ''}</small>{/if}
            {run.status.block ?? '—'} · {run.status.stage ?? '—'} ·
            {run.complete ? run.doneCount : Math.max(run.status.doneBlocks ?? 0, run.doneCount)} / {run.blockTotal} ブロック完了。
            {#if run.status.admmTotal}
              分解の反復 {run.status.admmStep} / {run.status.admmTotal}。
            {/if}
            {#if Number.isFinite(run.status.vramMiB)}
              VRAM {run.status.vramMiB} MiB。
            {/if}
          </p>
          {#if run.complete}
            <p class="live-line done-line">
              パックは完了しました（{clock(run.completedAt)}）。完了印 {run.doneCount} / {run.blockTotal}（埋め込み、層 0〜44、lm_head）。
              {#if run.scaleSkipped}
                {run.blockTotal} 個目のスケール調整は設定（NQ_SKIP_SCALE=1）で省いたもので、止まったのではありません。
              {/if}
            </p>
            {#if run.modelEval}
              {@const ev = run.modelEval}
              <h3>モデル全体の測り（校正 64 本、{Number.isFinite(ev.tokens) ? ev.tokens.toLocaleString('ja-JP') : '未計測'} トークン）</h3>
              <ul class="values">
                <li><span>PPL 親</span><b>{fixed(ev.pplOrig, 3)}</b></li>
                <li><span>PPL パック</span><b>{fixed(ev.pplComp, 3)}</b></li>
                <li><span>PPL の比（パック / 親）</span><b>{fixed(ev.pplRatio, 3)}</b></li>
                <li><span>交差エントロピー 親 / パック</span><b>{fixed(ev.ceOrig, 4)} / {fixed(ev.ceComp, 4)}</b></li>
                <li><span>KL</span><b>{fixed(ev.klComp, 4)}</b></li>
                <li><span>最上位の一致</span><b>{percent(ev.top1Comp)}</b></li>
              </ul>
            {:else}
              <p class="note">モデル全体の測りは、quality.jsonl にまだありません（未計測）。</p>
            {/if}
          {:else}
            <p class="live-line">{run.status.line || 'メッセージはまだありません。'}</p>
            <p class="loaded">
              {run.status.device || ''} 状態ファイル {run.status.at || '—'}
              {#if run.ageSeconds != null}（{duration(run.ageSeconds)}前）{/if}
              · pid {run.status.pid ?? '—'}{run.alive ? ' は居る' : ' は居ない'}
            </p>
          {/if}
        {:else}
          <p class="live-line">パックの状態ファイルはまだありません。</p>
        {/if}

        {#if run}
          {#if run.reason}
            <p class="live-line" role="alert">止まった理由: {run.reason}</p>
          {/if}
          <h3>
            完了印 {run.doneCount} 本（層 {run.layersDone} / 45）。層ごとの品質と所要
          </h3>
          {#if run.rows.length === 0}
            <p class="empty">完了印はまだありません。</p>
          {:else}
            <ol class="done-list">
              <li class="done-head">
                <span>ブロック</span>
                <span>完了</span>
                <span>所要</span>
                <span>rel_mean</span>
                <span>cos_mean</span>
                <span>古い回 rel / cos</span>
              </li>
              {#each run.rows as row}
                <li class:diverged={row.diverged}>
                  <span>{blockLabel(row)}{#if row.diverged}<b class="flag">発散</b>{/if}{#if row.groupRefine === false}<small class="skip">組の洗練を省略</small>{/if}{#if row.kept}<small class="skip">{row.layer == null ? '元のまま（分解しない）' : 'エキスパート以外は元のまま'}</small>{/if}</span>
                  <span>{clock(row.at)}</span>
                  <span>{row.seconds != null ? duration(row.seconds) : '—'}{#if row.secondsFrom === 'stamp'}（完了印の差）{/if}</span>
                  <span>{row.hasQuality ? fixed(row.relMean, 4) : 'まだ無い'}</span>
                  <span>{row.hasQuality ? fixed(row.cosMean, 4) : 'まだ無い'}</span>
                  <span>{row.prevRelMean != null || row.prevCosMean != null ? `${fixed(row.prevRelMean, 4)} / ${fixed(row.prevCosMean, 4)}` : '—'}</span>
                </li>
              {/each}
            </ol>
          {/if}
          {#if !run.quality.exists}
            <p class="note">品質は、pack/quality.jsonl が書かれるまで「まだ無い」。</p>
          {:else if run.quality.count === 0}
            <p class="note">pack/quality.jsonl はありますが、読める行がまだありません。</p>
          {/if}
          <p class="note">所要は、品質の記録の stage_seconds の total。無いときは 1 つ前の完了印との時刻の差で、再開をまたぐ層は長く出る。</p>
          <p class="note">
            出力層（lm_head）: {run.lmHead === 'measured' ? '計測あり' : '未計測'}。
            スケール調整: {run.scaleRows > 0 ? `${run.scaleRows} 行` : run.scaleSkipped ? '設定で省略' : '未計測'}。
          </p>
          {#if !run.complete}
          <p>
            {#if run.estimate?.source === 'quality'}
              残りの見込み（推定）: 約 {duration(run.estimate.seconds)}。残り {run.estimate.layersLeft} 層。
              {#each ['reuse', 'fresh'] as group}
                {#if Object.keys(run.estimate.groups[group]).length > 0}
                  {group === 'reuse' ? '使い回す層（層 3〜' + run.estimate.reuseMax + '）' : 'それ以降の層'}:
                  {#each Object.entries(run.estimate.groups[group]) as [kind, g]}
                    {kind} {g.count} 層 x {duration(g.mean)}（実測 {g.measured} 層{g.from === 'previous' ? '、別の pack（古い回）の実測で、設定が違うので長さが合わない' : g.from === 'sameRun' ? '、同じ回の実測で、使い回した層が混ざると短めに出る' : ''}）、
                  {/each}
                {/if}
              {/each}
              {#if run.estimate.unmeasured.length > 0}
                未計測（見込みに含まない）: {run.estimate.unmeasured.map((u) => (u.group === 'reuse' ? '使い回す層' : 'それ以降') + 'の ' + u.kind + ' ' + u.count + ' 層').join('、')}。
              {/if}
            {:else if run.estimate}
              残りの見込み（推定）: 残り {run.estimate.layersLeft} 層、約 {duration(run.estimate.seconds)}。
              品質の記録がまだ無いので、直近 {run.estimate.basis} 層の完了印の差の中央値 {duration(run.estimate.typical)} から計算。
            {:else}
              残りの見込みは、層の実測の所要がそろうまで出しません。
            {/if}
          </p>
          {/if}
        {/if}
        <p class="loaded">
          最後に読んだ時刻 {liveReadAt || '—'}（10 秒おきに読み直し）
          {#if liveError}· 直近の読み直しは失敗: {liveError}{/if}
        </p>
      {/if}
    </section>

    <section class="live" aria-labelledby="after-title">
      <div class="group-head">
        <h2 id="after-title">パックのあと</h2>
        <p>更新 {live?.after?.updatedAt ? clock(live.after.updatedAt) : '—'}</p>
      </div>
      {#if !live}
        <p class="empty">状態を読んでいます。</p>
      {:else if !live.after?.exists}
        <p class="empty">まだ記録がありません。</p>
      {:else if live.after.error}
        <p class="live-line" role="alert">記録を読めません: {live.after.error}。次の読み直しで再び試します。</p>
      {:else if live.after.stages.length === 0}
        <p class="empty">段の記録がまだありません。</p>
      {:else}
        <p class="note">済み: 照合（CPU 版、CUDA 版）、mmlu 1,026 問・5-shot（56.4%）、PyTorch との一致の確かめ（35 / 36）、Modal での速さの実測と Terminal-Bench の試し（3 件、点なし）、生成の確かめ（48 本）、速さと読み込み。実行中: 試し A（書式をハーネスで縛る。Modal）と試し B（よく使うエキスパートだけ高い精度。この機械）。残り: 結果を見て進め方の判断、GGUF の作り直し（説明書きの直し）、mmlu 0-shot、公開物、設計と記録の PR、HF へ上げる（人の確認のあと）。gsm8k と ifeval は測らない。</p>
        <p class="note">0.01 の線: 測った差は 0.01 を越えています。扱いは人の判断待ちで、値がそろったあとに伺います。</p>
        <h3>2 つの試し</h3>
        <ul class="values">
          <li>
            <span>試し A（書式をハーネスで縛る。Modal。Terminal-Bench 2.1 の 5 件 × 3 手、コマンドは実行しない）</span>
            <b>
              {#if !toolDry}状態を読んでいます
              {:else if !toolDry.exists}実行待ち
              {:else if toolDry.error}読めていません（{toolDry.error}）
              {:else}更新 {clock(toolDry.updatedAt)}{/if}
            </b>
          </li>
          {#if toolDry?.exists && !toolDry.error}
            {#each toolDry.settings as row}
              <li><span>設定 {row.setting}</span><b>済んだ手 {row.steps} / 15、書式が守られた手 {row.valid}</b></li>
            {/each}
          {/if}
          {#if trialA}
            <li><span>{trialA.title}（{statusLabel(trialA.status)}）</span><b>{trialA.note ?? ''}</b></li>
            {#each trialA.values as entry}<li><span>{entry.label}</span><b>{entry.value}</b></li>{/each}
          {/if}
          <li>
            <span>試し B（よく使う上位 8 / 16 / 32 体のエキスパートだけ高い精度。この機械、PyTorch）</span>
            <b>{trialB ? statusLabel(trialB.status) : '実行待ち'}</b>
          </li>
          {#if trialB}
            {#if trialB.note}<li><span>{trialB.note}</span><b></b></li>{/if}
            {#each trialB.values as entry}<li><span>{entry.label}</span><b>{entry.value}</b></li>{/each}
          {/if}
        </ul>
        <h3>mmlu（親と GGUF）</h3>
        <ul class="values">
          {#each benchRows as row}
            <li><span>{row.name}</span><b>{row.name.includes('0-shot') ? '' : '親 ' + (row.parent ?? '未計測') + ' / '}GGUF {row.gguf ?? '未計測'}{#if row.diff}（差 {row.diff}）{/if}</b></li>
          {/each}
        </ul>
        {#if checkRows.length > 0}
          <h3>確かめの結果</h3>
          <ul class="values">
            {#each checkRows as entry}
              <li><span>{entry.label}</span><b>{entry.value}</b></li>
            {/each}
          </ul>
        {/if}
        <p class="note">モデルカードの値の出どころ: 親 <code>dealignai/GLM-5.3-Flash-UNCENSORED-FP8</code> のモデルカード。カードの値と取り方が同じとは限らない。</p>
        <ol class="after-list">
          {#each live.after.stages as stage}
            <li class:running={stage.status === 'running'} class:done={stage.status === 'done'} class:failed={stage.status === 'failed'}>
              <div class="after-head">
                <b>{stage.title}</b>
                <span class="after-state">{statusLabel(stage.status)}</span>
              </div>
              <p class="note">
                開始 {clock(stage.startedAt)} · 終了 {clock(stage.finishedAt)} · 所要 {stage.seconds != null ? duration(stage.seconds) : '—'}
              </p>
              {#if stage.note}<p class="note">{stage.note}</p>{/if}
              {#if stage.values.length > 0}
                <ul class="values">
                  {#each stage.values as entry}
                    <li><span>{entry.label}</span><b>{entry.value}</b></li>
                  {/each}
                </ul>
              {/if}
            </li>
          {/each}
        </ol>
      {/if}
    </section>

    <ol class="stages">
      {#each stages as stage, index}
        <li class:current={stage.state === '作業中'} class:done={stage.state === '完了'} class:waiting={stage.state === '判断待ち'} class:alert={stage.state === '失敗' || stage.state === '読めていません'}>
          <span class="stage-index">{index + 1}</span>
          <span class="stage-name">{stage.name}</span>
          <span class="stage-state">{stage.state}</span>
        </li>
      {/each}
    </ol>

    {#if nextDecision}
      <section class="next" aria-labelledby="next-title">
        <p id="next-title">いま決める</p>
        <h2>{nextDecision.text}</h2>
      </section>
    {/if}

    <div class="toolbar">
      <div class="filters" role="group" aria-label="絞り込み">
        {#each filters as entry}
          <button type="button" aria-pressed={filter === entry.id} onclick={() => (filter = entry.id)}>
            {entry.label}
          </button>
        {/each}
      </div>
      <button type="button" class="reload" onclick={load}>読み直す</button>
      <p class="loaded">読んだ時刻 {loadedAt}</p>
    </div>

    {#each sections as section}
      {@const rows = visible(section)}
      <section class="group" aria-labelledby="group-{section.title}">
        <div class="group-head">
          <h2 id="group-{section.title}">{section.title}</h2>
          <p>{groupLabel(section, rows)}</p>
        </div>
        {#if rows.length === 0}
          <p class="empty">この絞り込みでは 0 件。</p>
        {:else}
          <ol>
            {#each rows as item}
              <li class:done={item.done}>
                <span class="mark">{item.done ? '完了' : '未完了'}</span>
                <p>{item.text}</p>
              </li>
            {/each}
          </ol>
        {/if}
      </section>
    {/each}
  {/if}
</main>

<style>
  :global(body) {
    margin: 0;
    background: #f3f0e8;
    color: #1c1915;
    font-family: 'WenQuanYi Micro Hei', 'Droid Sans Fallback', sans-serif;
  }

  main {
    max-width: 920px;
    margin: 0 auto;
    padding: 32px 24px 64px;
  }

  header {
    display: flex;
    justify-content: space-between;
    align-items: flex-end;
    gap: 24px;
  }

  .kicker {
    margin: 0 0 6px;
    color: #3f3a33;
    font-size: 13px;
    letter-spacing: 0.04em;
  }

  h1 {
    margin: 0;
    font-size: 24px;
    font-weight: 600;
    line-height: 1.3;
  }

  .source {
    margin: 8px 0 0;
    color: #3f3a33;
    font-size: 14px;
    line-height: 1.5;
  }

  code {
    font-family: ui-monospace, 'Cascadia Code', monospace;
    font-size: 13px;
  }

  .tally {
    margin: 0;
    white-space: nowrap;
  }

  .tally-done {
    font-size: 40px;
    font-weight: 600;
    line-height: 1;
  }

  .tally-rest {
    color: #3f3a33;
    font-size: 16px;
  }

  .status {
    margin-top: 28px;
    font-size: 16px;
  }

  .meter {
    margin-top: 22px;
    height: 8px;
    background: #ddd6c8;
  }

  .meter span {
    display: block;
    height: 100%;
    background: #1f6b45;
  }

  .meter-label {
    margin: 8px 0 0;
    color: #3f3a33;
    font-size: 14px;
  }

  .live {
    margin-top: 22px;
    padding: 16px 18px;
    background: #fffdf8;
    border: 1px solid #1c1915;
  }

  .live p {
    margin: 10px 0 0;
    font-size: 16px;
    line-height: 1.5;
  }

  .live-line {
    color: #1c1915;
  }

  .live h3 {
    margin: 0;
    font-size: 15px;
    font-weight: 600;
  }

  .pack-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 18px;
    margin-top: 14px;
  }

  .done-list {
    margin-top: 8px;
    max-height: 420px;
    overflow-y: auto;
  }

  .done-list li {
    display: grid;
    grid-template-columns: 7em 1.3fr 1.3fr 1fr 1fr 1.6fr;
    gap: 8px;
    padding: 4px 0;
    border-bottom: 1px solid #e6e0d4;
    font-size: 14px;
  }

  .done-list .done-head {
    color: #3f3a33;
    font-size: 13px;
  }

  .done-list li.diverged {
    background: #fbe9e4;
  }

  .skip {
    display: block;
    color: #3f3a33;
    font-size: 11px;
  }

  .flag {
    margin-left: 6px;
    padding: 0 6px;
    background: #9c2b1c;
    color: #fffdf8;
    font-size: 12px;
    font-weight: 600;
  }

  .live .note {
    color: #3f3a33;
    font-size: 13px;
  }

  .now {
    margin-top: 22px;
    padding: 16px 20px;
    background: #fffdf8;
    border-left: 4px solid #1f6b45;
  }

  .now p {
    margin: 0;
    color: #3f3a33;
    font-size: 13px;
  }

  .now h2 {
    margin: 4px 0 0;
    font-size: 20px;
    font-weight: 600;
  }

  .now .now-note {
    margin-top: 6px;
    font-size: 14px;
    line-height: 1.5;
  }

  .live h3 {
    margin-top: 14px;
  }

  .live .done-line {
    color: #1f6b45;
    font-weight: 600;
  }

  .values {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
    gap: 6px 16px;
    margin: 8px 0 0;
    padding: 0;
    list-style: none;
    font-size: 14px;
  }

  .values li {
    display: flex;
    justify-content: space-between;
    gap: 8px;
    padding: 3px 0;
    border-bottom: 1px solid #e6e0d4;
  }

  .after-list {
    margin-top: 8px;
  }

  .after-list > li {
    padding: 10px 0;
    border-bottom: 1px solid #e6e0d4;
  }

  .after-list > li.running {
    border-left: 4px solid #1c1915;
    padding-left: 10px;
  }

  .after-list > li.failed {
    background: #fbe9e4;
  }

  .after-head {
    display: flex;
    justify-content: space-between;
    gap: 12px;
  }

  .after-state {
    color: #3f3a33;
    font-size: 13px;
  }

  .after-list > li.done .after-state {
    color: #1f6b45;
  }

  .live .after-list .note {
    margin: 4px 0 0;
  }

  @media (max-width: 640px) {
    .pack-grid {
      grid-template-columns: 1fr;
    }
  }

  .stages {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
    gap: 12px;
    margin: 22px 0 0;
    padding: 0;
    list-style: none;
  }

  .stages li {
    display: grid;
    grid-template-columns: auto 1fr;
    grid-template-rows: auto auto;
    column-gap: 10px;
    padding: 12px 14px;
    background: #fffdf8;
    border: 1px solid #ddd6c8;
  }

  .stage-index {
    grid-row: 1 / span 2;
    align-self: center;
    color: #3f3a33;
    font-size: 20px;
  }

  .stage-name {
    font-size: 16px;
  }

  .stage-state {
    color: #3f3a33;
    font-size: 13px;
  }

  .stages li.done .stage-state {
    color: #1f6b45;
  }

  .stages li.current {
    border-color: #1c1915;
    border-width: 2px;
    background: #f1ece0;
  }

  .stages li.waiting {
    border-style: dashed;
    border-color: #8a5a12;
  }

  .stages li.waiting .stage-state {
    color: #8a5a12;
    font-weight: 600;
  }

  .stages li.alert .stage-state {
    color: #9c2b1c;
  }

  .stages li.current .stage-state {
    color: #1c1915;
    font-weight: 600;
  }

  .next {
    margin-top: 22px;
    padding: 18px 20px;
    background: #fffdf8;
    border-left: 4px solid #1c1915;
  }

  .next p {
    margin: 0;
    color: #3f3a33;
    font-size: 13px;
  }

  .next h2 {
    margin: 6px 0 0;
    font-size: 20px;
    font-weight: 600;
    line-height: 1.45;
  }

  .toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px 16px;
    margin-top: 28px;
  }

  .filters {
    display: flex;
    border: 1px solid #cfc6b6;
  }

  button {
    border: 0;
    background: transparent;
    color: #1c1915;
    font: inherit;
    font-size: 14px;
    padding: 8px 14px;
    cursor: pointer;
  }

  button[aria-pressed='true'] {
    background: #1c1915;
    color: #f3f0e8;
  }

  .reload {
    border: 1px solid #cfc6b6;
    background: #fffdf8;
  }

  .loaded {
    margin: 0;
    color: #3f3a33;
    font-size: 13px;
  }

  .group {
    margin-top: 28px;
  }

  .group-head {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    border-bottom: 1px solid #ddd6c8;
  }

  .group-head h2 {
    margin: 0;
    font-size: 18px;
  }

  .group-head p {
    margin: 0;
    color: #3f3a33;
    font-size: 14px;
  }

  ol {
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .group li {
    display: grid;
    grid-template-columns: 72px 1fr;
    gap: 12px;
    padding: 14px 0;
    border-bottom: 1px solid #e6e0d4;
  }

  .mark {
    align-self: start;
    color: #8a5a12;
    font-size: 13px;
    line-height: 1.6;
  }

  li.done .mark {
    color: #1f6b45;
  }

  li p {
    margin: 0;
    font-size: 16px;
    line-height: 1.6;
  }

  li.done p {
    color: #3f3a33;
  }

  .empty {
    margin: 12px 0 0;
    color: #3f3a33;
    font-size: 14px;
  }

  @media (max-width: 640px) {
    header {
      display: block;
    }

    .tally {
      margin-top: 16px;
    }

    .stages {
      grid-template-columns: 1fr;
    }
  }
</style>
